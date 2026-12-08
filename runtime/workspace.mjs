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
    for (const sub of ['runs', 'claims', 'notes', 'reports', 'chats', 'inbox']) {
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
    chats: (limit = 40) => items('chats', limit),
    loadChat: id => readJsonSafe(path('chats', id), null),
    saveChat: async (id, chat) => {
      await ensureDir()
      await atomicWrite(path('chats', id), JSON.stringify(chat))
    },
    pushInbox: async msg => {
      await ensureDir()
      const id = runId()
      await atomicWrite(path('inbox', id), JSON.stringify({ ...msg, id, at: Date.now() }))
      return id
    },
    drainInbox: async () => {
      const boxDir = join(dir, 'inbox')
      const names = await readdir(boxDir).catch(() => [])
      const out = []
      for (const name of names.filter(n => n.endsWith('.json')).sort()) {
        const p = join(boxDir, name)
        const item = await readJsonSafe(p, null)
        await unlink(p).catch(() => {})
        if (item) out.push(item)
      }
      return out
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

/** Replaces a dead run's claim. A lock directory serializes takers, so two of them never both unlink and relink a live claim. */
async function takeOver(claim, ticket, file) {
  const lock = `${claim}.lock`
  try { await mkdir(lock, { mode: 0o700 }) } catch (error) {
    if (error.code !== 'EEXIST') throw error
    // A lock left by a crashed taker lapses after 10 s; a live one means someone else is taking it now.
    const age = Date.now() - (await lstat(lock).catch(() => ({ mtimeMs: Date.now() }))).mtimeMs
    if (age < 10_000) throw claimedBy(file)
    await rmdir(lock).catch(() => {})
    await mkdir(lock, { mode: 0o700 }).catch(() => { throw claimedBy(file) })
  }
  try {
    const owner = JSON.parse((await localRead(claim)) ?? 'null')
    if (owner && alive(owner.pid)) throw claimedBy(file, owner)
    await unlink(claim).catch(error => { if (error.code !== 'ENOENT') throw error })
    try { await link(ticket, claim) } catch (error) {
      if (error.code !== 'EEXIST') throw error
      throw claimedBy(file, JSON.parse((await localRead(claim)) ?? 'null'))
    }
  } finally {
    await rmdir(lock).catch(() => {})
  }
}

export async function claimPaths(ws, files, id, meta = {}) {
  const held = []
  const ticket = join(ws.dir, 'claims', `.${id}`)
  await writeFile(ticket, JSON.stringify({ id, pid: meta.pid ?? process.pid, label: meta.label, conversationId: meta.conversationId }), { flag: 'wx', mode: 0o600 })
  const release = async () => Promise.all([...held, ticket].map(path => unlink(path).catch(() => {})))
  try {
    for (const file of [...new Set(files)]) {
      const canonical = await canonicalPath(ws, file)
      const claim = claimFile(ws, canonical)
      if (held.includes(claim)) continue
      try { await link(ticket, claim) } catch (error) {
        if (error.code !== 'EEXIST') throw error
        await takeOver(claim, ticket, file)
      }
      held.push(claim)
    }
    return release
  } catch (error) {
    await release()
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
  try {
    const canonical = await canonicalPath(ws, file)
    const claim = claimFile(ws, canonical)
    const existing = await readJsonSafe(claim, null)
    if (existing && (!existing.pid || alive(existing.pid))) return existing.id === id
    const ticket = join(ws.dir, 'claims', `.${id}`)
    await writeFile(ticket, JSON.stringify({ id, pid: meta.pid ?? process.pid, label: meta.label, conversationId: meta.conversationId, file: canonical }), { flag: 'wx', mode: 0o600 })
      .catch(error => { if (error.code !== 'EEXIST') throw error })
    try { await link(ticket, claim) } catch (error) {
      if (error.code !== 'EEXIST') throw error
      await takeOver(claim, ticket, file)
    }
    return true
  } catch {
    return false
  }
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
  const dir = join(ws.dir, 'claims')
  const names = await readdir(dir).catch(() => [])
  for (const name of names) {
    const path = join(dir, name)
    const owner = await readJsonSafe(path, null)
    if (owner?.conversationId === conversationId) await unlink(path).catch(() => {})
  }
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
    for (const name of await readdir(dir)) {
      if (!/^[a-f\d]{64}$/.test(name)) continue
      const path = join(dir, name)
      const claim = JSON.parse((await localRead(path)) ?? 'null')
      if (claim?.id === id) await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error })
    }
    await unlink(ticket)
  } finally {
    await unlink(recovery).catch(() => {})
  }
}

export async function writeBoard(ws) {
  const current = await ws.board()
  if (current && !current.startsWith('# Orchestra board\n\nPortable Orchestra')) return
  const [runs, notes, groups] = await Promise.all([ws.items('runs', 100), ws.items('notes', 30), ws.readMeta('groups', {})])
  const groupLines = Object.entries(groups).map(([name, goal]) => `- **${oneLine(name, 40)}**: ${oneLine(goal, 140)}`)
  const body = runs.map(run => `- ${runStatus(run)} · ${oneLine(run.label)} · ${run.provider}:${run.model} · ${run.id}${run.doing ? ` — ${oneLine(run.doing, 80)}` : ''}${run.report ? ` · ${run.report}` : ''}`)
  const claims = runs.filter(run => ['running', 'queued'].includes(runStatus(run))).flatMap(run => run.files.map(file => `- ${oneLine(file)} · ${oneLine(run.label)}`))
  const messages = notes.map(note => `- ${oneLine(note.from)} → ${oneLine(note.to)}: ${oneLine(note.text, 500)}`)
  const sections = [
    '# Orchestra board',
    '',
    'Portable Orchestra',
    '',
    ...(groupLines.length ? ['## Groups', ...groupLines, ''] : []),
    '## Agents',
    body.join('\n'),
    '',
    '## Claimed files',
    claims.join('\n'),
    '',
    '## Notes',
    messages.join('\n'),
    '',
  ]
  await atomicWrite(join(ws.dir, 'BOARD.md'), sections.join('\n'))
}
