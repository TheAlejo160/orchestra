import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { homedir } from 'node:os'
import { access, mkdir, readFile, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { argvFor, codexModelRefused, EXTERNAL, PROVIDER_NAMES, PROVIDER_ORDER, readStreamLine, SUPPORTS_RESUME } from './providers.ts'
import { chooseRoute, effortInName, KINDS, TIERS } from './router.ts'
import { DEFAULT_ACCOUNT, accountEnv, accountKey, accountOf, accountsOf, loginCommand, readAccounts } from './accounts.mjs'
import { discover, quotaSnapshot } from './discovery.mjs'
import {
  ACCOUNT_WIDE_RE, condenseText, fileName, kindOfRefusal, LEAN_AGENT, oneLine,
  REFUSAL_RE, refusalKeys, resetIn, slug, symbolOf,
} from './text.ts'
import { alive, atomicWrite, canonicalPath, claimPaths, claimSingle, listClaims, releaseRun, runId, runStatus, updateJson, workspace, writeBoard } from './workspace.mjs'
import { buildHandoff, continuation, redact, saveCheckpoint } from './handoff.mjs'

const SUPPORTED_READ_MODES = ['claude', 'codex', 'agy', 'opencode', 'copilot', 'gemini', 'qwen']
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
const DEFAULT_TIMEOUT_MINUTES = 30
const DEFAULT_CONCURRENCY = { total: 4, perProvider: 2, agy: 2 }
const FALLBACK_FIRST = {
  agy: ['gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low'],
  junie: ['junie-lite'],
}

function defaultStateDir() {
  if (process.env.ORCHESTRA_STATE_DIR) return process.env.ORCHESTRA_STATE_DIR
  if (process.env.ORCHESTRA_CONFIG) return dirname(process.env.ORCHESTRA_CONFIG)
  return join(homedir(), '.config', 'orchestra')
}

export async function loadConfig(file = join(homedir(), '.config', 'orchestra', 'config.json')) {
  try {
    const config = JSON.parse(await readFile(file, 'utf8'))
    if (!config || config.version !== 1) throw new Error('Expected Orchestra configuration version 1')
    for (const [provider, path] of Object.entries(config.executables ?? {})) {
      if (!PROVIDER_ORDER.includes(provider) || typeof path !== 'string' || !isAbsolute(path)) {
        throw new Error('CLI overrides require a supported provider and an absolute executable path')
      }
    }
    const profile = config.profile ?? {}
    if (profile.name && !['balanced', 'personal'].includes(profile.name)) throw new Error('Unknown routing profile')
    if (profile.maxEstimatedUsd !== undefined && !(Number.isFinite(profile.maxEstimatedUsd) && profile.maxEstimatedUsd >= 0)) {
      throw new Error('Invalid API budget')
    }
    if (profile.disabled !== undefined && (!Array.isArray(profile.disabled) || !profile.disabled.every(id => typeof id === 'string'))) {
      throw new Error('Invalid disabled providers or models')
    }
    for (const [tier, ids] of Object.entries(profile.prefer ?? {})) {
      if (!TIERS.includes(tier) || !Array.isArray(ids) || !ids.every(id => typeof id === 'string')) {
        throw new Error('Invalid model preferences')
      }
    }
    for (const billing of Object.values(profile.billing ?? {})) {
      if (!['free', 'subscription', 'metered', 'local', 'unknown'].includes(billing)) throw new Error('Invalid billing mode')
    }
    for (const price of Object.values(profile.pricing ?? {})) {
      if (!price || !Number.isFinite(price.inputPerMillion) || price.inputPerMillion < 0 ||
        !Number.isFinite(price.outputPerMillion) || price.outputPerMillion < 0 ||
        typeof price.source !== 'string' || !price.source) {
        throw new Error('Prices require non-negative USD rates and a source')
      }
    }
    if (config.concurrency !== undefined) {
      const { total, perProvider } = config.concurrency
      if (total !== undefined && (!Number.isInteger(total) || total < 1)) throw new Error('Invalid total concurrency limit')
      if (perProvider !== undefined && (!Number.isInteger(perProvider) || perProvider < 1)) throw new Error('Invalid per-provider concurrency limit')
    }
    const timeoutMinutes = config.timeoutMinutes === undefined ? DEFAULT_TIMEOUT_MINUTES : config.timeoutMinutes
    if (!Number.isInteger(timeoutMinutes) || timeoutMinutes < 1 || timeoutMinutes > 240) throw new Error('timeoutMinutes must be an integer from 1 to 240')
    return { ...config, timeoutMinutes, ...(config.accounts ? { accounts: readAccounts(config.accounts) } : {}) }
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    throw error
  }
}

async function layaShadow(setting, summary, route) {
  if (setting?.mode !== 'shadow' || typeof summary !== 'string' || !summary.trim() || !route.selected) return
  const candidates = [route.selected, ...route.alternatives].map(row => [`${row.model.provider}:${row.model.id}`, row.reason])
  if (candidates.length < 2) return
  try {
    const url = new URL(setting.url)
    if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password) throw new Error()
    const response = await fetch(new URL('/v1/systemone', url), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(1200),
      headers: { 'content-type': 'application/json', ...(process.env.ORCHESTRA_LAYA_KEY ? { authorization: `Bearer ${process.env.ORCHESTRA_LAYA_KEY}` } : {}) },
      body: JSON.stringify({
        state: oneLine(summary, 300),
        questions: { route: { type: 'choice', instructions: 'Which eligible route best fits the summarized task?', criteria: Object.fromEntries(candidates) } },
      }),
    })
    if (!response.ok) throw new Error()
    const answer = (await response.json()).answers?.route
    if (!candidates.some(([id]) => id === answer?.choice)) return { state: 'abstained' }
    return { state: 'shadow', choice: answer.choice, confidence: answer.answer_confidence ?? null, agreed: candidates[0][0] === answer.choice }
  } catch { return { state: 'unavailable' } }
}

const currentWindow = (w, now) => (w.resetsAt !== undefined && Date.parse(w.resetsAt) <= now ? { kind: w.kind, percentUsed: 0 } : w)

const modelKey = run => `${run.provider}:${run.requestedModel ?? run.model}`
const finished = run => ['done', 'failed'].includes(run.status)
const runnable = row => row && !['metered', 'unknown'].includes(row.billing)

function chatContext(messages) {
  const lines = []
  let budget = 4000
  for (let i = messages.length - 1; i >= 0 && budget > 20; i--) {
    const { role, text } = messages[i]
    const line = oneLine(`${role}: ${redact(text)}`, budget - 1)
    lines.push(line)
    budget -= line.length + 1
  }
  return lines.length ? `Previous conversation summary:\n${lines.reverse().join('\n')}\n\nNew user message:\n` : ''
}

const messagesIn = report =>
  [...String(report ?? '').matchAll(/^\s*TO\s+([^:\n]{1,80}):\s*([^\n]{1,500})$/gim)]
    .map(m => ({ to: (m[1] ?? '').trim(), text: (m[2] ?? '').trim() }))

/**
 * Portable multi-CLI Orchestra coordinator: manages discovery, quotas,
 * persistent refusal blocks, ToS-safe concurrency queues, file claims/touches,
 * board coordination, cross-provider reviews, and multi-turn CLI chats.
 */
export class OrchestraRuntime {
  #root
  #host
  #config
  #stateDir
  #children = new Map()
  #activeByProvider = new Map()
  #queue = []
  #listeners = new Set()
  #inventory
  #refreshed = 0
  #quotas
  #measured = 0

  constructor({ root, host = 'terminal', config = {} }) {
    this.#root = root
    this.#host = host
    this.#config = { timeoutMinutes: DEFAULT_TIMEOUT_MINUTES, ...config }
    this.#stateDir = defaultStateDir()
  }

  get root() { return this.#root }
  get host() { return this.#host }

  on(listener) {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #emit(type, payload) {
    const event = { type, ts: Date.now(), payload }
    for (const listener of this.#listeners) {
      try { listener(event) } catch {}
    }
  }

  async #readStateFile(name, fallback) {
    try { return JSON.parse(await readFile(join(this.#stateDir, name), 'utf8')) }
    catch { return fallback }
  }

  async #updateStateFile(name, fallback, mutate) {
    await mkdir(this.#stateDir, { recursive: true, mode: 0o700 })
    return updateJson(join(this.#stateDir, name), fallback, mutate)
  }

  #activeBlocks(raw) {
    const now = Date.now()
    return Object.fromEntries(Object.entries(raw).filter(([, b]) => b && typeof b.until === 'number' && now < b.until))
  }

  async #readBlocks() {
    return this.#activeBlocks(await this.#readStateFile('blocks.json', {}))
  }

  #changeBlocks(mutate) {
    return this.#updateStateFile('blocks.json', {}, blocks => mutate(this.#activeBlocks(blocks)))
  }

  async #recordBlock(provider, model, errorText, account) {
    const codexRefused = line => provider === 'codex' && codexModelRefused(line)
    const accountWide = line => ACCOUNT_WIDE_RE.test(line) && !codexRefused(line) && !(provider === 'junie' && /lite-only/i.test(line))
    const lines = String(errorText ?? '').split(/\n|; /).filter(line => REFUSAL_RE.test(line) || codexRefused(line))
    const line = lines.find(line => accountWide(line) || kindOfRefusal(line) === 'limit') ?? lines[0]
    if (!line) return undefined
    const wide = accountWide(line)
    const now = Date.now()
    const kind = kindOfRefusal(line)
    const until = resetIn(line, now) ?? now + (kind === 'limit' ? 2 : 72) * 3_600_000
    const reason = oneLine(line.replace(/^(error:\s*)+/i, ''), 90)
    const ids = provider === 'junie' ? ((await this.#inventory)?.find(p => p.id === provider)?.models ?? []).map(m => m.id) : []
    if (wide || (model && model !== 'default')) {
      const keys = refusalKeys(provider, model, line, wide, ids).map(key => accountKey(provider, account) + key.slice(provider.length))
      await this.#changeBlocks(blocks => ({ ...blocks, ...Object.fromEntries(keys.map(key => [key, { reason, until, kind, at: now }])) }))
    }
    return { scope: wide ? 'provider' : 'model', kind, reason }
  }

  async #applyBlocksToProviders(providers) {
    const [blocks, now] = [await this.#readBlocks(), Date.now()]
    return providers.map(p => ({
      ...p,
      models: p.models.map(m => {
        const b = [blocks[`${p.key}:${m.id}`], blocks[p.key]].find(x => x && now < x.until)
        return b ? { ...m, blocked: b.reason, blockedUntil: b.until } : m
      }),
    }))
  }

  async #countPremium(n) {
    if (!Number.isFinite(n) || n <= 0) return
    const month = new Date().toISOString().slice(0, 7)
    await this.#updateStateFile('copilot-usage.json', { month, used: 0 }, prev => ({
      month, used: (prev.month === month ? prev.used : 0) + n,
    }))
  }

  async #premiumUsed() {
    const month = new Date().toISOString().slice(0, 7)
    const prev = await this.#readStateFile('copilot-usage.json', { month, used: 0 })
    return prev.month === month ? prev.used : 0
  }

  async #appendEvent(ws, ev) {
    const event = { ...ev, at: Date.now(), text: oneLine(ev.text, 200) }
    await ws.updateMeta('events', [], list => [...list, event].slice(-60))
    this.#emit('event', event)
  }

  async #recordTouch(ws, filePath, agentId, role, symbol, meta = {}) {
    let canonical
    try { canonical = await canonicalPath(ws, filePath) } catch { return }
    await ws.updateMeta('touches', {}, all => {
      const file = all[canonical] ?? {}
      const prev = file[agentId]
      const symbols = symbol && !(prev?.symbols ?? []).includes(symbol) ? [...(prev?.symbols ?? []), symbol].slice(-5) : (prev?.symbols ?? [])
      const nextRole = prev?.role === 'edits' ? 'edits' : role
      const next = { ...all, [canonical]: { ...file, [agentId]: { role: nextRole, symbols, label: meta.label, provider: meta.provider, updatedAt: Date.now() } } }
      const keys = Object.keys(next)
      return keys.length > 80 ? Object.fromEntries(keys.slice(-80).map(k => [k, next[k]])) : next
    })
  }

  async #effectiveSettings(ws) {
    const local = await ws.readMeta('settings', {})
    const profileName = local.profile ?? this.#config.profile?.name ?? 'balanced'
    const lean = local.lean !== undefined ? Boolean(local.lean) : true
    // An account removed from the configuration falls back to the CLI's own sign-in.
    const accounts = Object.fromEntries(Object.entries(local.accounts ?? {})
      .filter(([provider, name]) => accountsOf(this.#config, provider).some(row => row.name === name)))
    return {
      lean,
      profile: { ...this.#config.profile, name: profileName },
      accounts,
    }
  }

  settings = async () => this.#effectiveSettings(await workspace(this.#root))

  /** The catalog row a model came from: provider and account. */
  #rowOf = (providers, { provider, account = DEFAULT_ACCOUNT }) => providers.find(p => p.id === provider && p.account === account)

  async setSettings(patch = {}) {
    const ws = await workspace(this.#root, true)
    if (patch.profile !== undefined && !['balanced', 'personal'].includes(patch.profile)) throw new Error('Unknown routing profile')
    if (patch.account !== undefined) {
      if (!PROVIDER_ORDER.includes(patch.account?.provider)) throw new Error('Unknown provider')
      accountOf(this.#config, patch.account.provider, patch.account.name)
    }
    await ws.updateMeta('settings', {}, prev => ({
      ...prev,
      ...(patch.lean !== undefined ? { lean: Boolean(patch.lean) } : {}),
      ...(patch.profile !== undefined ? { profile: patch.profile } : {}),
      ...(patch.account ? { accounts: { ...prev.accounts, [patch.account.provider]: patch.account.name } } : {}),
    }))
    const settings = await this.#effectiveSettings(ws)
    this.#emit('settings', settings)
    return settings
  }

  doctor = async (force = false) => {
    if (force || !this.#inventory || Date.now() - this.#refreshed > 120_000) {
      this.#refreshed = Date.now()
      this.#inventory = discover(this.#config, this.#root)
    }
    return this.#applyBlocksToProviders(await this.#inventory)
  }

  usage = async (force = false) => {
    if (force || !this.#quotas || Date.now() - this.#measured > 900_000) {
      this.#measured = Date.now()
      this.#quotas = (this.#inventory ?? discover(this.#config, this.#root)).then(async providers => {
        const snap = await quotaSnapshot(providers, this.#config)
        await this.#reconcileQuotaBlocks(providers, snap)
        // The next panel, in any host, starts from this reading instead of from nothing.
        if (Object.keys(snap).length) await this.#updateStateFile('quotas.json', {}, prev => ({ ...prev, ...snap })).catch(() => {})
        this.#emit('quota', snap)
        return snap
      })
    }
    return this.#quotas
  }

  async #lastQuotas() {
    const cutoff = Date.now() - 6 * 3_600_000
    return Object.fromEntries(Object.entries(await this.#readStateFile('quotas.json', {})).filter(([, quota]) => quota?.at > cutoff))
  }

  async #reconcileQuotaBlocks(providers, snap) {
    const now = Date.now()
    for (const p of providers.filter(row => ['codex', 'copilot'].includes(row.id)).map(row => row.key)) {
      const q = snap[p]
      if (!q) continue
      const full = q.windows?.find(w => w.percentUsed >= 100 && w.resetsAt && Date.parse(w.resetsAt) > now)
      if (full?.resetsAt) {
        await this.#changeBlocks(b => ({ ...b, [p]: { reason: `${full.kind} limit used up`, until: Date.parse(full.resetsAt), kind: 'limit', at: q.at } }))
      } else if (q.windows?.length && q.windows.every(w => currentWindow(w, now).percentUsed < 100)) {
        await this.#changeBlocks(b => {
          if (!b[p] || b[p].kind !== 'limit' || (b[p].at ?? Infinity) >= q.at) return b
          const { [p]: _, ...rest } = b
          return rest
        })
      }
    }
    for (const { key: agyKey, models: agyModels } of providers.filter(p => p.id === 'agy')) {
      const agyQuota = snap[agyKey]
      if (!agyQuota?.groups || !agyModels.length) continue
      await this.#changeBlocks(blocks => {
        const next = { ...blocks }
        for (const g of agyQuota.groups) {
          const matching = agyModels.filter(m => g.models.some(name => slug(m.id).startsWith(slug(name))))
          const full = g.windows.filter(w => w.percentUsed >= 100 && w.resetsAt && Date.parse(w.resetsAt) > now)
          const last = full.map(w => Date.parse(w.resetsAt)).sort((a, b) => b - a)[0]
          for (const m of matching) {
            const key = `${agyKey}:${m.id}`
            if (last !== undefined) {
              const w = full.find(x => Date.parse(x.resetsAt) === last)
              next[key] = { reason: `${g.name}: ${w.kind} limit used up`, until: last, kind: 'limit', at: now }
            } else if (next[key] && (next[key].kind ?? kindOfRefusal(next[key].reason)) !== 'refused') {
              delete next[key]
            }
          }
        }
        return next
      })
    }
  }

  route = async (args = {}, launch = false, excludedProviders = []) => {
    if (args.provider !== undefined && !PROVIDER_ORDER.includes(args.provider)) throw new Error('Unknown provider')
    if (args.kind !== undefined && !KINDS.includes(args.kind)) throw new Error('Unknown task kind')
    if (args.tier !== undefined && !TIERS.includes(args.tier)) throw new Error('Unknown task tier')
    if (args.effort !== undefined && !EFFORTS.includes(args.effort)) throw new Error('Unknown effort level')
    if (args.model !== undefined && (typeof args.model !== 'string' || !/^[\w.][\w./:-]{0,127}$/.test(args.model))) {
      throw new Error('Invalid model ID')
    }
    for (const key of ['contextTokens', 'maxOutputTokens']) {
      if (args[key] !== undefined && (!Number.isSafeInteger(args[key]) || args[key] < 0)) throw new Error('Invalid token estimate')
    }
    if (args.account !== undefined) {
      if (!args.provider) throw new Error('Name the provider of that account')
      accountOf(this.#config, args.provider, args.account)
    }
    const ws = await workspace(this.#root)
    const [rows, runs, blocks, settings] = await Promise.all([this.doctor(), ws.items('runs', 200), this.#readBlocks(), this.#effectiveSettings(ws)])
    // The router sees one account per provider: the one named, or the active one of this project.
    const accountFor = id => (id === args.provider && args.account) || settings.accounts[id] || DEFAULT_ACCOUNT
    const providers = rows.filter(row => row.account === accountFor(row.id))
    const own = key => {
      const row = providers.find(p => key === p.key || key.startsWith(`${p.key}:`))
      return row ? [row.id + key.slice(row.key.length)] : []
    }
    const history = {}
    const running = {}
    for (const run of runs) {
      if (['running', 'queued'].includes(runStatus(run))) running[run.provider] = (running[run.provider] ?? 0) + 1
    }
    const outcomes = runs.filter(finished).sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0))
    for (const run of outcomes) {
      const key = `${modelKey(run)}:${run.tier}`
      const stat = history[key] ??= { runs: 0, failures: 0, accepted: 0, rejected: 0, blockedUntil: 0 }
      stat.runs++
      if (run.status === 'failed') stat.failures++
      if (run.feedback === 'accepted') stat.accepted++
      if (run.feedback === 'rejected') stat.rejected++
    }
    const latest = new Map(outcomes.filter(run => (run.account ?? DEFAULT_ACCOUNT) === accountFor(run.provider)).map(run => [modelKey(run), run]))
    const blocked = new Set([
      ...Object.keys(blocks).flatMap(own),
      ...[...latest.entries()].filter(([, run]) => run.status === 'failed' && run.refused && Date.now() - run.finishedAt < 900_000).map(([k]) => k),
    ])
    const profile = { ...settings.profile, billing: { ...settings.profile?.billing } }
    for (const provider of providers) {
      if (provider.billing === 'metered') {
        profile.billing[provider.id] = 'metered'
        for (const model of provider.models) profile.billing[`${provider.id}:${model.id}`] = 'metered'
      }
    }
    const measured = (args.refreshUsage ? await this.usage(true) : launch ? await this.usage() : await this.#quotas) ?? await this.#lastQuotas()
    const quota = Object.fromEntries(providers.map(p => [p.id, measured[p.key]]).filter(([, usage]) => usage))
    const eligibleProviders = launch && args.write !== true ? SUPPORTED_READ_MODES : PROVIDER_ORDER
    const result = chooseRoute(providers.flatMap(p => p.models), {
      ...args,
      host: !excludedProviders.length && PROVIDER_ORDER.includes(this.#host) ? this.#host : undefined,
      eligibleProviders: eligibleProviders.filter(id => !excludedProviders.includes(id)),
    }, { profile, usage: quota, history, running, blocked: [...blocked] })
    return { ...result, laya: !launch && await layaShadow(this.#config.laya, args.summary, result) || undefined }
  }

  panel = async () => {
    const ws = await workspace(this.#root)
    const [providers, runs, notes, board, groups, touches, events, claims, snapshot, blocks, settings, chats, ui, premium] = await Promise.all([
      this.doctor(), ws.items('runs', 60), ws.items('notes', 40), ws.board(),
      ws.readMeta('groups', {}), ws.readMeta('touches', {}), ws.readMeta('events', []),
      listClaims(ws), ws.readMeta('snapshot', null), this.#readBlocks(),
      this.#effectiveSettings(ws), ws.chats(30), ws.readMeta('ui', null), this.#premiumUsed(),
    ])
    const quota = { ...await this.#lastQuotas(), ...await this.#quotas }
    const claudeLive = snapshot && snapshot.updatedAt && Date.now() - snapshot.updatedAt < 10 * 60_000 && (!snapshot.pid || alive(snapshot.pid)) ? snapshot : null
    let recoveredQueued = false
    const mergedRuns = await Promise.all(runs.map(async ({ pid, ...run }) => {
      const status = runStatus({ ...run, pid })
      if (run.status === 'queued' && status === 'interrupted') {
        recoveredQueued = true
        const recovered = { ...run, pid, status, doing: 'interrupted', finishedAt: run.finishedAt ?? Date.now() }
        await ws.save('runs', run.id, recovered).catch(() => {})
        run = { ...run, doing: recovered.doing, finishedAt: recovered.finishedAt }
      }
      return {
        ...run,
        status,
        activity: undefined,
        liveActivity: run.activity,
      }
    }))
    let liveBoard = board
    if (recoveredQueued) {
      await writeBoard(ws).catch(() => {})
      liveBoard = (await ws.board().catch(() => board)) ?? board
    }
    const hydratedRuns = await Promise.all(mergedRuns.map(async run => ({
      ...run,
      activity: (await ws.activity(run.id).catch(() => undefined)) ?? run.liveActivity,
    })))
    return {
      host: this.#host,
      cwd: ws.root,
      profile: settings.profile?.name ?? 'balanced',
      lean: settings.lean,
      decisionEngine: this.#config.laya?.mode === 'shadow' ? 'Laya shadow' : 'rules',
      uiUrl: ui?.url,
      concurrency: this.#concurrencyStatus(),
      providers: providers.filter(p => p.status !== 'missing').map(p => ({
        ...p,
        ...(p.account !== DEFAULT_ACCOUNT && p.status === 'unavailable' ? { login: loginCommand(this.#config, p.id, p.account) } : {}),
        isActive: p.account === (settings.accounts[p.id] ?? DEFAULT_ACCOUNT),
        modelCount: p.models.length,
        available: p.models.filter(m => !m.blocked).length,
        models: p.models,
        quota: quota[p.key] ?? (p.key === 'copilot' ? { windows: [], credits: `${premium} premium requests this month (counted)`, source: 'orchestra counter', at: Date.now() } : undefined),
      })),
      blocks,
      runs: hydratedRuns,
      // The session's own home tells which account its live limits belong to.
      claude: claudeLive && { ...claudeLive, home: undefined, account: accountsOf(this.#config, 'claude').find(row => row.home === (claudeLive.home || undefined))?.name },
      groups,
      claims,
      touches,
      events,
      notes,
      board: liveBoard,
      chats,
    }
  }

  handoff = async ({ action = 'read', from, budget, readers, goal, decisions, done, next, files } = {}) => {
    if (action === 'save') return saveCheckpoint(await workspace(this.#root, true), { host: this.#host, goal, decisions, done, next, files })
    if (action === 'read') {
      const ws = await workspace(this.#root)
      const { accounts } = await this.#effectiveSettings(ws)
      const home = Object.fromEntries(Object.entries(accounts).flatMap(([id, name]) => {
        const folder = accountOf(this.#config, id, name).home
        return folder ? [[id, id === 'agy' ? join(folder, '.gemini') : folder]] : []
      }))
      return buildHandoff(ws, { host: this.#host, from, budget, readers, home })
    }
    throw new Error('Unknown handoff action')
  }

  #concurrencyStatus() {
    const active = Object.fromEntries([...this.#activeByProvider.entries()].filter(([, n]) => n > 0))
    const totalActive = Object.values(active).reduce((s, n) => s + n, 0)
    return {
      activeTotal: totalActive,
      maxTotal: this.#config.concurrency?.total ?? DEFAULT_CONCURRENCY.total,
      activeByProvider: active,
      queued: this.#queue.filter(entry => !entry.cancelled).length,
    }
  }

  async #resolveRecipient(ws, to) {
    if (!to) return undefined
    const wanted = String(to).trim().toLowerCase()
    const [runs, groups] = await Promise.all([ws.items('runs', 50), ws.readMeta('groups', {})])
    const names = ['orchestrator', 'team', 'you', ...runs.map(r => r.label), ...runs.map(r => r.group), ...Object.keys(groups)]
    const exact = names.find(n => n && n.toLowerCase() === wanted)
    if (exact) return exact
    const partial = [...new Set(names.filter(n => n && (n.toLowerCase().includes(wanted) || wanted.includes(n.toLowerCase()))))]
    return partial.length === 1 ? partial[0] : oneLine(to, 40)
  }

  board = async (toOrInput, textArg) => {
    const input = typeof toOrInput === 'object' && toOrInput !== null
      ? toOrInput
      : { action: textArg !== undefined ? 'post' : 'read', to: toOrInput, text: textArg }
    const action = input.action ?? (input.text !== undefined ? 'post' : 'read')
    const ws = await workspace(this.#root, action !== 'read')
    if (action === 'group') {
      const name = oneLine(input.group, 40)
      if (!name || !input.text?.trim()) throw new Error('Group action requires group and text')
      const goal = oneLine(input.text, 160)
      await ws.updateMeta('groups', {}, groups => ({ ...groups, [name]: goal }))
      await writeBoard(ws)
      this.#emit('board', { action: 'group', group: name })
      return { ok: true, group: name, goal }
    }
    if (action === 'post' && input.text !== undefined) {
      if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 4000) {
        throw new Error('Board note must contain 1–4000 characters')
      }
      const to = await this.#resolveRecipient(ws, input.to ?? 'team')
      const condensed = condenseText(input.text, 'note')
      const note = {
        from: oneLine(input.from ?? this.#host, 40),
        to,
        text: condensed.text.slice(0, 600),
        ...(condensed.relayed ? { relayed: true } : {}),
        at: Date.now(),
      }
      await ws.save('notes', runId(), note)
      await this.#appendEvent(ws, { kind: 'note', ...note })
      await writeBoard(ws)
      this.#emit('note', note)
    }
    const [boardText, notes, groups, claims, touches] = await Promise.all([
      ws.board(), ws.items('notes', 40), ws.readMeta('groups', {}), listClaims(ws), ws.readMeta('touches', {}),
    ])
    return { board: boardText, notes, groups, claims, touches }
  }

  #canLaunchNow(slotKey) {
    const [providerId] = slotKey.split('@')
    const maxTotal = this.#config.concurrency?.total ?? DEFAULT_CONCURRENCY.total
    const maxPer = this.#config.concurrency?.[providerId] ?? this.#config.concurrency?.perProvider ?? DEFAULT_CONCURRENCY[providerId] ?? DEFAULT_CONCURRENCY.perProvider
    const total = [...this.#activeByProvider.values()].reduce((s, n) => s + n, 0)
    const mine = this.#activeByProvider.get(slotKey) ?? 0
    return total < maxTotal && mine < maxPer
  }

  #tryAcquireSlot(providerId) {
    if (!this.#canLaunchNow(providerId)) return false
    this.#activeByProvider.set(providerId, (this.#activeByProvider.get(providerId) ?? 0) + 1)
    return true
  }

  #releaseSlot(providerId) {
    const prev = this.#activeByProvider.get(providerId) ?? 0
    if (prev <= 1) this.#activeByProvider.delete(providerId)
    else this.#activeByProvider.set(providerId, prev - 1)
  }

  #waitForSlot(ws, run, acquired, deadline) {
    if (acquired || this.#tryAcquireSlot(accountKey(run.provider, run.account))) return Promise.resolve(true)
    return new Promise(resolve => {
      const clear = () => {
        clearInterval(poll)
        clearTimeout(timeout)
        this.#children.delete(run.id)
      }
      const entry = {
        providerId: accountKey(run.provider, run.account),
        cancelled: false,
        started: false,
        start: () => {
          entry.started = true
          clear()
          resolve(true)
        },
      }
      const cancel = () => {
        if (entry.started || entry.cancelled) return
        entry.cancelled = true
        clear()
        resolve(false)
      }
      const poll = setInterval(() => void access(ws.marker('stop', run.id)).then(cancel).catch(() => {}), 750)
      const timeout = deadline === undefined ? undefined : setTimeout(cancel, Math.max(0, deadline - Date.now()))
      this.#children.set(run.id, cancel)
      this.#queue.push(entry)
    })
  }

  #pumpQueue() {
    for (let i = 0; i < this.#queue.length; i++) {
      const entry = this.#queue[i]
      if (entry.cancelled) { this.#queue.splice(i--, 1); continue }
      if (this.#tryAcquireSlot(entry.providerId)) {
        this.#queue.splice(i--, 1)
        entry.start()
      }
    }
  }

  async #buildExternalPrompt(ws, args, run, reportRel, isChat = false) {
    const [notes, runs, groups, claims, settings] = await Promise.all([
      ws.items('notes', 15), ws.items('runs', 30), ws.readMeta('groups', {}), listClaims(ws), this.#effectiveSettings(ws),
    ])
    const held = claims.filter(c => c.id !== run.id && c.file).map(c => `${c.file} (${c.label ?? c.id})`)
    const live = runs.filter(r => r.id !== run.id && runStatus(r) === 'running').map(r => `${r.label} [${r.provider}] ${oneLine(r.task, 70)}`)
    const line = n => `${n.from}${n.to ? ` -> ${n.to}` : ''}: ${n.text}`
    const mine = notes.filter(n => n.to === run.label || n.to === run.group).map(line)
    const recent = notes.slice(-6).map(n => oneLine(line(n), 160))
    const goal = groups[run.group]
    const parts = [
      isChat
        ? `You are working inside workspace ${ws.root} as "${run.label}" (${PROVIDER_NAMES[run.provider]}).`
        : `You are "${run.label}", an external ${PROVIDER_NAMES[run.provider]} agent in group "${run.group}"${goal ? ` (goal: ${goal})` : ''} on a team working in ${ws.root}.`,
      args.task,
      args.write ? `Edit only these files: ${JSON.stringify(args.files)}.` : 'Read only. Do not modify files.',
      held.length ? `Files held by other active agents (do not edit): ${held.join(', ')}.` : '',
      live.length ? `Other active agents: ${live.join('; ')}.` : '',
      mine.length ? `Notes for you: ${mine.join(' | ')}.` : '',
      recent.length && !isChat ? `Recent board: ${recent.join(' | ')}.` : '',
      `Read .orchestra/BOARD.md if coordinating.${isChat ? '' : ` Return a concise Markdown report (## Summary, ## Files changed, ## How I checked it, ## Left undone or risky, ## Messages with "TO <name>: <msg>").`}`,
      ...(run.provider === 'junie' && !isChat ? [`Also write the final report to ${reportRel}.`] : []),
      'You are an Orchestra delegate. Do not launch other agents.',
      settings.lean ? LEAN_AGENT : '',
    ]
    return parts.filter(Boolean).join('\n\n')
  }

  async #validateReviewer(reviewer, author) {
    if (reviewer === author) throw new Error('Reviewer must use a different provider from the author')
    if (!SUPPORTED_READ_MODES.includes(reviewer)) throw new Error(`Reviewer ${reviewer} has no read-only mode`)
    const decision = await this.route({ provider: reviewer, kind: 'review', tier: 'medium', write: false }, true)
    if (!runnable(decision.selected)) throw new Error(`Reviewer ${reviewer} has no eligible unblocked model`)
  }

  start = async (args, onActivity) => {
    if (process.env.ORCHESTRA_CHILD === '1') throw new Error('Nested Orchestra delegation is disabled')
    if (typeof args.task !== 'string' || !args.task.trim() || args.task.length > 24_000) throw new Error('Supply a bounded task brief')
    if (args.write !== undefined && typeof args.write !== 'boolean') throw new Error('Invalid write mode')
    const files = args.files ?? []
    if (!Array.isArray(files) || files.length > 64 || !files.every(file => typeof file === 'string' && file.length && file.length <= 1024)) {
      throw new Error('Invalid file scope')
    }
    if (args.write && !files.length) throw new Error('Name the files this write task owns')
    if (!args.write && files.length) throw new Error('A read task does not claim write files')

    const decision = await this.route(args, true)
    if (decision.action === 'stay') throw new Error('Keep the small task in the host or explicitly select a provider')
    if (!decision.selected) {
      const alternative = decision.alternatives[0]?.model
      const used = args.provider && (args.account ?? (await this.settings()).accounts[args.provider] ?? DEFAULT_ACCOUNT)
      const others = args.provider ? accountsOf(this.#config, args.provider).map(row => row.name).filter(name => name !== used) : []
      throw new Error(`No eligible model. ${others.length ? `Other ${args.provider} accounts, if the person wants to use one: ${others.join(', ')}. ` : ''}${decision.excluded.slice(0, 4).join('; ')}${alternative ? `. Available alternative: ${alternative.provider}:${alternative.id}` : ''}`)
    }
    const { model, effort, reason, estimatedUsd, priceSource } = decision.selected
    if (decision.selected.billing === 'unknown') throw new Error('Declare the billing mode for this CLI or model before delegating.')
    if (decision.selected.billing === 'metered') throw new Error('Metered CLI routes are estimate-only. A token quote does not cap a CLI run.')
    if (args.review !== undefined) await this.#validateReviewer(args.review, model.provider)

    const provider = this.#rowOf(await this.doctor(), model)
    const ws = await workspace(this.#root, true)
    const id = runId()
    const label = oneLine(args.label ?? `${model.provider} task`, 80)
    const group = oneLine(args.group ?? (args.write ? 'Build' : 'Research'), 40)
    const release = await claimPaths(ws, files, id, { label })
    const reportPath = ws.path('reports', id)
    const rawPath = join(ws.dir, 'reports', `.${id}.output`)
    const acquired = this.#tryAcquireSlot(accountKey(model.provider, model.account))
    const queued = !acquired
    const run = {
      id, pid: process.pid, provider: model.provider, account: model.account, model: model.id, requestedModel: model.id,
      effort: effort ?? 'default', reason, estimatedUsd, priceSource, files,
      group, label, tier: args.tier ?? 'medium', kind: args.kind,
      status: queued ? 'queued' : 'running',
      doing: queued ? 'queued (concurrency guard)' : 'starting',
      startedAt: Date.now(),
      reportTo: args.reportTo ? oneLine(args.reportTo, 40) : this.#host,
      review: args.review,
    }
    try {
      await ws.save('runs', id, run)
      await writeBoard(ws, run)
      await this.#appendEvent(ws, { kind: 'spawn', from: this.#host, to: label, text: `${PROVIDER_NAMES[model.provider]} · ${model.id} · ${oneLine(args.task, 80)}` })
      this.#emit('run', run)
    } catch (error) {
      if (acquired) { this.#releaseSlot(accountKey(model.provider, model.account)); this.#pumpQueue() }
      await release()
      throw error
    }

    const done = this.#runDelegated(ws, provider, run, args, reportPath, rawPath, release, onActivity, acquired)
    return { run: { ...run }, done }
  }

  async #runDelegated(ws, provider, run, args, reportPath, rawPath, release, onActivity, acquired) {
    const proceed = await this.#waitForSlot(ws, run, acquired)

    const trail = []
    if (!proceed) {
      run.status = 'stopped'
      run.detail = 'stopped while queued'
      run.finishedAt = Date.now()
      await unlink(ws.marker('stop', run.id)).catch(() => {})
      await release()
      await ws.save('runs', run.id, run)
      await writeBoard(ws, run)
      this.#emit('run', run)
      return run
    }

    const slot = { provider: accountKey(run.provider, run.account) }
    try {
      run.status = 'running'
      run.doing = 'starting'
      await ws.save('runs', run.id, run)
      this.#emit('run', run)

      const { result, output: report, refusal } = await this.#runAttempts(ws, provider, run, args, rawPath, slot, trail, {
        allowFallback: args.allowFallback === true || (!args.model && !args.provider), onActivity,
      })

      run.status = result.stopped ? 'stopped' : result.error || !report ? 'failed' : 'done'
      run.refused = run.status === 'failed' && Boolean(refusal)
      run.detail = oneLine(result.error || (!report ? 'No final report' : ''), 240)
      run.report = relative(ws.root, reportPath)
      run.tokens = Number.isSafeInteger(result.tokens) && result.tokens >= 0 ? result.tokens : undefined
      run.sessionId = result.sessionId
      run.doing = run.status === 'done' ? 'done' : `${run.status}${run.detail ? `: ${oneLine(run.detail, 60)}` : ''}`

      await atomicWrite(reportPath, [
        `# ${run.label} — ${run.status}`,
        '',
        `- Agent: ${PROVIDER_NAMES[run.provider]}${run.account ? ` (account ${run.account})` : ''} · ${run.model} · effort ${run.effort}`,
        `- Group: ${run.group} · asked by ${this.#host} · for ${run.reportTo}`,
        ...(run.retriedFrom ? [`- Retried from: ${run.retriedFrom}`] : []),
        ...(run.switchedFrom ? [`- Continued from: ${run.switchedFrom}`] : []),
        ...(run.detail ? [`- Detail: ${run.detail}`] : []),
        '',
        '## Task',
        args.task,
        '',
        report || '(No report)',
        '',
        '## Activity',
        trail.length ? trail.map(t => `- ${t}`).join('\n') : '- (none)',
        ...(result.stderr?.trim() && run.status === 'failed' ? ['', '## stderr (tail)', '```', result.stderr.trim().slice(-1500), '```'] : []),
        '',
      ].join('\n'))

      if (run.status === 'done') {
        for (const msg of messagesIn(report)) {
          const to = await this.#resolveRecipient(ws, msg.to)
          await ws.save('notes', runId(), { from: run.label, to, text: msg.text, at: Date.now() })
        }
        const condensed = condenseText(report, 'report')
        const summaryNote = {
          from: run.label,
          to: run.reportTo,
          text: `Report: ${run.report}. ${condensed.text}`,
          ...(condensed.relayed ? { relayed: true } : {}),
          at: Date.now(),
        }
        await ws.save('notes', runId(), summaryNote)
      }
      await this.#appendEvent(ws, {
        kind: 'done',
        from: run.label,
        to: run.reportTo,
        text: `${run.status}, report ${fileName(run.report)}`,
      })

      if (args.review && run.status === 'done') {
        try {
          if (args.review === run.provider) throw new Error('Reviewer must use a different provider from the author')
          await this.start({
            provider: args.review,
            write: false,
            tier: 'medium',
            kind: 'review',
            group: run.group,
            label: `review-${run.label}`,
            reportTo: run.reportTo,
            task: `Review the work of "${run.label}" (${run.provider}:${run.model}). Read ${run.report}${args.files?.length ? ` and files ${args.files.join(', ')}` : ''}. Verify correctness, clean code/domain standards, and tests. Post verdict TO ${run.label}: ...`,
          })
        } catch (error) {
          const note = { from: run.label, to: run.reportTo, text: `Review could not start on ${args.review}: ${oneLine(error.message, 140)}`, at: Date.now() }
          await ws.save('notes', runId(), note)
          await this.#appendEvent(ws, { kind: 'note', ...note })
          this.#emit('note', note)
        }
      }
    } catch (error) {
      run.status = 'failed'
      run.detail = oneLine(error.message, 240)
      run.doing = `failed: ${oneLine(error.message, 60)}`
    } finally {
      run.finishedAt = Date.now()
      try {
        await Promise.all([rawPath, ws.marker('stop', run.id), ws.marker('activity', run.id)].map(p => unlink(p).catch(() => {})))
        await release()
        await ws.save('runs', run.id, run)
        await writeBoard(ws, run)
        this.#emit('run', run)
      } finally {
        if (slot.provider) this.#releaseSlot(slot.provider)
        this.#pumpQueue()
      }
    }
    return run
  }

  async #runAttempts(ws, provider, run, args, rawPath, slot, trail, options) {
    const deadline = Date.now() + this.#config.timeoutMinutes * 60_000
    const edited = new Set()
    const stopRequested = () => access(ws.marker('stop', run.id)).then(() => true, () => false)
    let task = args.task
    let sessionId = options.sessionId
    for (;;) {
      const context = sessionId ? '' : (options.context ?? '')
      const prompt = await this.#buildExternalPrompt(ws, { ...args, task: context + task }, run, relative(ws.root, rawPath), options.chat)
      // Last thing before the launch: a stop that arrives while the prompt is built counts too.
      if (await stopRequested()) return { result: { stopped: true, error: 'stopped' }, output: '', sessionId }
      const timeout = deadline - Date.now()
      if (timeout <= 0) return { result: { error: 'time limit exceeded' }, output: '', sessionId }
      const command = argvFor({
        provider: run.provider,
        model: run.requestedModel,
        effort: effortInName(run.requestedModel) || run.effort === 'default' ? undefined : run.effort,
        write: args.write === true,
        fast: args.fast,
        sessionId,
        persistSession: options.chat,
      }, prompt, rawPath)
      const startedAt = Date.now()
      const result = await this.#execute(provider.path, command.slice(1), ws, run, trail, options.onActivity, options.onDelta, timeout)
      if (result.premium && !run.account) await this.#countPremium(result.premium)
      for (const file of result.edited) edited.add(file)
      const raw = ['codex', 'junie'].includes(run.provider) ? (await ws.output(rawPath).catch(() => undefined)) ?? '' : ''
      const output = (raw.slice(0, 524_288) || result.final || result.text).trim()
      const refusal = !result.stopped && (result.error || !output)
        ? await this.#recordBlock(run.provider, run.requestedModel, `${result.error}\n${result.stderr ?? ''}`, run.account)
        : undefined
      if (!refusal || !options.allowFallback || run.switchedFrom) return { result, output, refusal, sessionId }

      const crossing = refusal.scope === 'provider' || refusal.kind === 'limit'
      let next
      if (crossing) {
        const { tier, kind, write, contextTokens, maxOutputTokens } = args
        const decision = await this.route({ tier, kind, write, contextTokens, maxOutputTokens }, true, [run.provider])
        const choices = [decision.selected, ...decision.alternatives].filter(runnable)
        next = choices.find(row => row.model.provider !== args.review) ?? choices[0]
      } else if (!options.chat && !run.retriedFrom && !args.retried && !result.editedAny) {
        next = await this.#pickFallback(run, args)
      }
      if (!next) return { result, output, refusal, sessionId }
      // Choosing the next model takes a while, and the person may have stopped the run meanwhile.
      if (await stopRequested()) return { result: { ...result, stopped: true, error: 'stopped' }, output, sessionId }

      const previous = modelKey(run)
      const attemptId = runId()
      await ws.save('runs', attemptId, {
        id: attemptId, attemptOf: run.id, label: run.label, group: run.group, provider: run.provider, account: run.account,
        model: run.model, requestedModel: run.requestedModel, tier: run.tier, kind: run.kind, effort: run.effort,
        files: [], status: 'failed', refused: true, detail: refusal.reason, startedAt, finishedAt: Date.now(),
      })
      await unlink(rawPath).catch(error => { if (error.code !== 'ENOENT') throw error })
      if (crossing) {
        task = continuation({
          task: args.task, from: previous, to: `${next.model.provider}:${next.model.id}`, reason: refusal.reason,
          trail, edited: [...edited], partial: output,
        })
        run.switchedFrom = previous
        provider = this.#rowOf(await this.doctor(), next.model)
        this.#releaseSlot(slot.provider)
        slot.provider = undefined
        if (this.#tryAcquireSlot(provider.key)) slot.provider = provider.key
        this.#pumpQueue()
      } else {
        run.retriedFrom = run.requestedModel
      }
      sessionId = undefined
      run.provider = next.model.provider
      run.account = next.model.account
      run.model = next.model.id
      run.requestedModel = next.model.id
      run.effort = next.effort ?? 'default'
      if (crossing) {
        run.reason = next.reason
        run.estimatedUsd = next.estimatedUsd
        run.priceSource = next.priceSource
        run.activity = undefined
      }
      run.status = slot.provider ? 'running' : 'queued'
      run.doing = slot.provider ? `continuing on ${modelKey(run)}` : `queued for ${run.provider} continuation`
      await ws.save('runs', run.id, run)
      await writeBoard(ws, run)
      await this.#appendEvent(ws, { kind: 'note', from: run.label, text: `${previous} refused, continuing on ${modelKey(run)}` })
      this.#emit('run', run)
      if (!slot.provider) {
        if (!await this.#waitForSlot(ws, run, false, deadline)) {
          const stopped = Date.now() < deadline
          return { result: { stopped, error: stopped ? 'stopped while queued' : 'time limit exceeded' }, output: '' }
        }
        slot.provider = accountKey(run.provider, run.account)
        run.status = 'running'
        run.doing = `continuing on ${modelKey(run)}`
        await ws.save('runs', run.id, run)
        await writeBoard(ws, run)
        this.#emit('run', run)
      }
    }
  }

  /** Another model of the same account. It goes through the router, so the profile and billing rules hold. */
  async #pickFallback(run, { kind, write, contextTokens, maxOutputTokens }) {
    const { provider, account, tier, requestedModel } = run
    const models = this.#rowOf(await this.doctor(), run)?.models ?? []
    const open = id => id !== requestedModel && models.some(m => m.id === id && !m.blocked)
    const request = { provider, account: account ?? DEFAULT_ACCOUNT, tier, kind, write, contextTokens, maxOutputTokens }
    const { selected, alternatives } = await this.route(request, true)
    const suggested = [selected, ...alternatives].filter(row => row?.model.provider === provider).map(row => row.model.id)
    // Any open model beats failing: the ones for this tier first, then the rest.
    for (const model of new Set([...(FALLBACK_FIRST[provider] ?? []), ...suggested, ...models.map(m => m.id)])) {
      if (!open(model)) continue
      const { selected: route } = await this.route({ ...request, model }, true)
      if (runnable(route)) return route
    }
  }

  /**
   * Sends a message in an interactive multi-turn CLI conversation thread.
   * Uses the CLI's official unmodified binary & native --resume session ID.
   */
  chat = async (args = {}, onEvent) => {
    if (process.env.ORCHESTRA_CHILD === '1') throw new Error('Nested Orchestra delegation is disabled')
    const message = typeof args.message === 'string' ? args.message.trim() : ''
    if (!message || message.length > 24_000) throw new Error('Message must be 1–24000 characters')
    const ws = await workspace(this.#root, true)
    const chatId = args.chatId ? String(args.chatId) : runId()
    let thread = (args.chatId ? await ws.loadChat(chatId) : null) ?? {
      id: chatId,
      title: oneLine(args.title ?? message, 60),
      provider: args.provider,
      model: args.model,
      effort: args.effort,
      write: args.write === true,
      files: Array.isArray(args.files) ? args.files : [],
      sessionId: undefined,
      messages: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }

    const write = args.write !== undefined ? Boolean(args.write) : thread.write
    const files = Array.isArray(args.files) ? args.files : thread.files
    if (write && !files.length) throw new Error('Write mode requires explicit file scope (files)')

    const providerReq = args.provider ?? thread.provider
    const autoSelected = !args.model && (args.provider === 'auto' || (!args.provider && (thread.autoSelected ?? !thread.provider)))
    const routeReq = {
      provider: providerReq === 'auto' ? undefined : providerReq,
      account: args.account ?? (providerReq === thread.provider ? thread.pinnedAccount : undefined),
      model: args.model ?? (providerReq === thread.provider ? thread.model : undefined),
      effort: args.effort ?? (providerReq === thread.provider && thread.effort !== 'default' ? thread.effort : undefined),
      tier: args.tier ?? 'medium',
      kind: args.kind ?? 'research',
      write,
    }
    let decision = await this.route(routeReq, true)
    // What the last turn used is out of quota: an automatic chat goes on elsewhere, like a run does.
    if (!decision.selected && autoSelected && !args.account && thread.messages.length) {
      const { tier, kind } = routeReq
      const elsewhere = await this.route({ tier, kind, write }, true, [thread.provider])
      if (runnable(elsewhere.selected)) decision = elsewhere
    }
    const picked = decision.selected
    if (!picked) throw new Error(`No eligible model. ${decision.excluded.slice(0, 3).join('; ')}`)
    if (picked.billing === 'unknown') throw new Error(`Declare billing for ${picked.model.provider} before running.`)
    if (picked.billing === 'metered') throw new Error('Metered CLI routes are blocked from unbudgeted execution.')

    const provider = this.#rowOf(await this.doctor(), picked.model)
    const canResume = Boolean(thread.sessionId && thread.provider === picked.model.provider && thread.account === picked.model.account && SUPPORTS_RESUME.has(picked.model.provider))
    const previousMessages = thread.messages
    thread = {
      ...thread,
      provider: picked.model.provider,
      account: picked.model.account,
      // An account name belongs to one provider: it does not follow the chat to another.
      pinnedAccount: !routeReq.provider || routeReq.provider === picked.model.provider ? routeReq.account : undefined,
      model: picked.model.id,
      effort: picked.effort ?? 'default',
      write,
      files,
      autoSelected,
      sessionId: canResume ? thread.sessionId : undefined,
      updatedAt: Date.now(),
      messages: [...thread.messages, { id: runId(), role: 'user', text: message, at: Date.now() }],
    }

    const id = runId()
    const release = await claimPaths(ws, write ? files : [], id, { label: `chat:${thread.title}` })
    const rawPath = join(ws.dir, 'reports', `.${id}.output`)
    const reportPath = ws.path('reports', id)
    const acquired = this.#tryAcquireSlot(accountKey(thread.provider, thread.account))
    const queued = !acquired
    const run = {
      id, pid: process.pid, provider: thread.provider, account: thread.account, model: thread.model, requestedModel: thread.model,
      effort: thread.effort, reason: picked.reason, files: write ? files : [],
      group: 'Chat', label: oneLine(`chat:${thread.title}`, 80), tier: routeReq.tier, kind: routeReq.kind,
      status: queued ? 'queued' : 'running', doing: queued ? 'queued (concurrency guard)' : 'starting',
      startedAt: Date.now(), chatId,
    }
    thread.activeRunId = id
    try {
      await ws.saveChat(chatId, thread)
      await ws.save('runs', id, run)
      await writeBoard(ws, run)
      this.#emit('chat', thread)
      this.#emit('run', run)
    } catch (error) {
      if (acquired) { this.#releaseSlot(accountKey(thread.provider, thread.account)); this.#pumpQueue() }
      await release()
      throw error
    }

    const finishChat = async () => {
      const waitOk = await this.#waitForSlot(ws, run, acquired)
      if (!waitOk) {
        run.status = 'stopped'
        run.finishedAt = Date.now()
        thread.activeRunId = undefined
        await unlink(ws.marker('stop', run.id)).catch(() => {})
        await release()
        await ws.saveChat(chatId, thread)
        await ws.save('runs', run.id, run)
        await writeBoard(ws, run)
        this.#emit('chat', thread)
        this.#emit('run', run)
        return { chat: thread, run }
      }
      const trail = []
      const slot = { provider: accountKey(run.provider, run.account) }
      try {
        run.status = 'running'
        run.doing = 'thinking'
        await ws.save('runs', run.id, run)
        this.#emit('run', run)

        const { result, output: reply, refusal, sessionId } = await this.#runAttempts(ws, provider, run, {
          ...routeReq, task: message, files,
        }, rawPath, slot, trail, {
          chat: true,
          allowFallback: args.allowFallback === true || autoSelected,
          sessionId: thread.sessionId,
          context: chatContext(previousMessages),
          onActivity: activity => {
            onEvent?.({ type: 'activity', chatId, runId: id, activity })
            this.#emit('stream', { chatId, runId: id, doing: activity })
          },
          onDelta: delta => {
            onEvent?.({ type: 'delta', chatId, runId: id, text: delta })
            this.#emit('stream', { chatId, runId: id, text: delta })
          },
        })

        run.status = result.stopped ? 'stopped' : result.error || !reply ? 'failed' : 'done'
        run.refused = run.status === 'failed' && Boolean(refusal)
        run.detail = oneLine(result.error || (!reply ? 'No response' : ''), 240)
        run.tokens = Number.isSafeInteger(result.tokens) && result.tokens >= 0 ? result.tokens : undefined
        run.sessionId = result.sessionId ?? sessionId
        run.report = relative(ws.root, reportPath)
        run.doing = run.status === 'done' ? 'done' : run.status
        const switched = run.switchedFrom ? `\n- Continued from: ${run.switchedFrom}` : ''
        await atomicWrite(reportPath, `# ${thread.title}\n\n- Provider: ${run.provider}:${run.model}${switched}\n\n## Message\n${message}\n\n## Reply\n${reply || run.detail}\n\n## Activity\n${trail.map(t => `- ${t}`).join('\n') || '- (none)'}\n`)

        thread.sessionId = run.sessionId
        thread.activeRunId = undefined
        thread.updatedAt = Date.now()
        thread.messages = [
          ...thread.messages,
          {
            id: runId(),
            role: run.status === 'done' ? 'assistant' : 'error',
            text: reply || run.detail || 'No response',
            provider: run.provider,
            model: run.model,
            tokens: run.tokens,
            steps: trail.slice(-12),
            report: run.report,
            at: Date.now(),
          },
        ]
      } catch (error) {
        run.status = 'failed'
        run.detail = oneLine(error.message, 240)
        if (run.switchedFrom) thread.sessionId = undefined
        thread.activeRunId = undefined
        thread.messages = [...thread.messages, { id: runId(), role: 'error', text: run.detail, at: Date.now() }]
      } finally {
        if (run.switchedFrom) thread.pinnedAccount = undefined
        thread.provider = run.provider
        thread.account = run.account
        thread.model = run.requestedModel
        thread.effort = run.effort
        run.finishedAt = Date.now()
        try {
          await Promise.all([rawPath, ws.marker('stop', run.id), ws.marker('activity', run.id)].map(p => unlink(p).catch(() => {})))
          await release()
          await ws.saveChat(chatId, thread)
          await ws.save('runs', id, run)
          await writeBoard(ws, run)
          this.#emit('chat', thread)
          this.#emit('run', run)
        } finally {
          if (slot.provider) this.#releaseSlot(slot.provider)
          this.#pumpQueue()
        }
      }
      return { chat: thread, run }
    }

    const done = finishChat()
    return { chat: thread, run: { ...run }, done }
  }

  probe = async (providerId, modelId) => {
    if (!providerId || !modelId) return { error: 'Select both provider and model to probe.' }
    if (!EXTERNAL.includes(providerId)) return { error: 'Unknown external provider.' }
    if (providerId === 'junie') return { error: 'Junie print mode has no read-only probe. Use doctor.' }
    const providers = await this.doctor(true)
    const account = (await this.settings()).accounts[providerId]
    const provider = this.#rowOf(providers, { provider: providerId, account })
    const model = provider?.models.find(m => m.id === modelId)
    if (!provider?.path || !model) return { error: `CLI ${providerId} did not advertise ${modelId}.` }
    // Real read-only workspace check so Antigravity always runs a genuine tool-enabled agent loop (ToS compliant).
    const prompt = providerId === 'agy'
      ? 'Inspect this workspace directory and list up to three file or folder names you observe in one short line.'
      : 'Reply with: OK'
    const cmd = argvFor({ provider: providerId, model: modelId, write: false, effort: model.efforts.includes('low') ? 'low' : undefined }, prompt)
    const ws = await workspace(this.#root)
    const run = { id: runId(), provider: providerId, account: model.account, model: modelId, label: `probe-${modelId}`, files: [] }
    const res = await this.#execute(provider.path, cmd.slice(1), ws, run, [], undefined, undefined, 90_000)
    if (res.editedAny) await releaseRun(ws, run.id)
    if (!res.error && (res.final || res.text)) {
      await this.#changeBlocks(({ [`${provider.key}:${modelId}`]: _, ...rest }) => rest)
      return { ok: true, provider: providerId, model: modelId }
    }
    const refused = await this.#recordBlock(providerId, modelId, `${res.error}\n${res.stderr ?? ''}`, model.account)
    return { ok: false, provider: providerId, model: modelId, refused: Boolean(refused), detail: oneLine(res.error || res.stderr || 'no output', 140) }
  }

  stop = async id => {
    const ws = await workspace(this.#root)
    const run = await ws.load('runs', id)
    if (!run || !['running', 'queued'].includes(runStatus(run))) {
      throw new Error('Run is not active')
    }
    if (this.#children.has(id)) this.#children.get(id)()
    else await atomicWrite(ws.marker('stop', id), '')
    return { id, status: 'stopping' }
  }

  feedback = async (id, verdict) => {
    if (!['accepted', 'rejected'].includes(verdict)) throw new Error('Invalid feedback verdict')
    const ws = await workspace(this.#root)
    const run = await ws.load('runs', id)
    if (!run || run.status !== 'done') throw new Error('Feedback requires a completed report')
    await ws.save('runs', id, { ...run, feedback: verdict })
    this.#emit('run', { ...run, feedback: verdict })
    return { id, verdict }
  }

  #execute(path, args, ws, run, trail, onActivity, onDelta, timeoutMs) {
    return new Promise(resolve => {
      const child = spawn(path, args, {
        cwd: ws.root,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        env: { ...accountEnv(this.#config, run.provider, run.account), ORCHESTRA_CHILD: '1', ORCHESTRA_RUN_ID: run.id },
      })
      const signal = name => {
        try { process.platform === 'win32' ? child.kill(name) : process.kill(-child.pid, name) } catch {}
      }
      const result = { text: '', final: '', error: '', stderr: '', stopped: false, tokens: undefined, premium: 0, sessionId: undefined, editedAny: false, edited: new Set() }
      let updates = Promise.resolve()
      let lastAt = 0
      let killTimer
      let drainTimer
      let settled = false
      let lines
      function cancel(reason) {
        if (killTimer) return
        result.stopped = reason === 'stopped'
        result.error = reason
        signal('SIGTERM')
        killTimer = setTimeout(() => signal('SIGKILL'), 1500)
      }
      const finish = code => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        clearTimeout(killTimer)
        clearTimeout(drainTimer)
        clearInterval(poll)
        lines?.close()
        child.stdout?.destroy()
        child.stderr?.destroy()
        this.#children.delete(run.id)
        if (code !== 0) result.error ||= result.stderr.trim() || `CLI exited with status ${code}`
        void updates.then(() => resolve(result))
      }
      this.#children.set(run.id, () => cancel('stopped'))
      const timer = setTimeout(() => cancel('time limit exceeded'), timeoutMs)
      const poll = setInterval(() => {
        void access(ws.marker('stop', run.id)).then(() => cancel('stopped')).catch(() => {})
      }, 750)
      child.stderr.setEncoding('utf8').on('data', value => { result.stderr = (result.stderr + value).slice(-4_096) })
      let lineBytes = 0
      child.stdout.on('data', chunk => {
        if (killTimer) return
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        if (lineBytes + buf.length <= 524_288) {
          const lastNl = buf.lastIndexOf(0x0a)
          lineBytes = lastNl === -1 ? lineBytes + buf.length : buf.length - lastNl - 1
          return
        }
        let pos = 0
        while (pos < buf.length) {
          const nl = buf.indexOf(0x0a, pos)
          if (nl === -1) {
            lineBytes += buf.length - pos
            if (lineBytes > 524_288) {
              cancel('provider event exceeded the output limit')
              lines?.close()
              child.stdout.destroy()
            }
            return
          }
          lineBytes += nl - pos
          if (lineBytes > 524_288) {
            cancel('provider event exceeded the output limit')
            lines?.close()
            child.stdout.destroy()
            return
          }
          lineBytes = 0
          pos = nl + 1
        }
      })
      lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
      lines.on('line', line => {
        if (killTimer) return
        if (line.length > 524_288) { cancel('provider event exceeded the output limit'); return }
        const event = readStreamLine(run.provider, line)
        if (event.error && !result.error) result.error = String(event.error)
        if (event.finalText) result.final = String(event.finalText).slice(0, 524_288)
        if (event.text) {
          result.text = (result.text + event.text).slice(0, 524_288)
          onDelta?.(event.text)
        }
        if (event.model) run.model = oneLine(event.model, 128)
        if (event.tokens !== undefined) result.tokens = event.tokens
        if (event.premium) result.premium += event.premium
        if (event.sessionId) result.sessionId = event.sessionId
        if (event.read?.length) {
          const role = run.kind === 'review' ? 'audits' : 'reads'
          for (const p of event.read) {
            updates = updates.then(() => this.#recordTouch(ws, p, run.id, role, undefined, { label: run.label, provider: run.provider })).catch(() => {})
          }
        }
        if (event.edited?.length) {
          result.editedAny = true
          for (const p of event.edited) {
            updates = updates.then(async () => {
              const file = await canonicalPath(ws, p)
              result.edited.add(file)
              await claimSingle(ws, file, run.id, { label: run.label, pid: process.pid })
              await this.#recordTouch(ws, file, run.id, 'edits', event.symbol, { label: run.label, provider: run.provider })
            }).catch(() => {})
          }
        }
        if (event.doing) {
          const doing = oneLine(event.doing, 160)
          if (trail.at(-1) !== doing) trail.push(doing)
          if (trail.length > 40) trail.shift()
          if (Date.now() - lastAt >= 500) {
            lastAt = Date.now()
            run.activity = oneLine(event.doing)
            onActivity?.(run.activity)
            const activity = run.activity
            updates = updates.then(() => atomicWrite(ws.marker('activity', run.id), activity)).catch(() => {})
          }
        }
      })
      child.on('error', error => {
        result.error ||= error.message
        finish(null)
      })
      child.on('exit', code => {
        if (settled || drainTimer) return
        drainTimer = setTimeout(() => finish(code), 200)
      })
      child.on('close', code => finish(code))
    })
  }

  shutdown = () => {
    for (const cancel of [...this.#children.values()]) cancel()
    this.#queue.length = 0
  }
}

export function portable(options) {
  return new OrchestraRuntime(options)
}
