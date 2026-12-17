import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { claimPaths, listClaims, runId, workspace } from './workspace.mjs'

const BRIDGE = fileURLToPath(new URL('./bridge.mjs', import.meta.url))
const folder = async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'orchestra-bridge-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}
const exec = (argv, input, env = {}) => new Promise((resolve, reject) => {
  const child = spawn(argv[0], argv.slice(1), { env: { ...process.env, ...env } })
  let out = '', err = ''
  child.stdout.on('data', chunk => { out += chunk })
  child.stderr.on('data', chunk => { err += chunk })
  child.on('error', reject)
  child.on('close', code => code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err)))
  child.stdin.on('error', () => {})
  child.stdin.end(JSON.stringify(input))
})
const bridge = (command, input, env) => exec([process.execPath, BRIDGE, command], { pid: process.pid, ...input }, env)
/** A second live host: another process id that stays up for the test. */
const otherHost = t => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'])
  t.after(() => child.kill())
  return child.pid
}
const snapshot = agents => ({ main: { model: 'opus' }, limits: [], agents })
const agent = (id, isRunning) => ({ id, label: `l-${id}`, group: 'Build', provider: 'claude', model: 'sonnet', isRunning, doing: 'work' })

test('a file held by another host is refused with its owner, and nothing stays half claimed', async t => {
  const cwd = await folder(t)
  const ws = await workspace(cwd, true)
  const pid = otherHost(t)
  const release = await claimPaths(ws, ['src/api.ts'], runId(), { pid, label: 'codex-api' })
  const files = [join(cwd, 'a.ts'), join(cwd, 'src/api.ts')]
  assert.deepEqual(await bridge('claim', { cwd, files, id: 'a1', label: 'nav' }), { conflict: { path: files[1], label: 'codex-api' } })
  assert.deepEqual((await listClaims(ws)).map(claim => claim.file), ['src/api.ts'])
  assert.deepEqual(await bridge('claims', { cwd }), { claims: [{ path: files[1], label: 'codex-api' }] })
  await release()
  assert.deepEqual(await bridge('claim', { cwd, files, id: 'a1', label: 'nav' }), {})
  assert.deepEqual((await listClaims(ws)).map(claim => [claim.file, claim.pid, claim.id]).sort(), [['a.ts', process.pid, `claude-${process.pid}-a1`], ['src/api.ts', process.pid, `claude-${process.pid}-a1`]])
  await bridge('release', { cwd, id: 'a1' })
  assert.deepEqual(await listClaims(ws), [])
})

test('the same agent id in two sessions is two owners, and an agent that ended gives its file up', async t => {
  const cwd = await folder(t)
  const pid = otherHost(t)
  const files = [join(cwd, 'a.ts')]
  await bridge('claim', { cwd, files, id: 'codex-1', label: 'first', pid })
  assert.equal((await bridge('claim', { cwd, files, id: 'codex-1', label: 'second' })).conflict.label, 'first')
  // Same session: the mod says which agents run.
  assert.equal((await bridge('claim', { cwd, files, id: 'codex-2', label: 'next', pid, running: ['codex-1'] })).conflict.label, 'first')
  assert.deepEqual(await bridge('claim', { cwd, files, id: 'codex-2', label: 'next', pid, running: ['codex-2'] }), {})
})

test('a path outside the folder is not claimed and does not fail', async t => {
  const cwd = await folder(t)
  assert.deepEqual(await bridge('claim', { cwd, files: ['/etc/hosts'], id: 'a1', label: 'nav' }), {})
})

test('sync shares the snapshot, groups and notes, heals a lost release and writes the board', async t => {
  const cwd = await folder(t)
  assert.deepEqual(await bridge('sync', { cwd, snapshot: snapshot([]) }), { claims: [], notes: [] })
  assert.equal(existsSync(join(cwd, '.orchestra')), false, 'an unshared project stays clean')
  const ws = await workspace(cwd, true)
  await ws.save('notes', runId(), { from: 'codex', to: 'team', text: 'old', at: 5 })
  await ws.save('notes', runId(), { from: 'codex', to: 'nav', text: 'api is ready', at: 20 })
  const own = await bridge('note', { cwd, from: 'nav', to: 'codex', text: 'taking the footer' })
  assert.equal((await ws.notesSince(20))[0].id, own.id)
  await bridge('claim', { cwd, files: [join(cwd, 'a.ts')], id: 'gone', label: 'gone' })
  const result = await bridge('sync', { cwd, since: 10, groups: { UI: 'Builds the nav' }, snapshot: snapshot([agent('a1', true), agent('gone', false)]) }, { CLAUDE_CONFIG_DIR: '/homes/two' })
  assert.deepEqual(result.notes.map(note => [note.from, note.to, note.text]), [['codex', 'nav', 'api is ready']])
  assert.deepEqual(await listClaims(ws), [])
  const saved = await ws.readMeta('snapshot')
  assert.deepEqual([saved.pid, saved.home], [process.pid, '/homes/two'])
  const board = await readFile(join(cwd, '.orchestra/BOARD.md'), 'utf8')
  for (const part of ['UI', 'l-a1', 'taking the footer', 'api is ready']) assert.ok(board.includes(part), part)
})

test('without a pid the claim belongs to the process above the shells, never to one that dies at once', async t => {
  const cwd = await folder(t)
  const runner = fileURLToPath(new URL('./run-node.sh', import.meta.url))
  const env = { ORCHESTRA_NODE: process.execPath }
  await exec(['/bin/sh', '-c', '"$0" "$@"; exit $?', '/bin/sh', runner, BRIDGE, 'claim'], { cwd, files: ['a.ts'], id: 'a1', label: 'nav' }, env)
  assert.deepEqual((await listClaims(await workspace(cwd))).map(claim => claim.pid), [process.pid])
  await assert.rejects(bridge('claim', { cwd, files: ['b.ts'], id: 'a1', pid: 99999999 }), /live process/)
})

test('accounts returns the one that applies with its variable, and a bad name or file as a message', async t => {
  const cwd = await folder(t)
  const file = join(cwd, 'config.json')
  const env = { ORCHESTRA_CONFIG: file }
  assert.deepEqual(await bridge('accounts', { cwd }, env), { accounts: {} })
  await writeFile(file, JSON.stringify({ accounts: { codex: [{ name: 'work', home: '/homes/work' }] } }))
  assert.deepEqual((await bridge('accounts', { cwd }, env)).accounts.codex, { account: 'default', key: 'codex', env: {}, others: ['work'] })
  await mkdir(join(cwd, '.orchestra'))
  await writeFile(join(cwd, '.orchestra/settings.json'), JSON.stringify({ accounts: { codex: 'work' } }))
  assert.deepEqual((await bridge('accounts', { cwd }, env)).accounts.codex, { account: 'work', key: 'codex@work', env: { CODEX_HOME: '/homes/work' }, others: ['default'] })
  assert.equal((await bridge('accounts', { cwd, accounts: { codex: 'default' } }, env)).accounts.codex.key, 'codex')
  assert.match((await bridge('accounts', { cwd, accounts: { codex: 'nope' } }, env)).accounts.codex.error, /Available: default, work/)
  await writeFile(file, '{ broken')
  assert.ok((await bridge('accounts', { cwd }, env)).error)
})
