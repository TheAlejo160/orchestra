import { createInterface } from 'node:readline'
import { spawn } from 'node:child_process'
import { access, readFile, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { homedir } from 'node:os'
import { DEFAULT_ACCOUNT, accountEnv, accountKey, accountsOf } from './accounts.mjs'
import { PROVIDER_NAMES, PROVIDER_ORDER, autoModel, parseCodexModels, parseAgyModels, parseOpencodeModels,
  parseJunieModels, parseKimiModels, parseCopilotQuota, parseCodexLimits, parseCodexStatus,
  parseAgyUsage, parseKimiUsage, PTY_USAGE } from './providers.ts'

export async function executable(command) {
  const paths = isAbsolute(command) ? [command] : (process.env.PATH ?? '').split(delimiter)
    .filter(isAbsolute).map(dir => join(dir, command))
  for (const path of paths) {
    try {
      await access(path, constants.X_OK)
      if ((await stat(path)).isFile()) return path
    } catch {}
  }
}

export function capture(argv, { cwd, timeout = 10_000, stdin = '', env = process.env } = {}) {
  return new Promise(resolve => {
    const child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: 'pipe' })
    const limit = 4 * 1024 * 1024
    let stdout = ''
    let stderr = ''
    let status = ''
    const timer = setTimeout(() => { status = 'timed out'; child.kill('SIGKILL') }, timeout)
    child.stdout.setEncoding('utf8').on('data', data => {
      stdout += data
      if (stdout.length > limit) { status = 'response too large'; child.kill('SIGKILL') }
    })
    child.stderr.setEncoding('utf8').on('data', data => { stderr = (stderr + data).slice(-4_096) })
    child.stdin.on('error', () => {}).end(stdin)
    child.on('error', err => { status = err.code ?? 'failed to start' })
    child.on('close', code => {
      clearTimeout(timer)
      resolve({ ok: code === 0 && !status, stdout: stdout.slice(0, limit), stderr, status, code })
    })
  })
}

const definitions = {
  claude: { args: ['auth', 'status'], parse: text => {
    const auth = JSON.parse(text)
    return auth.loggedIn ? ['haiku', 'sonnet', 'opus', 'fable'].map(id => ({
      ...autoModel('claude'), id, name: id, efforts: ['low', 'medium', 'high'],
    })) : []
  } },
  codex: { args: ['debug', 'models'], parse: parseCodexModels },
  agy: { args: ['models'], parse: parseAgyModels },
  opencode: { args: ['models'], parse: parseOpencodeModels },
  junie: { args: ['list-models'], parse: parseJunieModels },
  copilot: { args: ['--version'], parse: () => [autoModel('copilot')] },
  kimi: { args: ['--version'], parse: async (_, env) => parseKimiModels(await readFile(join(env.KIMI_CODE_HOME || join(homedir(), '.kimi-code'), 'config.toml'), 'utf8')) },
  qwen: { args: ['--help'], parse: text => autoIfHeadless('qwen', text) },
  gemini: { args: ['--help'], parse: text => autoIfHeadless('gemini', text) },
}

function autoIfHeadless(provider, help) {
  return ['--prompt', '--approval-mode', 'stream-json'].every(flag => help.includes(flag)) ? [autoModel(provider)] : []
}

/** One row per provider and account; the CLI's own sign-in comes first. */
export async function discover(config = {}, cwd = homedir()) {
  return Promise.all(PROVIDER_ORDER.flatMap(id => accountsOf(config, id).map(async ({ name: account, plan }) => {
    const path = await executable(config.executables?.[id] ?? id)
    const env = accountEnv(config, id, account)
    const base = { id, key: accountKey(id, account), account, ...(plan ? { plan } : {}), name: PROVIDER_NAMES[id], path, models: [] }
    if (!path) return { ...base, status: 'missing' }
    const argv = [path, ...definitions[id].args]
    const result = await capture(argv, { cwd, env })
    if (!result.ok) {
      const failure = result.status || (/library not loaded/i.test(result.stderr) ? 'missing shared library'
        : /not logged|sign in|unauthori[sz]ed|authenticate/i.test(result.stderr + result.stdout) || id === 'claude' ? 'sign-in required'
        : /operation not permitted|permission denied/i.test(result.stderr) ? 'permission denied' : `exit ${result.code}`)
      return { ...base, status: 'unavailable', detail: failure }
    }
    const now = Date.now()
    let models = []
    try {
      models = (await definitions[id].parse(result.stdout, env)).map(m => ({ ...m, ...(account === DEFAULT_ACCOUNT ? {} : { account }), source: [id, ...argv.slice(1)].join(' '), verifiedAt: now }))
    } catch {}
    if (id === 'codex') {
      const auth = await capture([path, 'login', 'status'], { cwd, env })
      if (!auth.ok) return { ...base, status: 'unavailable', detail: 'sign-in not confirmed' }
      if (/API key/i.test(auth.stdout + auth.stderr)) return { ...base, status: 'catalog', detail: 'API key billing', models, billing: 'metered' }
    }
    if (id === 'claude' && /"authMethod"\s*:\s*"[^"]*api/i.test(result.stdout)) return { ...base, status: 'catalog', detail: 'API key billing', models, billing: 'metered' }
    return { ...base, models, status: models.length ? 'catalog' : 'installed', detail: models.length ? 'execution depends on account access' : 'no model catalog confirmed' }
  })))
}

/** Usage by account key (`codex`, `codex@work`). */
export async function quotaSnapshot(providers, config = {}) {
  const envOf = provider => accountEnv(config, provider.id, provider.account)
  const python = await executable('python3')
  const screen = async (provider, command, parse, extra = []) => {
    if (!provider.path || !python || provider.status !== 'catalog') return
    const result = await capture([python, '-I', '-', '12', command, '8', provider.path, ...extra],
      { cwd: homedir(), timeout: 25_000, stdin: PTY_USAGE, env: envOf(provider) })
    return result.ok ? parse(result.stdout, Date.now()) : undefined
  }
  const copilot = async provider => {
    // gh reports its own signed-in user, which is not the one of an added account.
    if (!provider.path || (provider.account ?? DEFAULT_ACCOUNT) !== DEFAULT_ACCOUNT) return
    const gh = await executable('gh')
    const result = gh && await capture([gh, 'api', '/copilot_internal/user'], { cwd: homedir() })
    return result?.ok ? parseCopilotQuota(result.stdout, Date.now()) : undefined
  }
  const codex = async provider => {
    if (provider.status !== 'catalog' || provider.billing === 'metered') return
    const limits = await codexRateLimits(provider.path, envOf(provider))
    if (limits) {
      const q = parseCodexLimits(JSON.stringify({ rate_limits: {
        primary: codexWindow(limits.primary), secondary: codexWindow(limits.secondary),
        credits: limits.credits ? { unlimited: limits.credits.unlimited, has_credits: limits.credits.hasCredits, balance: limits.credits.balance } : null,
      } }), Date.now())
      if (q) return { ...q, source: 'codex app-server account/rateLimits/read' }
    }
    return screen(provider, '/status', parseCodexStatus, ['-c', 'check_for_update_on_startup=false'])
  }
  const readers = {
    codex,
    agy: provider => screen(provider, '/usage', parseAgyUsage),
    kimi: provider => screen(provider, '/usage', parseKimiUsage),
    copilot,
  }
  const rows = await Promise.all(providers.map(async provider => {
    try { return [provider.key ?? provider.id, await readers[provider.id]?.(provider)] }
    catch { return [provider.key ?? provider.id, undefined] }
  }))
  return Object.fromEntries(rows.filter(([, usage]) => usage))
}

function codexRateLimits(path, env) {
  return new Promise(resolve => {
    const child = spawn(path, ['app-server'], { cwd: homedir(), stdio: 'pipe', env })
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    const timer = setTimeout(() => finish(), 8000)
    let done = false
    function finish(limits) {
      if (done) return
      done = true
      clearTimeout(timer)
      lines.close()
      child.stdin.end()
      child.kill('SIGTERM')
      resolve(limits)
    }
    const send = message => child.stdin.write(JSON.stringify(message) + '\n')
    child.stderr.resume()
    child.stdin.on('error', () => finish())
    child.on('error', () => finish())
    child.on('close', () => finish())
    lines.on('line', line => {
      if (line.length > 1_000_000) return finish()
      try {
        const reply = JSON.parse(line)
        if (reply.id === 1 && reply.result) {
          send({ method: 'initialized' })
          send({ id: 2, method: 'account/rateLimits/read' })
        } else if (reply.id === 1 || reply.id === 2) finish(reply.result?.rateLimits)
      } catch {}
    })
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'orchestra', version: '1' } } })
  })
}

function codexWindow(window) {
  return window ? { used_percent: window.usedPercent, window_minutes: window.windowDurationMins, resets_at: window.resetsAt } : null
}
