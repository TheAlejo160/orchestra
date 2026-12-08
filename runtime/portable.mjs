import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { homedir } from 'node:os'
import { access, mkdir, readFile, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { argvFor, codexModelRefused, EXTERNAL, PROVIDER_NAMES, PROVIDER_ORDER, readStreamLine, SUPPORTS_RESUME } from './providers.ts'
import { chooseRoute, effortInName, KINDS, TIERS } from './router.ts'
import { discover, quotaSnapshot } from './discovery.mjs'
import {
  ACCOUNT_WIDE_RE, condenseText, fileName, kindOfRefusal, LEAN_AGENT, oneLine,
  REFUSAL_RE, refusalKeys, resetIn, slug, symbolOf,
} from './text.ts'
import { atomicWrite, canonicalPath, claimPaths, claimSingle, listClaims, runId, runStatus, workspace } from './workspace.mjs'

const SUPPORTED_READ_MODES = ['claude', 'codex', 'agy', 'opencode', 'copilot', 'gemini', 'qwen']
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
const ROLE_GROUPS = {
  'orchestra:architect': 'Design', 'orchestra:builder': 'Build', 'orchestra:reviewer': 'Review',
  'orchestra:polisher': 'Polish', 'codex:codex-rescue': 'Build',
}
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
    return config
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

const autoGroup = (provider, write = true) => ROLE_GROUPS[provider] ?? (write ? 'Build' : 'Research')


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
  #blocksQueue = Promise.resolve()
  #touchesQueue = Promise.resolve()
  #eventsQueue = Promise.resolve()

  constructor({ root, host = 'terminal', config = {} }) {
    this.#root = root
    this.#host = host
    this.#config = config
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

  async #writeStateFile(name, data) {
    await mkdir(this.#stateDir, { recursive: true, mode: 0o700 })
    await atomicWrite(join(this.#stateDir, name), JSON.stringify(data))
  }

  async #readBlocks() {
    const now = Date.now()
    const raw = await this.#readStateFile('blocks.json', {})
    return Object.fromEntries(Object.entries(raw).filter(([, b]) => b && typeof b.until === 'number' && now < b.until))
  }

  #changeBlocks(mutate) {
    const done = this.#blocksQueue.catch(() => {}).then(async () => {
      const next = mutate(await this.#readBlocks())
      await this.#writeStateFile('blocks.json', next)
      return next
    })
    this.#blocksQueue = done
    return done
  }

  async #recordBlock(provider, model, errorText) {
    const line = String(errorText ?? '').split(/\n|; /).find(l => REFUSAL_RE.test(l) || (provider === 'codex' && codexModelRefused(l)))
    if (!line) return undefined
    const wide = ACCOUNT_WIDE_RE.test(line) && !(provider === 'codex' && codexModelRefused(line)) && !(provider === 'junie' && /lite-only/i.test(line))
    if (!wide && (!model || model === 'default')) return undefined
    const now = Date.now()
    const kind = kindOfRefusal(line)
    const until = resetIn(line, now) ?? now + (kind === 'limit' ? 2 : 72) * 3_600_000
    const reason = oneLine(line.replace(/^(error:\s*)+/i, ''), 90)
    const ids = provider === 'junie' ? ((await this.#inventory)?.find(p => p.id === provider)?.models ?? []).map(m => m.id) : []
    const keys = refusalKeys(provider, model, line, wide, ids)
    await this.#changeBlocks(blocks => ({ ...blocks, ...Object.fromEntries(keys.map(key => [key, { reason, until, kind, at: now }])) }))
    return wide ? 'provider' : 'model'
  }

  async #applyBlocksToProviders(providers) {
    const [blocks, now] = [await this.#readBlocks(), Date.now()]
    return providers.map(p => ({
      ...p,
      models: p.models.map(m => {
        const b = [blocks[`${p.id}:${m.id}`], blocks[p.id]].find(x => x && now < x.until)
        return b ? { ...m, blocked: b.reason, blockedUntil: b.until } : m
      }),
    }))
  }

  async #countPremium(n) {
    if (!Number.isFinite(n) || n <= 0) return
    const month = new Date().toISOString().slice(0, 7)
    const prev = await this.#readStateFile('copilot-usage.json', { month, used: 0 })
    const used = (prev.month === month ? prev.used : 0) + n
    await this.#writeStateFile('copilot-usage.json', { month, used })
  }

  async #premiumUsed() {
    const month = new Date().toISOString().slice(0, 7)
    const prev = await this.#readStateFile('copilot-usage.json', { month, used: 0 })
    return prev.month === month ? prev.used : 0
  }

  async #appendEvent(ws, ev) {
    const task = this.#eventsQueue.catch(() => {}).then(async () => {
      const list = await ws.readMeta('events', [])
      const next = [...list, { ...ev, at: Date.now(), text: oneLine(ev.text, 200) }].slice(-60)
      await ws.writeMeta('events', next)
      this.#emit('event', next.at(-1))
    })
    this.#eventsQueue = task
    return task
  }

  async #recordTouch(ws, filePath, agentId, role, symbol, meta = {}) {
    let canonical
    try { canonical = await canonicalPath(ws, filePath) } catch { return }
    const task = this.#touchesQueue.catch(() => {}).then(async () => {
      const all = await ws.readMeta('touches', {})
      const file = all[canonical] ?? {}
      const prev = file[agentId]
      const symbols = symbol && !(prev?.symbols ?? []).includes(symbol) ? [...(prev?.symbols ?? []), symbol].slice(-5) : (prev?.symbols ?? [])
      const nextRole = prev?.role === 'edits' ? 'edits' : role
      const next = { ...all, [canonical]: { ...file, [agentId]: { role: nextRole, symbols, label: meta.label, provider: meta.provider, updatedAt: Date.now() } } }
      const keys = Object.keys(next)
      const trimmed = keys.length > 80 ? Object.fromEntries(keys.slice(-80).map(k => [k, next[k]])) : next
      await ws.writeMeta('touches', trimmed)
    })
    this.#touchesQueue = task
    return task
  }

  async #effectiveSettings(ws) {
    const local = await ws.readMeta('settings', {})
    const profileName = local.profile ?? this.#config.profile?.name ?? 'balanced'
    const lean = local.lean !== undefined ? Boolean(local.lean) : true
    return {
      lean,
      profile: { ...this.#config.profile, name: profileName },
    }
  }

  async setSettings(patch = {}) {
    const ws = await workspace(this.#root, true)
    const prev = await ws.readMeta('settings', {})
    const next = { ...prev }
    if (patch.lean !== undefined) next.lean = Boolean(patch.lean)
    if (patch.profile !== undefined) {
      if (!['balanced', 'personal'].includes(patch.profile)) throw new Error('Unknown routing profile')
      next.profile = patch.profile
    }
    await ws.writeMeta('settings', next)
    this.#emit('settings', await this.#effectiveSettings(ws))
    return this.#effectiveSettings(ws)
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
        const snap = await quotaSnapshot(providers)
        await this.#reconcileQuotaBlocks(providers, snap)
        this.#emit('quota', snap)
        return snap
      })
    }
    return this.#quotas
  }

  async #reconcileQuotaBlocks(providers, snap) {
    const now = Date.now()
    for (const p of ['codex', 'copilot']) {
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
    const agyQuota = snap.agy
    const agyModels = providers.find(p => p.id === 'agy')?.models ?? []
    if (agyQuota?.groups && agyModels.length) {
      await this.#changeBlocks(blocks => {
        const next = { ...blocks }
        for (const g of agyQuota.groups) {
          const matching = agyModels.filter(m => g.models.some(name => slug(m.id).startsWith(slug(name))))
          const full = g.windows.filter(w => w.percentUsed >= 100 && w.resetsAt && Date.parse(w.resetsAt) > now)
          const last = full.map(w => Date.parse(w.resetsAt)).sort((a, b) => b - a)[0]
          for (const m of matching) {
            const key = `agy:${m.id}`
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

  route = async (args = {}, launch = false) => {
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
    const ws = await workspace(this.#root)
    const [providers, runs, blocks, settings] = await Promise.all([this.doctor(), ws.items('runs', 200), this.#readBlocks(), this.#effectiveSettings(ws)])
    const history = {}
    for (const run of runs) {
      if (!['failed', 'done'].includes(run.status)) continue
      const key = `${run.provider}:${run.requestedModel ?? run.model}:${run.tier}`
      const stat = history[key] ??= { runs: 0, failures: 0, accepted: 0, rejected: 0, blockedUntil: 0 }
      stat.runs++
      if (run.status === 'failed') stat.failures++
      if (run.feedback === 'accepted') stat.accepted++
      if (run.feedback === 'rejected') stat.rejected++
    }
    const latest = new Map(runs.filter(run => ['failed', 'done'].includes(run.status)).map(run => [`${run.provider}:${run.requestedModel ?? run.model}`, run]))
    const blocked = new Set([
      ...Object.keys(blocks),
      ...[...latest.entries()].filter(([, run]) => run.status === 'failed' && run.refused && Date.now() - run.finishedAt < 900_000).map(([k]) => k),
    ])
    const profile = { ...settings.profile, billing: { ...settings.profile?.billing } }
    for (const provider of providers) {
      if (provider.billing === 'metered') {
        profile.billing[provider.id] = 'metered'
        for (const model of provider.models) profile.billing[`${provider.id}:${model.id}`] = 'metered'
      }
    }
    const quota = args.refreshUsage ? await this.usage(true) : launch ? await this.usage() : await this.#quotas
    const result = chooseRoute(providers.flatMap(p => p.models), {
      ...args,
      host: PROVIDER_ORDER.includes(this.#host) ? this.#host : undefined,
      eligibleProviders: launch && args.write !== true ? SUPPORTED_READ_MODES : PROVIDER_ORDER,
    }, { profile, usage: quota, history, blocked: [...blocked] })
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
    const quota = (await this.#quotas) ?? {}
    const claudeLive = snapshot && snapshot.updatedAt && Date.now() - snapshot.updatedAt < 10 * 60_000 ? snapshot : null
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
      await this.#writeBoardLocked(ws).catch(() => {})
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
        modelCount: p.models.length,
        available: p.models.filter(m => !m.blocked).length,
        models: p.models,
        quota: quota[p.id] ?? (p.id === 'copilot' ? { windows: [], credits: `${premium} premium requests this month (counted)`, source: 'orchestra counter', at: Date.now() } : undefined),
      })),
      blocks,
      runs: hydratedRuns,
      claude: claudeLive,
      groups,
      claims,
      touches,
      events,
      notes,
      board: liveBoard,
      chats,
    }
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
      const groups = await ws.readMeta('groups', {})
      groups[name] = oneLine(input.text, 160)
      await ws.writeMeta('groups', groups)
      await this.#writeBoardLocked(ws)
      this.#emit('board', { action: 'group', group: name })
      return { ok: true, group: name, goal: groups[name] }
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
      await ws.pushInbox({ kind: 'note', ...note }).catch(() => {})
      await this.#appendEvent(ws, { kind: 'note', ...note })
      await this.#writeBoardLocked(ws)
      this.#emit('note', note)
    }
    const [boardText, notes, groups, claims, touches] = await Promise.all([
      ws.board(), ws.items('notes', 40), ws.readMeta('groups', {}), listClaims(ws), ws.readMeta('touches', {}),
    ])
    return { board: boardText, notes, groups, claims, touches }
  }

  async #writeBoardLocked(ws, overlayRun) {
    const current = await ws.board()
    if (current && !current.startsWith('# Orchestra board\n\nPortable Orchestra')) return
    const [diskRuns, notes, groups] = await Promise.all([ws.items('runs', 100), ws.items('notes', 30), ws.readMeta('groups', {})])
    const runs = overlayRun ? [...diskRuns.filter(r => r.id !== overlayRun.id), overlayRun] : diskRuns
    const groupLines = Object.entries(groups).map(([name, goal]) => `- **${oneLine(name, 40)}**: ${oneLine(goal, 140)}`)
    const body = runs.map(run =>
      `- ${runStatus(run)} · ${oneLine(run.label)} · ${run.provider}:${run.model} · ${run.id}${run.doing ? ` — ${oneLine(run.doing, 80)}` : ''}${run.report ? ` · ${run.report}` : ''}`,
    )
    const claims = runs
      .filter(run => ['running', 'queued'].includes(runStatus(run)))
      .flatMap(run => run.files.map(file => `- ${oneLine(file)} · ${oneLine(run.label)}`))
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

  #canLaunchNow(providerId) {
    const maxTotal = this.#config.concurrency?.total ?? DEFAULT_CONCURRENCY.total
    const maxPer = this.#config.concurrency?.[providerId] ?? this.#config.concurrency?.perProvider ?? DEFAULT_CONCURRENCY[providerId] ?? DEFAULT_CONCURRENCY.perProvider
    const total = [...this.#activeByProvider.values()].reduce((s, n) => s + n, 0)
    const mine = this.#activeByProvider.get(providerId) ?? 0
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

  #waitForSlot(run, acquired) {
    if (acquired || this.#tryAcquireSlot(run.provider)) return Promise.resolve(true)
    return new Promise(resolve => {
      const entry = {
        providerId: run.provider,
        cancelled: false,
        started: false,
        start: () => {
          entry.started = true
          this.#children.delete(run.id)
          resolve(true)
        },
      }
      this.#children.set(run.id, () => {
        if (entry.started) return
        entry.cancelled = true
        this.#children.delete(run.id)
        resolve(false)
      })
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
    const held = claims.filter(c => c.id !== run.id).map(c => `${c.file ?? c.hash.slice(0, 8)} (${c.label ?? c.id})`)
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
      throw new Error(`No eligible model. ${decision.excluded.slice(0, 4).join('; ')}${alternative ? `. Available alternative: ${alternative.provider}:${alternative.id}` : ''}`)
    }
    const { model, effort, reason, estimatedUsd, priceSource } = decision.selected
    if (decision.selected.billing === 'unknown') throw new Error('Declare the billing mode for this CLI or model before delegating.')
    if (decision.selected.billing === 'metered') throw new Error('Metered CLI routes are estimate-only. A token quote does not cap a CLI run.')

    const provider = (await this.doctor()).find(p => p.id === model.provider)
    const ws = await workspace(this.#root, true)
    const id = runId()
    const label = oneLine(args.label ?? `${model.provider} task`, 80)
    const group = oneLine(args.group ?? autoGroup(model.provider, args.write === true), 40)
    const release = await claimPaths(ws, files, id, { label })
    const reportPath = ws.path('reports', id)
    const rawPath = join(ws.dir, 'reports', `.${id}.output`)
    const acquired = this.#tryAcquireSlot(model.provider)
    const queued = !acquired
    const run = {
      id, pid: process.pid, provider: model.provider, model: model.id, requestedModel: model.id,
      effort: effort ?? 'default', reason, estimatedUsd, priceSource, files,
      group, label, tier: args.tier ?? 'medium',
      status: queued ? 'queued' : 'running',
      doing: queued ? 'queued (concurrency guard)' : 'starting',
      startedAt: Date.now(),
      reportTo: args.reportTo ? oneLine(args.reportTo, 40) : this.#host,
      review: args.review,
    }
    try {
      await this.#writeBoardLocked(ws, run)
      await ws.save('runs', id, run)
      await this.#appendEvent(ws, { kind: 'spawn', from: this.#host, to: label, text: `${PROVIDER_NAMES[model.provider]} · ${model.id} · ${oneLine(args.task, 80)}` })
      this.#emit('run', run)
    } catch (error) {
      if (acquired) { this.#releaseSlot(model.provider); this.#pumpQueue() }
      await release()
      throw error
    }

    const done = this.#runDelegated(ws, provider, run, args, reportPath, rawPath, release, onActivity, !args.model && !args.provider, acquired)
    return { run: { ...run }, done }
  }

  async #runDelegated(ws, provider, run, args, reportPath, rawPath, release, onActivity, autoSelected, acquired) {
    const proceed = await this.#waitForSlot(run, acquired)

    const trail = []
    if (!proceed) {
      run.status = 'stopped'
      run.detail = 'stopped while queued'
      run.finishedAt = Date.now()
      await release()
      await this.#writeBoardLocked(ws, run)
      await ws.save('runs', run.id, run)
      this.#emit('run', run)
      return run
    }

    try {
      run.status = 'running'
      run.doing = 'starting'
      await ws.save('runs', run.id, run)
      this.#emit('run', run)

      const prompt = await this.#buildExternalPrompt(ws, args, run, relative(ws.root, rawPath), false)
      const attempt = async (attemptModel, attemptEffort) => {
        const command = argvFor({
          provider: run.provider,
          model: attemptModel,
          effort: effortInName(attemptModel) ? undefined : attemptEffort,
          write: args.write === true,
          fast: args.fast,
        }, prompt, rawPath)
        return this.#execute(provider.path, command.slice(1), ws, run, trail, onActivity)
      }

      let result = await attempt(run.model, run.effort === 'default' ? undefined : run.effort)
      let raw = ['codex', 'junie'].includes(run.provider) ? (await ws.output(rawPath).catch(() => undefined)) ?? '' : ''
      let report = (raw.slice(0, 524_288) || result.final || result.text).trim()
      let failed = result.stopped || Boolean(result.error) || !report
      let refusedKind
      if (failed && !result.stopped) {
        refusedKind = await this.#recordBlock(run.provider, run.model, `${result.error}\n${result.stderr ?? ''}`)
      }

      // Single fallback retry on sibling model when safe (no edits made yet).
      if (refusedKind === 'model' && !args.retried && (args.allowFallback || autoSelected) && !result.editedAny) {
        const nextModel = await this.#pickFallback(run.provider, run.model, args.tier ?? 'medium')
        if (nextModel && nextModel.id !== run.model) {
          const prev = run.model
          run.model = nextModel.id
          run.effort = effortInName(nextModel.id) ?? (nextModel.efforts.includes(run.effort) ? run.effort : 'default')
          run.retriedFrom = prev
          run.doing = `retrying on ${nextModel.id}`
          await ws.save('runs', run.id, run)
          await this.#appendEvent(ws, { kind: 'note', from: run.label, text: `${prev} refused, retrying on ${nextModel.id}` })
          this.#emit('run', run)
          result = await attempt(run.model, run.effort === 'default' ? undefined : run.effort)
          raw = ['codex', 'junie'].includes(run.provider) ? (await ws.output(rawPath).catch(() => undefined)) ?? '' : ''
          report = (raw.slice(0, 524_288) || result.final || result.text).trim()
          failed = result.stopped || Boolean(result.error) || !report
          if (failed && !result.stopped) await this.#recordBlock(run.provider, run.model, `${result.error}\n${result.stderr ?? ''}`)
        }
      }

      run.status = result.stopped ? 'stopped' : result.error || !report ? 'failed' : 'done'
      run.refused = run.status === 'failed' && (REFUSAL_RE.test(result.error) || (run.provider === 'codex' && codexModelRefused(result.error)))
      run.detail = oneLine(result.error || (!report ? 'No final report' : ''), 240)
      run.report = relative(ws.root, reportPath)
      run.tokens = Number.isSafeInteger(result.tokens) && result.tokens >= 0 ? result.tokens : undefined
      run.sessionId = result.sessionId
      run.doing = run.status === 'done' ? 'done' : `${run.status}${run.detail ? `: ${oneLine(run.detail, 60)}` : ''}`
      if (result.premium) await this.#countPremium(result.premium)

      await atomicWrite(reportPath, [
        `# ${run.label} — ${run.status}`,
        '',
        `- Agent: ${PROVIDER_NAMES[run.provider]} · ${run.model} · effort ${run.effort}`,
        `- Group: ${run.group} · asked by ${this.#host} · for ${run.reportTo}`,
        ...(run.retriedFrom ? [`- Retried from: ${run.retriedFrom}`] : []),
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
        await ws.pushInbox({ kind: 'note', ...summaryNote }).catch(() => {})
      }
      await this.#appendEvent(ws, {
        kind: 'done',
        from: run.label,
        to: run.reportTo,
        text: `${run.status}, report ${fileName(run.report)}`,
      })

      if (args.review && args.review !== run.provider && run.status === 'done') {
        void this.start({
          provider: args.review,
          write: false,
          tier: 'medium',
          kind: 'review',
          group: run.group,
          label: `review-${run.label}`,
          reportTo: run.reportTo,
          task: `Review the work of "${run.label}" (${run.provider}:${run.model}). Read ${run.report}${args.files?.length ? ` and files ${args.files.join(', ')}` : ''}. Verify correctness, clean code/domain standards, and tests. Post verdict TO ${run.label}: ...`,
        }).catch(() => {})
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
        // Write BOARD.md overlay BEFORE saving the terminal run state so readers never see status=done with a stale board.
        await this.#writeBoardLocked(ws, run)
        await ws.save('runs', run.id, run)
        this.#emit('run', run)
      } finally {
        this.#releaseSlot(run.provider)
        this.#pumpQueue()
      }
    }
    return run
  }

  async #pickFallback(providerId, refusedId, tier) {
    const models = (await this.doctor()).find(p => p.id === providerId)?.models ?? []
    const open = models.filter(m => !m.blocked && m.id !== refusedId && !(providerId === 'agy' && m.id.startsWith('gemini-3.8-flash')))
    const preferred = (FALLBACK_FIRST[providerId] ?? []).map(id => open.find(m => m.id === id)).find(Boolean)
    if (preferred) return preferred
    return open.find(m => m.id.includes(tier === 'complex' ? 'high' : tier === 'small' ? 'low' : 'medium')) ?? open[0]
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
    const routeReq = {
      provider: providerReq === 'auto' ? undefined : providerReq,
      model: args.model ?? (providerReq === thread.provider ? thread.model : undefined),
      effort: args.effort ?? thread.effort,
      tier: args.tier ?? 'medium',
      kind: args.kind ?? 'research',
      write,
    }
    const decision = await this.route(routeReq, true)
    const picked = decision.selected ?? decision.alternatives[0]
    if (!picked) throw new Error(`No eligible model. ${decision.excluded.slice(0, 3).join('; ')}`)
    if (picked.billing === 'unknown') throw new Error(`Declare billing for ${picked.model.provider} before running.`)
    if (picked.billing === 'metered') throw new Error('Metered CLI routes are blocked from unbudgeted execution.')

    const provider = (await this.doctor()).find(p => p.id === picked.model.provider)
    const canResume = Boolean(thread.sessionId && thread.provider === picked.model.provider && SUPPORTS_RESUME.has(picked.model.provider))
    thread = {
      ...thread,
      provider: picked.model.provider,
      model: picked.model.id,
      effort: picked.effort ?? thread.effort ?? 'default',
      write,
      files,
      updatedAt: Date.now(),
      messages: [...thread.messages, { id: runId(), role: 'user', text: message, at: Date.now() }],
    }

    const id = runId()
    const release = await claimPaths(ws, write ? files : [], id, { label: `chat:${thread.title}` })
    const rawPath = join(ws.dir, 'reports', `.${id}.output`)
    const reportPath = ws.path('reports', id)
    const acquired = this.#tryAcquireSlot(thread.provider)
    const queued = !acquired
    const run = {
      id, pid: process.pid, provider: thread.provider, model: thread.model, requestedModel: thread.model,
      effort: thread.effort, reason: picked.reason, files: write ? files : [],
      group: 'Chat', label: oneLine(`chat:${thread.title}`, 80), tier: routeReq.tier,
      status: queued ? 'queued' : 'running', doing: queued ? 'queued (concurrency guard)' : 'starting',
      startedAt: Date.now(), chatId,
    }
    thread.activeRunId = id
    try {
      await ws.saveChat(chatId, thread)
      await this.#writeBoardLocked(ws, run)
      await ws.save('runs', id, run)
      this.#emit('chat', thread)
      this.#emit('run', run)
    } catch (error) {
      if (acquired) { this.#releaseSlot(thread.provider); this.#pumpQueue() }
      await release()
      throw error
    }

    const finishChat = async () => {
      const waitOk = await this.#waitForSlot(run, acquired)
      if (!waitOk) {
        run.status = 'stopped'
        run.finishedAt = Date.now()
        thread.activeRunId = undefined
        await release()
        await ws.saveChat(chatId, thread)
        await this.#writeBoardLocked(ws, run)
        await ws.save('runs', run.id, run)
        this.#emit('chat', thread)
        this.#emit('run', run)
        return { chat: thread, run }
      }
      const trail = []
      try {
        run.status = 'running'
        run.doing = 'thinking'
        await ws.save('runs', run.id, run)
        this.#emit('run', run)

        const contextPrefix = !canResume && thread.messages.length > 1
          ? `Previous conversation summary:\n${thread.messages.slice(-5, -1).map(m => `${m.role}: ${oneLine(m.text, 300)}`).join('\n')}\n\nNew user message:\n`
          : ''
        const prompt = await this.#buildExternalPrompt(ws, { task: `${contextPrefix}${message}`, write, files }, run, relative(ws.root, rawPath), true)
        const command = argvFor({
          provider: run.provider,
          model: run.model,
          effort: effortInName(run.model) ? undefined : (run.effort === 'default' ? undefined : run.effort),
          write,
          sessionId: canResume ? thread.sessionId : undefined,
          persistSession: true,
        }, prompt, rawPath)

        const result = await this.#execute(provider.path, command.slice(1), ws, run, trail, activity => {
          onEvent?.({ type: 'activity', chatId, runId: id, activity })
          this.#emit('stream', { chatId, runId: id, doing: activity })
        }, delta => {
          onEvent?.({ type: 'delta', chatId, runId: id, text: delta })
          this.#emit('stream', { chatId, runId: id, text: delta })
        })

        const raw = ['codex', 'junie'].includes(run.provider) ? (await ws.output(rawPath).catch(() => undefined)) ?? '' : ''
        const reply = (raw.slice(0, 524_288) || result.final || result.text).trim()
        run.status = result.stopped ? 'stopped' : result.error || !reply ? 'failed' : 'done'
        run.detail = oneLine(result.error || (!reply ? 'No response' : ''), 240)
        run.tokens = Number.isSafeInteger(result.tokens) && result.tokens >= 0 ? result.tokens : undefined
        run.sessionId = result.sessionId ?? thread.sessionId
        run.report = relative(ws.root, reportPath)
        run.doing = run.status === 'done' ? 'done' : run.status
        if (result.premium) await this.#countPremium(result.premium)
        if (run.status === 'failed' && !result.stopped) await this.#recordBlock(run.provider, run.model, `${result.error}\n${result.stderr ?? ''}`)

        await atomicWrite(reportPath, `# ${thread.title}\n\n- Provider: ${run.provider}:${run.model}\n\n## Message\n${message}\n\n## Reply\n${reply || run.detail}\n\n## Activity\n${trail.map(t => `- ${t}`).join('\n') || '- (none)'}\n`)

        thread.sessionId = result.sessionId ?? thread.sessionId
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
        thread.activeRunId = undefined
        thread.messages = [...thread.messages, { id: runId(), role: 'error', text: run.detail, at: Date.now() }]
      } finally {
        run.finishedAt = Date.now()
        try {
          await Promise.all([rawPath, ws.marker('stop', run.id), ws.marker('activity', run.id)].map(p => unlink(p).catch(() => {})))
          await release()
          await ws.saveChat(chatId, thread)
          await this.#writeBoardLocked(ws, run)
          await ws.save('runs', id, run)
          this.#emit('chat', thread)
          this.#emit('run', run)
        } finally {
          this.#releaseSlot(run.provider)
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
    const provider = providers.find(p => p.id === providerId)
    const model = provider?.models.find(m => m.id === modelId)
    if (!provider?.path || !model) return { error: `CLI ${providerId} did not advertise ${modelId}.` }
    // Real read-only workspace check so Antigravity always runs a genuine tool-enabled agent loop (ToS compliant).
    const prompt = providerId === 'agy'
      ? 'Inspect this workspace directory and list up to three file or folder names you observe in one short line.'
      : 'Reply with: OK'
    const cmd = argvFor({ provider: providerId, model: modelId, write: false, effort: model.efforts.includes('low') ? 'low' : undefined }, prompt)
    const ws = await workspace(this.#root)
    const run = { id: runId(), provider: providerId, model: modelId, label: `probe-${modelId}`, files: [] }
    const res = await this.#execute(provider.path, cmd.slice(1), ws, run, [], undefined, undefined, 90_000)
    if (!res.error && (res.final || res.text)) {
      await this.#changeBlocks(({ [`${providerId}:${modelId}`]: _, ...rest }) => rest)
      return { ok: true, provider: providerId, model: modelId }
    }
    const refused = await this.#recordBlock(providerId, modelId, `${res.error}\n${res.stderr ?? ''}`)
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

  #execute(path, args, ws, run, trail, onActivity, onDelta, timeoutMs = 10 * 60_000) {
    return new Promise(resolve => {
      const child = spawn(path, args, {
        cwd: ws.root,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        env: { ...process.env, ORCHESTRA_CHILD: '1', ORCHESTRA_RUN_ID: run.id },
      })
      const signal = name => {
        try { process.platform === 'win32' ? child.kill(name) : process.kill(-child.pid, name) } catch {}
      }
      const result = { text: '', final: '', error: '', stderr: '', stopped: false, tokens: undefined, premium: 0, sessionId: undefined, editedAny: false }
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
          const role = run.kind === 'review' ? 'audits' : run.kind === 'research' ? 'reads' : 'reads'
          for (const p of event.read) {
            updates = updates.then(() => this.#recordTouch(ws, p, run.id, role, undefined, { label: run.label, provider: run.provider })).catch(() => {})
          }
        }
        if (event.edited?.length) {
          result.editedAny = true
          for (const p of event.edited) {
            updates = updates.then(async () => {
              await claimSingle(ws, p, run.id, { label: run.label, pid: process.pid })
              await this.#recordTouch(ws, p, run.id, 'edits', event.symbol, { label: run.label, provider: run.provider })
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
    for (const entry of this.#queue) entry.cancelled = true
    this.#queue.length = 0
    for (const cancel of [...this.#children.values()]) cancel()
  }
}

export function portable(options) {
  return new OrchestraRuntime(options)
}
