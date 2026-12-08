import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig, portable } from './portable.mjs'
import { runId, workspace } from './workspace.mjs'

async function makeFixture(t, codexExecBody) {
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
