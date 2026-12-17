import { lstat, mkdir, readlink, symlink, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PORTABLE_SYSTEM_RULES, oneLine, symbolOf } from './text.ts'
import { canonicalPath, checkClaim, claimSingle, releaseSessionClaims, workspace } from './workspace.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const EDIT_TOOL_RE = /^(?:write_to_file|replace_file_content|multi_replace_file_content|write_file|edit_file|Write|Edit|MultiEdit)$/
const READ_TOOL_RE = /^(?:view_file|read_file|Read)$/

async function readStdin(limit = 128_000) {
  let raw = ''
  for await (const chunk of process.stdin) {
    raw += chunk
    if (raw.length > limit) throw new Error('Hook payload exceeds size limit')
  }
  if (!raw.trim()) return {}
  return JSON.parse(raw)
}

function targetPathOf(args = {}) {
  for (const key of ['TargetFile', 'AbsolutePath', 'file_path', 'path', 'Path', 'notebook_path']) {
    if (typeof args[key] === 'string' && args[key].trim()) return args[key].trim()
  }
  return undefined
}

async function resolveCwd(event) {
  const raw = event.cwd ?? event.workspacePaths?.[0]
  if (typeof raw !== 'string' || !isAbsolute(raw)) return undefined
  return raw
}

async function handleStart(project) {
  if (process.env.ORCHESTRA_CHILD === '1') return console.log('{}')
  const event = await readStdin()
  const cwd = await resolveCwd(event)
  if (!cwd) return console.log('{}')
  if (project) {
    const wsCheck = await workspace(cwd, false).catch(() => null)
    const target = await workspace(project, false).catch(() => null)
    if (!wsCheck || !target || wsCheck.root !== target.root) return console.log('{}')
  }
  const ws = await workspace(cwd, false).catch(() => null)
  const ui = ws ? await ws.readMeta('ui', null).catch(() => null) : null
  const uiHint = ui?.url
    ? `Live Orchestra Web UI: ${ui.url} (and Antigravity sidecar pill [Orchestra](sidecar://orchestra/orchestra_panel/) when in desktop/IDE).`
    : 'Call mcp__orchestra__ui (or mcp__orchestra__panel) for the live local Web UI URL.'
  const handoff = ws ? await ws.readMeta('handoff', {}) : {}
  const hint = Object.entries(handoff ?? {}).some(([host, checkpoint]) => host !== 'agy' && Date.now() - checkpoint?.at < 86_400_000 && checkpoint?.at <= Date.now())
    ? ' If the person wants to continue earlier work, call the handoff tool with action read.' : ''
  const msg = `Orchestra active (Antigravity). ${uiHint}${hint} ${PORTABLE_SYSTEM_RULES}`
  console.log(JSON.stringify({
    injectSteps: [{ systemMessage: { systemMessage: msg } }],
  }))
}

async function handlePreTool() {
  const event = await readStdin()
  const cwd = await resolveCwd(event)
  if (!cwd) return console.log('{}')
  const toolName = String(event.toolCall?.name ?? '')
  if (!EDIT_TOOL_RE.test(toolName)) return console.log('{}')
  const target = targetPathOf(event.toolCall?.args)
  if (!target) return console.log('{}')

  const ws = await workspace(cwd, false).catch(() => null)
  if (!ws) return console.log('{}')

  const findConflict = () => checkClaim(ws, target, process.env.ORCHESTRA_RUN_ID, event.conversationId)
  const deny = async conflict => {
    const actor = process.env.ORCHESTRA_RUN_ID || `agy:${String(event.conversationId ?? 'session').slice(0, 8)}`
    const ownerLabel = conflict.label ?? conflict.id ?? 'another agent'
    await ws.updateMeta('events', [], events => [...events,
      { kind: 'blocked', from: actor, to: ownerLabel, text: `wants ${target}`, at: Date.now() },
    ].slice(-60)).catch(() => {})
    console.log(JSON.stringify({
      decision: 'deny',
      reason: `orchestra: ${target} is being edited by "${ownerLabel}". Post to orchestra board or wait until that agent finishes.`,
    }))
  }
  const conflict = await findConflict()
  if (conflict) return deny(conflict)

  // Only subagents / child sessions claim files automatically so interactive top-level edits don't block the user.
  if (process.env.ORCHESTRA_CHILD === '1' && event.conversationId) {
    const id = process.env.ORCHESTRA_RUN_ID || `agy-${String(event.conversationId).slice(0, 8)}`
    const claimed = await claimSingle(ws, target, id, {
      pid: process.ppid,
      label: `agy:${String(event.conversationId).slice(0, 8)}`,
      conversationId: event.conversationId,
    }).catch(() => false)
    // Someone else took it between the check and the claim. Any other failure of ours never blocks an edit.
    const winner = claimed ? undefined : await findConflict()
    if (winner) return deny(winner)
  }
  return console.log('{"decision":"allow"}')
}

async function handlePostTool() {
  const event = await readStdin()
  const cwd = await resolveCwd(event)
  if (!cwd) return console.log('{}')
  const toolName = String(event.toolCall?.name ?? '')
  const isEdit = EDIT_TOOL_RE.test(toolName)
  const isRead = READ_TOOL_RE.test(toolName)
  if (!isEdit && !isRead) return console.log('{}')
  const target = targetPathOf(event.toolCall?.args)
  if (!target) return console.log('{}')
  if (isRead && !/\.[\w]+$/.test(target)) return console.log('{}')

  const ws = await workspace(cwd, false).catch(() => null)
  if (!ws) return console.log('{}')
  let canonical
  try { canonical = await canonicalPath(ws, target) } catch { return console.log('{}') }

  const agentKey = process.env.ORCHESTRA_RUN_ID || `agy:${String(event.conversationId ?? 'session').slice(0, 8)}`
  const args = event.toolCall?.args ?? {}
  const sym = isEdit
    ? (/write_to_file|write_file/i.test(toolName)
      ? 'whole file'
      : symbolOf(args.TargetContent ?? args.ReplacementContent ?? args.CodeContent ?? args.old_string ?? args.new_string))
    : undefined

  await ws.updateMeta('touches', {}, touches => {
  const file = touches[canonical] ?? {}
  const prev = file[agentKey]
  const symbols = sym && !(prev?.symbols ?? []).includes(sym) ? [...(prev?.symbols ?? []), sym].slice(-5) : (prev?.symbols ?? [])
  const role = prev?.role === 'edits' ? 'edits' : (isEdit ? 'edits' : 'reads')
  const next = {
    ...touches,
    [canonical]: {
      ...file,
      [agentKey]: { role, symbols, label: prev?.label ?? 'agy', provider: 'agy', updatedAt: Date.now() },
    },
  }
  const keys = Object.keys(next)
  const trimmed = keys.length > 80 ? Object.fromEntries(keys.slice(-80).map(k => [k, next[k]])) : next
  return trimmed
  }).catch(() => {})
  return console.log('{}')
}

async function handleStop() {
  const event = await readStdin()
  const cwd = await resolveCwd(event)
  if (!cwd || !event.conversationId) return console.log('{}')
  const ws = await workspace(cwd, false).catch(() => null)
  if (ws) await releaseSessionClaims(ws, event.conversationId).catch(() => {})
  return console.log('{}')
}

async function installPlugin(projectDir) {
  const pluginsDir = projectDir
    ? join(resolve(projectDir), '.agents', 'plugins')
    : join(homedir(), '.gemini', 'config', 'plugins')
  await mkdir(pluginsDir, { recursive: true, mode: 0o755 })
  const dest = join(pluginsDir, 'orchestra')
  const existing = await lstat(dest).catch(() => null)
  if (existing) {
    if (existing.isSymbolicLink() && (await readlink(dest)) === REPO_ROOT) {
      return console.log(`Antigravity plugin already linked: ${dest} -> ${REPO_ROOT}`)
    }
    if (!existing.isSymbolicLink()) throw new Error(`Destination exists and is not a symlink: ${dest}`)
    await unlink(dest)
  }
  await symlink(REPO_ROOT, dest)
  console.log(`Linked Antigravity Orchestra plugin: ${dest} -> ${REPO_ROOT}`)
}

const [action, arg] = process.argv.slice(2)
try {
  if (action === 'start') await handleStart(arg)
  else if (action === 'pre-tool') await handlePreTool()
  else if (action === 'post-tool') await handlePostTool()
  else if (action === 'stop') await handleStop()
  else if (action === 'install') await installPlugin(arg)
  else throw new Error(`Unknown AGY hook action: ${action}`)
} catch (error) {
  console.error(`Orchestra AGY hook: ${oneLine(error.message, 300)}`)
  console.log('{}')
}
