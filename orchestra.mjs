#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { createInterface } from 'node:readline'
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { loadConfig, portable } from './runtime/portable.mjs'
import { capture } from './runtime/discovery.mjs'
import { EXTERNAL, PROVIDER_ORDER } from './runtime/providers.ts'
import { KINDS, TIERS } from './runtime/router.ts'
import { ensureWebServer } from './runtime/server.mjs'
import { PORTABLE_SYSTEM_RULES } from './runtime/text.ts'
import { oneLine, recover, workspace } from './runtime/workspace.mjs'

const text = { type: 'string' }
const routeProperties = {
  provider: { type: 'string', enum: PROVIDER_ORDER },
  tier: { type: 'string', enum: TIERS },
  kind: { type: 'string', enum: KINDS },
  model: text,
  effort: text,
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
  tool('doctor', 'Discover installed CLIs and their published models without sending prompts'),
  tool('route', 'Recommend a model and effort. Small tasks stay in the host unless a provider or model was requested.', routeProperties),
  tool('panel', 'Show Orchestra providers, quotas, agent activity, files, board, notes, reports and the live Web UI URL', {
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
    write: { type: 'boolean' },
    files: { type: 'array', items: text },
    tier: { type: 'string', enum: TIERS },
    kind: { type: 'string', enum: KINDS },
  }, ['message']),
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
  stop RUN_ID | report RUN_ID | feedback RUN_ID accepted|rejected
  recover RUN_ID                   Release claims of an interrupted portable run
  mcp [--port N] [--no-ui]         Start the MCP stdio server (+ local Web UI)
  update-check                     Compare local HEAD with the official main
Common options: --host CLI --cwd DIRECTORY --config FILE --json
Routing options: --kind KIND --profile personal|balanced --effort LEVEL --context-tokens N --max-output-tokens N --usage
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

function panelText(panel) {
  const c = panel.concurrency ?? {}
  const rows = [
    `Orchestra · ${panel.host} · ${panel.profile} · ${panel.lean ? 'lean' : 'full'} · ${panel.decisionEngine} · active ${c.activeTotal ?? 0}/${c.maxTotal ?? 4}${c.queued ? ` (+${c.queued} queued)` : ''}`,
    ...(panel.uiUrl ? [`Web UI: ${panel.uiUrl}`] : []),
    '',
    'Usage',
  ]
  if (panel.claude?.limits?.length) {
    rows.push(`  Claude (live) · ${panel.claude.main?.model || 'active'} · ${panel.claude.limits.map(l => `${l.kind} ${Math.round(l.percentUsed)}% used`).join(' · ')}`)
  }
  for (const provider of panel.providers) {
    const quota = provider.quota
    rows.push(`  ${provider.name} · ${provider.status} · ${provider.modelCount} listed · ${quota?.credits ?? quota?.note ?? 'quota unknown'}${quota ? ` · ${quota.source} · ${new Date(quota.at).toISOString()}` : ''}`)
    const win = entry => `${entry.kind} ${entry.percentUsed}% used${entry.resetsAt ? ` · resets ${entry.resetsAt}` : ''}`
    for (const entry of quota?.windows ?? []) rows.push(`    ${win(entry)}`)
    for (const group of quota?.groups ?? []) rows.push(`    ${oneLine(group.name)} · ${group.windows.map(win).join(' · ')}`)
  }
  rows.push('', 'Orchestra team')
  for (const [name, goal] of Object.entries(panel.groups ?? {})) {
    rows.push(`  Group ${oneLine(name)}: ${oneLine(goal, 120)}`)
  }
  for (const run of panel.runs.slice().reverse()) {
    rows.push(`  ${oneLine(run.group)} / ${oneLine(run.label)} · ${oneLine(run.provider)}:${oneLine(run.model)} · ${oneLine(run.effort)} · ${run.status} · ${oneLine(run.id)}`)
    if (run.files.length) rows.push(`    Files ${run.files.map(file => oneLine(file)).join(', ')}`)
    if (run.activity || run.doing) rows.push(`    ${oneLine(run.activity ?? run.doing, 240)}`)
    if (run.report) rows.push(`    Report ${oneLine(run.report)}`)
  }
  if (!panel.runs.length) rows.push('  No portable runs yet')
  const touched = Object.entries(panel.touches ?? {})
  if (touched.length) {
    rows.push('', 'Files')
    for (const [path, by] of touched.slice(-10)) {
      const actors = Object.entries(by).map(([id, t]) => `${t.label ?? id} ${t.role}${t.symbols?.length ? ` (${t.symbols.join(', ')})` : ''}`)
      rows.push(`  ${path}: ${actors.join(' · ')}`)
    }
  }
  rows.push('', 'Board')
  for (const note of panel.notes) rows.push(`  ${oneLine(note.from)} → ${oneLine(note.to)} · ${oneLine(note.text, 250)}`)
  if (panel.board && !panel.board.startsWith('# Orchestra board\n\nPortable Orchestra')) {
    for (const line of panel.board.split('\n').slice(0, 60)) rows.push(`  ${oneLine(line, 260)}`)
  }
  return rows.join('\n')
}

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
    doctor: () => runtime.doctor(true),
    route: input => runtime.route(input),
    panel: async input => {
      if (input.refreshUsage) await runtime.usage(true)
      const ui = await ensureUi()
      const snapshot = await runtime.panel()
      return { ...snapshot, ...(ui?.url ? { uiUrl: ui.url } : {}) }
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
      if (action === 'route') return runtime.route(input)
      if (action === 'probe') return runtime.probe(input.provider, input.model)
      if (action === 'list') return (await runtime.panel()).runs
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
    stop: input => runtime.stop(input.id),
    report: async input => (await (await workspace(root)).report(input.id)) ?? 'Report not available yet',
    feedback: input => runtime.feedback(input.id, input.verdict),
  }

  const send = (id, result, error) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...(error ? { error } : { result }) }) + '\n')
  const io = createInterface({ input: process.stdin, crlfDelay: Infinity })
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
        serverInfo: { name: 'orchestra', version: '0.17.0' },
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
      port: { type: 'string' }, 'no-ui': { type: 'boolean' }, open: { type: 'boolean' }, quiet: { type: 'boolean' },
      write: { type: 'boolean' }, usage: { type: 'boolean' }, watch: { type: 'boolean' }, to: { type: 'string' },
      text: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
  })
  const [command, id, verdict] = positionals
  if (values.help || !command || command === 'help') return console.log(help.trim())
  const root = resolve(values.cwd ?? process.cwd())
  const host = values.host ?? process.env.ORCHESTRA_HOST ?? 'terminal'
  if (host !== 'terminal' && !PROVIDER_ORDER.includes(host)) throw new Error('Unknown host')
  const config = await loadConfig(values.config ?? process.env.ORCHESTRA_CONFIG)
  if (values.profile) {
    if (!['personal', 'balanced'].includes(values.profile)) throw new Error('Unknown routing profile')
    config.profile = { ...config.profile, name: values.profile }
  }
  const runtime = portable({ root, host, config })
  const log = result => console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2))
  const uiPort = values.port !== undefined ? Number(values.port) : Number(process.env.ORCHESTRA_UI_PORT ?? 0)
  const uiEnabled = !values['no-ui'] && process.env.ORCHESTRA_NO_UI !== '1'
  const input = {
    provider: values.provider, tier: values.tier, kind: values.kind, model: values.model, effort: values.effort, summary: values.summary,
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
      do {
        if (values.usage) await runtime.usage()
        const panel = await runtime.panel()
        if (values.watch && process.stdout.isTTY) process.stdout.write('\x1b[2J\x1b[H')
        log(values.json ? panel : panelText(panel))
        if (values.watch) await delay(2500)
      } while (values.watch)
      return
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
