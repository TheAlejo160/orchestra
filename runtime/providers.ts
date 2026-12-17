import type { OrchestraExternal, OrchestraModel, OrchestraProvider, OrchestraLimit, OrchestraQuota } from '../types/index.d.ts'

type Launch = {
  provider?: OrchestraProvider
  model?: string
  effort?: string
  write?: boolean
  fast?: boolean
  sessionId?: string
  persistSession?: boolean
}

export const SUPPORTS_RESUME = new Set<OrchestraProvider>(['agy', 'codex', 'claude', 'qwen', 'gemini', 'copilot', 'junie'])

export const PROVIDER_NAMES: Record<OrchestraProvider, string> = {
  claude: 'Claude',
  codex: 'Codex',
  agy: 'Gemini (AGY)',
  opencode: 'OpenCode',
  copilot: 'Copilot',
  kimi: 'Kimi',
  junie: 'Junie',
  gemini: 'Gemini CLI',
  qwen: 'Qwen Code',
}
export const PROVIDER_ORDER: OrchestraProvider[] = ['claude', 'codex', 'agy', 'opencode', 'copilot', 'kimi', 'junie', 'gemini', 'qwen']
export const EXTERNAL = PROVIDER_ORDER.filter((p): p is OrchestraExternal => p !== 'claude')
// The CLIs that take an effort flag; the others run at their configured default.
export const parseCodexModels = (stdout: string): OrchestraModel[] => {
  type Raw = { slug: string; description?: string; context_window?: number; visibility?: string; supported_reasoning_levels?: { effort: string }[] }
  const models = (((JSON.parse(stdout.slice(stdout.indexOf('{'))) as { models?: Raw[] }).models ?? []).filter(m => m.visibility === 'list').map(m => ({ ...m, id: m.slug })))
  return models.map(m => ({
    provider: 'codex' as const,
    id: m.slug,
    name: m.description ?? m.slug,
    window: m.context_window ?? 0,
    efforts: (m.supported_reasoning_levels ?? []).map(l => l.effort),
  }))
}

export const parseAgyModels = (stdout: string): OrchestraModel[] =>
  stdout
    .split('\n')
    .map(line => line.split('\t').map(part => part.trim()))
    // Its Claude and GPT-OSS models stay: they spend the Antigravity quota, not this chat's Claude Code limits.
    .flatMap(([id, name, ...rest]) => (id && name && rest.length === 0 && /^[\w.-]+$/.test(id) ? [{ id, name }] : []))
    .map(({ id, name }) => ({
      provider: 'agy' as const,
      id,
      name,
      window: 0,
      efforts: /-(?:minimal|low|medium|high|xhigh|max)$/.test(id) ? [] : ['low', 'medium', 'high', 'xhigh', 'max'],
    }))

// `opencode models` prints provider/model ids; Copilot's ones go through the copilot provider, which knows the plan.
export const parseOpencodeModels = (stdout: string): OrchestraModel[] =>
  stdout
    .split('\n')
    .map(line => line.trim())
    .filter(id => /^[\w.-]+\/[\w.:-]+$/.test(id) && !id.startsWith('github-copilot/'))
    .map(id => ({
      provider: 'opencode' as const,
      id,
      name: (id.split('/')[1] ?? id).replace(/-free$/, ' (free)'),
      window: 0,
      efforts: [],
    }))

// Kimi keeps its models in ~/.kimi-code/config.toml as [models."<alias>"] tables.
export const parseKimiModels = (toml: string): OrchestraModel[] =>
  toml
    .split(/^\[models\."/m)
    .slice(1)
    .map(block => {
      const field = (key: string) => new RegExp(`^${key}\\s*=\\s*(.+)$`, 'm').exec(block)?.[1]?.trim()
      const id = block.slice(0, block.indexOf('"'))
      return {
        provider: 'kimi' as const,
        id,
        name: field('display_name')?.replace(/^"|"$/g, '') ?? id,
        window: Number(field('max_context_size') ?? 262_144),
        // kimi -p has no effort flag; it runs at the effort its config sets.
        efforts: [],
      }
    })
    .filter(m => m.id !== '')

export const parseJunieModels = (stdout: string): OrchestraModel[] => {
  const result = JSON.parse(stdout) as { models?: { id: string; displayName?: string; efforts?: string[] }[] }
  return (result.models ?? []).filter(m => typeof m.id === 'string' && /^[\w.:-]+$/.test(m.id)).map(m => ({
    provider: 'junie', id: m.id, name: m.displayName ?? m.id, window: 0,
    efforts: (m.efforts ?? []).filter(effort => typeof effort === 'string'),
  }))
}

export const autoModel = (provider: OrchestraProvider): OrchestraModel => ({
  provider, id: 'auto', name: 'Configured CLI default', window: 0, efforts: [],
})

export const argvFor = (input: Launch, prompt: string, reportPath?: string): string[] => {
  const write = input.write !== false
  const model = input.model === 'auto' ? undefined : input.model
  if (input.provider === 'codex') {
    if (input.sessionId) {
      return [
        'codex', 'exec', 'resume', input.sessionId, '--json', '--skip-git-repo-check',
        '-c', `sandbox_mode="${write ? 'workspace-write' : 'read-only'}"`,
        ...(reportPath ? ['-o', reportPath] : []),
        ...(model ? ['-m', model] : []),
        ...(input.effort ? ['-c', `model_reasoning_effort="${input.effort}"`] : []),
        ...(input.fast ? ['-c', 'service_tier="priority"'] : []),
        prompt,
      ]
    }
    return [
      'codex', 'exec', '--json', '--skip-git-repo-check',
      '-s', write ? 'workspace-write' : 'read-only',
      // The CLI itself saves the final message, so a report survives a read-only sandbox.
      ...(reportPath ? ['-o', reportPath] : []),
      ...(model ? ['-m', model] : []),
      ...(input.effort ? ['-c', `model_reasoning_effort="${input.effort}"`] : []),
      ...(input.fast ? ['-c', 'service_tier="priority"'] : []),
      prompt,
    ]
  }
  if (input.provider === 'opencode') {
    // --auto approves what the agent allows; the plan agent denies edits, so read-only holds without a prompt.
    return [
      'opencode', 'run', '--format', 'json', '--auto',
      ...(write ? [] : ['--agent', 'plan']),
      ...(model ? ['-m', model] : []),
      prompt,
    ]
  }
  if (input.provider === 'copilot') {
    // Deny shell and network tools to keep the headless task within native read/edit tools.
    // No --model and no effort: auto picks both, and refuses an effort.
    return [
      'copilot',
      ...(input.sessionId ? [`--resume=${input.sessionId}`] : []),
      '-p', prompt, '--output-format', 'json', '--allow-tool=read', '--deny-tool=shell', '--disable-builtin-mcps', '--disable-client-telemetry',
      write ? '--allow-tool=write' : '--deny-tool=write',
    ]
  }
  if (input.provider === 'kimi') {
    // shortcut: kimi -p refuses --auto, --yolo and --plan, so read-only rests on the prompt.
    return ['kimi', '-p', prompt, '--output-format', 'stream-json', ...(model ? ['-m', model] : [])]
  }
  if (input.provider === 'agy') return [
    'agy',
    ...(input.sessionId ? ['--resume', input.sessionId] : []),
    '-p', prompt, '--output-format', 'stream-json', '--mode', write ? 'accept-edits' : 'plan', '--sandbox',
    ...(model ? ['--model', model] : []),
    ...(input.effort ? ['--effort', input.effort] : []),
  ]
  if (input.provider === 'junie') return [
    'junie', '--skip-update-check', '--config-default-locations=false', '--mcp-default-locations=false',
    '--output-format', 'json-stream', '--max-steps', '30',
    ...(input.sessionId ? [`--session-id=${input.sessionId}`, '--resume'] : []),
    ...(model ? ['--model', model] : []), ...(input.effort ? ['--effort', input.effort] : []),
    '--task', prompt,
  ]
  if (input.provider === 'gemini' || input.provider === 'qwen') return [
    input.provider,
    ...(input.sessionId ? ['--resume', input.sessionId] : []),
    '--output-format', 'stream-json', '--approval-mode', write ? (input.provider === 'gemini' ? 'auto_edit' : 'auto-edit') : 'plan',
    ...(model ? ['--model', model] : []), '--prompt', prompt,
  ]
  if (input.provider === 'claude') return [
    'claude', '--print', '--setting-sources', '', '--strict-mcp-config',
    ...(input.sessionId ? ['--resume', input.sessionId] : input.persistSession ? [] : ['--no-session-persistence']),
    '--verbose', '--output-format', 'stream-json',
    ...(write ? ['--permission-mode', 'acceptEdits'] : ['--permission-mode', 'dontAsk', '--tools', 'Read,Glob,Grep']),
    ...(model ? ['--model', model] : []), ...(input.effort ? ['--effort', input.effort] : []), '--', prompt,
  ]
  throw new Error('Unknown CLI provider')
}

/** What one line of a CLI's JSON stream tells the pane. */
export type StreamFact = {
  doing?: string
  edited?: string[]
  read?: string[]
  symbol?: string
  text?: string
  finalText?: string
  tokens?: number
  model?: string
  error?: string
  premium?: number
  sessionId?: string
}

const readJunieEvent = (event: Record<string, any>): StreamFact => {
  const sessionId = typeof event.sessionId === 'string' ? event.sessionId : typeof event.session_id === 'string' ? event.session_id : undefined
  const base = sessionId ? { sessionId } : {}
  if (event.type === 'error') return { ...base, error: String(event.message ?? 'Junie failed') }
  if (event.type === 'step') return { ...base, doing: String(event.name ?? 'working') }
  if (event.type === 'result' && event.status === 'failed') return { ...base, error: String(event.errors?.[0] ?? 'Junie failed') }
  if (event.type === 'result') {
    // Junie 26.11 puts the answer in `result` and per-model usage in `llmUsage`.
    const finalText = [event.result, event.summary, event.message].find(t => typeof t === 'string')
    const usage = Array.isArray(event.llmUsage) ? event.llmUsage : []
    const tokens = usage.reduce((sum: number, u: Record<string, unknown>) => sum + Number(u.inputTokens ?? 0) + Number(u.cacheInputTokens ?? 0), 0)
    return { ...base, ...(finalText ? { finalText } : {}), ...(tokens ? { tokens } : {}) }
  }
  if (event.type === 'message' && event.role === 'assistant') return { ...base, text: event.text ?? event.content }
  return base
}

const WRITE_TOOL = /write|replace|edit|create|delete|move|rename|patch/i
const fileName = (path: string) => path.split('/').slice(-2).join('/')
const SYMBOL_RE =
  /(?:function\*?\s+|def\s+|class\s+|interface\s+|type\s+|func\s+|fn\s+|(?:export\s+)?(?:const|let|var)\s+)([A-Za-z_$][\w$]*)|^\s*(?:(?:public|private|protected|static|async|override)\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*[:{]/m
const snippetSymbol = (code: unknown): string | undefined => {
  if (typeof code !== 'string') return undefined
  const m = SYMBOL_RE.exec(code)
  const name = m?.[1] ?? m?.[2]
  return name && !/^(if|for|while|switch|catch|return)$/.test(name) ? name : undefined
}

// The file paths among a tool call's arguments.
const pathsIn = (params: Record<string, unknown>) =>
  Object.entries(params)
    .filter(([key, value]) => /file|path/i.test(key) && typeof value === 'string')
    .map(([, value]) => value as string)

const toolFact = (tool: string, params: Record<string, unknown>): StreamFact => {
  const paths = pathsIn(params)
  const kind = WRITE_TOOL.test(tool) ? 'edited' : 'read'
  const symbol = kind === 'edited'
    ? (WRITE_TOOL.test(tool) && /write_to_file|write_file|^write$/i.test(tool)
      ? 'whole file'
      : snippetSymbol(params.old_string ?? params.TargetContent ?? params.ReplacementContent ?? params.CodeContent ?? params.Replacement ?? params.new_string))
    : undefined
  return {
    doing: `${tool} ${paths.map(fileName).join(', ')}`.trim(),
    ...(paths.length > 0 ? { [kind]: paths } : {}),
    ...(symbol ? { symbol } : {}),
  }
}

export const codexModelRefused = (text: string) =>
  /model_not_in_accessible_catalog|model_not_found|model.*not supported when using Codex/i.test(text)

export const readStreamLine = (provider: OrchestraProvider, line: string): StreamFact => {
  let ev: Record<string, any>
  try {
    ev = JSON.parse(line)
  } catch {
    return {}
  }
  if (provider === 'codex') {
    const item = ev.item ?? {}
    if (ev.type === 'thread.started' && typeof ev.thread_id === 'string') return { sessionId: ev.thread_id }
    if (ev.type === 'turn.completed' && ev.usage) return { tokens: Number(ev.usage.input_tokens ?? 0) }
    if (ev.type === 'turn.failed' || ev.type === 'error') return { error: String(ev.error?.message ?? ev.message ?? 'failed') }
    if (item.type === 'command_execution') return { doing: `$ ${String(item.command ?? '').replace(/^\/bin\/\w+ -lc /, '')}` }
    if (item.type === 'file_change') {
      const paths = (item.changes ?? []).map((c: { path?: string }) => c.path).filter((p: unknown): p is string => typeof p === 'string')
      return { doing: `editing ${paths.map(fileName).join(', ')}`, edited: paths }
    }
    if (item.type === 'agent_message' && ev.type === 'item.completed') return { doing: `says: ${String(item.text ?? '')}`, finalText: String(item.text ?? '') }
    if (item.type && ev.type === 'item.started') return { doing: String(item.type).replace(/_/g, ' ') }
    return {}
  }
  if (provider === 'opencode') {
    const part = ev.part ?? {}
    const sid = typeof ev.sessionID === 'string' ? { sessionId: ev.sessionID } : {}
    if (ev.type === 'text' && typeof part.text === 'string') return { ...sid, doing: `says: ${part.text}`, finalText: part.text }
    if (ev.type === 'tool_use') return { ...sid, ...toolFact(String(part.tool ?? 'tool'), part.state?.input ?? {}) }
    if (ev.type === 'step_finish' && part.tokens) return { ...sid, tokens: Number(part.tokens.input ?? 0) + Number(part.tokens.cache?.read ?? 0) }
    if (ev.type === 'error') return { ...sid, error: String(ev.error?.data?.message ?? ev.error?.message ?? ev.error?.name ?? 'failed') }
    return sid
  }
  if (provider === 'copilot') {
    const d = ev.data ?? {}
    const sid = typeof d.sessionId === 'string' ? d.sessionId : typeof ev.sessionId === 'string' ? ev.sessionId : undefined
    const base = sid ? { sessionId: sid } : {}
    if (ev.type === 'session.auto_mode_resolved') return { ...base, model: d.chosenModel }
    if (ev.type === 'assistant.message') return { ...base, model: d.model, ...(d.content ? { doing: `says: ${d.content}`, finalText: String(d.content) } : {}) }
    if (ev.type === 'tool.execution_start') return { ...base, doing: String(d.toolTitle ?? d.toolName ?? 'tool') }
    if (ev.type === 'tool.execution_complete') {
      const paths = (d.fileEdits ?? []).map((f: { path?: string }) => f.path).filter((p: unknown): p is string => typeof p === 'string')
      return paths.length > 0 ? { ...base, doing: `edited ${paths.map(fileName).join(', ')}`, edited: paths } : base
    }
    if (ev.type === 'session.error' || ev.type === 'error') return { ...base, error: String(d.message ?? ev.message ?? 'failed') }
    if (ev.type === 'result') return { ...base, premium: Number(ev.usage?.premiumRequests ?? 0) }
    return base
  }
  if (provider === 'kimi') {
    // shortcut: seen so far are {role, content} lines; tool calls are read as OpenAI-style tool_calls.
    if (ev.role !== 'assistant') return ev.type === 'error' ? { error: String(ev.message ?? 'failed') } : {}
    const call = ev.tool_calls?.[0]?.function
    if (call) {
      let args: Record<string, unknown> = {}
      try {
        args = JSON.parse(call.arguments ?? '{}')
      } catch {}
      return toolFact(String(call.name ?? 'tool'), args)
    }
    const text = typeof ev.content === 'string' ? ev.content : Array.isArray(ev.content) ? ev.content.map((c: { text?: string }) => c?.text ?? '').join('') : ''
    return text ? { doing: `says: ${text}`, finalText: text } : {}
  }
  if (provider === 'gemini') {
    const sid = typeof ev.session_id === 'string' ? { sessionId: ev.session_id } : {}
    if (ev.type === 'init') return { ...sid, model: ev.model }
    if (ev.type === 'tool_use') return { ...sid, ...toolFact(String(ev.tool_name ?? 'tool'), ev.parameters ?? {}) }
    if (ev.type === 'message' && ev.role === 'assistant' && typeof ev.content === 'string') return { ...sid, text: ev.content }
    if (ev.type === 'result') return ev.status === 'success' ? { ...sid, tokens: ev.stats?.input_tokens } : { ...sid, error: String(ev.error?.message ?? ev.status ?? 'failed') }
    if (ev.type === 'error') return { ...sid, error: String(ev.message ?? 'failed') }
    return sid
  }
  if (provider === 'claude' || provider === 'qwen') {
    const sid = typeof ev.session_id === 'string' ? { sessionId: ev.session_id } : {}
    if (ev.type === 'system' && ev.subtype === 'init') return { ...sid, model: ev.model }
    if (ev.type === 'assistant') {
      const parts = Array.isArray(ev.message?.content) ? ev.message.content : []
      const call = parts.find((part: { type: string }) => part.type === 'tool_use')
      const text = parts.filter((part: { type: string; text?: string }) => part.type === 'text' && typeof part.text === 'string').map((p: { text: string }) => p.text).join('')
      return { ...sid, ...(call ? toolFact(String(call.name ?? 'tool'), call.input ?? {}) : {}), ...(text ? { text } : {}) }
    }
    if (ev.type === 'result') return ev.is_error ? { ...sid, error: String(ev.result ?? ev.errors?.[0] ?? ev.subtype) } : { ...sid, finalText: ev.result, tokens: ev.usage?.input_tokens }
    return sid
  }
  if (provider === 'junie') return readJunieEvent(ev)
  if (ev.event === 'init') return { model: ev.init?.model, ...(typeof ev.init?.conversation_id === 'string' ? { sessionId: ev.init.conversation_id } : {}) }
  if (ev.event === 'result') {
    const r = ev.result ?? {}
    // Print mode cannot ask: agy denies the tool, ends the turn and still reports SUCCESS with no answer.
    const tools = (Array.isArray(r.denied_actions) ? r.denied_actions : []).map((a: { display_name?: string; action?: string }) => a.display_name ?? a.action)
    const denied = tools.length > 0 ? `Antigravity stopped: ${tools.join(', ')} needs a person's approval. Use file tools only, or allow it in Antigravity's settings` : ''
    return {
      finalText: String(r.response ?? ''),
      ...(typeof r.conversation_id === 'string' ? { sessionId: r.conversation_id } : {}),
      ...(r.status && r.status !== 'SUCCESS' ? { error: String(r.error || r.status) } : denied && !r.response ? { error: denied } : {}),
    }
  }
  if (ev.event === 'error') return { error: String(ev.error?.message ?? ev.message ?? 'failed') }
  const step = ev.step_update
  if (step === undefined) return {}
  const fact: StreamFact = {}
  if (typeof step.conversation_id === 'string') fact.sessionId = step.conversation_id
  if (step.usage) fact.tokens = Number(step.usage.input_tokens ?? 0) + Number(step.usage.cache_read_tokens ?? 0)
  if (typeof step.text_delta === 'string') fact.text = step.text_delta
  if (step.tool_name && step.state === 'ACTIVE') Object.assign(fact, toolFact(step.tool_name, step.tool_info?.parameters ?? {}))
  return fact
}

export const CODEX_LIMITS = `setopt nullglob; for f in $HOME/.codex/sessions/*/*/*/rollout-*.jsonl(.om[1,30]); do l=$(grep '"rate_limits":{' "$f" | grep -v '"primary":null' | tail -1); [ -n "$l" ] && { print -r -- "$l"; exit 0 }; done; exit 1`

const windowKind = (minutes: number) =>
  minutes === 300 ? 'five_hour' : minutes === 10_080 ? 'seven_day' : minutes % 1440 === 0 ? `${minutes / 1440}d` : `${Math.round(minutes / 60)}h`

export const parseCodexLimits = (line: string, now: number): OrchestraQuota | undefined => {
  const ev = JSON.parse(line) as { timestamp?: string; payload?: { rate_limits?: any }; rate_limits?: any }
  const r = ev.payload?.rate_limits ?? ev.rate_limits
  if (!r) return undefined
  type W = { used_percent?: number; window_minutes?: number; resets_at?: number } | null
  const win = (w: W) =>
    w && typeof w.used_percent === 'number'
      ? [{ kind: windowKind(w.window_minutes ?? 0), percentUsed: w.used_percent, ...(w.resets_at ? { resetsAt: new Date(w.resets_at * 1000).toISOString() } : {}) }]
      : []
  const c = r.credits
  return {
    windows: [...win(r.primary), ...win(r.secondary)],
    ...(c?.unlimited ? { credits: 'unlimited credits' } : c?.has_credits ? { credits: `${c.balance} credits` } : {}),
    ...(r.plan_type ? { plan: String(r.plan_type) } : {}),
    source: '~/.codex/sessions (last Codex run)',
    at: Date.parse(ev.timestamp ?? '') || now,
  }
}

// shortcut: /copilot_internal/user is the endpoint GitHub's own editors read; undocumented, so a failure falls back to the mod's own count.
export const parseCopilotQuota = (json: string, now: number): OrchestraQuota | undefined => {
  const d = JSON.parse(json) as { copilot_plan?: string; quota_reset_date_utc?: string; quota_reset_date?: string; quota_snapshots?: Record<string, any> }
  const p = d.quota_snapshots?.premium_interactions
  if (!p) return undefined
  const reset = Date.parse(d.quota_reset_date_utc ?? d.quota_reset_date ?? '')
  return {
    windows: p.unlimited || !Number.isFinite(p.percent_remaining) ? [] : [{ kind: 'month', percentUsed: 100 - p.percent_remaining, ...iso(Number.isFinite(reset) ? reset : undefined) }],
    ...(p.unlimited ? { credits: 'unlimited premium requests' }
      : Number.isFinite(p.remaining) && Number.isFinite(p.entitlement) ? { credits: `${p.remaining}/${p.entitlement} premium requests left` } : {}),
    ...(d.copilot_plan ? { plan: d.copilot_plan } : {}),
    source: 'gh api /copilot_internal/user',
    at: now,
  }
}

// Runs a CLI's interactive screen in a hidden pseudo-terminal from the home folder, types its usage command, presses Enter
// and prints the screen as plain text. Exit 3: the screen showed a prompt (update, folder trust, sign-in) where Enter would
// do something else, so nothing was pressed. argv: ready-seconds command after-seconds cli args...
export const PTY_USAGE = String.raw`
import os, pty, re, select, signal, sys, time, fcntl, termios, struct
ready, text, after = float(sys.argv[1]), sys.argv[2], float(sys.argv[3])
argv = sys.argv[4:]
pid, fd = pty.fork()
if pid == 0:
    os.environ['TERM'] = 'xterm-256color'
    os.execvp(argv[0], argv)
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 50, 120, 0, 0))
buf = b''
def pump(most, quiet=None):
    global buf
    start = last = time.time()
    while time.time() - start < most:
        if quiet and time.time() - last > quiet and time.time() - start > 3:
            return
        r, _, _ = select.select([fd], [], [], 0.2)
        if not r:
            continue
        try:
            d = os.read(fd, 65536)
        except OSError:
            return
        if not d:
            return
        buf += d
        last = time.time()
        if b'\x1b[6n' in d:
            os.write(fd, b'\x1b[1;1R')
def plain(b):
    t = b.decode('utf-8', 'replace')
    t = re.sub(r'\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[=>78]', ' ', t)
    return re.sub(r'\s+', ' ', re.sub(r'[\x00-\x1f\x7f]', ' ', t))
def stop(code):
    sys.stdout.flush()
    try:
        os.killpg(pid, signal.SIGKILL)
    except OSError:
        os.kill(pid, signal.SIGKILL)
    os._exit(code)
pump(ready, 2.5)
m = re.search(r'update available|update now|updating|do you trust|trust this folder|confirm folder trust|sign in (?:to|with)|not logged in|log ?in required|press enter to continue', plain(buf), re.I)
if m:
    print('BLOCKED-PROMPT: ' + m.group(0))
    stop(3)
mark = len(buf)
os.write(fd, text.encode())
pump(1.5)
os.write(fd, b'\r')
pump(after, 3)
print(plain(buf[mark:]))
stop(0)
`

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/** "4:06 AM" or "2:53 AM on 25 Nov" (Codex /status), as the next such local time. */
const resetAt = (s: string, now: number) => {
  const t = /(\d{1,2}):(\d\d)\s*(?:([ap])\.?m)?/i.exec(s)
  if (!t) return undefined
  const pm = t[3]?.toLowerCase()
  const at = new Date(now)
  const day = /on (\d{1,2}) ([a-z]{3})/i.exec(s)
  if (day) at.setMonth(MONTHS.indexOf((day[2] ?? '').toLowerCase()), Number(day[1]))
  at.setHours((Number(t[1]) % (pm ? 12 : 24)) + (pm === 'p' ? 12 : 0), Number(t[2]), 0, 0)
  if (at.getTime() <= now) day ? at.setFullYear(at.getFullYear() + 1) : at.setDate(at.getDate() + 1)
  return at.getTime()
}

/** "163h 8m" from now. */
const refreshesIn = (s: string, now: number) => {
  const unit: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 }
  const ms = [...s.matchAll(/(\d+)\s*([dhms])/gi)].reduce((sum, [, n, u]) => sum + Number(n) * (unit[(u ?? '').toLowerCase()] ?? 0), 0)
  return ms > 0 ? now + ms : undefined
}

const iso = (ms: number | undefined) => (ms === undefined ? {} : { resetsAt: new Date(ms).toISOString() })

/** Codex /status: "5h limit: [...] 0% left (resets 4:06 AM)", "Weekly limit: [...] 74% left (resets 2:53 AM on 25 Nov)". */
export const parseCodexStatus = (text: string, now: number): OrchestraQuota | undefined => {
  const windows = new Map<string, OrchestraLimit>()
  for (const m of text.matchAll(/(5h|Weekly) limit:?\s*\[[^\]]*\]\s*(\d+(?:\.\d+)?)%\s*(left|used)?\s*\(resets ([^)]+)\)/gi)) {
    const kind = /^5h$/i.test(m[1] ?? '') ? 'five_hour' : 'seven_day'
    const pct = Number(m[2])
    windows.set(kind, { kind, percentUsed: (m[3] ?? 'left').toLowerCase() === 'used' ? pct : 100 - pct, ...iso(resetAt(m[4] ?? '', now)) })
  }
  if (windows.size === 0) return undefined
  const plan = /Account:\s*\S+\s*\(([^)]+)\)/.exec(text)?.[1]
  return { windows: [...windows.values()], ...(plan ? { plan } : {}), source: 'codex /status', at: now }
}

// "CLAUDE AND GPT MODELS" reads "Claude and GPT models", "GEMINI 4 ARGON" "Gemini 4 Argon".
const titleCase = (s: string) =>
  s.split(' ').map(w => (/^(AND|MODELS)$/.test(w) ? w.toLowerCase() : /^(GPT|AI|OSS)$/.test(w) ? w : w.charAt(0) + w.slice(1).toLowerCase())).join(' ')

/** Antigravity /usage: each group of models with its weekly and five-hour limit remaining, and the AI credits state. */
export const parseAgyUsage = (text: string, now: number): OrchestraQuota | undefined => {
  const start = text.lastIndexOf('Models & Quota')
  if (start < 0) return undefined
  const body = text.slice(start)
  const heads = [...body.matchAll(/\b((?:[A-Z0-9][A-Z0-9.-]* )*?(?:MODELS|ARGON|CARBON|NEON|HYDROGEN))\b/g)]
  const groups = heads.flatMap((h, i) => {
    const seg = body.slice((h.index ?? 0) + (h[0] ?? '').length, heads[i + 1]?.index ?? body.length)
    const name = titleCase(h[1] ?? '')
    const listed = /Models within this group:\s*(.+?)\s*(?=Weekly|Five Hour)/.exec(seg)?.[1]
    const windows = [...seg.matchAll(/(Weekly|Five Hour) Limit(?: Remaining)?\s*\[[^\]]*\]\s*([\d.]+)%\s*(?:Refreshes in ((?:\d+\s*[dhms]\s*)+))?/gi)].map(m => ({
      kind: /^five/i.test(m[1] ?? '') ? 'five_hour' : 'seven_day',
      // agy shows what is left; the pane and routing speak in used.
      percentUsed: Math.round((100 - Number(m[2])) * 100) / 100,
      ...iso(m[3] ? refreshesIn(m[3], now) : undefined),
    }))
    return windows.length > 0 ? [{ name, models: listed ? listed.split(/,\s*/) : [name], windows }] : []
  })
  if (groups.length === 0) return undefined
  const credits = [...text.matchAll(/AI:\s*([A-Za-z][A-Za-z ]{0,30}?)(?=\s*(?:·|│|\d|$))/g)].at(-1)?.[1]
  return { windows: [], groups, ...(credits ? { credits: `AI credits: ${credits.toLowerCase()}` } : {}), source: 'agy /usage', at: now }
}

/** Kimi /usage: only its "Plan usage" box is about the account. */
export const parseKimiUsage = (text: string, now: number): OrchestraQuota | undefined => {
  const i = text.lastIndexOf('Plan usage')
  if (i < 0) return undefined
  const note = (text.slice(i + 'Plan usage'.length).split(/╰/)[0]?.replace(/[│╭╮╯─]/g, ' ') ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
  return { windows: [], ...(note ? { note } : {}), source: 'kimi /usage', at: now }
}

