import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { chooseRoute } from './router.ts'
import { argvFor, codexModelRefused, parseJunieModels, readStreamLine } from './providers.ts'
import { claimPaths, runId, workspace } from './workspace.mjs'
import { portable } from './portable.mjs'
import { refusalKeys } from './text.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
const model = (provider, id, efforts = ['low', 'medium', 'high']) => ({ provider, id, name: id, window: 100_000, efforts })

test('host-specific small routes use advertised effort and avoid delegation', () => {
  const models = [model('codex', 'gpt-6.1-sol'), model('codex', 'gpt-6-luna'),
    model('agy', 'gemini-4-hydrogen-high', []), model('agy', 'gemini-4-hydrogen-low', []), model('claude', 'haiku')]
  for (const [host, id] of [['codex', 'gpt-6-luna'], ['agy', 'gemini-4-hydrogen-low'], ['claude', 'haiku']]) {
    const result = chooseRoute(models, { host, tier: 'small' })
    assert.equal(result.action, 'stay')
    assert.equal(result.selected.model.id, id)
    assert.equal(result.selected.effort, 'low')
  }
  assert.equal(chooseRoute(models, { host: 'junie', tier: 'small' }).selected, undefined)
})

test('explicit model and effort are hard constraints, including older advertised Codex IDs', () => {
  const models = [model('codex', 'gpt-6.1-sol'), model('codex', 'gpt-6.2-sol', ['high'])]
  assert.equal(chooseRoute(models, { tier: 'medium', provider: 'codex' }).selected.model.id, 'gpt-6.2-sol')
  assert.equal(chooseRoute(models, { provider: 'codex', model: 'gpt-6.1-sol', effort: 'medium' }).selected.model.id, 'gpt-6.1-sol')
  assert.match(chooseRoute(models, { provider: 'codex', model: 'gpt-6.2-sol', effort: 'low' }).excluded[0], /effort unavailable/)
  const unavailable = chooseRoute(models, { provider: 'codex', model: 'future-model' })
  assert.equal(unavailable.selected, undefined)
  assert.equal(unavailable.alternatives[0].model.id, 'gpt-6.2-sol')
})

test('a Codex account refusal leaves older advertised versions eligible', () => {
  const models = [model('codex', 'gpt-6.2-sol'), model('codex', 'gpt-6.1-sol')]
  const request = { provider: 'codex', tier: 'medium' }
  const result = chooseRoute(models, request, { blocked: ['codex:gpt-6.2-sol'] })
  assert.equal(result.selected.model.id, 'gpt-6.1-sol')
  assert.match(result.excluded[0], /recent refusal/)
  const explicit = chooseRoute(models, { ...request, model: 'gpt-6.2-sol' }, { blocked: ['codex:gpt-6.2-sol'] })
  assert.equal(explicit.selected, undefined)
  assert.equal(explicit.alternatives[0].model.id, 'gpt-6.1-sol')
  const error = readStreamLine('codex', JSON.stringify({ type: 'error', message: 'model_not_in_accessible_catalog' }))
  assert.equal(codexModelRefused(error.error), true)
  assert.equal(codexModelRefused('Usage limit reached'), false)
})

test('checks group quota, freshness, context and sourced API cost before scoring', () => {
  const a = model('agy', 'gemini-4-argon-high', [])
  const b = model('codex', 'gpt-6-astra')
  const c = model('opencode', 'deepseek/reasoner')
  const now = 1000
  const usage = { agy: { at: now, source: 'agy /usage', windows: [], groups: [{ models: ['Gemini 4 Argon'], windows: [{ percentUsed: 100 }] }] } }
  const result = chooseRoute([a, b, c], { tier: 'complex' }, { usage, now })
  assert.equal(result.selected.model.id, b.id)
  assert.match(result.excluded.join(' '), /quota exhausted/)
  assert.equal(chooseRoute([a], { tier: 'complex' }, { usage, now: now + 6 * 3_600_000 + 1 }).selected.model.id, a.id)
  assert.match(chooseRoute([b], { model: b.id, contextTokens: b.window + 1 }).excluded[0], /context too small/)
  const request = { provider: 'opencode', model: c.id, contextTokens: 1000, maxOutputTokens: 1000 }
  const key = 'opencode:deepseek/reasoner'
  const profile = { billing: { [key]: 'metered' }, pricing: { [key]: { inputPerMillion: 1, outputPerMillion: 2, source: 'provider price fixture' } }, maxEstimatedUsd: 0.002 }
  assert.equal(chooseRoute([c], request, { profile }).selected, undefined)
  profile.maxEstimatedUsd = 0.003
  const quote = chooseRoute([c], request, { profile }).selected
  assert.equal(quote.estimatedUsd, 0.003)
  assert.equal(quote.priceSource, 'provider price fixture')
})

test('bounded feedback changes equivalent routes and Junie parses its real refusal events', () => {
  const models = [model('codex', 'alpha'), model('codex', 'beta')]
  const result = chooseRoute(models, { tier: 'medium' }, { history: {
    'codex:alpha:medium': { failures: 6 },
    'codex:beta:medium': { accepted: 3 },
  } })
  assert.equal(result.selected.model.id, 'beta')
  assert.equal(parseJunieModels('{"models":[{"id":"junie-lite","displayName":"Junie Lite","efforts":["none"]}]}')[0].id, 'junie-lite')
  const failure = readStreamLine('junie', '{"type":"result","status":"failed","errors":["Junie Lite-only access"]}')
  assert.equal(failure.error, 'Junie Lite-only access')
  const done = readStreamLine('junie', '{"type":"result","name":"Reply","result":"OK.","changes":[],"llmUsage":[{"model":"junie-lite/gpt-6-luna","inputTokens":3043,"cacheInputTokens":7}]}')
  assert.equal(done.finalText, 'OK.')
  assert.equal(done.tokens, 3050)
  assert.equal(parseJunieModels('{"models":[{"id":"custom:local"}]}')[0].id, 'custom:local')
  assert.deepEqual(refusalKeys('junie', 'gpt-6.1-terra', failure.error, false, ['gpt-6.1-terra', 'claude-opus-5', 'junie-lite']),
    ['junie:gpt-6.1-terra', 'junie:claude-opus-5'])
  assert.deepEqual(refusalKeys('agy', 'x', 'credits', false, []), ['agy:x'])
  const command = argvFor({ provider: 'agy', write: false, model: 'gemini-4-hydrogen-low' }, 'Inspect docs', '/tmp/report')
  assert.equal(command[command.indexOf('--mode') + 1], 'plan')
  assert.ok(!command.includes('--dangerously-skip-permissions'))
})

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'orchestra-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const bin = join(dir, 'bin')
  await mkdir(bin)
  await writeFile(join(bin, 'codex'), `#!${process.execPath}
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args[0] === 'debug') {
  console.log(JSON.stringify({models: [{slug:'gpt-6-luna', visibility:'list', supported_reasoning_levels:[{effort:'low'}]}, {slug:'gpt-6.2-sol', visibility:'list', supported_reasoning_levels:[{effort:'medium'}]}]}))
} else if (args[0] === 'login') {
  console.log('Logged in using ChatGPT')
} else if (args[0] === 'app-server') {
  createInterface({ input: process.stdin }).on('line', line => {
    const message = JSON.parse(line)
    if (message.id === 1) console.log(JSON.stringify({id:1,result:{}}))
    if (message.id === 2) console.log(JSON.stringify({id:2,result:{rateLimits:{primary:{usedPercent:25,windowDurationMins:300}}}}))
  })
} else if (args[0] === 'exec') {
  console.log(JSON.stringify({type:'item.completed', item:{type:'command_execution',command:'test'}}))
  setTimeout(() => {
    console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message',text:'ORCHESTRA_OK\\nTO team: checked'}}))
    console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:19}}))
  }, args.at(-1).includes('slow fixture') ? 7000 : 30)
}
`, { mode: 0o755 })
  const agy = join(bin, 'agy')
  await writeFile(agy, `#!${process.execPath}
console.log('gemini-4-hydrogen-low\\tGemini 4 Hydrogen (Low)')
`, { mode: 0o755 })
  const env = { ...process.env, PATH: bin, ORCHESTRA_CONFIG: join(dir, 'config.json') }
  delete env.ORCHESTRA_CHILD
  await writeFile(env.ORCHESTRA_CONFIG, '{"version":1,"profile":{"name":"personal"}}')
  return { dir, env, agy }
}

function client(t, fixture, host) {
  const child = spawn(process.execPath, [join(root, 'orchestra.mjs'), 'mcp', '--host', host], { cwd: fixture.dir, env: fixture.env })
  t.after(() => child.kill())
  const pending = new Map()
  const io = createInterface({ input: child.stdout })
  io.on('line', line => {
    const message = JSON.parse(line)
    pending.get(message.id)?.(message)
    pending.delete(message.id)
  })
  let id = 0
  async function call(method, params) {
    const key = ++id
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`MCP timed out: ${method}`)), 8000)
      pending.set(key, message => { clearTimeout(timer); resolve(message.result) })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: key, method, params }) + '\n')
    })
  }
  const batch = () => new Promise(resolve => {
    pending.set(null, message => resolve(message.error))
    child.stdin.write(JSON.stringify([{ jsonrpc: '2.0', id: 99, method: 'tools/list' }]) + '\n')
  })
  return { call: (method, params) => method === 'batch' ? batch() : call(method, params), tool: async (name, args = {}) => {
    const result = await call('tools/call', { name, arguments: args })
    const { text } = result.content[0]
    return result.isError || name === 'panel' ? text : JSON.parse(text)
  } }
}

test('Codex and AGY use the same MCP panel, queue, cancellation, quota and board', async t => {
  const work = await fixture(t)
  const codex = client(t, work, 'codex')
  const agy = client(t, work, 'agy')
  const init = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } }
  assert.equal((await codex.call('initialize', init)).protocolVersion, init.protocolVersion)
  assert.equal((await agy.call('initialize', init)).capabilities.tools.constructor, Object)
  assert.ok((await agy.call('tools/list')).tools.some(tool => tool.name === 'panel'))
  assert.equal((await agy.call('batch')).code, -32600)
  assert.equal((await agy.tool('route', { tier: 'small' })).selected.model.id, 'gemini-4-hydrogen-low')
  const blocked = await codex.tool('delegate', { tier: 'small', task: 'Stay in the host' })
  assert.match(blocked, /Keep the small task/)
  const first = await codex.tool('delegate', { tier: 'small', provider: 'codex', task: 'Check fixtures' })
  const ws = await workspace(work.dir)
  // The other host follows the run through the shared files.
  const seenByAgy = async id => (await agy.tool('delegate', { action: 'list' })).find(run => run.id === id)
  for (let i = 0; i < 30; i++) {
    if ((await seenByAgy(first.id))?.status === 'done') break
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  const finished = await ws.load('runs', first.id)
  assert.equal(finished.status, 'done', JSON.stringify(finished))
  assert.equal(finished.tokens, 19)
  assert.match(await ws.board(), new RegExp(first.id))
  assert.equal((await codex.tool('feedback', { id: first.id, verdict: 'accepted' })).verdict, 'accepted')
  const quota = await codex.tool('panel', { refreshUsage: true })
  assert.match(quota, /Codex.*75\s?%/)
  assert.ok(Buffer.byteLength(quota) <= 2048)
  const second = await codex.tool('delegate', { provider: 'codex', task: 'slow fixture', write: true, files: ['report.txt'] })
  assert.match(await agy.tool('delegate', { provider: 'codex', task: 'overlap', write: true, files: ['report.txt'] }), /claimed by/)
  assert.equal((await agy.tool('stop', { id: second.id })).status, 'stopping')
  for (let i = 0; i < 25; i++) {
    if ((await seenByAgy(second.id))?.status === 'stopped') break
    await new Promise(resolve => setTimeout(resolve, 65))
  }
  assert.equal((await seenByAgy(second.id)).status, 'stopped')
  assert.equal(ws.path('reports', first.id).endsWith('.md'), true)
})

test('claims resolve paths in existing symlinked directories and reject writes outside the project', async t => {
  const work = await fixture(t)
  const ws = await workspace(work.dir, true)
  await mkdir(join(work.dir, 'real'))
  await symlink(join(work.dir, 'real'), join(work.dir, 'alias'))
  await symlink(tmpdir(), join(work.dir, 'outside'))
  const release = await claimPaths(ws, ['real/new.txt', 'alias/new.txt'], runId())
  try {
    await assert.rejects(claimPaths(ws, ['alias/new.txt'], runId()), /is claimed/)
    await assert.rejects(claimPaths(ws, ['outside/new.txt'], runId()), /outside the work tree/)
  } finally { await release() }
  // A dead run's claim goes to exactly one of several runs that take it over at once.
  await claimPaths(ws, ['shared.txt'], runId(), { pid: 2 ** 22 - 1 })
  const takers = await Promise.allSettled([1, 2, 3].map(() => claimPaths(ws, ['shared.txt'], runId())))
  assert.equal(takers.filter(r => r.status === 'fulfilled').length, 1)
  for (const r of takers.filter(r => r.status === 'rejected')) assert.match(r.reason.message, /is claimed/)
  if (process.platform === 'darwin') await assert.rejects(claimPaths(ws, ['SHARED.txt'], runId()), /is claimed/)
})

test('Laya shadow can observe a route without changing it or sending the task body', async t => {
  const work = await fixture(t)
  const settings = { version: 1, executables: { agy: work.agy, codex: join(work.dir, 'bin', 'codex') }, laya: { mode: 'shadow', url: 'http://127.0.0.1:8000' } }
  // Discovery reads process.env.PATH: keep the CLIs installed on this machine out of the route.
  const path = process.env.PATH
  process.env.PATH = work.env.PATH
  t.after(() => { process.env.PATH = path })
  const runtime = portable({ root: work.dir, host: 'codex', config: settings })
  let sent
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    sent = JSON.parse(options.body)
    return { ok: true, json: async () => ({ answers: { route: { choice: 'not-a-registered-agent' } } }) }
  })
  const result = await runtime.route({ tier: 'medium', summary: 'Small task summary', task: 'Do not send this task body' })
  assert.deepEqual(result.laya, { state: 'abstained' })
  assert.equal(sent.state, 'Small task summary')
  assert.equal(result.selected.model.provider, 'codex')
})

test('Codex SessionStart installs once and scopes its startup context', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'orchestra-codex-hook-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const project = await realpath(dir)
  const location = join(project, 'hooks.json')
  const existing = { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'true' }] }] } }
  await writeFile(location, JSON.stringify(existing))
  const env = { ...process.env, CODEX_HOME: project }
  delete env.ORCHESTRA_CHILD
  const command = (action, args, options = {}) => spawnSync(process.execPath, [join(root, 'runtime/codex-session.mjs'), action, ...args], {
    env, encoding: 'utf8', ...options,
  })
  assert.equal(command('install', [project]).status, 0)
  const registered = await readFile(location, 'utf8')
  assert.equal(command('install', [project]).status, 0)
  assert.equal(await readFile(location, 'utf8'), registered)
  const rules = JSON.parse(registered).hooks.SessionStart
  assert.equal(rules.length, 2)
  assert.deepEqual(rules[0], existing.hooks.SessionStart[0])
  assert.match(rules[1].matcher, /startup/)
  const other = join(project, 'other')
  assert.equal(command('install', [other]).status, 0)
  const scoped = JSON.parse(await readFile(location, 'utf8')).hooks.SessionStart
  assert.equal(scoped.length, 3)
  assert.equal(scoped[1].hooks[0].command, rules[1].hooks[0].command)
  await writeFile(location, registered)
  const input = JSON.stringify({ hook_event_name: 'SessionStart', cwd: project, source: 'startup' })
  const session = command('start', [project], { input })
  assert.equal(session.status, 0)
  assert.equal(JSON.parse(session.stdout).systemMessage, 'Orchestra activo · Codex')
  assert.equal(command('start', [root], { input }).stdout, '')
  assert.equal(command('start', [], { input, env: { ...env, ORCHESTRA_CHILD: '1' } }).stdout, '')
})
