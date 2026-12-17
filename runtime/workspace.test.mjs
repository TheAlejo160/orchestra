import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, mkdir, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { claimPaths, claimSingle, listClaims, runId, updateJson, workspace, withLock } from './workspace.mjs'

const moduleUrl = pathToFileURL(join(process.cwd(), 'runtime/workspace.mjs')).href
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'orchestra-ws-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return workspace(root, true)
}
function child(code, ...args) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', code, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    p.stdout.on('data', chunk => { out += chunk })
    p.stderr.on('data', chunk => { err += chunk })
    p.on('error', reject)
    p.on('close', status => status === 0 ? resolve(out.trim()) : reject(new Error(err)))
  })
}

test('updateMeta serializes 200 updates across eight processes', async t => {
  const ws = await fixture(t)
  const code = `import {workspace} from ${JSON.stringify(moduleUrl)}; const ws = await workspace(process.argv[1], true); for (let i=0;i<25;i++) await ws.updateMeta('counter', 0, n => n+1)`
  await Promise.all(Array.from({ length: 8 }, () => child(code, ws.root)))
  assert.equal(await ws.readMeta('counter', 0), 200)
})

test('eight processes race to take one dead claim', async t => {
  const ws = await fixture(t)
  await claimPaths(ws, ['file.txt'], runId(), { pid: 99999999 })
  const code = `import {workspace,claimSingle,runId} from ${JSON.stringify(moduleUrl)}; const ws=await workspace(process.argv[1],true); console.log(await claimSingle(ws,'file.txt',runId(),{pid:Number(process.argv[2])}))`
  const results = await Promise.all(Array.from({ length: 8 }, () => child(code, ws.root, String(process.pid))))
  assert.equal(results.filter(result => result === 'true').length, 1)
})

test('stale metadata lock is recovered and undefined leaves data unchanged', async t => {
  const ws = await fixture(t)
  const path = join(ws.dir, 'counter.json')
  await mkdir(`${path}.lock`)
  const old = new Date(Date.now() - 11_000)
  await utimes(`${path}.lock`, old, old)
  assert.equal(await updateJson(path, 0, n => n + 1), 1)
  assert.equal(await updateJson(path, 0, () => undefined), 1)
})

test('claimPaths stores file and release includes later dynamic claims', async t => {
  const ws = await fixture(t)
  const id = runId()
  const release = await claimPaths(ws, ['first.txt'], id)
  assert.equal(await claimSingle(ws, 'second.txt', id), true)
  assert.deepEqual((await listClaims(ws)).map(c => c.file).sort(), ['first.txt', 'second.txt'])
  await release()
  assert.deepEqual(await listClaims(ws), [])
})

test('board preserves custom content and renders live snapshot and notes', async t => {
  const { writeFile, readFile } = await import('node:fs/promises')
  const { writeBoard } = await import('./workspace.mjs')
  const ws = await fixture(t)
  const board = join(ws.dir, 'BOARD.md')
  await writeFile(board, 'Custom board')
  await writeBoard(ws)
  assert.equal(await readFile(board, 'utf8'), 'Custom board')
  await writeFile(board, '# Orchestra board\nExisting format')
  const id = runId()
  await ws.save('notes', id, { from: 'a', to: 'b', text: 'hello', at: Date.now() })
  assert.equal((await ws.notesSince(0))[0].id, id)
  await ws.writeMeta('snapshot', { updatedAt: Date.now(), pid: process.pid, agents: [{ id: 'agent', label: 'Tester', isRunning: true }] })
  await writeBoard(ws)
  assert.match(await readFile(board, 'utf8'), /Tester/)
  assert.match(await readFile(board, 'utf8'), /hello/)
})

test('session hooks advertise recent other-host handoff and block edits to live claims', async t => {
  const { spawnSync } = await import('node:child_process')
  const ws = await fixture(t)
  await ws.writeMeta('handoff', { claude: { at: Date.now(), goal: 'SECRET CHECKPOINT' } })
  const run = (script, action, input) => {
    const result = spawnSync(process.execPath, [join(process.cwd(), 'runtime', script), action], { input: JSON.stringify(input), encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  const agy = run('agy-session.mjs', 'start', { cwd: ws.root })
  const agyPrompt = agy.injectSteps[0].systemMessage.systemMessage
  assert.match(agyPrompt, /handoff tool with action read/)
  assert.doesNotMatch(agyPrompt, /SECRET CHECKPOINT/)
  const codex = run('codex-session.mjs', 'start', { cwd: ws.root, hook_event_name: 'SessionStart' })
  assert.match(codex.hookSpecificOutput.additionalContext, /handoff tool with action read/)
  assert.doesNotMatch(codex.hookSpecificOutput.additionalContext, /SECRET CHECKPOINT/)
  const release = await claimPaths(ws, ['owned.txt'], runId(), { label: 'Other agent' })
  const result = run('agy-session.mjs', 'pre-tool', { cwd: ws.root, conversationId: 'other', toolCall: { name: 'Edit', args: { file_path: 'owned.txt' } } })
  assert.equal(result.decision, 'deny')
  assert.match(result.reason, /owned\.txt.*Other agent/)
  assert.equal((await ws.readMeta('events', []))[0].kind, 'blocked')
  await release()
})

test('a holder that lost its lock does not remove the next holder\'s', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'orchestra-lock-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'x.json')
  await withLock(path, async () => {
    await rm(`${path}.lock`, { recursive: true })
    await mkdir(join(dir, 'filler')) // Keeps the file system from handing out the same inode again.
    await mkdir(`${path}.lock`)
  })
  await assert.doesNotReject(rm(`${path}.lock`, { recursive: true }), 'the new lock is still there')
})
