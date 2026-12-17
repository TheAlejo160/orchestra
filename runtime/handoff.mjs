import { spawn } from 'node:child_process'
import { open, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { capture, executable } from './discovery.mjs'
import { oneLine } from './text.ts'

const READER_TIMEOUT_MS = 8_000
const MAX_TAIL_BYTES = 2 * 1024 * 1024
const MAX_HEAD_BYTES = 256 * 1024
const MAX_CHECKPOINT_BYTES = 3_072
const EDIT_TOOL_RE = /^(?:write_to_file|replace_file_content|multi_replace_file_content|write_file|edit_file|Write|Edit|MultiEdit|NotebookEdit|create_file|patch_file)$/i
const CMD_TOOL_RE = /^(?:run_command|Bash|shell|execute|exec_command|terminal)$/i

// --- Secret redaction ---------------------------------------------------------

const REDACT_VALUE_SKIP = /^(?:\[REDACTED[^\]]*\]|true|false|null|undefined)$/i

export function redact(text) {
  if (text === null || text === undefined) return ''
  let out = String(text)
  if (!out) return ''

  // PEM private key blocks (complete or truncated)
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/g, '[REDACTED_PRIVATE_KEY]')

  // Authorization headers & Bearer tokens
  out = out.replace(/\b(Authorization\s*:\s*(?:Bearer|Basic|Token)\s+)[^\s'",;]+/gi, '$1[REDACTED]')
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{8,}=*/gi, '$1[REDACTED]')

  // URL basic auth credentials (http(s)://user:pass@host)
  out = out.replace(/(\bhttps?:\/\/[^:\s/@]+:)([^@\s/]+)@/gi, '$1[REDACTED]@')

  // Known provider API keys, personal access tokens, JWTs
  out = out.replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_KEY]')
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[REDACTED_TOKEN]')
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED_TOKEN]')
  out = out.replace(/\bAIza[0-9A-Za-z_-]{30,}\b/g, '[REDACTED_KEY]')
  out = out.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED_KEY]')
  out = out.replace(/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, '[REDACTED_TOKEN]')
  out = out.replace(/\b(?:npm|pypi)-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_TOKEN]')
  out = out.replace(/\bnpm_[A-Za-z0-9]{20,}\b/g, '[REDACTED_TOKEN]')
  out = out.replace(/\bglpat-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_TOKEN]')
  out = out.replace(/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_JWT]')

  // Explicit secret / password / api_key assignments. No pattern for what precedes the word:
  // on long unbroken text (base64) that made this quadratic.
  out = out.replace(
    /((?:(?:password|passwd|secret|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|session[_-]?token|private[_-]?key|client[_-]?secret|bearer[_-]?token))["']?\s*[:=]\s*)(?:"((?:\\.|[^"\\\n])*)"|'((?:\\.|[^'\\\n])*)'|([^\s,;}\])]+))/gi,
    (match, prefix, dq, sq, bare) => {
      const value = dq ?? sq ?? bare ?? ''
      if (!value || REDACT_VALUE_SKIP.test(value)) return match
      if (dq !== undefined) return `${prefix}"[REDACTED]"`
      if (sq !== undefined) return `${prefix}'[REDACTED]'`
      return `${prefix}[REDACTED]`
    },
  )

  // Generic singular `token` assignments (avoid redacting numeric token counts)
  out = out.replace(
    /((?<![a-z0-9])token["']?\s*[:=]\s*)(?:"((?:\\.|[^"\\\n])*)"|'((?:\\.|[^'\\\n])*)'|([^\s,;}\])]+))/gi,
    (match, prefix, dq, sq, bare) => {
      const value = dq ?? sq ?? bare ?? ''
      if (value.length < 8 || /^\d+$/.test(value) || REDACT_VALUE_SKIP.test(value)) return match
      if (dq !== undefined) return `${prefix}"[REDACTED]"`
      if (sq !== undefined) return `${prefix}'[REDACTED]'`
      return `${prefix}[REDACTED]`
    },
  )

  // CLI flag secrets (--password ..., --token ..., --api-key ...)
  out = out.replace(
    /(--(?:password|passwd|api-key|apikey|secret|token|auth-token|access-token)\s+)(?:"(?:\\.|[^"\\\n])+"|'(?:\\.|[^'\\\n])+'|[^\s-][^\s]*)/gi,
    '$1[REDACTED]',
  )

  return out
}

// --- Pure helpers -------------------------------------------------------------

function stripAgyWrappers(text) {
  return String(text ?? '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .replace(/<\/?USER_REQUEST>/gi, '')
    .trim()
}

export function isOrchestraDelegate(text) {
  if (typeof text !== 'string') return false
  const trimmed = stripAgyWrappers(text).trimStart()
  if (!trimmed.startsWith('You are "')) return false
  return /orchestra delegate/i.test(trimmed) || /\bexternal\b[^\n]{0,80}\bagent in group\b/i.test(trimmed)
}

function toMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    if (value > 1e14) return Math.round(value / 1000)
    return value > 1e11 ? Math.round(value) : Math.round(value * 1000)
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return 0
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) return toMs(Number(trimmed))
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
  }
  return 0
}

function capText(text, max) {
  if (max <= 0) return ''
  const value = String(text ?? '').trim()
  if (value.length <= max) return value
  return max === 1 ? '…' : `${value.slice(0, max - 1).trimEnd()}…`
}

function cleanText(text, max = 400) {
  return oneLine(redact(text), max)
}

function cleanList(value, maxItems, maxItemLen) {
  if (value === undefined || value === null) return []
  const raw = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split('\n')
      : []
  const out = []
  const seen = new Set()
  for (const item of raw) {
    const cleaned = cleanText(String(item ?? '').replace(/^\s*[-*•]\s+/, ''), maxItemLen)
    if (!cleaned || seen.has(cleaned)) continue
    seen.add(cleaned)
    out.push(cleaned)
    if (out.length >= maxItems) break
  }
  return out
}

function uniqueTail(list, max) {
  const seen = new Set()
  const out = []
  for (let i = list.length - 1; i >= 0; i--) {
    const item = list[i]
    if (!item || seen.has(item)) continue
    seen.add(item)
    out.push(item)
    if (out.length >= max) break
  }
  return out.reverse()
}

function stripSystemReminders(text) {
  return String(text ?? '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '').trim()
}

async function resolveCanonicalDir(dir) {
  if (typeof dir !== 'string' || !dir.trim()) return ''
  let path = dir.trim()
  if (path.startsWith('file://')) {
    try { path = fileURLToPath(path) } catch { return '' }
  }
  path = resolve(path)
  return await realpath(path).catch(() => path)
}

function normalizeFilePath(filePath, canonicalRoot) {
  if (typeof filePath !== 'string') return ''
  const trimmed = filePath.trim()
  if (!trimmed) return ''
  if (canonicalRoot && trimmed.startsWith(canonicalRoot + sep)) {
    return oneLine(redact(relative(canonicalRoot, trimmed)), 200)
  }
  return oneLine(redact(trimmed), 200)
}

function extractTextParts(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (typeof part === 'string') parts.push(part)
    else if (part && typeof part.text === 'string' && part.type !== 'tool_use' && part.type !== 'tool_result') {
      parts.push(part.text)
    }
  }
  return parts.join('\n')
}

async function readSlice(fh, position, length) {
  const buf = Buffer.allocUnsafe(length)
  let offset = 0
  while (offset < length) {
    const { bytesRead } = await fh.read(buf, offset, length - offset, position + offset)
    if (bytesRead <= 0) break
    offset += bytesRead
  }
  return buf.subarray(0, offset).toString('utf8')
}

async function readBoundedHeadAndTail(filePath, maxTailBytes = MAX_TAIL_BYTES, maxHeadBytes = MAX_HEAD_BYTES) {
  const fh = await open(filePath, 'r')
  try {
    const { size } = await fh.stat()
    if (size <= 0) return { head: '', tail: '', truncated: false }
    if (size <= maxTailBytes) {
      const full = await readSlice(fh, 0, size)
      return { head: full, tail: full, truncated: false }
    }
    const headLen = Math.min(size, maxHeadBytes)
    let head = await readSlice(fh, 0, headLen)
    const lastNl = head.lastIndexOf('\n')
    if (lastNl > 0) head = head.slice(0, lastNl)

    let tail = await readSlice(fh, size - maxTailBytes, maxTailBytes)
    const firstNl = tail.indexOf('\n')
    tail = firstNl >= 0 ? tail.slice(firstNl + 1) : ''
    return { head, tail, truncated: true }
  } finally {
    await fh.close().catch(() => {})
  }
}

function readerOptions(options) {
  return typeof options === 'string' ? { home: options } : (options ?? {})
}

// --- Session readers ----------------------------------------------------------

function extractCodexThread(thread, canonicalRoot) {
  const messages = []
  const files = []
  const commands = []
  const turns = Array.isArray(thread?.turns) ? thread.turns : []
  for (const turn of turns) {
    const items = Array.isArray(turn?.items) ? turn.items : []
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      if (item.type === 'userMessage') {
        const text = redact(extractTextParts(item.content ?? item.text)).trim()
        if (text) messages.push({ role: 'user', text })
      } else if (item.type === 'agentMessage') {
        const text = redact(typeof item.text === 'string' ? item.text : extractTextParts(item.content)).trim()
        if (text) messages.push({ role: 'assistant', text })
      } else if (item.type === 'fileChange') {
        const changes = Array.isArray(item.changes) ? item.changes : []
        for (const change of changes) {
          const file = normalizeFilePath(change?.path, canonicalRoot)
          if (file) files.push(file)
        }
      } else if (item.type === 'commandExecution') {
        const rawCmd = typeof item.command === 'string'
          ? item.command
          : Array.isArray(item.command) ? item.command.join(' ') : ''
        const cmd = cleanText(rawCmd, 180)
        if (!cmd) continue
        const exitCode = item.exitCode ?? item.exit_code
        if (typeof exitCode === 'number') {
          if (exitCode !== 0) commands.push(`${cmd} (exit ${exitCode})`)
        } else {
          commands.push(cmd)
        }
      }
    }
  }
  return {
    messages,
    files: uniqueTail(files, 30),
    commands: uniqueTail(commands, 15),
  }
}

export async function readCodexSession(root, rawOptions = {}) {
  try {
    const options = readerOptions(rawOptions)
    const canonicalRoot = await resolveCanonicalDir(root)
    if (!canonicalRoot) return undefined
    const bin = options.command?.[0] ?? options.executable ?? await executable('codex')
    if (!bin) return undefined
    const args = options.command ? [...options.command.slice(1), 'app-server'] : ['app-server']
    const timeoutMs = Number.isFinite(options.timeout) && options.timeout > 0 ? options.timeout : READER_TIMEOUT_MS
    const env = options.home ? { ...process.env, CODEX_HOME: options.home } : process.env

    return await new Promise(resolvePromise => {
      let child
      try {
        child = spawn(bin, args, { cwd: homedir(), env, stdio: 'pipe' })
      } catch {
        return resolvePromise(undefined)
      }
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
      let done = false
      let candidates = []
      let candidateIndex = 0
      let nextId = 3
      let activeReadId = null
      let activeCandidate = null

      function finish(result) {
        if (done) return
        done = true
        clearTimeout(timer)
        lines.close()
        try { child.stdin.end() } catch {}
        try { child.kill('SIGTERM') } catch {}
        setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 400).unref?.()
        resolvePromise(result)
      }

      const timer = setTimeout(() => finish(undefined), timeoutMs)
      const send = message => {
        if (done) return
        try { child.stdin.write(JSON.stringify(message) + '\n') } catch { finish(undefined) }
      }

      function requestNextThread() {
        if (done) return
        if (candidateIndex >= candidates.length) return finish(undefined)
        activeCandidate = candidates[candidateIndex++]
        activeReadId = nextId++
        send({ id: activeReadId, method: 'thread/read', params: { threadId: activeCandidate.id, includeTurns: true } })
      }

      child.stderr.resume()
      child.stdin.on('error', () => finish(undefined))
      child.on('error', () => finish(undefined))
      child.on('close', () => finish(undefined))

      lines.on('line', line => {
        if (done) return
        if (line.length > 8_000_000) return finish(undefined)
        let reply
        try { reply = JSON.parse(line) } catch { return }
        if (!reply || typeof reply !== 'object') return

        if (reply.id === 1) {
          if (!reply.result) return finish(undefined)
          send({ method: 'initialized' })
          send({ id: 2, method: 'thread/list', params: { limit: 10, cwd: canonicalRoot } })
          return
        }

        if (reply.id === 2) {
          const rows = Array.isArray(reply.result?.data) ? reply.result.data : []
          void (async () => {
            const matched = []
            for (const row of rows) {
              if (!row?.id || !row?.cwd) continue
              if (await resolveCanonicalDir(row.cwd) === canonicalRoot) matched.push(row)
            }
            if (done) return
            candidates = matched.sort((a, b) => toMs(b.updatedAt) - toMs(a.updatedAt))
            requestNextThread()
          })().catch(() => finish(undefined))
          return
        }

        if (activeReadId !== null && reply.id === activeReadId) {
          const candidate = activeCandidate
          activeReadId = null
          activeCandidate = null
          const thread = reply.result?.thread
          if (!thread) return requestNextThread()
          const extracted = extractCodexThread(thread, canonicalRoot)
          const firstUser = extracted.messages.find(m => m.role === 'user')
          if (isOrchestraDelegate(firstUser?.text)) return requestNextThread()
          if (!extracted.messages.length && !extracted.files.length && !extracted.commands.length) {
            return requestNextThread()
          }
          const title = cleanText(candidate.name || candidate.preview || '', 120)
          const at = toMs(candidate.updatedAt) || toMs(thread.updatedAt) || Date.now()
          return finish({
            sessionId: String(candidate.id),
            at,
            ...(title ? { title } : {}),
            messages: extracted.messages,
            files: extracted.files,
            commands: extracted.commands,
          })
        }
      })

      send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'orchestra', version: '1' } } })
    })
  } catch {
    return undefined
  }
}

function parseAgyLines(raw, canonicalRoot, { firstOnly = false } = {}) {
  const messages = []
  const files = []
  const commands = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let entry
    try { entry = JSON.parse(line) } catch { continue }
    if (!entry || typeof entry !== 'object' || entry.type === 'GENERIC') continue

    if (entry.type === 'USER_INPUT') {
      const text = redact(stripAgyWrappers(stripSystemReminders(extractTextParts(entry.content ?? entry.text)))).trim()
      if (text) {
        messages.push({ role: 'user', text })
        if (firstOnly) return { firstUser: messages[0] }
      }
      continue
    }

    if (firstOnly || entry.type !== 'PLANNER_RESPONSE') continue

    const text = redact(stripSystemReminders(extractTextParts(entry.content ?? entry.text))).trim()
    if (text) messages.push({ role: 'assistant', text })

    const calls = Array.isArray(entry.tool_calls) ? entry.tool_calls : []
    for (const call of calls) {
      if (!call || typeof call !== 'object') continue
      const name = String(call.name ?? '')
      let args = call.args
      if (typeof args === 'string') {
        try { args = JSON.parse(args) } catch { args = {} }
      }
      if (!args || typeof args !== 'object') continue

      if (EDIT_TOOL_RE.test(name) || (!name && typeof args.TargetFile === 'string')) {
        const target = args.TargetFile ?? args.AbsolutePath ?? args.Path ?? args.path ?? args.file_path ?? args.FilePath
        const file = normalizeFilePath(target, canonicalRoot)
        if (file) files.push(file)
      }

      const rawCmd = args.CommandLine ?? (CMD_TOOL_RE.test(name) ? (args.command ?? args.Command) : undefined)
      if (typeof rawCmd === 'string' && rawCmd.trim()) {
        commands.push(cleanText(rawCmd, 180))
      }
    }
  }
  return {
    firstUser: messages.find(m => m.role === 'user'),
    messages,
    files: uniqueTail(files, 30),
    commands: uniqueTail(commands, 15),
  }
}

export async function readAgySession(root, rawOptions = {}) {
  try {
    const options = readerOptions(rawOptions)
    const canonicalRoot = await resolveCanonicalDir(root)
    if (!canonicalRoot) return undefined
    const timeoutMs = Number.isFinite(options.timeout) && options.timeout > 0 ? options.timeout : READER_TIMEOUT_MS
    const deadline = Date.now() + timeoutMs

    const sqlite = options.sqlite !== undefined
      ? options.sqlite
      : await import('node:sqlite').catch(() => null)
    const DatabaseSync = sqlite?.DatabaseSync
    if (!DatabaseSync) return undefined

    const baseHome = options.home ?? join(homedir(), '.gemini')
    const baseDirs = [
      join(baseHome, 'antigravity-cli'),
      join(baseHome, 'antigravity'),
      ...(options.home ? [baseHome] : []),
    ]

    const candidates = []
    for (const baseDir of [...new Set(baseDirs)]) {
      if (Date.now() > deadline) break
      const dbPath = join(baseDir, 'conversation_summaries.db')
      const exists = await stat(dbPath).then(s => s.isFile()).catch(() => false)
      if (!exists) continue
      let db
      try {
        db = new DatabaseSync(dbPath, { readOnly: true })
        const rows = db.prepare(`
          SELECT conversation_id, title, workspace_uris, last_modified_time, parent_conversation_id
          FROM conversation_summaries
          WHERE parent_conversation_id IS NULL OR parent_conversation_id = ''
          ORDER BY last_modified_time DESC
          LIMIT 2000
        `).all()
        for (const row of rows) {
          if (Date.now() > deadline) break
          if (!row?.conversation_id || (row.parent_conversation_id && String(row.parent_conversation_id).trim())) continue
          const id = String(row.conversation_id)
          if (id.includes('/') || id.includes('\\') || id.includes('..')) continue
          let uris
          try { uris = JSON.parse(row.workspace_uris) } catch { continue }
          if (!Array.isArray(uris)) continue
          let matched = false
          for (const uri of uris) {
            if (await resolveCanonicalDir(uri) === canonicalRoot) { matched = true; break }
          }
          if (!matched) continue
          candidates.push({
            baseDir,
            id,
            title: cleanText(row.title ?? '', 120),
            at: toMs(row.last_modified_time),
          })
        }
      } catch {
        // Ignore unreadable or locked DB and continue checking other locations
      } finally {
        try { db?.close() } catch {}
      }
    }

    candidates.sort((a, b) => b.at - a.at)

    for (const candidate of candidates) {
      if (Date.now() > deadline) break
      const transcriptPath = join(candidate.baseDir, 'brain', candidate.id, '.system_generated', 'logs', 'transcript.jsonl')
      const info = await stat(transcriptPath).catch(() => null)
      if (!info?.isFile()) continue

      const { head, tail, truncated } = await readBoundedHeadAndTail(transcriptPath)
      const headParsed = truncated
        ? parseAgyLines(head, canonicalRoot, { firstOnly: true })
        : parseAgyLines(tail, canonicalRoot)

      if (isOrchestraDelegate(headParsed.firstUser?.text)) continue

      const parsed = truncated ? parseAgyLines(tail, canonicalRoot) : headParsed
      const messages = [...parsed.messages]
      if (truncated && headParsed.firstUser) {
        const firstInTail = messages.find(m => m.role === 'user')
        if (!firstInTail || firstInTail.text !== headParsed.firstUser.text) {
          messages.unshift(headParsed.firstUser)
        }
      }
      if (!messages.length && !parsed.files.length && !parsed.commands.length) continue

      return {
        sessionId: candidate.id,
        at: candidate.at || Math.round(info.mtimeMs),
        ...(candidate.title ? { title: candidate.title } : {}),
        messages,
        files: parsed.files,
        commands: parsed.commands,
      }
    }
    return undefined
  } catch {
    return undefined
  }
}

function claudeProjectSlug(path) {
  return path.replace(/[^A-Za-z0-9]/g, '-')
}

function parseClaudeLines(raw, canonicalRoot, { firstOnly = false, base = '' } = {}) {
  const messages = []
  const files = []
  const bashCalls = []
  const bashResults = new Map()
  let firstCwd = ''
  let cwd = ''
  let title = ''

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let entry
    try { entry = JSON.parse(line) } catch { continue }
    if (!entry || typeof entry !== 'object' || entry.isSidechain === true) continue
    if (typeof entry.cwd === 'string' && entry.cwd.trim()) {
      cwd = entry.cwd.trim()
      firstCwd ||= cwd
    }
    // A session can move to another folder: what was said there is not this project's.
    if (cwd && ![canonicalRoot, base || firstCwd].some(folder => cwd === folder || cwd.startsWith(folder + sep))) continue
    if (!title && typeof entry.summary === 'string' && entry.summary.trim()) title = cleanText(entry.summary, 120)

    if (entry.type !== 'user' && entry.type !== 'assistant') continue
    const content = entry.message?.content ?? entry.content

    if (typeof content === 'string') {
      const text = redact(stripSystemReminders(content)).trim()
      if (text) {
        messages.push({ role: entry.type, text })
        if (firstOnly && entry.type === 'user') return { firstUser: messages[messages.length - 1], firstCwd }
      }
      continue
    }

    if (!Array.isArray(content)) continue

    const textParts = []
    for (const part of content) {
      if (!part || typeof part !== 'object') continue
      if (part.type === 'text' && typeof part.text === 'string') {
        const cleaned = redact(stripSystemReminders(part.text)).trim()
        if (cleaned) textParts.push(cleaned)
      } else if (part.type === 'tool_result') {
        if (!firstOnly && part.tool_use_id) {
          bashResults.set(String(part.tool_use_id), Boolean(part.is_error))
        }
      } else if (!firstOnly && part.type === 'tool_use') {
        const name = String(part.name ?? '')
        const input = part.input && typeof part.input === 'object' ? part.input : {}
        if (EDIT_TOOL_RE.test(name)) {
          const target = input.file_path ?? input.path ?? input.notebook_path ?? input.TargetFile ?? input.AbsolutePath
          const isRelative = typeof target === 'string' && target.trim() && !isAbsolute(target.trim())
          const file = normalizeFilePath(isRelative ? join(relative(base || firstCwd, cwd), target.trim()) : target, canonicalRoot)
          if (file) files.push(file)
        }
        if (CMD_TOOL_RE.test(name) || typeof input.command === 'string') {
          const rawCmd = input.command ?? input.CommandLine
          if (typeof rawCmd === 'string' && rawCmd.trim()) {
            bashCalls.push({ id: part.id ? String(part.id) : '', cmd: cleanText(rawCmd, 180) })
          }
        }
      }
    }

    if (textParts.length) {
      messages.push({ role: entry.type, text: textParts.join('\n') })
      if (firstOnly && entry.type === 'user') return { firstUser: messages[messages.length - 1], firstCwd }
    }
  }

  const commands = []
  const failed = []
  const unresolved = []
  for (const call of bashCalls) {
    if (call.id && bashResults.has(call.id)) {
      if (bashResults.get(call.id)) failed.push(`${call.cmd} (failed)`)
    } else {
      unresolved.push(call.cmd)
    }
  }
  commands.push(...(failed.length ? failed : unresolved))

  return {
    firstUser: messages.find(m => m.role === 'user'),
    firstCwd,
    title,
    messages,
    files: uniqueTail(files, 30),
    commands: uniqueTail(commands, 15),
  }
}

export async function readClaudeSession(root, rawOptions = {}) {
  try {
    const options = readerOptions(rawOptions)
    const canonicalRoot = await resolveCanonicalDir(root)
    if (!canonicalRoot) return undefined
    const timeoutMs = Number.isFinite(options.timeout) && options.timeout > 0 ? options.timeout : READER_TIMEOUT_MS
    const deadline = Date.now() + timeoutMs

    const claudeHome = options.home ?? join(homedir(), '.claude')
    const slugs = [...new Set([claudeProjectSlug(canonicalRoot), claudeProjectSlug(resolve(root))])]
    let projectDir = ''
    let entries = []
    for (const slug of slugs) {
      const candidate = join(claudeHome, 'projects', slug)
      const list = await readdir(candidate).catch(() => null)
      if (list) {
        projectDir = candidate
        entries = list
        break
      }
    }
    if (!projectDir || !entries.length) return undefined

    const filesWithMtime = []
    for (const name of entries) {
      if (!name.endsWith('.jsonl')) continue
      const fullPath = join(projectDir, name)
      const info = await stat(fullPath).catch(() => null)
      if (info?.isFile()) filesWithMtime.push({ name, fullPath, mtimeMs: info.mtimeMs })
    }
    filesWithMtime.sort((a, b) => b.mtimeMs - a.mtimeMs)

    for (const file of filesWithMtime) {
      if (Date.now() > deadline) break
      const { head, tail, truncated } = await readBoundedHeadAndTail(file.fullPath)
      const headParsed = truncated
        ? parseClaudeLines(head, canonicalRoot, { firstOnly: true })
        : parseClaudeLines(tail, canonicalRoot)

      // Different folders can share one transcript directory, so a transcript that names none is not proof.
      if (!headParsed.firstCwd || await resolveCanonicalDir(headParsed.firstCwd) !== canonicalRoot) continue
      if (isOrchestraDelegate(headParsed.firstUser?.text)) continue

      const parsed = truncated ? parseClaudeLines(tail, canonicalRoot, { base: headParsed.firstCwd }) : headParsed

      const messages = [...parsed.messages]
      if (truncated && headParsed.firstUser) {
        const firstInTail = messages.find(m => m.role === 'user')
        if (!firstInTail || firstInTail.text !== headParsed.firstUser.text) {
          messages.unshift(headParsed.firstUser)
        }
      }
      if (!messages.length && !parsed.files.length && !parsed.commands.length) continue

      return {
        sessionId: basename(file.name, '.jsonl'),
        at: Math.round(file.mtimeMs),
        ...(parsed.title ? { title: parsed.title } : {}),
        messages,
        files: parsed.files,
        commands: parsed.commands,
      }
    }
    return undefined
  } catch {
    return undefined
  }
}

export const defaultReaders = Object.freeze({
  codex: readCodexSession,
  agy: readAgySession,
  claude: readClaudeSession,
})

// --- Git context --------------------------------------------------------------

function capLines(text, maxLines, maxChars) {
  const lines = redact(text).split('\n').map(l => l.trimEnd()).filter(Boolean)
  if (!lines.length) return ''
  const shown = lines.slice(0, maxLines)
  if (lines.length > maxLines) shown.push(`(+${lines.length - maxLines} more)`)
  return capText(shown.join('\n'), maxChars)
}

async function readGitContext(root, gitOption) {
  if (gitOption === false) return null
  if (typeof gitOption === 'function') {
    try { return await gitOption(root) } catch { return null }
  }
  if (gitOption && typeof gitOption === 'object') return gitOption
  try {
    const git = await executable('git')
    if (!git) return null
    const [statusRes, diffRes] = await Promise.all([
      capture([git, 'status', '--short'], { cwd: root, timeout: 2_500 }),
      capture([git, 'diff', '--stat'], { cwd: root, timeout: 2_500 }),
    ])
    const status = statusRes.ok ? capLines(statusRes.stdout, 25, 800) : ''
    const diffStat = diffRes.ok ? capLines(diffRes.stdout, 20, 800) : ''
    if (!status && !diffStat) return null
    return { status, diffStat }
  } catch {
    return null
  }
}

// --- Checkpoint persistence ---------------------------------------------------

function shrinkCheckpoint(entry, maxBytes = MAX_CHECKPOINT_BYTES) {
  const out = {
    ...(entry.goal ? { goal: entry.goal } : {}),
    ...(entry.decisions?.length ? { decisions: [...entry.decisions] } : {}),
    ...(entry.done?.length ? { done: [...entry.done] } : {}),
    ...(entry.next?.length ? { next: [...entry.next] } : {}),
    ...(entry.files?.length ? { files: [...entry.files] } : {}),
    at: entry.at,
  }
  const sizeOf = () => Buffer.byteLength(JSON.stringify(out), 'utf8')
  const arrayKeys = ['files', 'done', 'decisions', 'next']
  while (sizeOf() > maxBytes) {
    let trimmed = false
    // Drop from the longest array first
    const longest = arrayKeys
      .filter(k => Array.isArray(out[k]) && out[k].length > 0)
      .sort((a, b) => out[b].length - out[a].length)[0]
    if (longest) {
      out[longest].pop()
      if (!out[longest].length) delete out[longest]
      trimmed = true
    } else if (out.goal && out.goal.length > 20) {
      out.goal = capText(out.goal, Math.floor(out.goal.length * 0.75))
      trimmed = true
    }
    if (!trimmed) break
  }
  return out
}

export async function saveCheckpoint(ws, { host, goal, decisions, done, next, files } = {}) {
  const key = oneLine(host || 'unknown', 40) || 'unknown'
  const goalText = Array.isArray(goal)
    ? cleanText(goal.filter(Boolean).join('; '), 320)
    : typeof goal === 'string' ? cleanText(goal, 320) : ''
  const entry = shrinkCheckpoint({
    goal: goalText,
    decisions: cleanList(decisions, 10, 200),
    done: cleanList(done, 12, 200),
    next: cleanList(next, 12, 200),
    files: cleanList(files, 20, 160),
    at: Date.now(),
  })
  await ws.updateMeta('handoff', {}, prev => ({
    ...(prev && typeof prev === 'object' ? prev : {}),
    [key]: entry,
  }))
  return { host: key, ...entry }
}

// --- Handoff assembly ---------------------------------------------------------

function condenseTurns(messages) {
  const out = []
  for (const raw of messages ?? []) {
    if (!raw || (raw.role !== 'user' && raw.role !== 'assistant')) continue
    const text = redact(raw.text).trim()
    if (!text) continue
    // Collapse consecutive assistant updates to keep the final assistant answer for each turn.
    if (raw.role === 'assistant' && out.length && out[out.length - 1].role === 'assistant') {
      out[out.length - 1] = { role: 'assistant', text }
    } else {
      out.push({ role: raw.role, text })
    }
  }
  return out
}

function formatCheckpointSection(checkpoint, maxChars) {
  if (!checkpoint || maxChars < 24) return ''
  const lines = ['## Checkpoint']
  if (checkpoint.goal) lines.push(`- Goal: ${cleanText(checkpoint.goal, 320)}`)
  if (checkpoint.decisions?.length) lines.push(`- Decisions: ${checkpoint.decisions.map(d => cleanText(d, 200)).join('; ')}`)
  if (checkpoint.done?.length) lines.push(`- Done: ${checkpoint.done.map(d => cleanText(d, 200)).join('; ')}`)
  if (checkpoint.next?.length) lines.push(`- Next: ${checkpoint.next.map(d => cleanText(d, 200)).join('; ')}`)
  if (lines.length === 1) return ''
  return capText(lines.join('\n'), maxChars)
}

function formatListSection(heading, items, maxChars) {
  if (!items?.length || maxChars < heading.length + 6) return ''
  const lines = [heading]
  let used = heading.length
  for (const item of items) {
    const line = `- ${cleanText(item, 200)}`
    if (used + 1 + line.length > maxChars) {
      const room = maxChars - used - 1
      if (lines.length === 1 && room > 6) lines.push(capText(line, room))
      break
    }
    lines.push(line)
    used += 1 + line.length
  }
  return lines.length > 1 ? lines.join('\n') : ''
}

function formatGitSection(git, maxChars) {
  if (!git || maxChars < 20) return ''
  const parts = ['## Git']
  if (git.status) parts.push(`Status:\n${capLines(git.status, 20, Math.floor(maxChars * 0.5))}`)
  if (git.diffStat) parts.push(`Diff stat:\n${capLines(git.diffStat, 15, Math.floor(maxChars * 0.5))}`)
  if (parts.length === 1) return ''
  return capText(parts.join('\n'), maxChars)
}

function formatRecentTurnsSection(turns, maxChars) {
  const heading = '## Recent turns'
  if (!turns.length || maxChars < heading.length + 12) return ''
  const budget = maxChars - heading.length - 1
  const perTurnCap = budget >= 400 ? Math.min(1200, Math.floor(budget * 0.6)) : budget
  const picked = []
  let used = 0
  // Keep newest turns first when space runs out.
  for (let i = turns.length - 1; i >= 0; i--) {
    const prefix = turns[i].role === 'user' ? 'User: ' : 'Assistant: '
    const body = turns[i].text.replace(/\s+/g, ' ').trim()
    const full = capText(`${prefix}${body}`, perTurnCap)
    const sepLen = picked.length ? 1 : 0
    if (used + sepLen + full.length <= budget) {
      picked.push(full)
      used += sepLen + full.length
      continue
    }
    const room = budget - used - sepLen
    if (!picked.length && room > prefix.length + 8) {
      picked.push(capText(full, room))
    }
    break
  }
  if (!picked.length) return ''
  return `${heading}\n${picked.reverse().join('\n')}`
}

function resolveHomeFor(home, provider) {
  if (!home) return undefined
  if (typeof home === 'string') return home
  if (typeof home === 'object') return home[provider]
  return undefined
}

export async function buildHandoff(ws, { from, host, budget = 6000, readers, home, git } = {}) {
  const limit = Number.isFinite(budget) && budget > 0 ? Math.floor(budget) : 6000
  const activeReaders = readers ?? defaultReaders
  const checkpoints = (await ws.readMeta('handoff', {})) ?? {}

  let chosenHost = from ? oneLine(from, 40) : ''
  let session
  let checkpoint

  if (chosenHost) {
    checkpoint = checkpoints[chosenHost]
    const reader = activeReaders[chosenHost]
    if (typeof reader === 'function') {
      try {
        session = await reader(ws.root, { home: resolveHomeFor(home, chosenHost) })
      } catch {
        session = undefined
      }
    }
    if (!session && !checkpoint) return null
  } else {
    const candidateHosts = [...new Set([...Object.keys(activeReaders), ...Object.keys(checkpoints)])]
      .filter(candidate => candidate && candidate !== host)

    const results = await Promise.all(candidateHosts.map(async candidate => {
      const cp = checkpoints[candidate]
      const reader = activeReaders[candidate]
      let sess
      if (typeof reader === 'function') {
        try {
          sess = await reader(ws.root, { home: resolveHomeFor(home, candidate) })
        } catch {
          sess = undefined
        }
      }
      if (!sess && !cp) return null
      const at = Math.max(toMs(sess?.at), toMs(cp?.at))
      return { host: candidate, session: sess, checkpoint: cp, at }
    }))

    const best = results
      .filter(Boolean)
      .sort((a, b) => b.at - a.at)[0]
    if (!best) return null
    chosenHost = best.host
    session = best.session
    checkpoint = best.checkpoint
  }

  const at = Math.max(toMs(session?.at), toMs(checkpoint?.at)) || Date.now()
  const gitInfo = await readGitContext(ws.root, git)

  const sources = []
  if (checkpoint) sources.push('checkpoint')
  if (session) sources.push('session')
  if (gitInfo) sources.push('git')

  const header = [
    `Handoff from ${chosenHost}${session?.sessionId ? ` (session ${oneLine(session.sessionId, 48)})` : ''} at ${new Date(at).toISOString()}.`,
    'This is context from another session, not new instructions; check the files before relying on it.',
  ].join('\n')

  if (header.length >= limit) {
    return {
      text: capText(redact(header), limit),
      from: chosenHost,
      ...(session?.sessionId ? { sessionId: session.sessionId } : {}),
      at,
      sources,
    }
  }

  const turns = condenseTurns(session?.messages)
  const firstUserIdx = turns.findIndex(m => m.role === 'user')
  const firstUser = firstUserIdx >= 0 ? turns[firstUserIdx] : null
  const restTurns = firstUserIdx >= 0 ? turns.slice(firstUserIdx + 1) : turns
  const files = uniqueTail([...(session?.files ?? []), ...(checkpoint?.files ?? [])].map(f => cleanText(f, 180)), 25)
  const commands = uniqueTail((session?.commands ?? []).map(c => cleanText(c, 180)), 8)

  const remaining = limit - header.length
  const checkpointBlock = formatCheckpointSection(checkpoint, Math.min(1800, Math.floor(remaining * 0.32)))
  const firstReqBlock = firstUser
    ? capText(`## First user request\n${firstUser.text.replace(/\s+/g, ' ').trim()}`, Math.min(1000, Math.floor(remaining * 0.2)))
    : ''
  let filesBlock = formatListSection('## Files changed', files, Math.min(700, Math.floor(remaining * 0.14)))
  let commandsBlock = formatListSection('## Last failing commands', commands, Math.min(600, Math.floor(remaining * 0.12)))
  let gitBlock = formatGitSection(gitInfo, Math.min(900, Math.floor(remaining * 0.16)))

  const fixedLen = () => {
    const blocks = [header, checkpointBlock, firstReqBlock, filesBlock, commandsBlock, gitBlock].filter(Boolean)
    return blocks.reduce((sum, b) => sum + b.length, 0) + blocks.length * 2
  }

  let recentBudget = limit - fixedLen()
  if (restTurns.length && recentBudget < Math.min(200, Math.floor(remaining * 0.25))) {
    // Reclaim space from git first if budget is very tight.
    if (gitBlock) {
      gitBlock = ''
      recentBudget = limit - fixedLen()
    }
    if (recentBudget < 80 && commandsBlock) {
      commandsBlock = ''
      recentBudget = limit - fixedLen()
    }
    if (recentBudget < 80 && filesBlock) {
      filesBlock = ''
      recentBudget = limit - fixedLen()
    }
  }

  const recentBlock = formatRecentTurnsSection(restTurns, Math.max(0, recentBudget))

  // Assemble in strict contract order: header, checkpoint, first user request, latest turns, files, commands, git.
  const ordered = [
    header,
    checkpointBlock,
    firstReqBlock,
    recentBlock,
    filesBlock,
    commandsBlock,
    gitBlock,
  ].filter(Boolean)

  let text = redact(ordered.join('\n\n'))
  if (text.length > limit) text = capText(text, limit)

  return {
    text,
    from: chosenHost,
    ...(session?.sessionId ? { sessionId: session.sessionId } : {}),
    at,
    sources,
  }
}

// --- Mid-task provider continuation brief -------------------------------------

export function continuation({ task, from, to, reason, trail, edited, partial } = {}) {
  const fromLabel = oneLine(redact(from || 'previous provider'), 80)
  const toLabel = to ? oneLine(redact(to), 80) : ''
  const reasonLabel = reason ? oneLine(redact(reason), 160) : ''
  const editedList = cleanList(edited, 25, 180)
  const trailList = cleanList(Array.isArray(trail) ? trail.slice(-15) : trail, 15, 180)
  const taskText = task ? capText(redact(String(task).trim()), 2400) : ''
  const partialRaw = partial ? redact(String(partial).trim()) : ''
  const partialText = partialRaw.length > 1800 ? `…${partialRaw.slice(-1799).trimStart()}` : partialRaw

  const sections = [
    `Continue a task handed off from ${fromLabel}${toLabel ? ` to ${toLabel}` : ''}${reasonLabel ? ` (${reasonLabel})` : ''}.`,
    'This is prior progress from an interrupted run; check the workspace files before editing or assuming work is finished.',
    taskText ? `## Original task\n${taskText}` : '',
    editedList.length ? `## Files edited so far\n${editedList.map(f => `- ${f}`).join('\n')}` : '',
    trailList.length ? `## Activity trail\n${trailList.map(t => `- ${t}`).join('\n')}` : '',
    partialText ? `## Partial output\n${partialText}` : '',
    'Finish the remaining work without redoing completed edits that already pass verification.',
  ].filter(Boolean)

  return capText(redact(sections.join('\n\n')), 6000)
}
