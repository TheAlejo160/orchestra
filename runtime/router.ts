import type { OrchestraModel, OrchestraProvider, OrchestraQuota } from '../types/index.d.ts'

/** Extracts a model line and version, ignoring embedded reasoning-effort suffixes. */
const lineOf = (id: string) => {
  const base = id.replace(/-(minimal|low|medium|high|xhigh|max|ultra)$/, '')
  const claude = /^(?:claude-)?(opus|sonnet|haiku|fable|mythos)-(\d+(?:-\d+)*)$/.exec(base)
  if (claude) return { line: `claude-${claude[1]}`, version: (claude[2] ?? '').split('-').map(Number) }
  const m = /^(.*?)-(\d+(?:\.\d+)*)-([a-z]+)$/.exec(base)
  return m ? { line: `${m[1]}-${m[3]}`, version: (m[2] ?? '').split('.').map(Number) } : { line: base, version: [] }
}
const newer = (a: number[], b: number[]) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0)
  return false
}

/** Keeps the newest version of each model line, so gpt-5.6-sol and gpt-6-sol give way to gpt-6.1-sol. */
export const newestPerLine = <M extends { id: string }>(models: M[]) =>
  models.filter(m => {
    const mine = lineOf(m.id)
    return !models.some(o => o !== m && lineOf(o.id).line === mine.line && newer(lineOf(o.id).version, mine.version))
  })

export const effortInName = (model: string) => /-(minimal|low|medium|high|xhigh|max|ultra)$/.exec(model)?.[1]

export const KINDS = ['implementation', 'review', 'research', 'documentation', 'design'] as const
export const TIERS = ['small', 'medium', 'complex', 'critical'] as const
type Tier = typeof TIERS[number]
type Billing = 'free' | 'subscription' | 'metered' | 'local' | 'unknown'
type Price = { inputPerMillion: number; outputPerMillion: number; source: string }
type Usage = { runs?: number; failures?: number; accepted?: number; rejected?: number; latencyMs?: number; blockedUntil?: number }
type Profile = {
  name?: 'balanced' | 'personal'
  disabled?: string[]
  prefer?: Partial<Record<Tier, string[]>>
  billing?: Record<string, Billing>
  pricing?: Record<string, Price>
  maxEstimatedUsd?: number
}
export type RouteRequest = {
  host?: OrchestraProvider
  provider?: OrchestraProvider
  model?: string
  effort?: string
  tier?: Tier
  kind?: typeof KINDS[number]
  contextTokens?: number
  maxOutputTokens?: number
  eligibleProviders?: OrchestraProvider[]
}
type RouteOptions = {
  profile?: Profile
  usage?: Partial<Record<OrchestraProvider, OrchestraQuota>>
  history?: Record<string, Usage>
  now?: number
  blocked?: string[]
}
type Route = {
  model: OrchestraModel
  effort?: string
  billing: Billing
  estimatedUsd?: number
  priceSource?: string
  quotaUsed?: number
  quotaSource?: string
  score: number
  reason: string
}

const personal: Record<Tier, string[]> = {
  small: ['gpt-luna', 'gemini-hydrogen', 'claude-haiku', 'haiku'],
  medium: ['gpt-sol', 'gpt-terra', 'claude-sonnet', 'sonnet', 'gemini-neon', 'gemini-argon'],
  complex: ['gpt-sol', 'claude-opus', 'opus', 'gemini-argon', 'gemini-carbon', 'gemini-neon'],
  critical: ['gpt-astra', 'claude-fable', 'claude-mythos', 'fable', 'gemini-carbon', 'opus'],
}

const capability = (id: string): Tier => {
  if (/astra|fable|mythos|carbon/i.test(id)) return 'critical'
  if (/opus|argon|neon-x?high$|gpt-[\d.]+-sol$|\bpro\b|(?:^|[/-])k3$/.test(id)) return 'complex'
  if (/deepseek/.test(id)) return 'medium'
  if (/haiku|luna|hydrogen|junie-lite|flash|nano|mini\b/.test(id)) return 'small'
  return 'medium'
}

const billingFor = (model: OrchestraModel, profile: Profile): Billing =>
  profile.billing?.[`${model.provider}:${model.id}`] ?? profile.billing?.[model.provider] ??
  (model.provider === 'opencode' ? (/^opencode\/.+-free$/.test(model.id) ? 'free' : 'unknown')
    : model.provider === 'gemini' || model.provider === 'qwen' ? 'unknown'
    : 'subscription')

const taskFit = (model: OrchestraModel, kind: RouteRequest['kind']) => {
  if (kind === 'implementation' && ['codex', 'junie', 'opencode'].includes(model.provider)) return 6
  if ((kind === 'research' || kind === 'documentation') && ['agy', 'gemini'].includes(model.provider)) return 6
  if (kind === 'design' && ['claude', 'agy'].includes(model.provider)) return 6
  if (kind === 'review' && ['copilot', 'codex', 'claude'].includes(model.provider)) return 4
  return 0
}

const quotaFor = (model: OrchestraModel, quota: OrchestraQuota | undefined, now: number) => {
  if (!quota || now - quota.at > 30 * 60_000) return undefined
  const slug = (name: string) => name.toLowerCase().replace(/[ .]+/g, '-')
  const windows = [...quota.windows, ...(quota.groups ?? []).filter(group =>
    group.models.some(name => slug(model.id).startsWith(slug(name)))).flatMap(group => group.windows)]
  const current = windows.filter(w => Number.isFinite(w.percentUsed) && (!w.resetsAt || Date.parse(w.resetsAt) > now))
  return current.length ? Math.max(...current.map(w => w.percentUsed)) : undefined
}

const effortFor = (model: OrchestraModel, tier: Tier) => {
  const order = {
    small: ['low', 'minimal', 'none', 'medium'],
    medium: ['medium', 'low', 'high'],
    complex: ['high', 'medium', 'xhigh', 'low'],
    critical: ['xhigh', 'high', 'max', 'ultra', 'medium', 'low'],
  }
  return effortInName(model.id) ?? order[tier].find(effort => model.efforts.includes(effort))
}

type RoutingDecision = { action: 'stay' | 'delegate'; selected?: Route; alternatives: Route[]; excluded: string[] }

export function chooseRoute(models: OrchestraModel[], request: RouteRequest, options: RouteOptions = {}): RoutingDecision {
  const { profile = {}, history = {}, usage = {}, now = Date.now() } = options
  const tier = request.tier ?? 'medium'
  const wanted = TIERS.indexOf(tier)
  const userPreferences = profile.prefer?.[tier]
  const builtInPreferences = userPreferences === undefined && profile.name === 'personal' ? personal[tier] : []
  const known = models.filter(model => (!request.provider || request.provider === model.provider) &&
    (!request.model || request.model === model.id) &&
    (!request.eligibleProviders || request.eligibleProviders.includes(model.provider)))
  // Newest per provider, among the models that can be used now: a blocked newer one must not hide its open sibling.
  const open = known.filter(model => !model.blocked && !model.stale && !options.blocked?.includes(`${model.provider}:${model.id}`))
  const newestBuiltIns = new Set([...new Set(open.map(model => model.provider))]
    .flatMap(provider => newestPerLine(open.filter(model => model.provider === provider))))
  const preferredCodex = new Set<string>()
  const excluded: string[] = known.length > 0 ? [] : [request.model
    ? `Model ${request.model} was not advertised by an eligible CLI`
    : request.provider ? `No matching catalog for ${request.provider}` : 'No matching catalog']
  const routes: Route[] = []
  for (const model of known) {
    const key = `${model.provider}:${model.id}`
    const stat = history[`${key}:${tier}`]
    const preferred = userPreferences === undefined
      ? newestBuiltIns.has(model) ? builtInPreferences.indexOf(lineOf(model.id).line) : -1
      : userPreferences.findIndex(id => id === key || id === model.id || model.id.replace(/-(low|medium|high|xhigh|max)$/, '') === id)
    const billing = billingFor(model, profile)
    const price = profile.pricing?.[key]
    const quotaUsed = quotaFor(model, usage[model.provider], now)
    const embedded = effortInName(model.id)
    const effort = request.effort ?? effortFor(model, tier)
    const level = TIERS.indexOf(capability(model.id))
    const estimatedUsd = price && request.contextTokens !== undefined && request.maxOutputTokens !== undefined
      ? (price.inputPerMillion * request.contextTokens + price.outputPerMillion * request.maxOutputTokens) / 1_000_000
      : undefined
    const restriction = model.blocked ?? (model.stale ? 'stale catalog' : undefined)
      ?? (options.blocked?.includes(key) || options.blocked?.includes(model.provider) || (stat?.blockedUntil ?? 0) > now ? 'recent refusal' : undefined)
      ?? (profile.disabled?.some(id => id === key || id === model.provider) ? 'disabled by profile' : undefined)
      ?? (quotaUsed !== undefined && quotaUsed >= 100 ? 'quota exhausted' : undefined)
      ?? (request.effort && !(embedded ? embedded === request.effort : model.efforts.includes(request.effort)) ? 'effort unavailable' : undefined)
      ?? (request.contextTokens && model.window > 0 && model.window < request.contextTokens + (request.maxOutputTokens ?? 0) ? 'context too small' : undefined)
      ?? (request.contextTokens && !model.window && !request.model ? 'context unknown' : undefined)
      ?? (billing === 'metered' && (estimatedUsd === undefined || profile.maxEstimatedUsd === undefined || estimatedUsd > profile.maxEstimatedUsd) ? 'metered route requires a price, token bounds and budget' : undefined)
      ?? (billing === 'unknown' && (!request.provider || !request.model) ? 'billing unverified' : undefined)
    if (restriction) {
      if (excluded.length < 30) excluded.push(`${key}: ${restriction}`)
      continue
    }
    if (!request.model && ((wanted >= 2 && level < wanted && preferred < 0) || (wanted === 1 && level === 0 && /haiku|luna|junie-lite/.test(model.id)))) {
      if (excluded.length < 30) excluded.push(`${key}: outside the ${tier} tier`)
      continue
    }
    const effortLevel = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].indexOf(effort ?? '')
    const targetEffort = [2, 3, 4, 5][wanted] ?? 3
    const samples = (stat?.accepted ?? 0) + (stat?.rejected ?? 0) + (stat?.failures ?? 0)
    const evidence = samples === 0 ? 0 : (6 * ((stat?.accepted ?? 0) - (stat?.rejected ?? 0) - (stat?.failures ?? 0))) / (samples + 3)
    const score = 100 - Math.abs(level - wanted) * 15 - (effortLevel < 0 ? 0 : Math.abs(effortLevel - targetEffort) * 2)
      + (model.provider === request.host ? (tier === 'small' ? 24 : 5) : 0)
      + (preferred < 0 ? 0 : Math.max(5, 16 - preferred * 2))
      + (billing === 'free' || billing === 'local' ? 8 : billing === 'metered' ? -12 : billing === 'unknown' ? -20 : 0)
      - (quotaUsed === undefined ? 3 : Math.max(0, quotaUsed - 50) / 2)
      - Math.min(10, (estimatedUsd ?? 0) * 10) + evidence + taskFit(model, request.kind)
      - (model.provider === 'junie' && (stat?.runs ?? 0) <= (stat?.failures ?? 0) ? 10 : 0)
    if (model.provider === 'codex' && preferred >= 0) preferredCodex.add(model.id)
    routes.push({
      model, effort, billing, estimatedUsd, priceSource: price?.source, quotaUsed, quotaSource: quotaUsed === undefined ? undefined : usage[model.provider]?.source,
      score, reason: [request.kind ? `${tier} ${request.kind}` : `${tier} task`, billing, model.provider === request.host ? 'host' : '', preferred >= 0 ? 'profile preference' : '',
        quotaUsed === undefined ? 'quota unknown' : `${Math.round(quotaUsed)}% used`, samples ? `${samples} recorded outcomes` : ''].filter(Boolean).join(' · '),
    })
  }
  routes.sort((a, b) => {
    const [x, y] = [lineOf(a.model.id), lineOf(b.model.id)]
    const version = newer(x.version, y.version) ? -1 : newer(y.version, x.version) ? 1 : 0
    return b.score - a.score || x.line.localeCompare(y.line) || version || a.model.id.localeCompare(b.model.id)
  })
  const stay = tier === 'small' && !request.provider && !request.model
  const latestCodex = new Set(newestPerLine(routes.filter(route => route.model.provider === 'codex')
    .map(route => route.model)).map(model => model.id))
  const eligible = routes.filter(({ model }) => (!stay || !request.host || model.provider === request.host) &&
    (model.provider !== 'codex' || preferredCodex.has(model.id) || latestCodex.has(model.id)))
  const selected = eligible[0]
  let alternatives = eligible.slice(1, 4)
  if (!selected && (request.provider || request.model || request.effort)) {
    const { model: _, effort: __, provider: ___, ...rest } = request
    const relaxed = request.model || request.effort ? { ...rest, provider: request.provider } : rest
    const next = chooseRoute(models, relaxed, options)
    alternatives = [...(next.selected ? [next.selected] : []), ...next.alternatives].slice(0, 3)
  }
  return { action: stay ? 'stay' : 'delegate', selected, alternatives, excluded }
}
