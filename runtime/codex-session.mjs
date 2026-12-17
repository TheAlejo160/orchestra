import { mkdir, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PORTABLE_SYSTEM_RULES } from './text.ts'
import { atomicWrite, workspace } from './workspace.mjs'

const launcher = fileURLToPath(new URL('./codex-session.mjs', import.meta.url))
const statusMessage = 'Starting Orchestra'
const matcher = '^(startup|resume|clear|fork)$'
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'"

async function install(project) {
  const dir = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'))
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const location = join(dir, 'hooks.json')
  const path = await realpath(location).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return location
  })
  const input = await readFile(path, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
    return '{}'
  })
  const settings = JSON.parse(input)
  const groups = settings.hooks ??= {}
  const entries = groups.SessionStart ??= []
  const command = [process.execPath, launcher, 'start', ...(project ? [project] : [])].map(shellQuote).join(' ')
  const hook = { type: 'command', command, timeout: 5, statusMessage }
  // Same scope (this project, or none) only: a hook for another project stays.
  const scope = ['start', ...(project ? [project] : [])].map(shellQuote).join(' ')
  const existing = entries.flatMap(entry => entry.hooks ?? [])
    .find(candidate => candidate.statusMessage === statusMessage && candidate.command?.endsWith(` ${scope}`))
  if (existing) {
    if (existing.command === command) return
    Object.assign(existing, hook)
  } else {
    entries.push({ matcher, hooks: [hook] })
  }
  await atomicWrite(path, JSON.stringify(settings, null, 2) + '\n')
}

async function start(project) {
  if (process.env.ORCHESTRA_CHILD === '1') return
  let input = ''
  for await (const chunk of process.stdin) {
    input += chunk
    if (input.length > 64_000) throw new Error('SessionStart input exceeds the size limit')
  }
  const event = JSON.parse(input)
  if (event.hook_event_name !== 'SessionStart' || !isAbsolute(event.cwd ?? '')) return
  if (project && await realpath(event.cwd).catch(() => undefined) !== await realpath(project).catch(() => project)) return
  const ws = await workspace(event.cwd, false).catch(() => null)
  const ui = ws ? await ws.readMeta('ui', null).catch(() => null) : null
  const uiHint = ui?.url
    ? `Live Orchestra Web UI: ${ui.url}.`
    : 'Call the `ui` or `panel` MCP tool to open/get the live local Orchestra Web UI URL.'
  const handoff = ws ? await ws.readMeta('handoff', {}) : {}
  const hint = Object.entries(handoff ?? {}).some(([host, checkpoint]) => host !== 'codex' && Date.now() - checkpoint?.at < 86_400_000 && checkpoint?.at <= Date.now())
    ? ' If the person wants to continue earlier work, call the handoff tool with action read.' : ''
  console.log(JSON.stringify({
    systemMessage: 'Orchestra activo · Codex',
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: `${uiHint}${hint} ${PORTABLE_SYSTEM_RULES}`,
    },
  }))
}

const [action, project] = process.argv.slice(2)
try {
  if (action === 'install') await install(project)
  else if (action === 'start') await start(project)
  else throw new Error('Unknown Codex session action')
} catch (error) {
  console.error(`Orchestra: ${error.message}`)
  process.exitCode = 1
}
