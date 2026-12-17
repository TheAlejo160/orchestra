#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { createInterface } from 'node:readline'
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { ACCOUNT_PROVIDERS, accountKey, addAccount, loginCommand, removeAccount } from './runtime/accounts.mjs'
import { loadConfig, portable } from './runtime/portable.mjs'
import { capture } from './runtime/discovery.mjs'
import { EXTERNAL, PROVIDER_ORDER } from './runtime/providers.ts'
import { frames, panelView, renderMarkdown, renderTerminal } from './runtime/panel-text.mjs'
import { KINDS, TIERS } from './runtime/router.ts'
import { ensureWebServer } from './runtime/server.mjs'
import { PORTABLE_SYSTEM_RULES } from './runtime/text.ts'
import { oneLine, recover, workspace } from './runtime/workspace.mjs'

const VERSION = JSON.parse(await readFile(new URL('./.claude-plugin/plugin.json', import.meta.url), 'utf8')).version
const text = { type: 'string' }
const routeProperties = {
  provider: { type: 'string', enum: PROVIDER_ORDER },
  tier: { type: 'string', enum: TIERS },
  kind: { type: 'string', enum: KINDS },
  model: text,
  effort: text,
  account: text,
  summary: text,
  refreshUsage: { type: 'boolean' },
  contextTokens: { type: 'integer', minimum: 0 },
  maxOutputTokens: { type: 'integer', minimum: 0 },
}
const tool = (name, description, properties = {}, required = []) => ({
  name,
  description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
})

const definitions = [
  tool('doctor', 'List installed CLIs, accounts and their models; spends no quota'),
  tool('route', 'Recommend a model and effort. Small tasks stay in the host unless a provider or model was requested.', routeProperties),
  tool('panel', 'Status at a glance: agents, what needs attention, quota left, files in use, notes, web panel URL', {
    refreshUsage: { type: 'boolean' },
  }),
  tool('ui', 'Ensure the local Orchestra Web UI server is running and return its localhost URL (pass open:true to open the browser)', {
    open: { type: 'boolean' },
    refreshUsage: { type: 'boolean' },
  }),
  tool('board', 'Read the shared board, post a note to a team member/group/orchestrator, or set a group goal', {
    action: { type: 'string', enum: ['read', 'post', 'group'] },
    to: text,
    group: text,
    text,
  }),
  tool('delegate', 'Start or manage a bounded task in an external CLI. Use panel or report to follow it.', {
    ...routeProperties,
    action: { type: 'string', enum: ['start', 'stop', 'list', 'probe', 'route'] },
    id: text,
    task: text,
    label: text,
    group: text,
    write: { type: 'boolean' },
    files: { type: 'array', items: text },
    reportTo: text,
    review: { type: 'string', enum: PROVIDER_ORDER },
    allowFallback: { type: 'boolean' },
    fast: { type: 'boolean' },
  }),
  tool('chat', 'Send a message in a multi-turn CLI conversation (uses native --resume when supported)', {
    chatId: text,
    message: text,
    provider: { type: 'string', enum: ['auto', ...PROVIDER_ORDER] },
    model: text,
    effort: text,
    account: text,
    write: { type: 'boolean' },
    files: { type: 'array', items: text },
    tier: { type: 'string', enum: TIERS },
    kind: { type: 'string', enum: KINDS },
    allowFallback: { type: 'boolean' },
  }, ['message']),
  tool('handoff', 'Continue work across agents. read: context of the latest session in this folder from another agent (codex, agy, claude), only when the person wants to continue it. save: checkpoint for the next agent.', {
    action: { type: 'string', enum: ['read', 'save'] },
    from: { type: 'string', enum: ['codex', 'agy', 'claude'] },
    goal: text,
    decisions: text,
    done: text,
    next: text,
    files: { type: 'array', items: text },
  }),
  tool('stop', 'Stop an active or queued Orchestra run', { id: text }, ['id']),
  tool('report', 'Read a finished Orchestra report', { id: text }, ['id']),
  tool('feedback', 'Record a verified verdict for a finished report', { id: text, verdict: { type: 'string', enum: ['accepted', 'rejected'] } }, ['id', 'verdict']),
]

const help = `Orchestra
  doctor [--json]                 Discover installed CLIs and models
  route --tier small|medium|complex|critical [--provider CLI] [--model ID]
  panel [--watch] [--usage]        Show quota, runs, claims, notes and reports
  ui [--port N] [--open]           Start or attach to the local Web UI server
  delegate --task TEXT [--provider CLI] [--write --file PATH ...] [--review CLI]
  chat --message TEXT [--chat ID] [--provider CLI] [--write --file PATH ...]
  board [--to NAME --text TEXT]    Read the board or send a note
  handoff [--from codex|agy|claude] Print the context of the latest session in this folder, to continue it elsewhere
  account [list]                   Show the accounts of every provider
  account add CLI NAME [--plan P]  Add another account, then sign in with the command it prints
  account use CLI NAME             Use that account in this project ("default" is the CLI's own sign-in)
  account remove CLI NAME          Forget an account; its folder is kept
  stop RUN_ID | report RUN_ID | feedback RUN_ID accepted|rejected
  recover RUN_ID                   Release claims of an interrupted portable run
  mcp [--port N] [--no-ui]         Start the MCP stdio server (+ local Web UI)
  update-check                     Compare local HEAD with the official main
Common options: --host CLI --cwd DIRECTORY --config FILE --json
Routing options: --kind KIND --profile personal|balanced --effort LEVEL --account NAME --context-tokens N --max-output-tokens N --usage
`

function openBrowser(url) {
  try {
    const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open'
    const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true })
    child.unref()
    return true
  } catch {
    return false
  }
}

function resolveRootFromInit(params, fallbackRoot) {
  const candidate = params?.workspaceFolders?.[0]?.uri ?? params?.rootUri ?? params?.rootPath
  if (typeof candidate !== 'string' || !candidate.trim()) return fallbackRoot
  try {
    return candidate.startsWith('file://') ? fileURLToPath(candidate) : resolve(candidate)
  } catch {
    return fallbackRoot
  }
}

const language = () => /^es/i.test(process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale) ? 'es' : 'en'

function terminalPanel(panel, watch) {
  const { stdout, env } = process
  return renderTerminal(panelView(panel, { now: Date.now(), lang: language() }), {
    width: Math.min(160, Math.max(40, stdout.columns ?? 100)),
    color: Boolean(stdout.isTTY) && !env.NO_COLOR && env.TERM !== 'dumb',
    unicode: env.TERM !== 'linux' && env.TERM !== 'dumb',
    watch,
  })
}

/** A catalog an agent can read: one line per account, only ids. The JSON form is 17 KB. */
const doctorText = rows => rows.filter(row => row.status !== 'missing').map(row => {
  const blocked = row.models.filter(model => model.blocked).length
  return `${row.key ?? row.id} ${row.status}${row.plan ? ` (${row.plan})` : ''}${row.status !== 'catalog' && row.detail ? `, ${row.detail}` : ''}${blocked ? `, ${blocked} blocked` : ''}: ${row.models.filter(model => !model.blocked).map(model => model.id).join(', ') || 'no models'}`
}).join('\n')

const handoffText = result => result?.text ?? 'No earlier session of another agent in this folder. Start from the project itself.'

const routeBrief = ({ alternatives = [], ...route }) => ({
  ...route,
  ...(route.selected ? { selected: { ...route.selected, model: pick(route.selected.model) } } : {}),
  alternatives: alternatives.slice(0, 3).map(row => ({ ...pick(row.model), reason: row.reason })),
})
const pick = ({ provider, id, account, efforts }) => ({ provider, id, ...(account ? { account } : {}), ...(efforts?.length ? { efforts } : {}) })
const runBrief = ({ id, label, group, provider, model, account, status, doing, report }) => ({ id, label, group, provider, model, account, status, doing: oneLine(doing, 120), report })

async function mcp(initialRuntime, initialRoot, host, config, { uiEnabled, uiPort }) {
  let root = initialRoot
  let runtime = initialRuntime
  let uiHandle = null
  const running = new Set()

  const ensureUi = async () => {
    if (!uiEnabled) return null
    if (!uiHandle) uiHandle = await ensureWebServer(runtime, { port: uiPort, quiet: true }).catch(() => null)
    return uiHandle
  }

  // Launch Web UI proactively in background when MCP attaches so localhost URL is immediately ready.
  if (uiEnabled) void ensureUi()

  const invoke = {
    doctor: async () => doctorText(await runtime.doctor(true)),
    route: async input => routeBrief(await runtime.route(input)),
    panel: async input => {
      if (input.refreshUsage) await runtime.usage(true)
      const ui = await ensureUi()
      const snapshot = await runtime.panel()
      return renderMarkdown(panelView({ ...snapshot, ...(ui?.url ? { uiUrl: ui.url } : {}) }, { now: Date.now(), lang: language() }))
    },
    ui: async input => {
      if (input.refreshUsage) await runtime.usage(true)
      const ui = await ensureWebServer(runtime, { port: uiPort, quiet: true })
      uiHandle = ui
      const opened = input.open === true ? openBrowser(ui.url) : false
      return {
        url: ui.url,
        port: ui.port,
        host: runtime.host,
        cwd: runtime.root,
        opened,
        ...(runtime.host === 'agy' ? { sidecarPill: '[Orchestra](sidecar://orchestra/orchestra_panel/)' } : {}),
      }
    },
    board: input => runtime.board(input),
    delegate: async input => {
      const action = input.action ?? 'start'
      if (action === 'stop') return runtime.stop(input.id)
      if (action === 'route') return routeBrief(await runtime.route(input))
      if (action === 'probe') return runtime.probe(input.provider, input.model)
      if (action === 'list') return (await runtime.panel()).runs.slice(-20).map(runBrief)
      const { run, done } = await runtime.start(input)
      running.add(done)
      void done.catch(error => process.stderr.write(`Orchestra: ${oneLine(error.message)}\n`)).finally(() => running.delete(done))
      return run
    },
    chat: async input => {
      const { chat, run, done } = await runtime.chat(input)
      running.add(done)
      void done.catch(error => process.stderr.write(`Orchestra: ${oneLine(error.message)}\n`)).finally(() => running.delete(done))
      return { chatId: chat.id, run }
    },
    handoff: async input => {
      const result = await runtime.handoff(input)
      return input.action === 'save' ? result : handoffText(result)
    },
    stop: input => runtime.stop(input.id),
    report: async input => (await (await workspace(root)).report(input.id)) ?? 'Report not available yet',
    feedback: input => runtime.feedback(input.id, input.verdict),
  }

  const send = (id, result, error) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...(error ? { error } : { result }) }) + '\n')
  const io = createInterface({ input: process.stdin, crlfDelay: Infinity })
  // readline keeps a line until it ends, so one that never ends would fill the memory.
  let unfinished = 0
  process.stdin.on('data', chunk => {
    const end = chunk.lastIndexOf(10)
    unfinished = end < 0 ? unfinished + chunk.length : chunk.length - end - 1
    if (unfinished < 4_000_000) return
    send(null, undefined, { code: -32600, message: 'Request too large' })
    io.close()
    process.stdin.destroy()
  })
  const requests = new Set()
  const handle = async line => {
    let request
    if (line.length > 200_000) return send(null, undefined, { code: -32600, message: 'Request too large' })
    try { request = JSON.parse(line) } catch { return send(null, undefined, { code: -32700, message: 'Invalid JSON' }) }
    if (Array.isArray(request)) return send(null, undefined, { code: -32600, message: 'Batch requests are not supported' })
    if (request?.id === undefined) return
    const { id, method, params } = request
    if (method === 'initialize') {
      const detectedRoot = resolveRootFromInit(params, root)
      if (detectedRoot !== root) {
        root = detectedRoot
        const prevUi = uiHandle
        uiHandle = null
        runtime.shutdown()
        runtime = portable({ root, host, config })
        void prevUi?.close()
        if (uiEnabled) void ensureUi()
      }
      const versions = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']
      return send(id, {
        protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions.at(-1),
        capabilities: { tools: {} },
        serverInfo: { name: 'orchestra', version: VERSION },
        instructions: `${PORTABLE_SYSTEM_RULES} Call ui to open or inspect the live local Web UI.`,
      })
    }
    if (method === 'ping') return send(id, {})
    if (method === 'tools/list') return send(id, { tools: definitions })
    if (method !== 'tools/call') return send(id, undefined, { code: -32601, message: 'Method not found' })
    try {
      if (!Object.hasOwn(invoke, params?.name)) throw new Error('Unknown tool')
      const result = await invoke[params.name](params.arguments ?? {})
      return send(id, { content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result) }] })
    } catch (error) {
      return send(id, { isError: true, content: [{ type: 'text', text: oneLine(error.message, 500) }] })
    }
  }

  let closed = false
  const close = () => {
    closed = true
    runtime.shutdown()
    io.close()
  }
  process.once('SIGTERM', close)
  process.once('SIGINT', close)
  for await (const line of io) {
    if (closed) break
    const job = handle(line)
    requests.add(job)
    void job.finally(() => requests.delete(job))
  }
  await Promise.allSettled(requests)
  runtime.shutdown()
  await Promise.allSettled(running)
  await uiHandle?.close()
}

async function account(runtime, config, file, { action, provider, name, plan }) {
  if (action !== 'list' && !ACCOUNT_PROVIDERS.includes(provider)) throw new Error(`Choose a CLI: ${ACCOUNT_PROVIDERS.join(', ')}`)
  switch (action) {
    case 'add': {
      const added = await addAccount(file, provider, name, plan)
      return `Added ${accountKey(provider, name)}. Sign in to it once with:\n\n${added.login}\n\nThen use it here with:\n\nnode ${process.argv[1]} account use ${provider} ${name}\n\nAgents that already have Orchestra open see it after a restart.`
    }
    case 'use':
      await runtime.setSettings({ account: { provider, name } })
      return `${provider} now uses the account "${name}" in ${runtime.root}`
    case 'remove': {
      const removed = await removeAccount(file, provider, name)
      return `Removed ${accountKey(provider, name)}. Its folder, which still holds the sign-in, is in ${removed.home}`
    }
    case 'list': {
      const rows = await runtime.doctor()
      const active = (await runtime.settings()).accounts ?? {}
      return rows.filter(row => ACCOUNT_PROVIDERS.includes(row.id) && row.status !== 'missing').map(row => {
        const name = row.account ?? 'default'
        const ready = row.status === 'catalog'
        return `${row.name.padEnd(14)} ${name.padEnd(16)} ${(row.plan ?? '').padEnd(8)} ${(active[row.id] ?? 'default') === name ? 'active  ' : '        '} ${ready ? 'signed in' : `${row.detail ?? row.status}. Sign in: ${loginCommand(config, row.id, name)}`}`
      }).join('\n')
    }
    default: throw new Error('Use account list, add, use or remove')
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      host: { type: 'string' }, cwd: { type: 'string' }, config: { type: 'string' }, provider: { type: 'string' },
      tier: { type: 'string' }, kind: { type: 'string' }, profile: { type: 'string' }, model: { type: 'string' },
      effort: { type: 'string' }, summary: { type: 'string' },
      'context-tokens': { type: 'string' }, 'max-output-tokens': { type: 'string' }, label: { type: 'string' },
      group: { type: 'string' }, task: { type: 'string' }, file: { type: 'string', multiple: true },
      message: { type: 'string' }, chat: { type: 'string' }, review: { type: 'string' },
      account: { type: 'string' }, plan: { type: 'string' }, from: { type: 'string' },
      port: { type: 'string' }, 'no-ui': { type: 'boolean' }, open: { type: 'boolean' }, quiet: { type: 'boolean' },
      write: { type: 'boolean' }, usage: { type: 'boolean' }, watch: { type: 'boolean' }, to: { type: 'string' },
      text: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
  })
  const [command, id, verdict, name] = positionals
  if (values.help || !command || command === 'help') return console.log(help.trim())
  const root = resolve(values.cwd ?? process.cwd())
  const host = values.host ?? process.env.ORCHESTRA_HOST ?? 'terminal'
  if (host !== 'terminal' && !PROVIDER_ORDER.includes(host)) throw new Error('Unknown host')
  const configFile = values.config ?? process.env.ORCHESTRA_CONFIG ?? join(homedir(), '.config', 'orchestra', 'config.json')
  // Blocks and quotas live next to the configuration in use: another file may name other accounts.
  if (values.config) process.env.ORCHESTRA_CONFIG = resolve(values.config)
  const config = await loadConfig(configFile)
  if (values.profile) {
    if (!['personal', 'balanced'].includes(values.profile)) throw new Error('Unknown routing profile')
    config.profile = { ...config.profile, name: values.profile }
  }
  const runtime = portable({ root, host, config })
  const log = result => console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2))
  const uiPort = values.port !== undefined ? Number(values.port) : Number(process.env.ORCHESTRA_UI_PORT ?? 0)
  const uiEnabled = !values['no-ui'] && process.env.ORCHESTRA_NO_UI !== '1'
  const input = {
    provider: values.provider, tier: values.tier, kind: values.kind, model: values.model, effort: values.effort, account: values.account, summary: values.summary,
    review: values.review,
    contextTokens: values['context-tokens'] === undefined ? undefined : Number(values['context-tokens']),
    maxOutputTokens: values['max-output-tokens'] === undefined ? undefined : Number(values['max-output-tokens']),
    refreshUsage: values.usage,
  }
  switch (command) {
    case 'doctor': {
      const rows = await runtime.doctor()
      return log(values.json ? rows : rows.map(row =>
        `${row.name.padEnd(12)} ${row.status}${row.models.length ? ` · ${row.models.length} models` : ''}${row.detail ? ` · ${row.detail}` : ''}`).join('\n'))
    }
    case 'route': return log(await runtime.route(input))
    case 'panel': {
      if (values.usage) await runtime.usage()
      const show = async () => values.json ? JSON.stringify(await runtime.panel(), null, 2) : terminalPanel(await runtime.panel(), values.watch === true)
      if (!values.watch) return log(await show())
      const screen = process.stdout.isTTY && !values.json ? frames() : undefined
      const quit = new AbortController()
      const leave = () => quit.abort()
      process.once('SIGINT', leave)
      process.once('SIGTERM', leave)
      if (screen) {
        process.stdout.write(screen.enter)
        process.once('exit', () => process.stdout.write(screen.leave))
      }
      while (!quit.signal.aborted) {
        const text = await show()
        if (quit.signal.aborted) break
        if (screen) process.stdout.write(screen.draw(text))
        else log(text)
        await delay(2000, undefined, { signal: quit.signal }).catch(() => {})
      }
      return process.exit(0)
    }
    case 'ui': {
      const ui = await ensureWebServer(runtime, { port: uiPort, quiet: values.quiet })
      if (values.open) openBrowser(ui.url)
      log(values.json ? { url: ui.url, port: ui.port, cwd: root, reused: ui.reused } : `Orchestra Web UI: ${ui.url}`)
      if (ui.reused) return
      await new Promise(resolveWait => {
        const stop = async () => { runtime.shutdown(); await ui.close(); resolveWait() }
        process.once('SIGINT', stop)
        process.once('SIGTERM', stop)
      })
      return
    }
    case 'delegate': {
      const run = await runtime.start({
        ...input, task: values.task, label: values.label, group: values.group,
        write: values.write ?? false, files: values.file,
      }, values.json ? undefined : activity => process.stderr.write(activity + '\n'))
      process.once('SIGINT', runtime.shutdown)
      process.once('SIGTERM', runtime.shutdown)
      const result = await run.done
      log(result)
      if (result.status !== 'done') process.exitCode = 1
      return
    }
    case 'chat': {
      const turn = await runtime.chat({
        chatId: values.chat,
        message: values.message,
        provider: values.provider,
        model: values.model,
        effort: values.effort,
        account: values.account,
        write: values.write ?? false,
        files: values.file,
        tier: values.tier,
        kind: values.kind,
      }, values.json ? undefined : ev => {
        if (ev.type === 'delta') process.stdout.write(ev.text)
        else if (ev.type === 'activity') process.stderr.write(`${ev.activity}\n`)
      })
      const result = await turn.done
      if (values.json) log(result)
      else console.log(`\n[chat:${result.chat.id}] ${result.chat.messages.at(-1)?.text ?? ''}`)
      if (result.run.status !== 'done') process.exitCode = 1
      return
    }
    case 'board': return log(await runtime.board(values.to, values.text))
    case 'handoff': return log(handoffText(await runtime.handoff({ action: 'read', from: values.from })))
    case 'account': return log(await account(runtime, config, configFile, { action: id ?? 'list', provider: verdict, name, plan: values.plan }))
    case 'stop': return log(await runtime.stop(id))
    case 'report': return log((await (await workspace(root)).report(id)) ?? 'Report not available yet')
    case 'feedback': return log(await runtime.feedback(id, verdict))
    case 'recover': await recover(await workspace(root), id); return log(`Released claims for ${id}`)
    case 'mcp': return mcp(runtime, root, host, config, { uiEnabled, uiPort })
    case 'update-check': {
      const local = await capture(['git', 'rev-parse', 'HEAD'], { cwd: root })
      const upstream = await capture(['git', 'ls-remote', 'https://github.com/TheAlejo160/orchestra.git', 'refs/heads/main'], {
        cwd: root, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      })
      const mainHash = upstream.stdout.split(/\s/)[0]
      if (!local.ok || !upstream.ok || !/^[a-f\d]{40}$/.test(mainHash)) throw new Error('Unable to compare this checkout with official main')
      return log({ local: local.stdout.trim(), officialMain: mainHash, equal: local.stdout.trim() === mainHash })
    }
    default: throw new Error(`Unknown command ${command}. Run orchestra --help.`)
  }
}

await main().catch(error => {
  console.error(`Orchestra: ${oneLine(error.message, 500)}`)
  process.exitCode = 1
})
