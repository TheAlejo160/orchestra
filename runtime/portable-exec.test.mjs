import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig, portable } from './portable.mjs'
import { claimPaths, listClaims, runId, workspace } from './workspace.mjs'

async function makeFixture(t, codexExecBody, claudeExecBody) {
  const dir = await mkdtemp(join(tmpdir(), 'orchestra-exec-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const bin = join(dir, 'bin')
  const stateDir = join(dir, 'state')
  await mkdir(bin)
  await mkdir(stateDir)
  const codex = join(bin, 'codex')
  await writeFile(codex, `#!${process.execPath}
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args[0] === 'debug') {
  console.log(JSON.stringify({models: [
    {slug:'gpt-6-luna', visibility:'list', supported_reasoning_levels:[{effort:'low'}]},
    {slug:'gpt-6.2-sol', visibility:'list', supported_reasoning_levels:[{effort:'medium'}]},
  ]}))
} else if (args[0] === 'login') {
  console.log('Logged in using ChatGPT')
} else if (args[0] === 'app-server') {
  createInterface({ input: process.stdin }).on('line', line => {
    const message = JSON.parse(line)
    if (message.id === 1) console.log(JSON.stringify({id:1,result:{}}))
    if (message.id === 2) console.log(JSON.stringify({id:2,result:{rateLimits:{primary:{usedPercent:10,windowDurationMins:300}}}}))
  })
} else if (args[0] === 'exec') {
${codexExecBody}
}
`, { mode: 0o755 })
  if (claudeExecBody) await writeFile(join(bin, 'claude'), `#!${process.execPath}
import fs from 'node:fs'
const args = process.argv.slice(2)
if (args[0] === 'auth') console.log(JSON.stringify({loggedIn:true}))
else if (args[0] === '--print') {
  fs.writeFileSync('claude-args.json', JSON.stringify(args))
  console.log(JSON.stringify({type:'system', subtype:'init', model:'claude-stream-display', session_id:'claude-thread'}))
${claudeExecBody}
}
`, { mode: 0o755 })

  const prevPath = process.env.PATH
  const prevState = process.env.ORCHESTRA_STATE_DIR
  const prevConfig = process.env.ORCHESTRA_CONFIG
  const prevChild = process.env.ORCHESTRA_CHILD
  process.env.PATH = bin
  process.env.ORCHESTRA_STATE_DIR = stateDir
  delete process.env.ORCHESTRA_CONFIG
  delete process.env.ORCHESTRA_CHILD
  t.after(() => {
    process.env.PATH = prevPath
    if (prevState === undefined) delete process.env.ORCHESTRA_STATE_DIR
    else process.env.ORCHESTRA_STATE_DIR = prevState
    if (prevConfig === undefined) delete process.env.ORCHESTRA_CONFIG
    else process.env.ORCHESTRA_CONFIG = prevConfig
    if (prevChild === undefined) delete process.env.ORCHESTRA_CHILD
    else process.env.ORCHESTRA_CHILD = prevChild
  })

  return { dir, bin, stateDir, codex }
}

function fixtureRuntime(t, work, config = {}, host = 'terminal') {
  const runtime = portable({ root: work.dir, host, config: { executables: { codex: work.codex }, ...config } })
  t.after(() => runtime.shutdown())
  return runtime
}

const CODEX_OK = `console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message', text:'OK'}}))`
const CLAUDE_OK = `console.log(JSON.stringify({type:'result', result:'CONTINUED'}))`
const CODEX_LIMIT = `console.log(JSON.stringify({type:'turn.failed', error:{message:'Usage limit reached. Retry in 2 hours.'}}))`

test('route counts live runs across accounts and ignores finished or interrupted runs', async t => {
  const work = await makeFixture(t, '')
  const runtime = fixtureRuntime(t, work)
  runtime.doctor = async () => ['codex', 'agy'].map(id => ({
    id, key: id, account: 'default', models: [{ provider: id, id: 'alpha', window: 100_000, efforts: ['medium'] }],
  }))
  const ws = await workspace(work.dir, true)
  const selected = async () => (await runtime.route({ tier: 'medium' })).selected.model.provider
  const first = await selected()
  const other = first === 'codex' ? 'agy' : 'codex'
  const run = { id: runId(), provider: first, account: 'another', model: 'alpha', tier: 'medium', pid: process.pid, status: 'running' }
  await ws.save('runs', run.id, run)
  assert.equal(await selected(), other)
  await ws.save('runs', run.id, { ...run, status: 'queued' })
  assert.equal(await selected(), other)
  await ws.save('runs', run.id, { ...run, status: 'done' })
  assert.equal(await selected(), first)
  await ws.save('runs', run.id, { ...run, pid: 0 })
  assert.equal(await selected(), first)
})

test('plain route uses saved quota readings up to six hours old', async t => {
  const work = await makeFixture(t, '')
  const runtime = fixtureRuntime(t, work)
  const quota = at => ({ at, source: 'fixture', windows: [{ kind: 'five_hour', percentUsed: 35 }] })
  const file = join(work.stateDir, 'quotas.json')
  await writeFile(file, JSON.stringify({ codex: quota(Date.now() - 5 * 3_600_000) }))
  assert.equal((await runtime.route({ provider: 'codex' })).selected.quotaUsed, 35)
  await writeFile(file, JSON.stringify({ codex: quota(Date.now() - 7 * 3_600_000) }))
  assert.equal((await runtime.route({ provider: 'codex' })).selected.quotaUsed, undefined)
})

test('#8 loadConfig returns {} on ENOENT for explicit path and ORCHESTRA_CONFIG, throws on bad JSON', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'orchestra-cfg-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const missing = join(dir, 'does-not-exist.json')
  const prev = process.env.ORCHESTRA_CONFIG
  process.env.ORCHESTRA_CONFIG = missing
  t.after(() => {
    if (prev === undefined) delete process.env.ORCHESTRA_CONFIG
    else process.env.ORCHESTRA_CONFIG = prev
  })

  assert.deepEqual(await loadConfig(missing), {})

  const broken = join(dir, 'broken.json')
  await writeFile(broken, '{invalid json')
  await assert.rejects(() => loadConfig(broken), SyntaxError)
})

test('configuration defaults to 30 minutes and accepts only integer timeouts from 1 to 240', async t => {
  const { dir } = await makeFixture(t, '')
  const file = join(dir, 'config.json')
  for (const timeoutMinutes of [undefined, 1, 240]) {
    await writeFile(file, JSON.stringify({ version: 1, timeoutMinutes }))
    assert.equal((await loadConfig(file)).timeoutMinutes, timeoutMinutes ?? 30)
  }
  for (const timeoutMinutes of [0, 241, 1.5, '30', null]) {
    await writeFile(file, JSON.stringify({ version: 1, timeoutMinutes }))
    await assert.rejects(() => loadConfig(file), /timeoutMinutes/)
  }
})

test('#2 parallel start and chat calls reserve concurrency slots synchronously without overshoot', async t => {
  const work = await makeFixture(t, `
  import('node:fs').then(fs => {
    const logFile = process.env.ORCHESTRA_CONCURRENCY_LOG
    fs.appendFileSync(logFile, '+1\\n')
    setTimeout(() => {
      fs.appendFileSync(logFile, '-1\\n')
      console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message',text:'OK'}}))
      console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:5}}))
    }, 120)
  })
`)
  const logFile = join(work.dir, 'concurrency.log')
  const prevLog = process.env.ORCHESTRA_CONCURRENCY_LOG
  process.env.ORCHESTRA_CONCURRENCY_LOG = logFile
  t.after(() => {
    if (prevLog === undefined) delete process.env.ORCHESTRA_CONCURRENCY_LOG
    else process.env.ORCHESTRA_CONCURRENCY_LOG = prevLog
  })

  const runtime = portable({
    root: work.dir,
    host: 'terminal',
    config: { version: 1, profile: { name: 'personal' }, executables: { codex: work.codex }, concurrency: { total: 1, perProvider: 1 } },
  })
  t.after(() => runtime.shutdown())

  const started = await Promise.all([
    runtime.start({ provider: 'codex', model: 'gpt-6-luna', task: 'job 1' }),
    runtime.start({ provider: 'codex', model: 'gpt-6-luna', task: 'job 2' }),
    runtime.chat({ provider: 'codex', model: 'gpt-6-luna', message: 'chat 3' }),
  ])
  assert.equal(started.filter(s => s.run.status === 'running').length, 1)
  assert.equal(started.filter(s => s.run.status === 'queued').length, 2)

  const settled = await Promise.all(started.map(s => s.done))
  assert.equal(settled[0].status, 'done')
  assert.equal(settled[1].status, 'done')
  assert.equal(settled[2].run.status, 'done')

  const lines = (await readFile(logFile, 'utf8')).trim().split('\n')
  let active = 0
  let peak = 0
  for (const l of lines) {
    active += l === '+1' ? 1 : -1
    if (active > peak) peak = active
  }
  assert.equal(peak, 1)
  assert.equal(active, 0)
})

test('#4 #execute settles promptly on exit even when a detached grandchild holds stdout open', async t => {
  const work = await makeFixture(t, `
  import('node:child_process').then(({ spawn }) => {
    import('node:fs').then(fs => {
      const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
        detached: true,
        stdio: ['ignore', process.stdout, process.stderr],
      })
      fs.writeFileSync(process.env.ORCHESTRA_HOLDER_PID, String(holder.pid))
      holder.unref()
      console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message',text:'EXIT_SETTLED'}}))
      process.exit(0)
    })
  })
`)
  const holderPidFile = join(work.dir, 'holder.pid')
  const prevPid = process.env.ORCHESTRA_HOLDER_PID
  process.env.ORCHESTRA_HOLDER_PID = holderPidFile
  t.after(async () => {
    if (prevPid === undefined) delete process.env.ORCHESTRA_HOLDER_PID
    else process.env.ORCHESTRA_HOLDER_PID = prevPid
    try {
      const pid = Number(await readFile(holderPidFile, 'utf8'))
      if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGKILL')
    } catch {}
  })

  const runtime = portable({
    root: work.dir,
    host: 'terminal',
    config: { version: 1, profile: { name: 'personal' }, executables: { codex: work.codex } },
  })
  t.after(() => runtime.shutdown())

  const startedAt = Date.now()
  const { done } = await runtime.start({ provider: 'codex', model: 'gpt-6-luna', task: 'spawn stdout holder' })
  const run = await done
  const elapsed = Date.now() - startedAt
  assert.equal(run.status, 'done')
  assert.ok(elapsed < 4000, `expected fast settlement after exit, took ${elapsed}ms`)
  const report = await (await workspace(work.dir)).report(run.id)
  assert.match(report, /EXIT_SETTLED/)
})

test('#5 dead-pid queued run is recovered as interrupted in panel and rejected by stop', async t => {
  const work = await makeFixture(t, '')
  const ws = await workspace(work.dir, true)
  const dead = spawnSync(process.execPath, ['-e', ''])
  assert.ok(dead.pid)

  const id = runId()
  await ws.save('runs', id, {
    id, pid: dead.pid, provider: 'codex', model: 'gpt-6-luna', requestedModel: 'gpt-6-luna',
    effort: 'low', files: ['a.txt'], group: 'Build', label: 'ghost-queued', tier: 'small',
    status: 'queued', doing: 'queued (concurrency guard)', startedAt: Date.now() - 5000,
  })

  const runtime = portable({
    root: work.dir,
    host: 'terminal',
    config: { version: 1, profile: { name: 'personal' }, executables: { codex: work.codex } },
  })

  await assert.rejects(() => runtime.stop(id), /Run is not active/)
  const panel = await runtime.panel()
  const recovered = panel.runs.find(r => r.id === id)
  assert.equal(recovered.status, 'interrupted')
  const persisted = await ws.load('runs', id)
  assert.equal(persisted.status, 'interrupted')
})

test('#10 successful probe clears only provider:model block and keeps provider-wide block', async t => {
  const work = await makeFixture(t, `
  console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message',text:'OK'}}))
`)
  const future = Date.now() + 3_600_000
  const blocksPath = join(work.stateDir, 'blocks.json')
  await writeFile(blocksPath, JSON.stringify({
    codex: { reason: 'account limit used up', until: future, kind: 'limit', at: Date.now() },
    'codex:gpt-6-luna': { reason: 'model refused', until: future, kind: 'refused', at: Date.now() },
    'codex:gpt-6.2-sol': { reason: 'other model refused', until: future, kind: 'refused', at: Date.now() },
  }))

  const runtime = portable({
    root: work.dir,
    host: 'terminal',
    config: { version: 1, profile: { name: 'personal' }, executables: { codex: work.codex } },
  })

  const res = await runtime.probe('codex', 'gpt-6-luna')
  assert.deepEqual(res, { ok: true, provider: 'codex', model: 'gpt-6-luna' })

  const remaining = JSON.parse(await readFile(blocksPath, 'utf8'))
  assert.equal(remaining['codex:gpt-6-luna'], undefined)
  assert.equal(remaining.codex.reason, 'account limit used up')
  assert.equal(remaining['codex:gpt-6.2-sol'].reason, 'other model refused')
})

test('#11 stdout byte cap cancels oversized stream without newlines and allows normal multi-line output', async t => {
  const work = await makeFixture(t, `
  if (args.at(-1).includes('no-newline-flood')) {
    const chunk = 'x'.repeat(65536)
    let sent = 0
    const iv = setInterval(() => {
      process.stdout.write(chunk)
      sent += chunk.length
      if (sent > 1_048_576) clearInterval(iv)
    }, 5)
  } else {
    for (let i = 0; i < 600; i++) {
      console.log(JSON.stringify({type:'item.completed', item:{type:'command_execution',command:'c'.repeat(1000)}}))
    }
    console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message',text:'MULTI_LINE_OK'}}))
  }
`)
  const runtime = portable({
    root: work.dir,
    host: 'terminal',
    config: { version: 1, profile: { name: 'personal' }, executables: { codex: work.codex } },
  })
  t.after(() => runtime.shutdown())

  const flood = await runtime.start({ provider: 'codex', model: 'gpt-6-luna', task: 'no-newline-flood' })
  const floodRun = await flood.done
  assert.equal(floodRun.status, 'failed')
  assert.match(floodRun.detail, /provider event exceeded the output limit/)

  const normal = await runtime.start({ provider: 'codex', model: 'gpt-6-luna', task: 'multi-line-ok' })
  const normalRun = await normal.done
  assert.equal(normalRun.status, 'done')
})

test('delegation and chat release claims taken from stray edits', async t => {
  const work = await makeFixture(t, `
    console.log(JSON.stringify({type:'item.completed', item:{type:'file_change', changes:[{path:'stray.txt'}]}}))
    ${CODEX_OK}
  `)
  const runtime = fixtureRuntime(t, work)
  const ws = await workspace(work.dir, true)
  const scope = { provider: 'codex', model: 'gpt-6-luna', write: true, files: ['owned.txt'] }
  const run = await (await runtime.start({ ...scope, task: 'edit' })).done
  assert.equal(run.status, 'done')
  assert.deepEqual(await listClaims(ws), [])
  const { run: turn } = await (await runtime.chat({ ...scope, message: 'edit in chat' })).done
  assert.equal(turn.status, 'done')
  assert.deepEqual(await listClaims(ws), [])
  const touches = await ws.readMeta('touches', {})
  assert.equal(touches['stray.txt'][run.id].role, 'edits')
  assert.equal(touches['stray.txt'][turn.id].role, 'edits')
})

test('the prompt names files held by other runs', async t => {
  const work = await makeFixture(t, `
    import('node:fs').then(fs => {
      fs.writeFileSync('prompt.txt', args.at(-1))
      ${CODEX_OK}
    })
  `)
  const ws = await workspace(work.dir, true)
  const release = await claimPaths(ws, ['docs/held.md'], runId(), { label: 'other-agent' })
  const [{ hash }] = await listClaims(ws)
  const runtime = fixtureRuntime(t, work)
  try {
    await (await runtime.start({ provider: 'codex', model: 'gpt-6-luna', task: 'read' })).done
    const held = (await readFile(join(work.dir, 'prompt.txt'), 'utf8')).split('\n').find(line => line.startsWith('Files held'))
    assert.match(held, /docs\/held\.md \(other-agent\)/)
    assert.ok(!held.includes(hash.slice(0, 8)))
  } finally {
    await release()
  }
})

test('unusable reviewers reject before launching the author', async t => {
  const work = await makeFixture(t, `
    import('node:fs').then(fs => fs.writeFileSync('author-launched', 'yes'))
    ${CODEX_OK}
  `, CLAUDE_OK)
  const runtime = fixtureRuntime(t, work)
  const author = { provider: 'codex', model: 'gpt-6-luna', task: 'implement' }
  await assert.rejects(() => runtime.start({ ...author, review: 'codex' }), /different provider/)
  await assert.rejects(() => runtime.start({ ...author, review: 'junie' }), /read-only mode/)
  await assert.rejects(() => runtime.start({ ...author, review: 'kimi' }), /read-only mode/)
  await writeFile(join(work.stateDir, 'blocks.json'), JSON.stringify({ claude: { reason: 'Usage limit', until: Date.now() + 60_000 } }))
  await assert.rejects(() => runtime.start({ ...author, review: 'claude' }), /no eligible unblocked model/)
  assert.deepEqual((await runtime.panel()).runs, [])
  await assert.rejects(() => readFile(join(work.dir, 'author-launched')), { code: 'ENOENT' })
})

test('a reviewer that becomes unavailable posts an event and note to the report recipient', async t => {
  const work = await makeFixture(t, `
    import('node:fs').then(fs => {
      fs.writeFileSync(process.env.ORCHESTRA_STATE_DIR + '/blocks.json', JSON.stringify({claude:{until:Date.now()+60000, reason:'Usage limit'}}))
      ${CODEX_OK}
    })
  `, CLAUDE_OK)
  const runtime = fixtureRuntime(t, work)
  const run = await (await runtime.start({ provider: 'codex', model: 'gpt-6-luna', task: 'implement', review: 'claude', reportTo: 'controller' })).done
  assert.equal(run.status, 'done')
  const { events, notes } = await runtime.panel()
  for (const rows of [events, notes]) assert.ok(rows.some(row => row.to === 'controller' && row.text.includes('Review could not start on claude')))
  await assert.rejects(() => readFile(join(work.dir, 'claude-args.json')), { code: 'ENOENT' })
})

test('a reviewer that becomes the author through continuation cannot review its own work', async t => {
  const work = await makeFixture(t, CODEX_LIMIT, `
    fs.appendFileSync('claude-launches.txt', 'ran\\n')
    ${CLAUDE_OK}
  `)
  const runtime = fixtureRuntime(t, work)
  const run = await (await runtime.start({ provider: 'codex', task: 'finish the job', allowFallback: true, review: 'claude' })).done
  assert.equal(run.status, 'done')
  assert.equal(run.provider, 'claude')
  assert.equal(await readFile(join(work.dir, 'claude-launches.txt'), 'utf8'), 'ran\n')
  assert.ok((await runtime.panel()).notes.some(note => /Reviewer must use a different provider/.test(note.text)))
})

test('review reads are recorded as audits', async t => {
  const work = await makeFixture(t, '', `
    console.log(JSON.stringify({type:'assistant', message:{content:[{type:'tool_use', name:'Read', input:{file_path:'audit.txt'}}]}}))
    ${CLAUDE_OK}
  `)
  const runtime = fixtureRuntime(t, work)
  const run = await (await runtime.start({ provider: 'claude', model: 'sonnet', task: 'review this', kind: 'review' })).done
  assert.equal(run.status, 'done')
  assert.equal((await runtime.panel()).touches['audit.txt'][run.id].role, 'audits')
})

test('sibling fallback records its refusal separately and credits feedback to the model that ran', async t => {
  const work = await makeFixture(t, `
    if (args.includes('gpt-6-luna')) {
      console.log(JSON.stringify({type:'turn.failed', error:{message:'model_not_in_accessible_catalog'}}))
    } else {
      ${CODEX_OK}
    }
  `)
  const runtime = fixtureRuntime(t, work)
  const { run: initial, done } = await runtime.start({ provider: 'codex', model: 'gpt-6-luna', task: 'try again', allowFallback: true })
  const run = await done
  assert.equal(run.status, 'done')
  assert.equal(run.id, initial.id)
  assert.equal(run.requestedModel, 'gpt-6.2-sol')
  await runtime.feedback(run.id, 'accepted')
  const { runs } = await runtime.panel()
  assert.equal(runs.find(row => row.id === run.id).feedback, 'accepted')
  const failed = runs.find(row => row.attemptOf === run.id)
  assert.equal(failed?.requestedModel, 'gpt-6-luna')
  assert.equal(failed?.status, 'failed')
  assert.equal(failed?.feedback, undefined)
  const decision = await runtime.route({ provider: 'codex', model: 'gpt-6.2-sol' })
  assert.match(decision.selected.reason, /1 recorded outcomes/)
})

test('a write run continues after a Codex limit with its ID, scope, claims, and work', async t => {
  const work = await makeFixture(t, `
    console.log(JSON.stringify({type:'item.completed', item:{type:'file_change', changes:[{path:'owned.txt'},{path:'already-touched.txt'}]}}))
    console.log(JSON.stringify({type:'item.completed', item:{type:'command_execution', command:'ran local checks'}}))
    console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message', text:'PARTIAL_RESULT'}}))
    console.log(JSON.stringify({type:'turn.failed', error:{message:'Model unavailable'}}))
    console.error('Usage limit reached. Retry in 2 hours.')
  `, `
    const files = fs.readdirSync('.orchestra/claims').filter(name => /^[a-f0-9]{64}$/.test(name))
    fs.writeFileSync('observed-claims.json', JSON.stringify(files.map(name => JSON.parse(fs.readFileSync('.orchestra/claims/' + name)))))
    fs.writeFileSync('continued-id.txt', process.env.ORCHESTRA_RUN_ID)
    ${CLAUDE_OK}
  `)
  const runtime = fixtureRuntime(t, work, { concurrency: { total: 1, perProvider: 1 } })
  const { run: initial, done } = await runtime.start({ provider: 'codex', model: 'gpt-6-luna', task: 'finish the edit', write: true, files: ['owned.txt', 'next.txt'], allowFallback: true })
  const run = await done
  assert.equal(run.status, 'done')
  assert.equal(run.id, initial.id)
  assert.equal(run.switchedFrom, 'codex:gpt-6-luna')
  assert.equal(run.provider, 'claude')
  assert.equal(run.model, 'claude-stream-display')
  assert.notEqual(run.requestedModel, run.model)
  const claudeArgs = JSON.parse(await readFile(join(work.dir, 'claude-args.json'), 'utf8'))
  assert.ok(claudeArgs.includes('acceptEdits'))
  for (const text of ['finish the edit', 'Usage limit', 'ran local checks', 'PARTIAL_RESULT', 'already-touched.txt', 'Edit only these files: ["owned.txt","next.txt"]']) assert.ok(claudeArgs.at(-1).includes(text), text)
  const claims = JSON.parse(await readFile(join(work.dir, 'observed-claims.json'), 'utf8'))
  assert.deepEqual(claims.map(c => c.file).sort(), ['already-touched.txt', 'next.txt', 'owned.txt'])
  assert.ok(claims.every(claim => claim.id === initial.id))
  assert.equal(await readFile(join(work.dir, 'continued-id.txt'), 'utf8'), initial.id)
  await runtime.feedback(run.id, 'accepted')
  const route = await runtime.route({ provider: 'claude', model: run.requestedModel })
  assert.match(route.selected.reason, /1 recorded outcomes/)
  const panel = await runtime.panel()
  assert.equal(panel.concurrency.activeTotal, 0)
  assert.deepEqual(panel.claims, [])
  assert.equal(panel.blocks.codex.kind, 'limit')
  assert.equal(panel.runs.find(row => row.attemptOf === run.id)?.requestedModel, 'gpt-6-luna')
})

test('an explicit provider without allowFallback never switches on quota exhaustion', async t => {
  const work = await makeFixture(t, CODEX_LIMIT, CLAUDE_OK)
  const runtime = fixtureRuntime(t, work)
  const run = await (await runtime.start({ provider: 'codex', task: 'keep the explicit provider' })).done
  assert.equal(run.status, 'failed')
  assert.equal(run.provider, 'codex')
  assert.equal(run.switchedFrom, undefined)
  await assert.rejects(() => runtime.chat({ provider: 'codex', message: 'keep the explicit provider in chat' }), /No eligible model/)
  await writeFile(join(work.stateDir, 'blocks.json'), '{}')
  const { run: turn } = await (await runtime.chat({ provider: 'codex', model: 'gpt-6-luna', message: 'limit in an explicit chat' })).done
  assert.equal(turn.status, 'failed')
  assert.equal(turn.provider, 'codex')
  assert.equal(turn.switchedFrom, undefined)
  await assert.rejects(() => readFile(join(work.dir, 'claude-args.json')), { code: 'ENOENT' })
})

test('an auto-selected chat continues on another provider with bounded recent context', async t => {
  const work = await makeFixture(t, `
    if (args.includes('codex-thread')) {
      console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message', text:'INTERRUPTED_REPLY'}}))
      console.log(JSON.stringify({type:'turn.failed', error:{message:'429 Too many requests'}}))
    }
  `, CLAUDE_OK)
  const runtime = fixtureRuntime(t, work)
  const ws = await workspace(work.dir, true)
  const chatId = runId()
  const messages = Array.from({ length: 12 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user', text: `turn-${i} ${'x'.repeat(525)} detail-after-300-${i}`,
  }))
  await ws.saveChat(chatId, { id: chatId, title: 'Existing thread', provider: 'codex', model: 'gpt-6.2-sol', effort: 'medium', autoSelected: true, sessionId: 'codex-thread', messages })
  const { run, chat } = await (await runtime.chat({ chatId, message: 'continue the thread' })).done
  assert.equal(run.status, 'done')
  assert.equal(run.switchedFrom, 'codex:gpt-6.2-sol')
  assert.equal(chat.id, chatId)
  assert.equal(chat.provider, 'claude')
  assert.equal(chat.sessionId, 'claude-thread')
  assert.equal(chat.model, run.requestedModel)
  const args = JSON.parse(await readFile(join(work.dir, 'claude-args.json'), 'utf8'))
  assert.ok(!args.includes('--resume'))
  const prompt = args.at(-1)
  assert.match(prompt, /continue the thread/)
  assert.match(prompt, /INTERRUPTED_REPLY/)
  const context = /Previous conversation summary:\n([\s\S]+?)\n\nNew user message/.exec(prompt)?.[1]
  assert.ok(context.length <= 4000)
  assert.match(context, /detail-after-300-11/)
  assert.doesNotMatch(context, /turn-0\b/)
  const { blocks } = await runtime.panel()
  assert.equal(blocks['codex:gpt-6.2-sol'].kind, 'limit')
  assert.equal(blocks.codex, undefined)
  await (await runtime.chat({ chatId, message: 'resume on the new provider' })).done
  const resumed = JSON.parse(await readFile(join(work.dir, 'claude-args.json'), 'utf8'))
  assert.equal(resumed[resumed.indexOf('--resume') + 1], 'claude-thread')
})

test('a continuation waits for the new provider slot without keeping the old slot', { timeout: 8000 }, async t => {
  const work = await makeFixture(t, CODEX_LIMIT, `
    if (args.at(-1).includes('hold target slot')) {
      const timer = setInterval(() => {
        if (!fs.existsSync('release-target')) return
        clearInterval(timer)
        ${CLAUDE_OK}
      }, 15)
    } else {
      ${CLAUDE_OK}
    }
  `)
  const runtime = fixtureRuntime(t, work, { concurrency: { total: 2, perProvider: 1 } })
  const occupying = await runtime.start({ provider: 'claude', model: 'sonnet', task: 'hold target slot' })
  const queued = new Promise(resolve => {
    const unlisten = runtime.on(event => {
      if (event.type === 'run' && event.payload.switchedFrom && event.payload.status === 'queued') {
        unlisten()
        resolve(event.payload.id)
      }
    })
    t.after(unlisten)
  })
  const continuing = await runtime.start({ provider: 'codex', task: 'move after limit', write: true, files: ['held.txt'], allowFallback: true })
  assert.equal(await queued, continuing.run.id)
  const panel = await runtime.panel()
  assert.deepEqual(panel.concurrency.activeByProvider, { claude: 1 })
  assert.equal(panel.concurrency.queued, 1)
  assert.ok(panel.claims.some(claim => claim.file === 'held.txt' && claim.id === continuing.run.id))
  await writeFile(join(work.dir, 'release-target'), '')
  const runs = await Promise.all([occupying.done, continuing.done])
  assert.deepEqual(runs.map(run => run.status), ['done', 'done'])
  assert.deepEqual((await runtime.panel()).concurrency.activeByProvider, {})
})

test('another limit after the switch stops the run and blocks the selected model, regardless of the stream name', async t => {
  const work = await makeFixture(t, CODEX_LIMIT, `
    console.log(JSON.stringify({type:'result', is_error:true, result:'429 Too many requests'}))
  `)
  await writeFile(join(work.bin, 'opencode'), `#!${process.execPath}
import fs from 'node:fs'
if (process.argv[2] === 'models') console.log('opencode/alternate-free')
else fs.writeFileSync('third-provider-launched', '')
`, { mode: 0o755 })
  const runtime = fixtureRuntime(t, work, { profile: { prefer: { medium: ['claude:sonnet'] } } })
  assert.ok((await runtime.route({ provider: 'opencode' })).selected)
  const run = await (await runtime.start({ provider: 'codex', task: 'switch at most once', allowFallback: true })).done
  assert.equal(run.status, 'failed')
  assert.equal(run.provider, 'claude')
  assert.equal(run.requestedModel, 'sonnet')
  assert.equal(run.model, 'claude-stream-display')
  assert.equal(run.switchedFrom, 'codex:gpt-6.2-sol')
  const { blocks } = await runtime.panel()
  assert.equal(blocks['claude:sonnet'].kind, 'limit')
  assert.equal(blocks['claude:claude-stream-display'], undefined)
  await assert.rejects(() => readFile(join(work.dir, 'third-provider-launched')), { code: 'ENOENT' })
})

test('separate runtimes preserve shared settings, groups, notes, and events', async t => {
  const work = await makeFixture(t, '')
  const one = fixtureRuntime(t, work)
  const two = fixtureRuntime(t, work)
  await Promise.all([
    one.setSettings({ lean: false }), two.setSettings({ profile: 'personal' }),
    one.board({ action: 'group', group: 'Group A', text: 'goal A' }), two.board({ action: 'group', group: 'Group B', text: 'goal B' }),
    one.board({ to: 'team', text: 'note A' }), two.board({ to: 'team', text: 'note B' }),
  ])
  const panel = await one.panel()
  assert.equal(panel.lean, false)
  assert.equal(panel.profile, 'personal')
  assert.deepEqual(panel.groups, { 'Group A': 'goal A', 'Group B': 'goal B' })
  assert.deepEqual(panel.notes.map(note => note.text).sort(), ['note A', 'note B'])
  assert.deepEqual(panel.events.map(event => event.text).sort(), ['note A', 'note B'])
})

test('handoff saves and reads using the runtime host', async t => {
  const work = await makeFixture(t, '')
  const codex = fixtureRuntime(t, work, {}, 'codex')
  const claude = fixtureRuntime(t, work, {}, 'claude')
  await codex.handoff({ action: 'save', host: 'ignored', goal: 'Finish portable routing', next: ['Review test results'] })
  const checkpoint = await claude.handoff({ from: 'codex', readers: {} })
  assert.equal(checkpoint.from, 'codex')
  assert.match(checkpoint.text, /Review test results/)
})

test('each account runs with its own sign-in, and its limit leaves the others open', async t => {
  const work = await makeFixture(t, `
  const home = process.env.CODEX_HOME ?? 'own'
  if (home === '/acc/work') { console.log(JSON.stringify({type:'turn.failed', error:{message:"You've hit your usage limit. Try again in 2 hours."}})); process.exit(1) }
  console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message', text:'ran as ' + home}}))
`)
  const accounts = { codex: [{ name: 'work', home: '/acc/work', plan: 'Plus' }, { name: 'extra', home: '/acc/extra' }] }
  const runtime = fixtureRuntime(t, work, { accounts })
  const launch = async args => (await runtime.start({ provider: 'codex', model: 'gpt-6.2-sol', task: 'say who you are', ...args })).done
  const report = async run => readFile(join(work.dir, run.report), 'utf8')

  assert.match(await report(await launch()), /ran as own/)
  assert.match(await report(await launch({ account: 'extra' })), /ran as \/acc\/extra/)

  await runtime.setSettings({ account: { provider: 'codex', name: 'work' } })
  const limited = await launch()
  assert.deepEqual([limited.account, limited.status, limited.refused], ['work', 'failed', true])
  assert.deepEqual(Object.keys(JSON.parse(await readFile(join(work.stateDir, 'blocks.json'), 'utf8'))).filter(key => !key.startsWith('codex@work')), [])
  // No hop to another account: the person is told which ones there are.
  await assert.rejects(launch(), /Other codex accounts, if the person wants to use one: default, extra/)
  assert.match(await report(await launch({ account: 'default' })), /ran as own/)

  const rows = (await runtime.panel()).providers.filter(row => row.id === 'codex')
  assert.deepEqual(rows.map(row => [row.key, row.plan, row.isActive, row.available > 0]),
    [['codex', undefined, false, true], ['codex@work', 'Plus', true, false], ['codex@extra', undefined, false, true]])

  await assert.rejects(runtime.setSettings({ account: { provider: 'codex', name: 'nope' } }), /Available: default, work, extra/)
  await assert.rejects(runtime.route({ account: 'work' }), /Name the provider/)
  // An account that was removed falls back to the CLI's own sign-in.
  assert.deepEqual((await fixtureRuntime(t, work).settings()).accounts, {})
})

const SAY_HOME = `
  console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message', text:'ran as ' + (process.env.CODEX_HOME ?? 'own') + ' ' + args[args.indexOf('--model') + 1]}}))
`

test('a chat goes on for a second turn on a model without effort levels', async t => {
  const work = await makeFixture(t, SAY_HOME)
  await writeFile(work.codex, (await readFile(work.codex, 'utf8')).replace(/supported_reasoning_levels:\[[^\]]*\]/g, 'supported_reasoning_levels:[]'))
  const runtime = fixtureRuntime(t, work)
  const first = await (await runtime.chat({ message: 'one', provider: 'codex', model: 'gpt-6.2-sol' })).done
  assert.equal(first.chat.effort, 'default')
  const second = await (await runtime.chat({ message: 'two', chatId: first.chat.id })).done
  assert.equal(second.run.status, 'done')
})

test('a chat started on a named account stays on it', async t => {
  const work = await makeFixture(t, SAY_HOME)
  const runtime = fixtureRuntime(t, work, { accounts: { codex: [{ name: 'work', home: '/acc/work' }] } })
  const first = await (await runtime.chat({ message: 'one', provider: 'codex', model: 'gpt-6.2-sol', account: 'work' })).done
  const second = await (await runtime.chat({ message: 'two', chatId: first.chat.id })).done
  assert.match(second.chat.messages.at(-1).text, /ran as \/acc\/work/)
})

test('the replacement for a refused model respects the profile', async t => {
  const work = await makeFixture(t, `
  console.log(JSON.stringify({type:'turn.failed', error:{message:"The model is not supported when using Codex with a ChatGPT account."}})); process.exit(1)
`)
  const runtime = fixtureRuntime(t, work, { profile: { disabled: ['codex:gpt-6-luna'] } })
  const run = await (await runtime.start({ provider: 'codex', model: 'gpt-6.2-sol', task: 'x', allowFallback: true })).done
  assert.equal(run.refused, true)
  assert.equal(run.retriedFrom, undefined)
})

test('the live Claude limits go to the account of the session that reported them', async t => {
  const work = await makeFixture(t, SAY_HOME)
  const runtime = fixtureRuntime(t, work, { accounts: { claude: [{ name: 'work', home: '/acc/claude' }] } })
  const ws = await workspace(work.dir, true)
  const report = home => ws.updateMeta('snapshot', null, () => ({ pid: process.pid, updatedAt: Date.now(), home, agents: [], limits: [] }))
  await report('/acc/claude')
  assert.equal((await runtime.panel()).claude.account, 'work')
  await report(undefined)
  assert.equal((await runtime.panel()).claude.account, 'default')
})

test('the replacement for a refused model stays on the account of the run, also when it was the default one', async t => {
  const work = await makeFixture(t, `
  if (args.includes('gpt-6.2-sol')) { console.log(JSON.stringify({type:'turn.failed', error:{message:'The model is not supported when using Codex with a ChatGPT account.'}})); process.exit(1) }
  ${SAY_HOME}
`)
  const runtime = fixtureRuntime(t, work, { accounts: { codex: [{ name: 'work', home: '/acc/work' }] } })
  await runtime.setSettings({ account: { provider: 'codex', name: 'work' } })
  const run = await (await runtime.start({ provider: 'codex', account: 'default', model: 'gpt-6.2-sol', task: 'x', allowFallback: true })).done
  assert.equal(run.status, 'done')
  assert.equal(run.retriedFrom, 'gpt-6.2-sol')
  assert.equal(run.account, undefined)
})
