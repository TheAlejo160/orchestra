import { mkdir, lstat, readFile, readdir, rename, rmdir, unlink, writeFile, link, realpath } from 'node:fs/promises'
import { randomUUID, createHash } from 'node:crypto'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'

export const runId = () => `${Date.now()}-${randomUUID().slice(0, 12)}`
const validId = /^\d{13}-[\da-f-]{12}$/
export const oneLine = (value, limit = 140) =>
  String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit)

export async function atomicWrite(path, content) {
  const temp = join(dirname(path), `.${randomUUID()}.tmp`)
  await writeFile(temp, content, { flag: 'wx', mode: 0o600 })
  try { await rename(temp, path) }
  finally { await unlink(temp).catch(() => {}) }
}

// shortcut: a holder frozen for over 10 s loses its lock and its write may overwrite a newer one; hold only for small
// local writes, and record the holder's pid if longer work ever needs a lock.
export async function withLock(path, fn) {
  const lock = `${path}.lock`
  const deadline = Date.now() + 3000
  let held
  while (true) {
    try { await mkdir(lock, { mode: 0o700 }); held = await lstat(lock).catch(() => null); break }
    catch (error) {
      if (error.code !== 'EEXIST') throw error
      const info = await lstat(lock).catch(() => null)
      if (info && Date.now() - info.mtimeMs > 10_000) {
        const reaper = `${lock}.reaper`
        try {
          await mkdir(reaper, { mode: 0o700 })
          try {
            const current = await lstat(lock).catch(() => null)
            if (current && Date.now() - current.mtimeMs > 10_000) await rmdir(lock).catch(error => { if (error.code !== 'ENOENT') throw error })
          } finally { await rmdir(reaper).catch(() => {}) }
        } catch (error) {
          if (error.code !== 'EEXIST') throw error
          const reaperInfo = await lstat(reaper).catch(() => null)
          if (reaperInfo && Date.now() - reaperInfo.mtimeMs > 10_000) await rmdir(reaper).catch(() => {})
        }
      }
      if (Date.now() >= deadline) throw new Error(`Timed out acquiring lock: ${basename(lock)}`)
      await new Promise(resolve => setTimeout(resolve, 10 + Math.random() * 20))
    }
  }
  try { return await fn() } finally {
    // After 10 s another process may have taken the lock over: only remove our own.
    const current = await lstat(lock).catch(() => null)
    if (held && current?.ino === held.ino && current.birthtimeMs === held.birthtimeMs) await rmdir(lock).catch(() => {})
  }
}

export async function updateJson(path, fallback, mutate) {
  return withLock(path, async () => {
    const current = await readJsonSafe(path, fallback)
    const next = await mutate(current)
    if (next !== undefined) await atomicWrite(path, JSON.stringify(next))
    return next === undefined ? current : next
  })
}

async function localDirectory(path, create) {
  try {
    if (create) await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
    if (!(await lstat(path)).isDirectory()) throw new Error(`Expected a local directory: ${basename(path)}`)
    return true
  } catch (error) {
    if (!create && error.code === 'ENOENT') return false
    throw error
  }
}

async function localRead(path, limit = 262_144) {
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.size > limit) throw new Error(`Unexpected shared file: ${basename(path)}`)
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

async function readJsonSafe(path, fallback, limit = 524_288) {
  const raw = await localRead(path, limit).catch(() => undefined)
  if (!raw) return fallback
  try { return JSON.parse(raw) } catch { return fallback }
}

/** Resolves a user/tool-supplied path relative to `ws.root` and rejects escapes outside the work tree. */
export async function canonicalPath(ws, file) {
  const resolved = resolve(ws.root, file)
  const inside = path => path.startsWith(ws.root + sep) && !path.startsWith(ws.dir + sep) && path !== ws.dir
  let existing = resolved
  let realParent = ws.root
  while (inside(existing)) {
    try { realParent = await realpath(existing); break }
    catch (error) { if (error.code !== 'ENOENT') throw error; existing = dirname(existing) }
  }
  if (!inside(resolved) || (realParent !== ws.root && !inside(realParent))) {
    throw new Error(`File outside the work tree: ${file}`)
  }
  return relative(ws.root, join(realParent, relative(existing, resolved)))
}

export async function workspace(cwd, create = false) {
  const root = await realpath(cwd)
  const dir = join(root, '.orchestra')
  const exists = await localDirectory(dir, create)
  if (exists) {
    for (const sub of ['runs', 'claims', 'notes', 'reports', 'chats']) {
      await localDirectory(join(dir, sub), create)
    }
    if (create) {
      await writeFile(join(dir, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 }).catch(error => {
        if (error.code !== 'EEXIST') throw error
      })
    }
  }
  const path = (kind, id) => {
    if (!validId.test(id ?? '')) throw new Error('Invalid Orchestra run ID')
    return join(dir, kind, `${id}.${kind === 'reports' ? 'md' : 'json'}`)
  }
  const items = async (kind, limit) => {
    const names = await readdir(join(dir, kind)).catch(error => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    return (await Promise.all(names
      .filter(name => validId.test(name.slice(0, -5)))
      .sort()
      .slice(-limit)
      .map(async name => {
        const value = await localRead(join(dir, kind, name), 524_288).catch(() => undefined)
        try { return JSON.parse(value) } catch { return undefined }
      }))).filter(Boolean)
  }
  const metaPath = name => join(dir, `${name}.json`)
  const ensureDir = async () => { if (!(await localDirectory(dir, false))) await workspace(root, true) }
  return {
    root, dir, path, items,
    save: (kind, id, value) => atomicWrite(path(kind, id), JSON.stringify(value)),
    load: async (kind, id) => JSON.parse((await localRead(path(kind, id), 524_288)) ?? 'null'),
    marker: (kind, id) => {
      if (!validId.test(id ?? '') || !['activity', 'stop'].includes(kind)) throw new Error('Invalid run marker')
      return join(dir, 'runs', `.${id}.${kind}`)
    },
    board: () => localRead(join(dir, 'BOARD.md')),
    output: p => localRead(p, 524_288),
    activity: id => localRead(join(dir, 'runs', `.${id}.activity`), 1024),
    report: id => localRead(path('reports', id), 1_048_576),
    readMeta: (name, fallback) => readJsonSafe(metaPath(name), fallback),
    writeMeta: async (name, value) => {
      await ensureDir()
      await atomicWrite(metaPath(name), JSON.stringify(value))
    },
    updateMeta: async (name, fallback, mutate) => { await ensureDir(); return updateJson(metaPath(name), fallback, mutate) },
    notesSince: async (at, limit = 40) => {
      const names = await readdir(join(dir, 'notes')).catch(() => [])
      const notes = await Promise.all(names.filter(name => name.endsWith('.json')).map(async name => {
        const note = await readJsonSafe(join(dir, 'notes', name), null)
        return note ? { ...note, id: name.slice(0, -5) } : null
      }))
      return notes.filter(note => note && note.at > at).sort((a, b) => a.at - b.at).slice(-limit)
    },
    chats: (limit = 40) => items('chats', limit),
    loadChat: id => readJsonSafe(path('chats', id), null),
    saveChat: async (id, chat) => {
      await ensureDir()
      await atomicWrite(path('chats', id), JSON.stringify(chat))
    },

  }
}

export function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}

export function runStatus(run) {
  // A queued run whose host died never starts: it is as interrupted as a running one.
  return ['running', 'queued'].includes(run.status) && !alive(run.pid) ? 'interrupted' : run.status
}

// Default macOS and Windows file systems ignore case: Docs/a.md and docs/a.md are one file.
const FOLD_CASE = process.platform === 'darwin' || process.platform === 'win32'
const claimFile = (ws, canonical) =>
  join(ws.dir, 'claims', createHash('sha256').update(FOLD_CASE ? canonical.toLowerCase() : canonical).digest('hex'))
const claimedBy = (file, owner) => new Error(`${file} is claimed by ${owner?.label ?? owner?.id ?? 'another run'}`)

async function takeClaim(ws, canonical, id, meta) {
  const claim = claimFile(ws, canonical)
  return withLock(claim, async () => {
    const owner = await readJsonSafe(claim, null)
    if (owner && (!owner.pid || alive(owner.pid))) {
      if (owner.id === id) return true
      throw claimedBy(canonical, owner)
    }
    const ticket = join(ws.dir, 'claims', `.${randomUUID()}.tmp`)
    const value = { id, pid: meta.pid ?? process.pid, label: meta.label, file: canonical, conversationId: meta.conversationId }
    await writeFile(ticket, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
    try { await rename(ticket, claim) } finally { await unlink(ticket).catch(() => {}) }
    return true
  })
}

/** One claim that cannot be released never keeps the others. */
export async function releaseRun(ws, id) {
  const dir = join(ws.dir, 'claims')
  let failure
  const names = await readdir(dir).catch(() => [])
  for (const name of names.filter(name => /^[a-f\d]{64}$/.test(name))) {
    const path = join(dir, name)
    const mine = async () => (await readJsonSafe(path, null))?.id === id
    if (!await mine()) continue
    await withLock(path, async () => { if (await mine()) await unlink(path) })
      .catch(error => { if (error.code !== 'ENOENT') failure ??= error })
  }
  await unlink(join(dir, `.${id}`)).catch(error => { if (error.code !== 'ENOENT') failure ??= error })
  if (failure) throw failure
}

export async function claimPaths(ws, files, id, meta = {}) {
  const ticket = join(ws.dir, 'claims', `.${id}`)
  await writeFile(ticket, JSON.stringify({ id, pid: meta.pid ?? process.pid, label: meta.label }), { flag: 'wx', mode: 0o600 })
  try {
    for (const file of [...new Set(files)]) await takeClaim(ws, await canonicalPath(ws, file), id, meta)
    return () => releaseRun(ws, id)
  } catch (error) {
    await releaseRun(ws, id)
    throw error
  }
}

/** Checks whether another live Orchestra run or session currently owns `file`. */
export async function checkClaim(ws, file, myRunId, myConversationId) {
  let canonical
  try { canonical = await canonicalPath(ws, file) } catch { return undefined }
  const owner = await readJsonSafe(claimFile(ws, canonical), null)
  if (!owner) return undefined
  // A dead owner's claim is left for takeOver to replace: unlinking it here could remove a claim just taken.
  if (owner.pid && !alive(owner.pid)) return undefined
  if (myRunId && owner.id === myRunId) return undefined
  if (myConversationId && owner.conversationId === myConversationId) return undefined
  return { canonical, ...owner }
}

/** Claims a single file dynamically (used for live external stream edits); never throws on contention. */
export async function claimSingle(ws, file, id, meta = {}) {
  try { return await takeClaim(ws, await canonicalPath(ws, file), id, meta) } catch { return false }
}

export async function listClaims(ws) {
  const dir = join(ws.dir, 'claims')
  const names = await readdir(dir).catch(() => [])
  const out = []
  for (const name of names) {
    if (!/^[a-f\d]{64}$/.test(name)) continue
    const owner = await readJsonSafe(join(dir, name), null)
    if (owner && (!owner.pid || alive(owner.pid))) out.push({ hash: name, ...owner })
  }
  return out
}

export async function releaseSessionClaims(ws, conversationId) {
  if (!conversationId) return
  const claims = await listClaims(ws)
  for (const owner of claims.filter(owner => owner.conversationId === conversationId)) await releaseRun(ws, owner.id)
}

export async function recover(ws, id) {
  if (!validId.test(id ?? '')) throw new Error('Invalid Orchestra run ID')
  const dir = join(ws.dir, 'claims')
  const ticket = join(dir, `.${id}`)
  const owner = JSON.parse((await localRead(ticket)) ?? 'null')
  if (!owner || alive(owner.pid)) throw new Error('Only an interrupted run can be recovered')
  const recovery = join(dir, `.${id}.recover`)
  await writeFile(recovery, '', { flag: 'wx', mode: 0o600 })
  try {
    await releaseRun(ws, id)
  } finally {
    await unlink(recovery).catch(() => {})
  }
}

export async function writeBoard(ws, overlayRun) {
  const path = join(ws.dir, 'BOARD.md')
  return withLock(path, async () => {
    const current = await ws.board()
    if (current && !current.startsWith('# Orchestra board')) return
    const [runs, notes, groups, claims, snapshot] = await Promise.all([
      ws.items('runs', 100), ws.notesSince(0, 30), ws.readMeta('groups', {}), listClaims(ws), ws.readMeta('snapshot', null),
    ])
    if (overlayRun) {
      const index = runs.findIndex(run => run.id === overlayRun.id)
      if (index < 0) runs.push(overlayRun); else runs[index] = overlayRun
    }
    const live = snapshot && Date.now() - snapshot.updatedAt < 600_000 && alive(snapshot.pid)
    const agents = live && Array.isArray(snapshot.agents) ? snapshot.agents : []
    const groupLines = Object.entries(groups).map(([name, goal]) => `- **${oneLine(name, 40)}**: ${oneLine(goal, 140)}`)
    const body = [...runs.map(run => `- ${runStatus(run)} · ${oneLine(run.label)} · ${oneLine(run.provider)}:${oneLine(run.model)} · ${oneLine(run.id)}${run.doing ? ` — ${oneLine(run.doing, 80)}` : ''}${run.report ? ` · ${oneLine(run.report)}` : ''}`),
      ...agents.map(agent => `- ${agent.isRunning ? 'running' : 'idle'} · ${oneLine(agent.label)} · ${oneLine(agent.provider)}:${oneLine(agent.model)} · ${oneLine(agent.id)}${agent.doing ? ` — ${oneLine(agent.doing, 80)}` : ''}${agent.report ? ` · ${oneLine(agent.report)}` : ''}`)]
    const messages = notes.map(note => `- ${oneLine(note.from)} → ${oneLine(note.to)}: ${oneLine(note.text, 500)}`)
    await atomicWrite(path, ['# Orchestra board', '', 'Portable Orchestra', '', ...(groupLines.length ? ['## Groups', ...groupLines, ''] : []), '## Agents', ...body, '', '## Claimed files', ...claims.map(claim => `- ${oneLine(claim.file)} · ${oneLine(claim.label ?? claim.id)}`), '', '## Notes', ...messages, ''].join('\n'))
  })
}
