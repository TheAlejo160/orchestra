/**
 * Shared pure formatting, parsing, condensation, and adaptive efficiency rules
 * used by both the Claude Code plugin (`hooks/register.tsx`) and the portable
 * multi-CLI runtime (`runtime/`). Zero platform I/O so it runs in any host.
 */

export const oneLine = (text: unknown, max = 140): string => {
  const flat = String(text ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

export const fileName = (path: string): string => path.split('/').slice(-2).join('/')

export const shortModel = (model: string): string => model.replace(/^claude-/, '')

export const kTokens = (n: number): string => `${Math.round(n / 1000)}k`

export const slug = (s: string): string => s.toLowerCase().replace(/[\s.]+/g, '-')

export const clockAt = (ms: number, now: number): string => {
  const at = new Date(ms)
  const hm = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
  return at.toDateString() === new Date(now).toDateString()
    ? hm
    : `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][at.getDay()]} ${hm}`
}

export const until = (ms: number): string => {
  const m = Math.max(0, Math.round(ms / 60_000))
  const d = Math.floor(m / 1440)
  const h = Math.floor((m % 1440) / 60)
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m % 60}m` : `${m % 60}m`
}

export const resetLabel = (resetsAt: string | undefined, now: number): string => {
  if (resetsAt === undefined) return ''
  const at = new Date(resetsAt).getTime()
  if (Number.isNaN(at)) return ''
  return ` · resets ${clockAt(at, now)} (in ${until(at - now)})`
}

// Extracts the enclosing function, method, class, interface, or type symbol for touch tracking.
const SYMBOL_RE =
  /(?:function\*?\s+|def\s+|class\s+|interface\s+|type\s+|func\s+|fn\s+|(?:export\s+)?(?:const|let|var)\s+)([A-Za-z_$][\w$]*)|^\s*(?:(?:public|private|protected|static|async|override)\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*[:{]/m

export const symbolOf = (code: unknown): string | undefined => {
  if (typeof code !== 'string') return undefined
  const m = SYMBOL_RE.exec(code)
  const name = m?.[1] ?? m?.[2]
  return name && !/^(if|for|while|switch|catch|return)$/.test(name) ? name : undefined
}

// --- Account refusals and reset-window parsing --------------------------------

export type BlockKind = 'limit' | 'credits' | 'refused'

export const REFUSAL_RE =
  /not available|unavailable|no-route|subscription|auth_error|unauthori[sz]ed|forbidden|\b40[13]\b|not logged in|log ?in required|credits|exhausted|quota|rate.?limit|usage limit|too many requests|\b429\b|\blimit\b.*\breset|lite-only|doesn't support this/i

export const ACCOUNT_WIDE_RE =
  /subscription|auth_error|unauthori[sz]ed|\b401\b|not logged in|log ?in required|usage limit/i

export const TRANSIENT_RE =
  /rate.?limit|quota|usage limit|too many requests|\b429\b|\blimit\b.*\breset|service unavailable|\b50[23]\b/i

/** The block keys a refusal sets: the model, the whole CLI, or every Junie model but junie-lite on a Lite-only account. */
export const refusalKeys = (provider: string, model: string, line: string, wide: boolean, ids: string[]): string[] =>
  provider === 'junie' && /lite-only/i.test(line)
    ? ids.filter(id => id !== 'junie-lite').map(id => `junie:${id}`)
    : [wide ? provider : `${provider}:${model}`]

export const kindOfRefusal = (line: string): BlockKind =>
  TRANSIENT_RE.test(line) ? 'limit' : /credit|balance|billing|payment/i.test(line) ? 'credits' : 'refused'

/**
 * Parses reset timestamps from CLI error lines ("try again at 4:06 AM",
 * "resets 2:40am", "in 3h 20m", "retry after 30 seconds", or ISO timestamp).
 */
export const resetIn = (text: string, now: number): number | undefined => {
  const iso = /\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?/i.exec(text)
  if (iso && !Number.isNaN(Date.parse(iso[0])) && Date.parse(iso[0]) > now) return Date.parse(iso[0])
  const clock =
    /(?:again at|resets?(?: at)?|until|after)\s+(\d{1,2})(?::(\d\d))?\s*([ap])\.?m\b|(?:again at|resets?(?: at)?|until)\s+(\d{1,2}):(\d\d)\b/i.exec(text)
  if (clock) {
    const pm = clock[3]?.toLowerCase()
    const hour = (Number(clock[1] ?? clock[4]) % (pm ? 12 : 24)) + (pm === 'p' ? 12 : 0)
    const at = new Date(now)
    at.setHours(hour, Number(clock[2] ?? clock[5] ?? 0), 0, 0)
    return at.getTime() > now ? at.getTime() : at.getTime() + 86_400_000
  }
  const rel = /(?:in|after)\s+((?:\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[\s,and]*)+)/i.exec(text)
  if (rel?.[1]) {
    const unit: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 }
    const ms = [...rel[1].matchAll(/(\d+)\s*([dhms])/gi)].reduce(
      (sum, [, n, u]) => sum + Number(n) * (unit[(u ?? '').toLowerCase()] ?? 0),
      0,
    )
    if (ms > 0) return now + ms
  }
  return undefined
}

// --- Deterministic zero-token condenser (for portable mode & safe fallback) ---

export const RELAY_RULES =
  'You relay messages between coding agents from different vendors (Claude, Codex, Gemini, OpenCode, Copilot, Kimi). Rewrite the input as the shortest message that keeps every fact its reader needs: who must do what, decisions, and every file path, identifier, number, command and error text exactly as written. No greeting, no commentary, no headings. Answer with the message only.'

export const MUST_KEEP_RE =
  /(?:[\w.-]+\/)+[\w.-]+|`[^`]+`|\b\d+(?:[.,]\d+)?%?|\b[\w-]+\.(?:tsx?|jsx?|mjs|cjs|css|html|md|json|py|swift|go|rs|java|kt|ya?ml|toml|sh)\b/g

/**
 * Condenses long notes or reports deterministically with zero API/CLI calls,
 * preserving paths, identifiers, errors, TO-messages, and check outcomes.
 */
export const condenseText = (raw: string, kind: 'note' | 'report'): { text: string; relayed: boolean } => {
  const limit = kind === 'note' ? 280 : 400
  const text = raw.trim()
  if (text.length <= limit) return { text, relayed: false }
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean)
  const priority: string[] = []
  const seen = new Set<string>()
  const push = (line: string) => {
    const flat = oneLine(line.replace(/^[-*#>\s]+/, ''), 180)
    if (!flat || seen.has(flat)) return
    seen.add(flat)
    priority.push(flat)
  }
  // Keep explicit messages, errors, checks, file paths, and summary sentences first.
  for (const l of lines) {
    if (/^(?:TO\s+[^:]+:|error|fail|warn|pass|✓|✗|Summary|Files|How I checked|Left undone)/i.test(l) || MUST_KEEP_RE.test(l)) {
      MUST_KEEP_RE.lastIndex = 0
      push(l)
    }
  }
  MUST_KEEP_RE.lastIndex = 0
  if (priority.length === 0) {
    for (const l of lines.slice(0, kind === 'note' ? 3 : 5)) push(l)
  }
  const maxLines = kind === 'note' ? 3 : 6
  let out = priority.slice(0, maxLines).join('; ')
  if (out.length > limit + 120) out = `${out.slice(0, limit + 119)}…`
  const required = [...new Set(text.slice(0, 12_000).match(MUST_KEEP_RE) ?? [])]
  const lost = required.some(token => !out.includes(token.replace(/`/g, '')))
  if (!out || out.length >= text.length || lost) return { text, relayed: false }
  return { text: out, relayed: true }
}

// --- Optimized adaptive efficiency rules (shared across Claude, AGY, Codex, etc.) ---

export const LEAN_ORCHESTRATOR = `# Orchestra lean & precision mode
Be a precise specialist. Match the user's language, expertise, goals, and preferred level of detail.
- Solve the request: answer first and make the smallest complete change asked for. Skip filler and unrelated work; keep paths, symbols, commands, numbers, and errors exact.
- Work efficiently: search before reading, inspect only relevant context, and don't reread unchanged files unless new evidence requires it. Use existing code, then the standard library, then installed dependencies. Keep small tasks here; delegate only bounded, independent or specialized work, using a model that can safely do it on a plan with quota to spare.
- Stay accurate: don't invent APIs, CLI behavior, facts, or sources. Check relevant code or authoritative references, run proportionate targeted checks, and state material uncertainty or unverified scope.
- Software: preserve the project's architecture and clean-code conventions; choose data structures for the operations and constraints. Use clear boundaries, error handling, and focused tests. Apply OOP, encapsulation, and interfaces when they improve the design; prefer simpler modular functions when they fit better.
- Other domains: use the methods, evidence, units, rubrics, and tone appropriate to the user's field and audience. Don't force software practices onto non-software work or invent claims.
- Delegate with concise briefs (Goal, Owns, Reads, Constraints, Done when, Tell); control concurrency and use a different model for consequential review. Respect CLI ToS; delegate genuine tasks, never use agy as a tool-less text proxy.
- End with the outcome and only material verification gaps or risks.`

export const LEAN_AGENT = `Lean & precision rules:
- Search first; read only relevant context and revisit unchanged files only when new evidence requires it.
- Complete the assigned scope without unrelated refactors, dependencies, or filler. Follow the project's architecture and the user's domain; in software, choose suitable data structures and use OOP only when it improves the design.
- Verify with the smallest relevant checks. Don't invent behavior or hide uncertainty.
- Board notes: one line, path:line instead of pasted code.
- Report in at most 8 lines: changed files/deliverables, checks and results, and material risks or gaps. No process narration.`

export const PORTABLE_SYSTEM_RULES = [
  'Orchestra is active. Be concise and user-adaptive; complete only the requested scope, preserve exact details, verify claims and relevant changes, and state material uncertainty. Use efficient, targeted reads and checks. For software, follow the project architecture, clean-code conventions, suitable data structures, and focused tests; use OOP only when it fits. For other domains, use appropriate methods, evidence, units, rubrics, and audience-fit language without inventing claims.',
  'Route wisely: keep small 1-step tasks in this host. Call `route` before delegating, `delegate` only for self-contained bounded tasks (genuine agent tasks; never use agy as a bare text proxy), `board` to coordinate, `panel` / `ui` for live status & the local Web UI, and `feedback` after checking a report.',
].join(' ')
