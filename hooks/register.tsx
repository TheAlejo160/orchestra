import { atom, read, update } from 'claude-code'
import {
  PROVIDER_NAMES, PROVIDER_ORDER, EXTERNAL, argvFor, codexModelRefused, readStreamLine,
  autoModel, parseCodexModels, parseAgyModels, parseOpencodeModels, parseKimiModels, parseJunieModels,
  CODEX_LIMITS, parseCodexLimits, parseCopilotQuota, PTY_USAGE, parseCodexStatus, parseAgyUsage, parseKimiUsage, type StreamFact,
} from '../runtime/providers'
import { chooseRoute, effortInName, freshQuota, newestPerLine, roomLevel, roomOf, KINDS, TIERS, type RouteRequest } from '../runtime/router'
import {
  REFUSAL_RE, ACCOUNT_WIDE_RE, kindOfRefusal, refusalKeys, resetIn, type BlockKind,
  oneLine, fileName, shortModel as short, kTokens, slug, clockAt, until, resetLabel, symbolOf, RELAY_RULES, MUST_KEEP_RE,
} from '../runtime/text'
import type { EngineInterface, Register, RenderChildren } from 'claude-code'

import type {
  OrchestraAgent,
  OrchestraClaim,
  OrchestraEvent,
  OrchestraExternal,
  OrchestraLimit,
  OrchestraModel,
  OrchestraNote,
  OrchestraProvider,
  OrchestraQuota,
  OrchestraTeamView,
  OrchestraTouch,
} from '../types'

const PANE = 'orchestra'
const main = atom({ plugin: 'orchestra', key: 'main' } as const, null)
const agents = atom({ plugin: 'orchestra', key: 'agents' } as const, {})
const claims = atom({ plugin: 'orchestra', key: 'claims' } as const, {})
const notes = atom({ plugin: 'orchestra', key: 'notes' } as const, [])
const limits = atom({ plugin: 'orchestra', key: 'limits' } as const, [])
const log = atom({ plugin: 'orchestra', key: 'log' } as const, [])
const catalog = atom({ plugin: 'orchestra', key: 'catalog' } as const, [])
const groups = atom({ plugin: 'orchestra', key: 'groups' } as const, {})
const team = atom({ plugin: 'orchestra', key: 'team' } as const, { selected: '', to: '' })
const touches = atom({ plugin: 'orchestra', key: 'touches' } as const, {})
const relayState = atom({ plugin: 'orchestra', key: 'relay' } as const, { isOn: true, count: 0, saved: 0 })
const quotas = atom({ plugin: 'orchestra', key: 'quotas' } as const, {})

const GENERAL = 'General'

// "UI: nav bar" names the group UI and the agent "nav bar"; no prefix leaves the group to autoGroup.
const splitGroup = (description: string) => {
  const m = /^([^:]{1,24}):\s*(.+)$/.exec(description.trim())
  return m?.[1] && m[2] ? { group: m[1].trim(), label: m[2].trim() } : { group: undefined, label: description.trim() }
}

// An agent nobody grouped joins the group its kind of work belongs to; each has a goal ready.
const ROLE_GROUPS: Record<string, string> = {
  'orchestra:architect': 'Design',
  'orchestra:builder': 'Build',
  'orchestra:reviewer': 'Review',
  'orchestra:polisher': 'Polish',
  'codex:codex-rescue': 'Build',
  Explore: 'Research',
  Plan: 'Planning',
}
const ROLE_GOALS: Record<string, string> = {
  Design: 'Decides structure, layout, visual design and the hard logic',
  Build: 'Implements the planned pieces',
  Review: 'Checks finished work, reports problems and fixes small ones',
  Polish: 'Fixes wording, typos and formatting',
  Research: 'Reads and maps the code without changing it',
  Planning: 'Plans the work before anyone builds',
  General: 'Work not tied to a group',
}
const autoGroup = (type: string, write = true) =>
  ROLE_GROUPS[type] ?? ((EXTERNAL as string[]).includes(type) ? (write ? 'Build' : 'Research') : GENERAL)

// A declared goal wins; then the stock goal of a role group; else what its first agent was asked.
const goalOf = (name: string, declared: Record<string, string>, members: OrchestraAgent[]) =>
  declared[name] ?? ROLE_GOALS[name] ?? (members[0] ? `Working on: ${oneLine(members[0].task, 80)}` : undefined)

const PROTOCOL = `Team rules (other agents edit this project at the same time):
- Edit only the files your task names. Each file you edit is claimed for you until you finish; an edit to a file another agent holds is refused with that agent's name.
- When refused, do not work around it (no Bash writes to that file). Call mcp__orchestra__board with action "post" and "to" set to the owner's name to ask for it or hand that change over, work on something else, and retry after it finishes.
- Something outside your files that needs doing: post it with "to" naming the agent that owns those files, its group, or "orchestrator".
- Read the board (action "read") before you start, and post one line when you finish a file others may depend on.
- Need a second opinion or a big self-contained piece done by another model? mcp__orchestra__delegate runs it on Codex, Antigravity (Gemini), OpenCode (free models), Copilot or Kimi; its report comes back to you on the board.
- Finish with a short report: files changed and anything left undone.`

// --- Lean mode: the efficiency rules every agent of the team follows, on by default -------------------

/** For the orchestrator, added to this chat's system prompt in every session. */
const LEAN_ORCHESTRATOR = `# Orchestra lean & precision mode
Be a precise specialist. Match the user's language, expertise, goals, and preferred level of detail.
- Answer first and make the smallest complete change asked for. Skip filler and unrelated work; keep code, commands, paths, and errors exact.
- Work efficiently: inspect only relevant context, avoid rereading unchanged files, and reuse the codebase before adding dependencies. Run focused checks proportionate to the change.
- Stay accurate: don't invent APIs, CLI behavior, facts, or sources. Verify relevant changes and state material uncertainty or unverified scope.
- For software, preserve the project's architecture and clean-code conventions, choose data structures for the task, and test behavior. Use OOP and abstractions when they improve the design; prefer simpler functions when they fit better.
- For other domains, use methods, evidence, units, and language suited to the field and audience; don't invent claims or force software practices onto non-software work.
- Delegate only bounded independent or specialized work, with concise briefs and a capable model on a plan with quota to spare. Use a different model for consequential review.
- End with the outcome and only material verification gaps or risks.
Before splitting work across agents, load the orchestra:skill skill: it is the long form of these rules.
The person turns this off with /orchestra lean off.`

/** For every subagent, Claude or external. */
const LEAN_AGENT = `Lean rules (precision & efficiency):
- Search first; read only relevant context and revisit unchanged files only when new evidence requires it.
- Complete your assigned scope without unrelated refactors, dependencies, or filler. Follow project conventions and the user's domain; in software, choose suitable data structures and use OOP only when it improves the design.
- Verify with the smallest relevant checks. Don't invent behavior or hide uncertainty.
- Board notes: one line, path:line instead of pasted code.
- Report in at most 8 lines: changed files/functions, checks and results, and material risks or gaps. No process narration.`

const isLean = async ($: EngineInterface) => (await $.store.get('lean').catch(() => undefined)) !== false

const ROLES = [
  {
    name: 'architect',
    model: 'opus',
    effort: 'high',
    description:
      'Hard, high-impact work: project structure, architecture, layout, design system, visual design, animations, complex logic.',
    prompt: `You are the architect on a team of coding agents. You own structure, architecture, layout, visual design and animation. For visual design load the frontend-design skill (and animate for motion) before writing UI. Make decisions a senior engineer would, write production code, and verify what you build.\n\n${PROTOCOL}`,
  },
  {
    name: 'builder',
    model: 'sonnet',
    effort: 'medium',
    description:
      'Routine, well-specified work: components, buttons, forms, labels, copy, image alt text, straightforward edits.',
    prompt: `You are the builder on a team of coding agents. You implement well-specified pieces: components, buttons, forms, labels, copy, alt text, routine edits. Follow the existing structure and style exactly; do not redesign.\n\n${PROTOCOL}`,
  },
  {
    name: 'reviewer',
    model: 'sonnet',
    effort: 'high',
    description:
      'Checks another agent\'s finished work: reads its diff, runs the tests, says on the board whether it is right, and fixes small mistakes in those files.',
    prompt: `You are the reviewer on a team of coding agents. You check work another agent says is finished: read the changed files, run the project's tests or checks, and look for bugs, regressions and missed requirements. Post your verdict on the board to that agent and to "orchestrator" ("ok" or the concrete problems). Fix only small, certain mistakes yourself; hand anything larger back to the author on the board.\n\n${PROTOCOL}`,
  },
  {
    name: 'polisher',
    model: 'haiku',
    effort: 'low',
    description: 'Tiny fixes: typos, wording, punctuation, formatting in text.',
    prompt: `You are the polisher on a team of coding agents. You make small text fixes: typos, wording, punctuation, formatting. Change nothing else.\n\n${PROTOCOL}`,
  },
] as const

type Tier = 'complex' | 'medium' | 'small'

// What each kind of work is for, as the person split it.
const DEEPSEEK_HINT = 'the free DeepSeek model (opencode/deepseek-…-free, the default when you name none)'

const ROLE_OF: Record<OrchestraProvider, string> = {
  claude: 'complex work: architecture, hard logic, cross-cutting changes, final integration. It spends this chat\'s 5-hour and weekly limits, so keep it for what needs it',
  codex: 'implementation, hard logic, debugging, code review, refactors and tests',
  agy: 'repo surveys, long logs and docs (1M context), lookups and edits. Gemini Neon and Carbon also handle plans, design decisions, reviews and medium to complex implementation. Claude Opus/Sonnet and GPT-OSS use Antigravity quota',
  opencode: `plans and simple to medium integrations, drafts, boilerplate, first review passes; its models are free, so send volume here when the plans run low. Use ${DEEPSEEK_HINT} unless the task needs another`,
  copilot: 'light tasks that need good logic: a tricky function, a focused bug, a second opinion. Copilot always runs on auto: Copilot picks the model, so never name one or an effort. Every task spends premium requests, so send it short tasks, never volume',
  kimi: 'light tasks and K3 for complex long-context work; access depends on the plan',
  junie: 'light, fast write tasks on junie-lite: small edits and focused fixes (no read-only mode); other listed models need a paid JetBrains plan, and a Lite-only refusal leaves only junie-lite',
  gemini: 'Gemini CLI using its configured default; billing may depend on authentication',
  qwen: 'Qwen Code using its configured default; billing may depend on authentication',
}

// The tiers a model is fit for, by its id; one model can serve two.
const TIER_MATCH: Record<Tier, RegExp> = {
  // Codex lists only its newest generation (newestPerLine), so the line name alone picks the tier.
  complex: /opus|fable|mythos|gpt-[\d.]+-(astra|sol)$|gemini-4|argon|(^|[/-])k3$/,
  medium: /sonnet|gpt-[\d.]+-(sol|terra)$|gemini-4-hydrogen-(high|medium)$|deepseek|big-pickle|nemotron-3-ultra|glm|kimi-for-coding$|k3-256k|^auto$/,
  small: /haiku|gemini-4-hydrogen-low$|gpt-[\d.]+-luna$|deepseek|lightning|beam|mimo|minimax|flint|super-vl|nano/,
}
const TIER_NAMES: Record<Tier, string> = {
  complex: 'Complex (architecture, hard logic, big features, final review)',
  medium: 'Medium (well-specified features, integrations, plans, reviews)',
  small: 'Small (reads, quick answers, one-line fixes, text)',
}
const CLAUDE_TIERS: Record<Tier, string[]> = { complex: ['opus', 'fable (only the highest stakes)'], medium: ['sonnet'], small: ['haiku'] }

// The person's call: agy never runs Gemini 3.8 Flash (any effort) by recommendation or fallback; Gemini 4 Hydrogen
// is better, faster and costs about the same. An explicit request for Flash still runs.
const NEVER_PICK: Partial<Record<OrchestraProvider, RegExp>> = { agy: /^gemini-3\.8-flash/ }
const neverPick = (m: OrchestraModel) => NEVER_PICK[m.provider]?.test(m.id) ?? false
// What a refused model of that CLI falls back to first, in order.
const FALLBACK_FIRST: Partial<Record<OrchestraExternal, string[]>> = {
  agy: ['gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low'],
  // junie-lite runs on every Junie plan, Lite-only included.
  junie: ['junie-lite'],
}

const tierLine = (all: OrchestraModel[], tier: Tier) => {
  // Codex shows only the newest open model of each line; an older one stays reachable by its exact ID.
  const open = all.filter(m => !m.stale && m.blocked === undefined && !neverPick(m))
  const shown = [...newestPerLine(open.filter(m => m.provider === 'codex')), ...open.filter(m => m.provider !== 'codex')]
  const external = shown.filter(m => TIER_MATCH[tier].test(m.id)).map(m => `${m.provider}:${m.id}`)
  return `- ${TIER_NAMES[tier]}: ${[...CLAUDE_TIERS[tier].map(a => `claude:${a}`), ...external].join(', ')}`
}

const modelList = (all: OrchestraModel[], provider: OrchestraExternal, now = 0) => {
  const mine = all.filter(m => m.provider === provider)
  if (mine.length === 0) return 'no verified catalog on this machine; check the CLI.'
  const open = mine.filter(m => !m.stale && m.blocked === undefined && !neverPick(m))
  const shut = mine.filter(m => m.blocked !== undefined)
  const never = mine.filter(m => m.blocked === undefined && neverPick(m))
  // The reset is named only when it is near; a block days away is just "refused".
  const untilNote = (m: OrchestraModel) => (m.blockedUntil !== undefined && m.blockedUntil - now < 86_400_000 ? ` until ${clockAt(m.blockedUntil, now)}` : '')
  if (open.length === 0 && shut.length === 0) return 'no fresh eligible catalog; run delegate action "route" for alternatives.'
  if (open.length === 0) return `unavailable on this account right now (${shut[0]?.blocked}${shut[0] ? untilNote(shut[0]) : ''}); do not use it.`
  // The CLI's own description, where it says more than the id, is what the orchestrator judges a model by.
  const about = (m: OrchestraModel) => (m.name && m.name.toLowerCase() !== m.id.toLowerCase() ? `, "${oneLine(m.name, 80)}"` : '')
  const listed = open.slice(0, 12).map(m => `${m.id} (${m.window ? Math.round(m.window / 1000) + 'k' : 'context unknown'}${m.efforts.length > 0 ? `; effort ${m.efforts.join('|')}` : ''}${about(m)})`).join(', ')
  return `${listed}${open.length > 12 ? ` (+${open.length - 12} listed)` : ''}${shut.length > 0 ? `. Refused by this account, do not use: ${shut.map(m => `${m.id}${untilNote(m)}`).join(', ')}` : ''}${never.length > 0 ? `. The person ruled out, never pick: ${never.map(m => m.id).join(', ')}` : ''}`
}

const routing = (all: OrchestraModel[], usage: string[], now: number) => `# Orchestra
Unused subscription quota expires at reset. Use every plan evenly by giving independent parts to providers with room. Keep the plan, briefs, hard decisions and final integration in this chat.

Use delegate action "route" with a kind and tier for a recommendation. Omit provider on "start" to let Orchestra pick by fit and quota left. Antigravity cannot run commands or read outside the project, so send parts that must run tests to Codex.

What each provider is usually good for (a starting point for your judgment, not a rule):
${PROVIDER_ORDER.map(p => `- ${p}: ${ROLE_OF[p]}`).join('\n')}

Usage now (also in the Orchestra pane):
${usage.join('\n')}

Tiers (provider:model):
${(['complex', 'medium', 'small'] as const).map(t => tierLine(all, t)).join('\n')}

Only OpenCode IDs marked free should be assumed free. A Claude subagent (Agent tool) spends the same limits as this chat. Use one when a part needs this chat's tools, skills or context, or no external model with room can do it. For self-contained work needing Claude, try Antigravity's Claude models first while their group has plenty or some room.

Claude subagents (Agent tool). Every Agent call sets \`model\` (an alias above; each runs the newest of its line) and \`effort\` to fit the part, overriding the role's default:
${ROLES.map(r => `- orchestra:${r.name} (default ${r.model}, effort ${r.effort}): ${r.description}`).join('\n')}
- Effort low|medium|high|xhigh|max: low/medium for mechanical work, high for most real work, xhigh/max only for the hardest reasoning.
- codex:codex-rescue (OpenAI Codex), when listed: a large self-contained implementation or a second debugging opinion.

External CLI agents (mcp__orchestra__delegate) see none of this chat. Give them a direct brief with the goal, files, constraints and what counts as done so Codex or Gemini can handle demanding work independently. They run in the background, claim their files, read .orchestra/BOARD.md and report back from .orchestra/reports/. Set reportTo to whoever acts on the report and review to a different provider than the author. Models on this machine:
- codex: ${modelList([...newestPerLine(all.filter(m => m.provider === 'codex' && m.blocked === undefined)), ...newestPerLine(all.filter(m => m.provider === 'codex' && m.blocked !== undefined))], 'codex', now)}. The catalog summary shows the latest model per line. An exact advertised ID is allowed. Effort medium or high by default, ultra only for the hardest work; fast: true doubles speed at higher usage.
- agy: ${modelList(all, 'agy', now)}. Gemini 4 Hydrogen low for small tasks. Neon, Argon and Carbon where available for higher tiers. GPT-OSS for cheap drafts. The id carries its effort.
- opencode (pass the full id): ${modelList(all, 'opencode', now)}. Default and first pick: the DeepSeek free model. flint is slow.
- copilot: always auto (Copilot picks the model from what the plan allows); do not pass model or effort.
- kimi: ${modelList(all, 'kimi', now)}.
- junie: ${modelList(all, 'junie', now)}.
- gemini: ${modelList(all, 'gemini', now)}.
- qwen: ${modelList(all, 'qwen', now)}.
- A model the account refuses (plan, credits, sign-in) is marked and left out for a while, and only an automatic route or an explicitly allowed fallback can try another model. delegate action "probe" re-checks one explicitly selected provider and model with one prompt.

Choosing models (judge each part; there is no fixed recipe):
- If the person names models, providers or an effort for the work, use exactly those, for exactly the parts they named; judge only the rest.
- Send parts first to providers with plenty of room. Spread independent parts across those providers when working in parallel. Give providers with some room the parts that best fit their strengths, and use a tight provider only for work nobody else can do. Match the tier and context window to the part.
- Set the effort to the part, not the model: low for mechanical work, medium for routine, high for real design and logic, xhigh or max only for the hardest reasoning.
- Use as few agents as the request needs. Keep small tasks in this chat unless Claude is tight. When Claude is tight, tell the person once that the work can go on in Codex or agy: "sigue lo que tenía en Claude" there picks it up with handoff.
- Say in one line, when you launch them, which model does which part and why, so the person can redirect.

Groups:
- Grouping is automatic: an agent you do not group joins its parent's group, or the group of its kind of work (Design, Build, Review, Polish, Research, Planning), each with a stock goal, and a group without a goal shows what its first agent was asked. Name groups yourself when the request has its own areas: put agents that share one goal in a group and say what the group does: mcp__orchestra__board with action "group", "group" the name and "text" its goal (e.g. group "UI", text "Builds the nav bar and footer"). Name each Claude agent's Agent description "<Group>: <name>" (e.g. "UI: nav bar") and give delegate the same "group". The pane shows each group with its goal, its agents split by provider.
- A note "to" a group name reaches every agent in it.

Working together:
- Give every agent its own files and say which; edits are claimed per agent and a conflicting edit is refused naming the owner. Agents coordinate through mcp__orchestra__board, which you can read too.
- Plan with one agent (or yourself), build in parallel with others, then have a different model review: orchestra:reviewer, or delegate the review to codex or agy, so the author is not the only one who checked. Send problems back to the author on the board or by a new task.
- For big structural work split by area, use two agents on different plans with room; orchestra:architect when an area needs this chat's tools.`

const EDIT_TOOLS: Record<string, string> = {
  Edit: 'file_path',
  Write: 'file_path',
  MultiEdit: 'file_path',
  NotebookEdit: 'notebook_path',
}

const effortOf = (type: string) => ROLES.find(r => `orchestra:${r.name}` === type)?.effort ?? '-'

// shortcut: a subagent on the main chat's model gets that chat's real window; others 200k unless the id says 1m.
const windowOf = (model: string, chat?: { model: string; window: number } | null) =>
  /\[1m\]/.test(model) ? 1_000_000 : chat && chat.model.replace(/\[1m\]$/, '') === model.replace(/\[1m\]$/, '') ? chat.window : 200_000

const bar = (used: number, total: number) => {
  const filled = Math.min(10, Math.round((used / Math.max(1, total)) * 10))
  return '█'.repeat(filled) + '░'.repeat(10 - filled)
}

const LIMIT_NAMES: Record<string, string> = {
  five_hour: '5h',
  seven_day: 'Week',
  seven_day_opus: 'Opus',
  seven_day_sonnet: 'Sonnet',
  spend_limit: 'Spend',
  month: 'Month',
}

const TAKES_EFFORT: OrchestraExternal[] = ['codex', 'agy', 'junie']

const describe = (tool: string, input: Record<string, unknown>) => {
  const target = input.file_path ?? input.notebook_path ?? input.pattern ?? input.command ?? input.description
  return typeof target === 'string' ? `${tool} ${target.slice(0, 60)}` : tool
}

const showStatus = async ($: EngineInterface) => {
  const running = Object.values(await read($, agents)).filter(a => a.isRunning).length
  $.ui.status(running > 0 ? `orchestra: ${running} running` : undefined)
}

const logEvent = ($: EngineInterface, event: OrchestraEvent) =>
  update($, log, list => [...list, { ...event, text: event.text.slice(0, 200) }].slice(-40))

const patchAgent = ($: EngineInterface, id: string, patch: Partial<OrchestraAgent>) =>
  update($, agents, all => (all[id] ? { ...all, [id]: { ...all[id], ...patch } } : all))

/** Sets what an agent does now and keeps its last 6 steps for a Haiku status. */
const setDoing = ($: EngineInterface, id: string, doing: string) =>
  update($, agents, all => {
    const a = all[id]
    if (!a) return all
    const recent = a.recent?.at(-1) === doing ? a.recent : [...(a.recent ?? []), doing].slice(-6)
    return { ...all, [id]: { ...a, doing, recent } }
  })

// --- Haiku relay --------------------------------------------------------------

/** Condenses a long note or report with Haiku so every agent reads (and pays for) less; anything it would drop or any failure keeps the original. */
const relay = async ($: EngineInterface, text: string, kind: 'note' | 'report') => {
  const plain = { text, relayed: false }
  if (text.length <= (kind === 'note' ? 280 : 400) || text.length > 12_000 || !(await read($, relayState)).isOn) return plain
  const answer = await $.model
    .complete({
      model: 'haiku',
      effort: 'low',
      maxTokens: kind === 'note' ? 200 : 400,
      timeoutMs: 20_000,
      system: `${RELAY_RULES} ${kind === 'note' ? 'At most 3 short lines.' : 'This is an agent\'s final report: at most 6 short lines covering status, files changed, problems found, and what the reader must do next.'}`,
      prompt: text.slice(0, 12_000),
    })
    .catch(() => undefined)
  const out = answer?.isAnswered ? answer.text.trim() : ''
  if (out === '' || out.length >= text.length) return plain
  const lost = [...new Set(text.slice(0, 12_000).match(MUST_KEEP_RE) ?? [])].filter(token => !out.includes(token.replace(/`/g, '')))
  if (lost.length > 0) return plain
  await update($, relayState, r => ({ ...r, count: r.count + 1, saved: r.saved + text.length - out.length }))
  return { text: out, relayed: true }
}

/** "Nav Bar", "UI: nav bar" or a group's name in any case reach the agent or group it means. */
const resolveRecipient = async ($: EngineInterface, to: string) => {
  const wanted = splitGroup(to).label.toLowerCase()
  const everyone = Object.values(await read($, agents))
  const names = ['orchestrator', 'you', ...everyone.map(a => a.label), ...everyone.map(a => a.group), ...Object.keys(await read($, groups))]
  const exact = names.find(n => n.toLowerCase() === wanted)
  if (exact !== undefined) return exact
  // A partial name counts only when it points at one name: "ui" must not land on "Build".
  const partial = [...new Set(names.filter(n => n !== '' && (n.toLowerCase().includes(wanted) || wanted.includes(n.toLowerCase()))))]
  return partial.length === 1 ? partial[0]! : splitGroup(to).label
}

/** Hands a note to the running Claude subagents it names (one agent, or a group's members): the board alone reaches only those who read it. */
const deliver = async ($: EngineInterface, note: OrchestraNote) => {
  if (note.to === undefined) return 0
  const targets = Object.values(await read($, agents)).filter(
    a => a.provider === 'claude' && a.isRunning && a.label !== note.from && (a.label === note.to || a.group === note.to),
  )
  let delivered = 0
  // A finished subagent would be resumed (and paid for) by a send, so only running ones get it.
  for (const a of targets) {
    // An earlier send can take long enough for this one to finish meanwhile.
    if (!(await read($, agents))[a.id]?.isRunning) continue
    const sent = await $.session.send({ to: { agentId: a.id }, text: `[orchestra board] ${note.from} → ${note.to}: ${note.text}` }).catch(() => undefined)
    if (sent?.isDelivered) delivered++
  }
  return delivered
}

const postNote = async ($: EngineInterface, note: OrchestraNote) => {
  const relayed = note.relayed ? { text: note.text, relayed: true } : await relay($, note.text, 'note')
  const clean = { ...note, text: relayed.text.slice(0, 500), ...(relayed.relayed ? { relayed: true } : {}) }
  const delivered = await deliver($, clean)
  const shared = await bridge<{ id?: string; at?: number }>($, 'note', clean)
  const kept = { ...clean, ...(delivered > 0 ? { delivered } : {}), at: shared?.at ?? (await $.clock.now()), ...(shared?.id ? { id: shared.id } : {}) }
  await update($, notes, list => [...list, kept].slice(-50))
  await logEvent($, { kind: 'note', ...clean })
}

/** One line on where an agent stands, written by Haiku from what the mod saw it do; the agent itself spends nothing. */
const haikuStatus = async ($: EngineInterface, a: OrchestraAgent) => {
  const edited = Object.entries(await read($, touches)).filter(([, by]) => by[a.id]?.role === 'edits').map(([p]) => fileName(p))
  const facts = `Agent "${a.label}" (${PROVIDER_NAMES[a.provider]} ${short(a.model)}), ${a.isRunning ? 'running' : 'finished'}.
Task: ${a.task}
Last steps: ${(a.recent ?? [a.doing]).join(' | ')}
Files edited: ${edited.join(', ') || 'none'}
Context: ${kTokens(a.tokens)}/${kTokens(a.window)}`
  const answer = await $.model
    .complete({
      model: 'haiku',
      effort: 'low',
      maxTokens: 120,
      timeoutMs: 20_000,
      system: `${RELAY_RULES} Say in one line where this agent stands: done, doing, blocked on. Keep file names exact. Guess nothing the facts do not show.`,
      prompt: facts,
    })
    .catch(() => undefined)
  const text = answer?.isAnswered && answer.text.trim() ? oneLine(answer.text, 240) : `${a.isRunning ? 'now' : 'last'}: ${a.doing}`
  await postNote($, { from: a.label, to: 'you', text: `status: ${text}`, relayed: answer?.isAnswered === true })
}

/** A read-only agent's role on a file: a reviewer audits, a planner plans, the rest read. */
const readRole = (a: OrchestraAgent | undefined): OrchestraTouch['role'] =>
  a === undefined ? 'reads' : /reviewer|review/i.test(`${a.type} ${a.label} ${a.group}`) ? 'audits' : /^(Plan|Explore)$|Planning|Research/.test(`${a.type}`) || a.group === 'Planning' ? 'plans' : 'reads'

/** Records how an agent touches a file; an edit outranks a read and keeps the last few symbols. */
const touch = ($: EngineInterface, path: string, agentId: string, role: OrchestraTouch['role'], symbol?: string) =>
  update($, touches, all => {
    const file = all[path] ?? {}
    const prev = file[agentId]
    const symbols = symbol && !prev?.symbols.includes(symbol) ? [...(prev?.symbols ?? []), symbol].slice(-4) : (prev?.symbols ?? [])
    const next = { ...all, [path]: { ...file, [agentId]: { role: prev?.role === 'edits' ? 'edits' : role, symbols } } }
    // The 80 most recently touched files are enough for the pane.
    const keys = Object.keys(next)
    return keys.length > 80 ? Object.fromEntries(keys.slice(-80).map(k => [k, next[k]!])) : next
  })

const READ_TOOLS: Record<string, string> = { Read: 'file_path', Grep: 'path', NotebookRead: 'notebook_path' }

// --- State shared with the other hosts (Codex, Antigravity, any MCP host) in .orchestra/ ---------------

const DIR = '.orchestra'

/** One spelling per file: absolute, without "." or "..". */
const absolutePath = async ($: EngineInterface, path: string) => {
  const cwd = path.startsWith('/') ? '' : await $.session.cwd().catch(() => '')
  if (cwd === '' && !path.startsWith('/')) return path
  const parts: string[] = []
  for (const part of `${cwd}/${path}`.split('/')) {
    if (part === '..') parts.pop()
    else if (part !== '' && part !== '.') parts.push(part)
  }
  return `/${parts.join('/')}`
}

type ForeignClaim = { path: string; label: string }

// The folder is fixed at the first call: claims taken in it are released in it.
let bridgeHost: Promise<{ cwd: string; pid?: number }> | undefined
let guardRetryAt = 0
let foreign: { at: number; claims: ForeignClaim[] } = { at: -Infinity, claims: [] }
let syncedAt: number | undefined
const onDisk = new Set<string>()
let isReleasePending = false

const sharedHost = ($: EngineInterface) =>
  (bridgeHost ??= (async () => {
    // Claims live as long as the process that holds them. Without its pid here, the bridge looks for it itself.
    const pid = Number((await $.process.hookEnv().catch((): Record<string, string> => ({}))).CLAUDE_PID)
    return { cwd: await $.session.cwd(), ...(pid > 1 ? { pid } : {}) }
  })().catch(err => {
    bridgeHost = undefined
    throw err
  }))

/** Runs one command of runtime/bridge.mjs; undefined when it cannot run, and the mod goes on with what it has in memory. */
const bridge = async <T,>($: EngineInterface, command: string, input: object): Promise<T | undefined> => {
  const now = await $.clock.now().catch(() => 0)
  const isGuard = command === 'claim' || command === 'claims'
  if (isGuard && now < guardRetryAt) return undefined
  try {
    const run = await $.process.run(['/bin/sh', `${$.plugin.root}/runtime/run-node.sh`, `${$.plugin.root}/runtime/bridge.mjs`, command], {
      stdin: JSON.stringify({ ...(await sharedHost($)), ...input }),
      timeoutMs: 5_000,
    })
    const answer: unknown = run.exitCode === 0 ? JSON.parse(run.stdout) : undefined
    if (typeof answer === 'object' && answer !== null) return answer as T
  } catch {}
  // A broken bridge must not slow every edit down.
  if (isGuard) guardRetryAt = now + 30_000
  return undefined
}

/** Puts an agent's files on disk, or says who in another host holds one. */
const claimShared = async ($: EngineInterface, id: string, label: string, files: string[]) => {
  const running = Object.values(await read($, agents)).filter(a => a.isRunning).map(a => a.id)
  const answer = await bridge<{ conflict?: ForeignClaim }>($, 'claim', { files, id, label, running })
  if (answer !== undefined && answer.conflict === undefined) onDisk.add(id)
  return answer?.conflict
}

/** Who in another host holds the file, from a reading at most 2 s old. */
const foreignOwner = async ($: EngineInterface, path: string) => {
  const now = await $.clock.now()
  if (now - foreign.at >= 2_000) {
    // No claim files, no process: the usual case for a person working in one host.
    const isShared = await sharedHost($)
      .then(host => $.fs.list(`${host.cwd}/${DIR}/claims`))
      .then(files => files.some(f => /^[a-f\d]{64}$/.test(f.name)))
      .catch(() => false)
    const answer = isShared ? await bridge<{ claims: ForeignClaim[] }>($, 'claims', {}) : undefined
    foreign = { at: now, claims: answer?.claims ?? [] }
  }
  return foreign.claims.find(c => c.path === path)
}

/** Publishes this session's agents and groups, and brings the other hosts' claims and notes. It also writes BOARD.md. */
const syncShared = async ($: EngineInterface) => {
  const all = Object.values(await read($, agents))
  const now = await $.clock.now()
  const answer = await bridge<{ claims: ForeignClaim[]; notes: OrchestraNote[] }>($, 'sync', {
    create: all.some(a => a.provider !== 'claude'),
    since: syncedAt === undefined ? now - 86_400_000 : syncedAt - 5_000,
    groups: await read($, groups),
    snapshot: {
      main: { model: (await read($, main))?.model ?? '' },
      limits: await read($, limits),
      agents: [...all.filter(a => !a.isRunning).slice(-30), ...all.filter(a => a.isRunning)].map(
        ({ id, label, group, provider, model, account, isRunning, doing, report }) => ({ id, label, group, provider, model, account, isRunning, doing, report }),
      ),
    },
  })
  if (answer === undefined) {
    foreign = { at: -Infinity, claims: [] }
    return
  }
  syncedAt = now
  isReleasePending = false
  foreign = { at: now, claims: answer.claims ?? [] }
  if (!answer.notes?.length) return
  await update($, notes, list => {
    const known = new Set(list.map(n => n.id))
    const fresh = answer.notes.filter(n => !known.has(n.id))
    return fresh.length === 0 ? list : [...list, ...fresh].sort((a, b) => (a.at ?? 0) - (b.at ?? 0)).slice(-50)
  })
}

const releaseClaims = async ($: EngineInterface, id: string) => {
  const hadFiles = Object.values(await read($, claims)).some(c => c.agentId === id)
  await update($, claims, all => Object.fromEntries(Object.entries(all).filter(([, c]) => c.agentId !== id)))
  // The next sync releases what did not reach the disk.
  if ((onDisk.delete(id) || hadFiles) && await bridge($, 'release', { id }) === undefined) isReleasePending = true
}

// --- Accounts: several sign-ins of one CLI ------------------------------------------------------------

/** The account a CLI runs with: its key for blocks, the variable that selects it, and the other names. */
type SignIn = { account: string; key: string; env: Record<string, string>; others: string[] }
type SignIns = Partial<Record<OrchestraProvider, SignIn>>

// The active account per provider; empty when the person configured none.
let signIns: SignIns = {}
const keyOf = (provider: OrchestraProvider, signIn = signIns[provider]) => signIn?.key ?? provider

/** Reads the accounts again: the active one of every provider, or the one named for a task. */
const signInFor = async ($: EngineInterface, provider: OrchestraProvider, name?: string): Promise<{ error?: string; signIn?: SignIn }> => {
  const answer = await bridge<{ accounts?: Partial<Record<OrchestraProvider, SignIn & { error?: string }>>; error?: string }>($, 'accounts', name ? { accounts: { [provider]: name } } : {})
  if (answer?.error) return { error: `Error: the Orchestra accounts cannot be read (${answer.error}).` }
  if (answer?.accounts === undefined) {
    // "default" is the CLI's own sign-in and needs no reading; the last active account must not take its place.
    if (name === 'default') return { signIn: { account: name, key: provider, env: {}, others: [] } }
    return name ? { error: 'Error: the Orchestra accounts cannot be read; they need Node 22.18+.' } : { signIn: signIns[provider] }
  }
  if (!name) signIns = Object.fromEntries(Object.entries(answer.accounts).filter(([, row]) => !row?.error))
  const row = answer.accounts[provider]
  return row?.error ? { error: `Error: ${row.error}.` } : { signIn: row }
}

// Set after the login shell ran: agy's variable is HOME, and moving it earlier would skip the person's profile and PATH.
const withAccount = (argv: string[], signIn?: SignIn) => {
  const vars = Object.entries(signIn?.env ?? {}).map(([name, value]) => `${name}=${value}`)
  return vars.length > 0 ? ['env', ...vars, ...argv] : argv
}

/** Orchestra never changes account by itself; it only says which others there are. */
const otherAccounts = (provider: OrchestraProvider, signIn?: SignIn) =>
  signIn?.others.length ? ` Other ${provider} accounts: ${signIn.others.join(', ')} (pass "account" to use one).` : ''

// --- External CLI agents ---------------------------------------------------

// Runs through a login shell so the CLIs resolve from the person's PATH even when the app started without it.
const viaShell = (argv: string[]) => ['/bin/zsh', '-lc', 'exec "$0" "$@"', ...argv]

const loadCodexModels = async ($: EngineInterface): Promise<OrchestraModel[]> => {
  // `codex debug models` asks the CLI itself; models_cache.json is only what an older CLI last fetched.
  const { exitCode, stdout } = await $.process.run(
    ['/bin/zsh', '-lc', 'command -v codex >/dev/null && (codex debug models 2>/dev/null || cat "$HOME/.codex/models_cache.json")'],
    { timeoutMs: 30_000 },
  )
  if (exitCode !== 0) return []
  return parseCodexModels(stdout)
}

const loadAgyModels = async ($: EngineInterface): Promise<OrchestraModel[]> => {
  const { exitCode, stdout } = await $.process.run(viaShell(['agy', 'models']), { timeoutMs: 30_000 })
  return exitCode === 0 ? parseAgyModels(stdout) : []
}

const loadOpencodeModels = async ($: EngineInterface): Promise<OrchestraModel[]> => {
  const { exitCode, stdout } = await $.process.run(viaShell(['opencode', 'models']), { timeoutMs: 30_000 })
  return exitCode === 0 ? parseOpencodeModels(stdout) : []
}

// Copilot runs on auto: Copilot picks the model from what the plan allows, so auto is the one model offered.
const loadCopilotModels = async ($: EngineInterface): Promise<OrchestraModel[]> => {
  const { exitCode } = await $.process.run(viaShell(['copilot', '--version']), { timeoutMs: 30_000 })
  return exitCode === 0 ? [{ provider: 'copilot', id: 'auto', name: 'Copilot picks the model', window: 200_000, efforts: [] }] : []
}

const loadKimiModels = async ($: EngineInterface): Promise<OrchestraModel[]> => {
  const { exitCode, stdout } = await $.process.run(
    ['/bin/zsh', '-lc', 'command -v kimi >/dev/null && cat "$HOME/.kimi-code/config.toml"'],
    { timeoutMs: 10_000 },
  )
  return exitCode === 0 ? parseKimiModels(stdout) : []
}

/** Copilot premium requests spent in the current calendar month, kept across sessions. */
type Premium = { month: string; used: number }
const monthOf = (ms: number) => new Date(ms).toISOString().slice(0, 7)

const premiumUsed = async ($: EngineInterface) => {
  // The pane reads this on every draw; a store that cannot answer means nothing counted, not a blank pane.
  const p = (await $.store.get('copilotPremium').catch(() => undefined)) as Premium | undefined
  return p?.month === monthOf(await $.clock.now()) ? p.used : 0
}

const countPremium = async ($: EngineInterface, n: number) => {
  const month = monthOf(await $.clock.now())
  await $.store.set('copilotPremium', { month, used: (await premiumUsed($)) + n })
  $.ui.invalidate('ui.render')
}

/** Account refusals, by "provider" or "provider:model", kept across sessions until they lapse. */
/** kind: limit (a usage window, lifts at its reset), credits (balance spent), refused (plan or sign-in); at: when it was seen. */
type Block = { reason: string; until: number; kind?: BlockKind; at?: number }
type Blocks = Record<string, Block>

const applyBlocks = (models: OrchestraModel[], blocks: Blocks, now: number, use: SignIns = {}): OrchestraModel[] =>
  models.map(({ blocked: _, blockedUntil: _u, ...m }) => {
    // A lapsed model block must not hide a live block on its whole CLI.
    const key = keyOf(m.provider, use[m.provider])
    const b = [blocks[`${key}:${m.id}`], blocks[key]].find(x => x !== undefined && now < x.until)
    return b ? { ...m, blocked: b.reason, blockedUntil: b.until } : m
  })

const readBlocks = async ($: EngineInterface) => ((await $.store.get('blocked')) as Blocks | undefined) ?? {}

// Every change to the block list waits its turn: parallel probes and failing runs would otherwise overwrite each other's read-modify-write.
let blocksQueue: Promise<unknown> = Promise.resolve()

const changeBlocks = ($: EngineInterface, change: (blocks: Blocks) => Blocks) => {
  const done = blocksQueue.then(async () => {
    const blocks = change(await readBlocks($))
    const now = await $.clock.now()
    await $.store.set('blocked', blocks)
    await update($, catalog, current => applyBlocks(current, blocks, now))
    await $.store.set('catalog', await read($, catalog))
  })
  blocksQueue = done.catch(() => {})
  return done
}

/** The catalog with its blocks checked again now, so a lapsed one frees its model within the session. */
const liveCatalog = async ($: EngineInterface, use?: SignIns) => applyBlocks(await read($, catalog), await readBlocks($), await $.clock.now(), use)

/** Marks the model, or the whole CLI when the refusal is account-wide, so routing stops offering it until the reset it names. */
const blockRefused = async ($: EngineInterface, provider: OrchestraExternal, model: string, text: string, signIn?: SignIn) => {
  const line = text.split(/\n|; /).find(l => REFUSAL_RE.test(l) || (provider === 'codex' && codexModelRefused(l)))
  if (line === undefined) return undefined
  const wide = ACCOUNT_WIDE_RE.test(line) && !(provider === 'codex' && codexModelRefused(line)) && !(provider === 'junie' && /lite-only/i.test(line))
  // A refusal of the CLI's default model that says nothing about the account cannot tell which model to leave out.
  if (!wide && model === 'default') return undefined
  const now = await $.clock.now()
  const kind = kindOfRefusal(line)
  const until = resetIn(line, now) ?? now + (kind === 'limit' ? 2 : 72) * 3_600_000
  const reason = oneLine(line.replace(/^(error:\s*)+/i, ''), 90)
  const keys = refusalKeys(provider, model, line, wide, (await read($, catalog)).filter(m => m.provider === provider).map(m => m.id))
    .map(key => keyOf(provider, signIn) + key.slice(provider.length))
  await changeBlocks($, blocks => ({ ...blocks, ...Object.fromEntries(keys.map(key => [key, { reason, until, kind, at: now }])) }))
  return wide ? ('provider' as const) : ('model' as const)
}

// --- Usage each CLI exposes -------------------------------------------------------------------------

// Codex writes its plan's windows into every session log; the newest log that has them is the last reading.
/** The screen text a CLI shows for its usage command, or why it could not be read. */
const ptyUsage = async ($: EngineInterface, cli: string[], command: string, ready = 15, after = 10) => {
  const r = await $.process.run(
    ['/bin/zsh', '-lc', 'cd ~ && command -v "$4" >/dev/null && exec python3 -I - "$@"', 'zsh', String(ready), command, String(after), ...cli],
    { stdin: PTY_USAGE, timeoutMs: (ready + after + 20) * 1000 },
  )
  return r.exitCode === 0 ? { text: r.stdout } : { blocked: r.exitCode === 3 ? oneLine(r.stdout, 80) : `exit ${r.exitCode}` }
}

let quotaRun: Promise<void> | undefined

/**
 * Reads the usage each CLI shows: Codex /status, agy /usage and kimi /usage in a hidden terminal, Copilot through gh,
 * the Codex session log when its screen cannot be read. A used-up window blocks what it covers until it resets;
 * an Antigravity group with room again lifts its models' limit and credits blocks.
 */
const loadQuotas = ($: EngineInterface) => {
  quotaRun ??= readQuotas($).finally(() => (quotaRun = undefined))
  return quotaRun
}

const readQuotas = async ($: EngineInterface) => {
  const now = await $.clock.now()
  const run = async (script: string, parse: (out: string, now: number) => OrchestraQuota | undefined) => {
    const r = await $.process.run(['/bin/zsh', '-lc', script], { timeoutMs: 20_000 })
    return r.exitCode === 0 ? parse(r.stdout, now) : undefined
  }
  const screen = async (cli: string[], command: string, parse: (out: string, now: number) => OrchestraQuota | undefined) => {
    const r = await ptyUsage($, cli, command)
    return r.text !== undefined ? parse(r.text, now) : undefined
  }
  const has = new Set((await read($, catalog)).map(m => m.provider))
  const [codexScreen, codexLog, copilot, agy, kimi] = await Promise.all([
    has.has('codex') ? screen(['codex', '-c', 'check_for_update_on_startup=false'], '/status', parseCodexStatus).catch(() => undefined) : undefined,
    run(CODEX_LIMITS, parseCodexLimits).catch(() => undefined),
    run('command -v gh >/dev/null && gh api /copilot_internal/user', parseCopilotQuota).catch(() => undefined),
    has.has('agy') ? screen(['agy'], '/usage', parseAgyUsage).catch(() => undefined) : undefined,
    has.has('kimi') ? screen(['kimi'], '/usage', parseKimiUsage).catch(() => undefined) : undefined,
  ])
  const codex = codexScreen ?? codexLog
  const fresh = { codex, copilot, agy, kimi }
  await update($, quotas, q => ({ ...q, ...Object.fromEntries(Object.entries(fresh).filter(([, v]) => v !== undefined)) }))
  $.ui.invalidate('ui.render')
  for (const [provider, q] of [['codex', codex], ['copilot', copilot]] as const) {
    const full = q?.windows.find(w => w.percentUsed >= 100 && w.resetsAt !== undefined && Date.parse(w.resetsAt) > now)
    if (full?.resetsAt) {
      const reason = `${LIMIT_NAMES[full.kind] ?? full.kind} limit used up`
      await changeBlocks($, blocks => ({ ...blocks, [provider]: { reason, until: Date.parse(full.resetsAt!), kind: 'limit', at: q!.at } }))
    } else if (q !== undefined && q.windows.length > 0 && q.windows.every(w => current(w, now).percentUsed < 100)) {
      // Room again in a reading taken after the refusal: its limit block no longer holds (an older reading proves nothing).
      await changeBlocks($, blocks => {
        const b = blocks[provider]
        if (b === undefined || b.kind !== 'limit' || (b.at ?? Infinity) >= q.at) return blocks
        const { [provider]: _, ...rest } = blocks
        return rest
      })
    }
  }
  if (agy?.groups) {
    const ids = (await read($, catalog)).filter(m => m.provider === 'agy').map(m => m.id)
    await changeBlocks($, blocks => {
      const next = { ...blocks }
      for (const g of agy.groups ?? []) {
        const mine = ids.filter(id => g.models.some(name => slug(id).startsWith(slug(name))))
        const full = g.windows.filter(w => w.percentUsed >= 100 && w.resetsAt !== undefined && Date.parse(w.resetsAt) > now)
        const last = full.map(w => Date.parse(w.resetsAt!)).sort((a, b) => b - a)[0]
        for (const id of mine) {
          const key = `agy:${id}`
          if (last !== undefined) {
            const w = full.find(x => Date.parse(x.resetsAt!) === last)!
            next[key] = { reason: `${g.name}: ${LIMIT_NAMES[w.kind] ?? w.kind} limit used up`, until: last, kind: 'limit', at: now }
          } else if (next[key] && (next[key]!.kind ?? kindOfRefusal(next[key]!.reason)) !== 'refused') {
            // The group has room again: a past limit or credits refusal no longer holds.
            delete next[key]
          }
        }
      }
      return next
    })
  }
}

/** A window whose reset has passed since the reading is empty again. */
const current = (l: OrchestraLimit, now: number): OrchestraLimit =>
  l.resetsAt !== undefined && Date.parse(l.resetsAt) <= now ? { kind: l.kind, percentUsed: 0 } : l

const planLimits = (windows: OrchestraLimit[]) => windows.filter(w => w.kind === 'five_hour' || w.kind === 'seven_day')
const usedStep = (percent: number) => Math.floor(percent / 10) * 10

/**
 * One line per CLI for the routing prompt: used share in steps of 10 and the reset only near the limit.
 * The prompt sits before the whole conversation in the cache, so every change of its text makes the next
 * request write the entire context again; exact percents and reading times would do that every few minutes.
 */
const usageLines = (claude: OrchestraLimit[], q: Partial<Record<OrchestraExternal, OrchestraQuota>>, premium: number, now: number) => {
  const windows = (ls: OrchestraLimit[]) =>
    ls
      .map(w => current(w, now))
      .map(l => {
        const used = Math.min(100, usedStep(l.percentUsed))
        const reset = used >= 80 && l.resetsAt ? ` (resets ${clockAt(Date.parse(l.resetsAt), now)})` : ''
        return `${LIMIT_NAMES[l.kind] ?? l.kind} ${used >= 100 ? 'used up' : `${used}%+ used`}${reset}`
      })
      .join(', ')
  const copilotLeft = (credits: string | undefined) => {
    const m = /^(\d+)\/(\d+)/.exec(credits ?? '')
    return m ? `about ${Math.floor((Number(m[1]) / Math.max(1, Number(m[2]))) * 10) * 10}% of ${m[2]} premium requests left` : credits
  }
  return [
    claude.length > 0 ? `- claude: ${windows(claude)}` : '',
    q.codex ? `- codex: ${windows(q.codex.windows)}${q.codex.credits ? `, ${q.codex.credits}` : ''}` : '',
    q.copilot ? `- copilot: ${copilotLeft(q.copilot.credits)}${q.copilot.windows.some(w => current(w, now).percentUsed >= 80) ? `, ${windows(q.copilot.windows)}` : ''}` : `- copilot: ${Math.floor(premium / 10) * 10}+ premium requests spent this month (counted by the mod)`,
    ...(q.agy?.groups ?? []).map(g => `- agy ${g.name} (${g.models.join(', ')}): ${windows(g.windows)}`),
    q.agy?.credits ? `- agy: ${q.agy.credits}` : '',
    q.kimi?.note ? `- kimi plan usage: ${q.kimi.note}` : '',
  ].filter(Boolean)
}

/** Where work should go, by level. Steps of 10 and no reset times: this text too must stay the same between small changes. */
const roomLine = (claude: OrchestraLimit[], q: Partial<Record<OrchestraExternal, OrchestraQuota>>, now: number, catalog: OrchestraModel[]) => {
  const pools = [
    { name: 'claude', windows: planLimits(claude) },
    { name: 'codex', windows: freshQuota(q.codex, now)?.windows ?? [] },
    { name: 'copilot', windows: freshQuota(q.copilot, now)?.windows ?? [] },
    ...(freshQuota(q.agy, now)?.groups ?? []).map(g => ({ name: `agy ${g.name}`, windows: g.windows })),
  ].flatMap(({ name, windows }) => {
    const room = roomOf(windows.map(w => ({ kind: w.kind, percentUsed: usedStep(current(w, now).percentUsed) })), now)
    return room === undefined ? [] : [{ name, room }]
  }).sort((a, b) => b.room - a.room)
  const levels = (['plenty', 'some', 'tight'] as const).flatMap(level => {
    const names = pools.filter(p => roomLevel(p.room) === level).map(p => p.name)
    return names.length ? [`${level}: ${names.join(', ')}`] : []
  })
  const free = catalog.some(m => m.provider === 'opencode' && /^opencode\/.+-free$/.test(m.id) && !m.blocked && !m.stale)
  return [levels.length ? `Room now: ${levels.join('; ')}.` : '', free ? 'No quota: opencode free models.' : ''].filter(Boolean).join(' ')
}

/** The readings come from each CLI's default account, so they say nothing about another one in use. */
const defaultUsage = (all: Partial<Record<OrchestraExternal, OrchestraQuota>>, use: SignIns = {}) =>
  Object.fromEntries(Object.entries(all).filter(([p]) => keyOf(p as OrchestraExternal, use[p as OrchestraExternal]) === p)) as typeof all

/** One line per CLI with several accounts, for the routing prompt; none configured, nothing added. */
const accountLines = () =>
  Object.entries(signIns).filter(([, s]) => s.others.length > 0).map(([p, s]) => `- ${p} accounts: ${s.account} (active), ${s.others.join(', ')}; delegate's "account" picks one, and only the person decides to change it after a limit`)

/** Another open model of the same CLI and tier for a refused one; none when the tier has no other (a clear failure beats a weaker model). */
const fallbackFor = (all: OrchestraModel[], provider: OrchestraExternal, refused: string) => {
  const open = all.filter(m => m.provider === provider && m.blocked === undefined && m.id !== refused && !neverPick(m))
  const first = FALLBACK_FIRST[provider]?.map(id => open.find(m => m.id === id)).find(m => m !== undefined)
  if (first !== undefined) return first
  const tiers = (Object.keys(TIER_MATCH) as Tier[]).filter(t => TIER_MATCH[t].test(refused))
  return tiers.length > 0 ? open.find(m => tiers.some(t => TIER_MATCH[t].test(m.id))) : open[0]
}

const loadJunieModels = async ($: EngineInterface) => {
  const result = await $.process.run(viaShell(['junie', 'list-models']), { timeoutMs: 10_000 })
  return result.exitCode === 0 ? parseJunieModels(result.stdout) : []
}

const loadAutoModel = async ($: EngineInterface, provider: 'gemini' | 'qwen') => {
  const result = await $.process.run(viaShell([provider, '--help']), { timeoutMs: 5_000 })
  return result.exitCode === 0 && ['--prompt', '--approval-mode', 'stream-json'].every(flag => result.stdout.includes(flag)) ? [autoModel(provider)] : []
}

const loadCatalog = async ($: EngineInterface) => {
  const none = (): OrchestraModel[] => []
  const now = await $.clock.now()
  const fresh = (
    await Promise.all([
      loadCodexModels($).catch(none),
      loadAgyModels($).catch(none),
      loadOpencodeModels($).catch(none),
      loadCopilotModels($).catch(none),
      loadKimiModels($).catch(none),
      loadJunieModels($).catch(none),
      loadAutoModel($, 'gemini').catch(none),
      loadAutoModel($, 'qwen').catch(none),
    ])
  ).flat().map(m => ({ ...m, verifiedAt: now }))
  // A CLI that answered nothing (offline, slow sign-in) keeps the models it listed last time.
  const previous = await read($, catalog)
  const kept = previous.filter(m => !fresh.some(f => f.provider === m.provider)).map(m => m.verifiedAt === undefined ? m : { ...m, stale: true })
  const all = applyBlocks([...fresh, ...kept], await readBlocks($), await $.clock.now())
  await update($, catalog, () => all)
  await $.store.set('catalog', all)
}

type DelegateInput = {
  action?: 'start' | 'stop' | 'list' | 'probe' | 'route'
  tier?: RouteRequest['tier']
  kind?: RouteRequest['kind']
  contextTokens?: number
  maxOutputTokens?: number
  allowFallback?: boolean
  autoSelected?: boolean
  /** The effort came with the auto-selected model, not from the caller: a retry may pick another. */
  autoEffort?: boolean
  provider?: OrchestraExternal
  task?: string
  label?: string
  model?: string
  effort?: string
  fast?: boolean
  write?: boolean
  files?: string[]
  group?: string
  reportTo?: string
  review?: OrchestraProvider
  id?: string
  agentId?: string
  /** A sign-in of that CLI by name; the project's active one when left out. */
  account?: string
  /** What `account` came to, read when the task starts. */
  signIn?: SignIn
  /** Set on the one retry after a refused model. */
  retried?: boolean
  /** The model the account refused before this retry. */
  retriedFrom?: string
}

const BOARD_FILE = `${DIR}/BOARD.md`

// Reports live in the project; the folder's own .gitignore keeps them out of commits.
const writeShared = async ($: EngineInterface, path: string, text: string) => {
  if (!(await $.fs.exists(`${DIR}/.gitignore`))) await $.fs.write(`${DIR}/.gitignore`, '*\n')
  await $.fs.write(path, text)
}

const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13)

// shortcut: a stop is noticed on the child's next output; a silent child runs until it writes or exits.
const stopRequested = new Set<string>()
const externalSequence: Partial<Record<OrchestraExternal, number>> = {}

/** Lines "TO <name>: <message>" in a report become board notes. */
const messagesIn = (report: string) =>
  [...report.matchAll(/^\s*TO\s+([^:\n]+):\s*(.+)$/gim)].map(m => ({ to: (m[1] ?? '').trim(), text: (m[2] ?? '').trim() }))

const usedAccounts = (input: DelegateInput): SignIns => (input.provider && input.signIn ? { [input.provider]: input.signIn } : {})

const externalPrompt = async ($: EngineInterface, input: DelegateInput, label: string, from: string, group: string, reportPath: string) => {
  const live = Object.values(await read($, agents)).filter(a => a.isRunning && a.label !== label)
  const held = [...Object.entries(await read($, claims)), ...foreign.claims.map(c => [c.path, c] as const)]
  const allNotes = await read($, notes)
  const line = (n: OrchestraNote) => `${n.from}${n.to ? ` -> ${n.to}` : ''}: ${n.text}`
  const owned = input.files ?? []
  const goal = (await read($, groups))[group]
  return `You are "${label}", an external ${PROVIDER_NAMES[input.provider ?? 'codex']} agent in group "${group}"${goal ? ` (goal: ${goal})` : ''} on a team of coding agents working in this project at the same time.
Task from ${from}:
${input.task}

Files you own: ${owned.length > 0 ? owned.join(', ') : 'none named; change only what the task needs'}.
${input.write === false ? 'This is a read-only task: change no files.\n' : ''}${input.provider === 'agy' ? 'You run headless. Use file tools to read and edit only inside the project folder. Shell commands and paths outside the project require approval nobody can give and end the run. Leave checks to whoever called you and list pending checks in your report.\n' : ''}Files other agents hold right now (do not edit them): ${held.filter(([, c]) => c.label !== label).map(([p, c]) => `${p} (${c.label})`).join(', ') || 'none'}.
Other agents running: ${live.map(a => `${a.label} [${PROVIDER_NAMES[a.provider]}] ${oneLine(a.task, 80)}`).join('; ') || 'none'}.
Notes for you: ${allNotes.filter(n => n.to === label || n.to === group).map(line).join(' | ') || 'none'}.
Recent board: ${allNotes.slice(-8).map(n => oneLine(line(n), 200)).join(' | ') || 'empty'}.

Shared board file: ${BOARD_FILE} (who holds which file, notes, other agents' reports in ${DIR}/reports/). It is rewritten as the team works: read it before you start, before you edit a file another agent may touch, and again before you finish.

Your report is read by ${input.reportTo ?? from}${input.review ? ` and checked by a ${PROVIDER_NAMES[input.review]} reviewer` : ''}. ${
    // AGY and Junie can write a report for write tasks. Read-only runs depend on the final response.
    input.write === false || (input.provider !== 'agy' && input.provider !== 'junie')
      ? `Your final message is saved as your report in ${reportPath}, so make that final message the complete report; do not write that file yourself.`
      : `Write your complete report to ${reportPath} before you finish (that file is yours to write), and end your reply with the same report.`
  }
Report format (Markdown):
## Summary
## Files changed
## How I checked it
## Left undone or risky
## Messages
One line per message, "TO <agent or group>: <message>"; they are posted to the board.${(await isLean($)) ? `\n\n${LEAN_AGENT}\nEach report section at most 3 lines.` : ''}`
}

const runExternal = async ($: EngineInterface, id: string, input: DelegateInput, label: string, from: string, prompt: string, reportPath: string) => {
  const provider = input.provider ?? 'codex'
  const trail: string[] = []
  let buffer = ''
  let streamed = ''
  let finalText = ''
  let error = ''
  let stderr = ''
  let ended: { code: number | null; signal: string | null } = { code: null, signal: null }
  const known = new Set(input.files ?? [])
  const apply = async (fact: StreamFact) => {
    if (fact.text) streamed += fact.text
    if (fact.finalText) finalText = fact.finalText
    if (fact.error) error = fact.error
    const patch: Partial<OrchestraAgent> = {}
    if (fact.doing) {
      await setDoing($, id, oneLine(fact.doing, 90))
      if (trail.at(-1) !== oneLine(fact.doing, 160)) trail.push(oneLine(fact.doing, 160))
      if (trail.length > 40) trail.shift()
    }
    if (fact.tokens) patch.tokens = fact.tokens
    if (fact.model) patch.model = fact.model
    // The count stands for the default account, the only one whose usage the pane shows.
    if (fact.premium && (input.signIn?.account ?? 'default') === 'default') await countPremium($, fact.premium)
    if (Object.keys(patch).length > 0) await patchAgent($, id, patch)
    const me = (await read($, agents))[id]
    // OpenCode and Kimi report paths relative to the project; claims are absolute like the Claude agents' edits.
    const edited = await Promise.all((fact.edited ?? []).map(path => absolutePath($, path)))
    for (const path of await Promise.all((fact.read ?? []).map(path => absolutePath($, path)))) await touch($, path, id, input.write === false ? readRole(me) === 'reads' ? 'audits' : readRole(me) : readRole(me))
    for (const path of edited) await touch($, path, id, 'edits')
    for (const path of edited) {
      if (known.has(path)) continue
      known.add(path)
      // The CLI edits outside the guard; claiming what it touches warns the Claude agents off.
      await update($, claims, all => (all[path] ? all : { ...all, [path]: { agentId: id, label } }))
      await logEvent($, { kind: 'claim', from: label, text: `editing ${fileName(path)}` })
      const other = (await read($, claims))[path]?.agentId === id ? await claimShared($, id, label, [path]) : undefined
      if (other) await logEvent($, { kind: 'blocked', from: label, to: other.label, text: `edited ${fileName(path)}, held there` })
    }
  }

  try {
    const child = $.process.spawn({ argv: viaShell(withAccount(argvFor(effortInName(input.model ?? '') ? { ...input, effort: undefined } : input, prompt, reportPath), input.signIn)) })
    const it = child[Symbol.asyncIterator]()
    for (;;) {
      const step = await it.next()
      if (step.done) {
        ended = step.value
        break
      }
      if (step.value.stream === 'stderr') {
        stderr = (stderr + step.value.text).slice(-2000)
      } else {
        buffer += step.value.text
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) if (line.trim()) await apply(readStreamLine(provider, line))
      }
      if (stopRequested.has(id)) {
        await it.return?.(undefined as never)
        error = 'stopped'
        break
      }
    }
    if (buffer.trim()) await apply(readStreamLine(provider, buffer))
  } catch (err) {
    error = `could not start ${provider}: ${String(err)}`
  }
  stopRequested.delete(id)

  // The file the agent (or the CLI) wrote wins; the streamed answer is the fallback.
  const written = (await $.fs.exists(reportPath).catch(() => false)) ? await $.fs.read(reportPath).catch(() => '') : ''
  const report = (typeof written === 'string' && written.trim() ? written : finalText || streamed).trim()
  const exitFailed = error !== '' || (ended.code !== null && ended.code !== 0)
  const failed = exitFailed || report === ''
  let why = exitFailed
    ? error || `exit ${ended.code}; ${oneLine(stderr.split('\n').filter(l => !/^\d{4}-\d\d-\d\dT/.test(l)).join(' '), 300)}`
    : report === ''
      ? `ended without a report (last step: ${trail.at(-1) ?? 'none'})`
      : ''
  const agent = (await read($, agents))[id]
  // A stop is the person's choice, not a refusal: it neither blocks the model nor retries.
  const refused =
    exitFailed && error !== 'stopped' ? await blockRefused($, provider, input.model ?? 'default', `${error}\n${stderr}`, input.signIn).catch(() => undefined) : undefined
  if (refused) why += otherAccounts(provider, input.signIn)
  // A refused model gets one retry on another model of the same CLI and tier before anyone hears of it.
  const mayRetry = refused === 'model' && !input.retried && (input.allowFallback || input.autoSelected)
    && known.size === (input.files?.length ?? 0) && (input.write === false || trail.length === 0)
  const again = { ...input, model: undefined, ...(input.autoEffort ? { effort: undefined } : {}) }
  const next = mayRetry ? input.autoSelected
    ? ((await recommend($, again)).selected ?? (input.tier ? undefined : (await recommend($, { ...again, tier: 'small' })).selected))?.model
    : fallbackFor(await liveCatalog($, usedAccounts(input)), provider, input.model ?? '')
    : undefined
  if (next !== undefined && next.id !== input.model) {
    const { effort: _, ...rest } = input
    const keepEffort = input.effort !== undefined && next.efforts.includes(input.effort)
    const retry: DelegateInput = { ...rest, ...(keepEffort ? { effort: input.effort } : {}), model: next.id, retried: true, retriedFrom: input.model ?? 'default' }
    await patchAgent($, id, { model: next.id, effort: effortInName(next.id) ?? retry.effort ?? 'default', doing: `retrying on ${next.id}` })
    await logEvent($, { kind: 'note', from: label, text: `${input.model} refused by the account, retrying on ${next.id}` })
    // The first try's report file must not pass for the retry's.
    await writeShared($, reportPath, '').catch(() => {})
    return runExternal($, id, retry, label, from, prompt, reportPath)
  }
  await recordOutcome($, provider, input.model ?? 'default', input.tier ?? 'medium', failed, error === 'stopped').catch(() => {})
  const reader = input.reportTo?.trim() || from
  await writeShared(
    $,
    reportPath,
    `# ${label} — ${failed ? 'FAILED' : 'finished'}

- Agent: ${PROVIDER_NAMES[provider]} · ${agent?.model ?? input.model ?? 'default'} · effort ${agent?.effort ?? '-'}${agent?.account ? ` · account ${agent.account}` : ''}
- Group: ${agent?.group ?? GENERAL}
- Asked by: ${from} · report for: ${reader}${input.review ? ` · reviewed by: ${PROVIDER_NAMES[input.review]}` : ''}
${input.retriedFrom ? `- Retried: ${input.retriedFrom} was refused by the account, ran on ${input.model}\n` : ''}${failed ? `- Problem: ${why}\n` : ''}
## Task
${input.task}

${report || '(The agent left no report.)'}

## Activity
${trail.map(t => `- ${t}`).join('\n') || '- (none)'}
${exitFailed && stderr.trim() ? `\n## stderr (tail)\n\`\`\`\n${stderr.trim().slice(-1500)}\n\`\`\`\n` : ''}`,
  ).catch(() => {})

  const freed = Object.values(await read($, claims)).filter(c => c.agentId === id).length
  await patchAgent($, id, { isRunning: false, doing: failed ? `failed: ${oneLine(why, 80)}` : 'done', report: reportPath })
  for (const msg of messagesIn(report)) await postNote($, { from: label, to: await resolveRecipient($, msg.to), text: msg.text })
  const digest = report === '' ? { text: '', relayed: false } : await relay($, report, 'report')
  const summary = `${failed ? `FAILED (${why}). ` : ''}Report: ${reportPath}. ${digest.relayed ? digest.text : oneLine(report.replace(/^#+\s*/gm, ''), 300)}`
  await postNote($, { from: label, to: reader, text: summary, relayed: digest.relayed })
  if (reader !== from) await postNote($, { from: label, to: from, text: summary, relayed: digest.relayed })
  await logEvent($, {
    kind: 'done',
    from: label,
    to: reader,
    text: `${failed ? 'failed' : 'finished'}, report ${fileName(reportPath)}${freed > 0 ? `, released ${freed} file${freed === 1 ? '' : 's'}` : ''}`,
  })
  await releaseClaims($, id)

  // A second model reads the report: the reviewer the orchestrator asked for.
  let reviewLine = ''
  if (input.review && !failed) {
    const changed = input.files ?? []
    const task = `Review the work of agent "${label}" (${PROVIDER_NAMES[provider]}). Read its report at ${reportPath}${changed.length > 0 ? ` and the files it owned: ${changed.join(', ')}` : ' and the files it lists as changed'}. Check it against its task (in the report), run the project's tests or checks where they exist, and say whether it is correct. List concrete problems with file and line. Post the verdict to "${label}" and "${reader}".`
    if (input.review === 'claude') {
      reviewLine = await $.agent
        .spawn({ prompt: task, description: `${agent?.group ?? GENERAL}: review ${label}`, subagentType: 'orchestra:reviewer' })
        .then(() => '\nReview: started an orchestra:reviewer (Claude).')
        .catch(err => `\nReview: could not start an orchestra:reviewer (${String(err)}); start one yourself on ${reportPath}.`)
    } else {
      const started = await startExternal($, { provider: input.review, task, label: `review-${label}`, write: false, group: agent?.group, reportTo: reader })
      reviewLine = `\nReview: ${String(started.result)}`
    }
  }
  await syncShared($).catch(() => {})
  await showStatus($)
  void loadQuotas($).catch(() => {})
  if (from === 'orchestrator') {
    await $.prompt.submit({
      text: `orchestra: external agent "${label}" (${PROVIDER_NAMES[provider]} ${agent?.model ?? ''}, effort ${agent?.effort ?? '-'}) ${failed ? `failed: ${why}` : 'finished'}${input.retriedFrom ? ` after ${input.retriedFrom} was refused` : ''}. Full report: ${reportPath}${reader !== from ? ` (addressed to ${reader})` : ''}.${reviewLine}\n\n${digest.relayed ? `Haiku digest (read the file for detail):\n${digest.text}` : (report.length > 1500 ? `${report.slice(0, 1500)}… (rest in the file)` : report) || '(no report)'}`,
    })
  }
}

/** Sends one prompt to a model the coordinator explicitly selected. */
const probeModels = async ($: EngineInterface, { provider, model, account }: DelegateInput) => {
  if (!provider || !model) return 'Select one provider and one model to probe. The probe uses that account.'
  if (provider === 'junie') return 'Junie print mode has no read-only probe. Use doctor for its published catalog.'
  const { error: noAccount, signIn } = await signInFor($, provider, account)
  if (noAccount) return noAccount
  await loadCatalog($)
  const selected = (await read($, catalog)).find(m => !m.stale && m.provider === provider && m.id === model)
  if (!selected) return 'The selected CLI did not advertise that model.'
  const ask: DelegateInput = { provider, model, write: false, ...(selected.efforts.includes('low') ? { effort: 'low' } : {}) }
  const run = await $.process.run(viaShell(withAccount(argvFor(ask, 'Reply with exactly: OK'), signIn)), { timeoutMs: 120_000 })
    .catch(err => ({ exitCode: 1, stdout: '', stderr: String(err) }))
  const error = run.stdout.split('\n').map(line => readStreamLine(provider, line).error).find(Boolean) ?? ''
  const key = keyOf(provider, signIn)
  const name = `${key}:${model}`
  if (run.exitCode === 0 && !error) {
    await changeBlocks($, ({ [name]: _a, [key]: _b, ...rest }) => rest)
    return `ok ${name}`
  }
  const said = `${error}\n${run.stderr}`.split('\n').filter(line => line.trim())
  const refused = await blockRefused($, provider, model, said.join('\n'), signIn)
  return `${refused ? 'refused' : 'failed'} ${name}: ${oneLine(said.find(line => REFUSAL_RE.test(line)) ?? said.at(-1) ?? `exit ${run.exitCode}`, 110)}`
}

// Starts of one turn run at once: each pick waits for the one before, and counts it until its agent is listed.
let pickQueue: Promise<unknown> = Promise.resolve()
const picking: Partial<Record<OrchestraProvider, number>> = {}

const startExternal = async ($: EngineInterface, input: DelegateInput): Promise<{ result: string }> => {
  if (!input.task?.trim()) return { result: 'Error: task is required.' }
  if (input.provider === undefined) {
    if (input.account !== undefined || input.model !== undefined) return { result: 'Error: provider is required when specifying an account or model.' }
    const pick = pickQueue.catch(() => {}).then(async () => {
      // The active accounts may have changed on disk since the last start.
      await signInFor($, 'codex')
      const route = await recommend($, input)
      if (route.action === 'stay') return { result: 'Error: do this small task in this chat or name a provider.' }
      const chosen = [route.selected, ...route.alternatives].find(r => r !== undefined && r.model.provider !== 'claude')
      if (!chosen) return { result: `Error: no eligible external model. ${route.excluded.slice(0, 4).join('; ')}` }
      const provider = chosen.model.provider as OrchestraExternal
      picking[provider] = (picking[provider] ?? 0) + 1
      return { provider, model: chosen.model.id, effort: chosen.effort }
    })
    pickQueue = pick
    const picked = await pick
    if (picked.provider === undefined) return { result: picked.result }
    try {
      return await startExternal($, { ...input, ...picked, autoSelected: true, autoEffort: input.effort === undefined })
    } finally {
      picking[picked.provider]! -= 1
    }
  }
  const provider = input.provider
  if (provider === undefined || !EXTERNAL.includes(provider)) return { result: `Error: provider must be one of ${EXTERNAL.map(p => `"${p}"`).join(', ')}.` }
  const { error, signIn } = await signInFor($, provider, input.account?.trim() || undefined)
  if (error) return { result: error }
  const files = [...new Set(await Promise.all((input.files ?? []).map(path => absolutePath($, path))))]
  input = { ...input, signIn, ...(input.files ? { files } : {}) }
  const others = otherAccounts(provider, signIn)
  const known = (await liveCatalog($, usedAccounts(input))).filter(m => m.provider === provider)
  if (provider === 'junie' && input.write === false) return { result: 'Error: Junie CLI cannot enforce a read-only task in print mode.' }
  if (input.fast && provider !== 'codex') return { result: 'Error: fast is only supported by Codex.' }
  // A reviewer runs read-only after the task: one that cannot must be refused before the task spends anything.
  if (input.review === 'junie') return { result: 'Error: Junie cannot review: it has no read-only mode. Pick another reviewer.' }
  if (input.review && input.review !== 'claude' && !(await liveCatalog($)).some(m => m.provider === input.review && m.blocked === undefined)) {
    return { result: `Error: reviewer ${input.review} is not available on this machine right now. Pick another reviewer.` }
  }
  // Copilot's adapter keeps the CLI in auto mode.
  if (provider === 'copilot') {
    if ((input.model && input.model !== 'auto') || input.effort) return { result: 'Error: this Copilot adapter only supports model auto, with no effort override.' }
    input = { ...input, model: 'auto' }
  }
  if (known.length === 0) return { result: `Error: ${provider} is not installed or reported no models on this machine.` }
  const open = known.filter(m => m.blocked === undefined)
  if (open.length === 0) return { result: `Error: ${provider} is refusing this account right now (${known[0]?.blocked}). Use another provider.${others}` }
  if (!input.model) {
    const ranked = await recommend($, input)
    const route = !ranked.selected && !input.tier ? await recommend($, { ...input, tier: 'small' }) : ranked
    if (!route.selected) return { result: `Error: no eligible model for ${provider}. ${route.excluded.slice(0, 4).join('; ')}` }
    input = { ...input, model: route.selected.model.id, effort: input.effort ?? route.selected.effort, autoSelected: true, autoEffort: input.effort === undefined }
  }
  const picked = known.find(m => m.id === input.model)
  if (picked?.stale && !picked.blocked) return { result: `Error: ${provider}'s model catalog could not be refreshed. Try again when the CLI responds.` }
  const embedded = effortInName(input.model ?? '')
  if (input.model && picked === undefined) {
    return { result: `Error: ${provider} has no model "${input.model}". Available: ${open.map(m => m.id).join(', ')}.` }
  }
  if (input.effort && !(embedded ? input.effort === embedded : picked?.efforts.includes(input.effort))) {
    return { result: `Error: effort "${input.effort}" is unavailable for "${input.model}". Supported: ${embedded ?? (picked?.efforts.join(', ') || 'none')}.` }
  }
  if (picked?.blocked !== undefined) {
    return { result: `Error: ${provider} model "${input.model}" was refused by this account (${picked.blocked}). Available: ${open.map(m => m.id).join(', ')}.${others}` }
  }

  const live = await read($, agents)
  const from = input.agentId === undefined ? 'orchestrator' : (live[input.agentId]?.label ?? input.agentId)
  const taken = files
  const held = await read($, claims)
  const busy = taken.filter(path => live[held[path]?.agentId ?? '']?.isRunning)
  if (busy.length > 0) {
    return { result: `Not started: ${busy.map(p => `${p} is held by "${held[p]?.label}"`).join('; ')}. Pick other files or wait for that agent.` }
  }

  const n = (externalSequence[provider] ?? 0) + 1
  externalSequence[provider] = n
  const id = `${provider}-${n}`
  const label = input.label?.trim() || `${provider}-${n}`
  const group = input.group?.trim() || (input.agentId === undefined ? undefined : live[input.agentId]?.group) || autoGroup(provider, input.write !== false)
  const model = input.model ?? 'default'
  const takesEffort = TAKES_EFFORT.includes(provider)
  const effort = effortInName(model) ?? (takesEffort ? (input.effort ?? 'default') : '-')
  const window = picked?.window ?? 0
  const account = signIn && signIn.account !== 'default' ? signIn.account : undefined

  await update($, agents, all => ({
    ...all,
    [id]: { id, label, type: provider, group, provider, model, effort: input.fast ? `${effort} · fast` : effort, tokens: 0, window, task: oneLine(input.task ?? '', 160), from, doing: 'starting', isRunning: true, ...(account ? { account } : {}) },
  }))
  await update($, claims, all => ({ ...all, ...Object.fromEntries(taken.map(path => [path, { agentId: id, label }])) }))
  const other = taken.length > 0 ? await claimShared($, id, label, taken) : undefined
  if (other) {
    await update($, claims, all => Object.fromEntries(Object.entries(all).filter(([, c]) => c.agentId !== id)))
    await update($, agents, ({ [id]: _, ...rest }) => rest)
    return { result: `Not started: ${other.path} is held by "${other.label}" in another host. Pick other files or wait for that agent.` }
  }
  await logEvent($, { kind: 'spawn', from, to: label, text: `${PROVIDER_NAMES[provider]} · ${model} · ${oneLine(input.task ?? '', 80)}` })
  await showStatus($)

  const reportPath = `${DIR}/reports/${stamp(await $.clock.now())}-${id}.md`
  await syncShared($).catch(() => {})
  const prompt = await externalPrompt($, input, label, from, group, reportPath)
  // Runs on after the tool answers; the module unloading kills the child.
  void runExternal($, id, input, label, from, prompt, reportPath).catch(async err => {
    // Whatever broke after the child, the agent must not stay "running" with its files held and nobody told.
    await patchAgent($, id, { isRunning: false, doing: `failed: ${oneLine(String(err), 80)}` })
    await releaseClaims($, id)
    await $.prompt.submit({ text: `orchestra: external agent "${label}" crashed in the mod: ${String(err)}` }).catch(() => {})
  })
  return {
    result: `Started ${PROVIDER_NAMES[provider]} agent "${label}" (id ${id}, model ${model}, effort ${effort}${account ? `, account ${account}` : ''}) in the background. Its report goes to ${reportPath} and to the board for ${input.reportTo ?? from}${from === 'orchestrator' ? ', and comes back to you as a message' : ''}${input.review ? `; a ${PROVIDER_NAMES[input.review]} reviewer checks it when it finishes` : ''}. Stop it with action "stop", id "${id}".`,
  }
}

// --- Hooks -----------------------------------------------------------------

type RoutingHistory = NonNullable<NonNullable<Parameters<typeof chooseRoute>[2]>['history']>
let routingHistoryQueue: Promise<unknown> = Promise.resolve()
const recordOutcome = ($: EngineInterface, provider: OrchestraExternal, model: string, tier: string, failed: boolean, stopped: boolean) => {
  if (stopped) return Promise.resolve()
  const key = `${provider}:${model}:${tier}`
  const saved = routingHistoryQueue.catch(() => {}).then(async () => {
    const history = ((await $.store.get('routingHistory').catch(() => undefined)) ?? {}) as RoutingHistory
    const prior = history[key] ?? {}
    delete history[key]
    await $.store.set('routingHistory', Object.fromEntries([
      ...Object.entries(history).slice(-199),
      [key, { runs: (prior.runs ?? 0) + 1, failures: (prior.failures ?? 0) + Number(failed) }],
    ]))
  })
  routingHistoryQueue = saved
  return saved
}

const recommend = async ($: EngineInterface, input: DelegateInput) => {
  const now = await $.clock.now()
  const profile = await $.store.get('routingProfile').catch(() => undefined)
  const history = await $.store.get('routingHistory').catch(() => undefined)
  const use = usedAccounts(input)
  const currentModels = (await liveCatalog($, use)).filter(m => input.model !== undefined || !neverPick(m))
  const allowHost = input.provider === undefined && input.tier === 'small'
  const native = allowHost ? ['haiku', 'sonnet', 'opus'].map(id => ({ ...autoModel('claude'), id, efforts: ['low', 'medium', 'high'] })) : []
  const claude = { windows: planLimits(await read($, limits)), source: 'Claude Code', at: now }
  const running = { ...picking }
  for (const agent of Object.values(await read($, agents))) {
    if (agent.isRunning) running[agent.provider] = (running[agent.provider] ?? 0) + 1
  }
  return chooseRoute([...native, ...currentModels], {
    host: 'claude', provider: input.provider, model: input.model, effort: input.effort,
    tier: input.tier, kind: input.kind, contextTokens: input.contextTokens, maxOutputTokens: input.maxOutputTokens,
    eligibleProviders: (allowHost ? PROVIDER_ORDER : EXTERNAL).filter(p => input.write !== false || p !== 'junie'),
  }, { profile: profile as NonNullable<Parameters<typeof chooseRoute>[2]>['profile'], history: history as NonNullable<Parameters<typeof chooseRoute>[2]>['history'], usage: { ...defaultUsage(await read($, quotas), use), claude }, running, now })
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    // Lean rules ride in each role's prompt; a toggle reaches the roles at the next session.
    const lean = await isLean($)
    for (const role of ROLES) await $.agent.register(lean ? { ...role, prompt: `${role.prompt}\n\n${LEAN_AGENT}` } : role)
    await $.tool.register({
      name: 'board',
      description:
        'Shared board for the agents working on this project. action "read" lists who holds which file, notes addressed to you or your group, the groups and the latest notes; action "post" adds a note (text) every agent can read, addressed with "to" to one agent by name or to a whole group; action "group" sets what a group does (group, text).',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['read', 'post', 'group'] },
          text: { type: 'string', description: 'The note, or for "group" what the group does' },
          group: { type: 'string', description: 'For "group": the group name' },
          to: { type: 'string', description: 'Name of the agent the note is for, or "orchestrator"' },
        },
        required: ['action'],
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'delegate',
      description:
        'Run a task on an external CLI agent in the background: provider "codex" (OpenAI Codex CLI), "agy" (Google Antigravity CLI: Gemini, 1M context), "opencode" (OpenCode CLI: free models), "copilot" (GitHub Copilot CLI) or "kimi" (Kimi Code CLI). It shows in the orchestra pane with its model, effort and live activity, the files you give it are claimed for it, it sees the board, and its final report is posted to the board (and sent back to the orchestrator as a message). Action "start" (default) needs task and label. Omit provider to let Orchestra pick by fit and quota left. "stop" needs id. "list" shows the external agents. "probe" (optional provider) sends every model one tiny prompt and records which ones the account accepts.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['start', 'stop', 'list', 'probe', 'route'] },
          provider: { type: 'string', enum: EXTERNAL },
          task: { type: 'string', description: 'Full, self-contained instructions: the agent sees nothing of this conversation.' },
          label: { type: 'string', description: 'Short name for the pane and the board, e.g. "codex-review".' },
          model: { type: 'string', description: 'A model id from the Orchestra routing list. Requires provider. Omit to let Orchestra pick.' },
          effort: { type: 'string', enum: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
          tier: { type: 'string', enum: TIERS },
          kind: { type: 'string', enum: KINDS },
          contextTokens: { type: 'integer', minimum: 0 },
          maxOutputTokens: { type: 'integer', minimum: 0 },
          allowFallback: { type: 'boolean', description: 'Allow a retry with another model after a refusal.' },
          fast: { type: 'boolean', description: 'Codex only: priority tier, about 2x speed at higher usage.' },
          write: { type: 'boolean', description: 'false runs it read-only (review, survey, plan). Default true.' },
          account: { type: 'string', description: 'A named sign-in of that CLI; omit for the active one of this project.' },
          files: { type: 'array', items: { type: 'string' }, description: 'Absolute paths it owns; claimed for it until it finishes.' },
          group: { type: 'string', description: 'The group it works in (set its goal with mcp__orchestra__board action "group"); default the caller\'s group.' },
          reportTo: { type: 'string', description: 'Agent or group that reads and acts on its report (a note with the report path is posted to it); default whoever called.' },
          review: { type: 'string', enum: PROVIDER_ORDER, description: 'When it finishes, a reviewer of this provider reads its report and checks the work. Pick a different provider than the author.' },
          id: { type: 'string', description: 'For "stop": the id "start" returned.' },
        },
      },
      isDeferred: false,
    })
    await $.command.register({ name: 'orchestra', description: 'Show the orchestra pane; "/orchestra lean on|off" toggles lean mode' })
    void $.ui.open({ id: PANE, title: 'Orchestra' })
    // Any provider reads them all: the routing prompt needs the active accounts from the first turn.
    await signInFor($, 'codex')
    const { rateLimits, context } = await $.session.usage()
    // A resumed session already has a filled window: show it before the first new reply names the model.
    if (context.tokens !== undefined && (await read($, main)) === null) {
      await update($, main, () => ({ model: '', effort: '', tokens: context.tokens ?? 0, window: context.window }))
    }
    await update($, limits, () => rateLimits)
    // The last session's model list answers at once; a fresh read replaces it in the background.
    const cached = (await $.store.get('catalog')) as OrchestraModel[] | undefined
    if (Array.isArray(cached) && cached.length > 0) {
      await update($, catalog, () => cached)
      void loadCatalog($).catch(() => {})
    } else {
      await loadCatalog($).catch(() => {})
    }
    // Keeps the reset countdowns current between measurements.
    $.clock.every(60_000, () => $.ui.invalidate('ui.render'))
    // The other hosts take a snapshot older than 10 minutes for a session that ended.
    $.clock.every(60_000, () => void (async () => {
      if (isReleasePending || Object.values(await read($, agents)).some(a => a.isRunning)) await syncShared($)
    })().catch(() => {}))
    // Each CLI's own usage screen, read in a hidden terminal: now, then every 15 minutes and after each run.
    void loadQuotas($).catch(() => {})
    $.clock.every(900_000, () => void loadQuotas($).catch(() => {}))

    return next(e)
  })

  // A pane opened at session.start waits undrawn on a terminal under 144 columns; one opened while the person
  // submits a prompt counts as asked and is placed at any width. Closed by hand, it stays closed until /orchestra.
  on('prompt.submit', async ($, e, next) => {
    if ((await $.store.get('paneClosed').catch(() => undefined)) !== true) {
      const pane = (await $.ui.panes().catch(() => [])).find(p => p.id === PANE)
      if (pane === undefined || !pane.isPlaced) void $.ui.open({ id: PANE, title: 'Orchestra' }).catch(() => {})
    }
    return next(e)
  })

  on('ui.close', async ($, e, next) => {
    if (e.id === PANE && e.origin.kind === 'person') await $.store.set('paneClosed', true).catch(() => {})
    return next(e)
  })

  // Turned off with the session going on: its children died, and the process that holds the claims did not.
  on('session.end', async ($, e, next) => {
    if (e.reason === 'unload') await bridge($, 'release', {})
    return next(e)
  })

  on('command.run', { command: 'orchestra' }, async ($, e) => {
    const [word, value] = e.args.trim().toLowerCase().split(/\s+/)
    if (word === 'profile') {
      if (value !== 'personal' && value !== 'balanced') return { text: 'Use /orchestra profile personal or /orchestra profile balanced.' }
      await $.store.set('routingProfile', { name: value })
      $.ui.invalidate('ui.render')
      return { text: `Orchestra routing profile: ${value}.` }
    }
    if (word === 'lean') {
      const isOn = value === 'on' ? true : value === 'off' ? false : !(await isLean($))
      await $.store.set('lean', isOn)
      $.ui.invalidate('ui.render')
      return { text: `Orchestra lean mode ${isOn ? 'on' : 'off'}: this chat and new external agents now; Claude subagent roles from the next session.` }
    }
    await $.store.set('paneClosed', false).catch(() => {})
    await $.ui.open({ id: PANE, title: 'Orchestra' })
    return { text: 'Orchestra pane opened. /orchestra lean [on|off] toggles lean mode.' }
  })


  on('prompt.compose', async ($, e, next) => {
    const { sections } = await next(e)
    const now = await $.clock.now()
    const models = await liveCatalog($)
    const claude = await read($, limits)
    const usage = defaultUsage(await read($, quotas))
    const text = routing(models, [...usageLines(claude, usage, await premiumUsed($), now), roomLine(claude, usage, now, models), ...accountLines()].filter(Boolean), now)
    const lean = (await isLean($)) ? [{ id: 'orchestra:lean', text: LEAN_ORCHESTRATOR, scope: 'session' as const }] : []
    return { sections: [...sections, { id: 'orchestra:routing', text, scope: 'session' as const }, ...lean] }
  })

  on('session.measure', async ($, e, next) => {
    if (e.changed.includes('rateLimits')) await update($, limits, () => e.rateLimits)
    return next(e)
  })

  on('agent.spawn', async ($, e, next) => {
    const started = await next(e)
    if (started.agentId !== undefined) {
      const id = started.agentId
      const live = await read($, agents)
      const from = e.parentAgentId === undefined ? 'orchestrator' : (live[e.parentAgentId]?.label ?? e.parentAgentId)
      const named = splitGroup(e.description)
      const label = named.label
      const group = named.group ?? (e.parentAgentId === undefined ? undefined : live[e.parentAgentId]?.group) ?? autoGroup(e.subagentType)
      const chat = await read($, main)
      await update($, agents, all => ({
        ...all,
        [id]: {
          id,
          label,
          type: e.subagentType,
          group,
          provider: 'claude' as const,
          model: started.model,
          effort: effortOf(e.subagentType),
          tokens: 0,
          window: windowOf(started.model, chat),
          task: oneLine(e.prompt, 160),
          from,
          doing: 'starting',
          isRunning: true,
        },
      }))
      await logEvent($, { kind: 'spawn', from, to: label, text: `${e.subagentType} · ${short(started.model)} · ${oneLine(e.prompt, 80)}` })
      await showStatus($)
    }
    return started
  })

  on('turn.step', async function* ($, e, next) {
    const step = yield* next(e)
    const effort = e.effort === undefined ? '-' : String(e.effort)
    if (e.agentId === undefined) {
      const { context } = await $.session.usage()
      await update($, main, () => ({ model: e.model, effort, tokens: context.tokens ?? 0, window: context.window }))
    } else if (step.usage !== null) {
      const u = step.usage
      const tokens = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens
      await patchAgent($, e.agentId, { model: e.model, effort, tokens, window: windowOf(e.model, await read($, main)), isRunning: true })
    }
    return step
  })

  on('turn.complete', async ($, e, next) => {
    const id = e.agentId
    if (id !== undefined) {
      await patchAgent($, id, { isRunning: false, doing: e.isAborted ? 'stopped' : 'done' })
      const agent = (await read($, agents))[id]
      const freed = Object.values(await read($, claims)).filter(c => c.agentId === id).length
      await logEvent($, {
        kind: 'done',
        from: agent?.label ?? id,
        to: agent?.from ?? 'orchestrator',
        text: `${e.isAborted ? 'stopped' : 'finished'}${freed > 0 ? `, released ${freed} file${freed === 1 ? '' : 's'}` : ''}`,
      })
      await releaseClaims($, id)
      await showStatus($)
    }
    return next(e)
  })

  on('tool.call', { tool: 'mcp__orchestra__board' }, async ($, e) => {
    const input = e as unknown as { action?: string; text?: string; to?: string; group?: string; agentId?: string }
    const me = input.agentId === undefined ? undefined : (await read($, agents))[input.agentId]
    const label = input.agentId === undefined ? 'orchestrator' : (me?.label ?? input.agentId)
    if (input.action === 'group') {
      const name = input.group?.trim()
      if (!name || !input.text) return { result: 'Error: "group" needs group and text.' }
      await update($, groups, all => ({ ...all, [name]: input.text!.slice(0, 160) }))
      return { result: `Group "${name}" set.` }
    }
    if (input.action === 'post' && input.text) {
      // "UI: nav bar" and "nav bar" both reach that agent.
      const to = input.to === undefined ? undefined : await resolveRecipient($, input.to)
      await postNote($, { from: label, ...(to ? { to } : {}), text: input.text })
      return { result: 'Posted.' }
    }
    await syncShared($).catch(() => {})
    const all = await read($, notes)
    const line = (n: OrchestraNote) => `${n.from}${n.to ? ` → ${n.to}` : ''}: ${n.text}`
    const mine = all.filter(n => n.to === label || (input.agentId === undefined && n.to === 'claude') || (me !== undefined && n.to === me.group)).slice(-10)
    const forMe = mine.map(line)
    // What is already under "For you" is not repeated; the rest of the board is the last 8 notes, one line each.
    const others = all.filter(n => !mine.includes(n)).slice(-8).map(n => oneLine(line(n), 200))
    const everyone = Object.values(await read($, agents))
    const declared = await read($, groups)
    const goals = [...new Set([...Object.keys(declared), ...everyone.map(a => a.group)])].map(
      name => `${name}: ${goalOf(name, declared, everyone.filter(a => a.group === name)) ?? ''}`,
    )
    const held = [...Object.entries(await read($, claims)).map(([path, c]) => `${path}: ${c.label}`), ...foreign.claims.map(c => `${c.path}: ${c.label} (another host)`)]
    const running = Object.values(await read($, agents))
      .filter(a => a.isRunning)
      .map(a => `${a.group} / ${a.label} [${PROVIDER_NAMES[a.provider]} ${short(a.model)}]: ${a.doing}`)
    return {
      result: `For you:\n${forMe.join('\n') || '(none)'}\n\nGroups:\n${goals.join('\n') || '(none)'}\n\nRunning agents:\n${running.join('\n') || '(none)'}\n\nClaimed files:\n${held.join('\n') || '(none)'}\n\nOther notes:\n${others.join('\n') || '(none)'}`,
    }
  })

  on('tool.call', { tool: 'mcp__orchestra__delegate' }, async ($, e) => {
    const input = e as unknown as DelegateInput
    const action = input.action ?? 'start'
    if (action === 'stop') {
      const agent = input.id === undefined ? undefined : (await read($, agents))[input.id]
      if (agent === undefined || agent.provider === 'claude') return { result: `Error: no external agent with id "${input.id}".` }
      if (!agent.isRunning) return { result: `"${agent.label}" already finished.` }
      stopRequested.add(agent.id)
      await patchAgent($, agent.id, { doing: 'stopping' })
      return { result: `Stopping "${agent.label}"; it ends on its next output.` }
    }
    if (action === 'route') return { result: JSON.stringify(await recommend($, input)) }
    if (action === 'probe') return { result: await probeModels($, input) }
    if (action === 'list') {
      const ext = Object.values(await read($, agents)).filter(a => a.provider !== 'claude')
      return {
        result: ext.map(a => `${a.id} "${a.label}" ${PROVIDER_NAMES[a.provider]} ${a.model} effort ${a.effort}: ${a.isRunning ? a.doing : 'finished'}`).join('\n') || '(none)',
      }
    }
    return startExternal($, input)
  })

  // No .catch: if the guard itself fails the edit goes through, so a mod bug never blocks work.
  on('tool.call', async ($, e, next) => {
    const input = e as unknown as Record<string, unknown>
    const me = e.agentId
    if (me !== undefined) await setDoing($, me, describe(e.tool, input))

    const readField = READ_TOOLS[String(e.tool)]
    const readPath = readField === undefined ? undefined : input[readField]
    // A Grep over a folder is not a document read; a path with an extension is.
    if (me !== undefined && typeof readPath === 'string' && /\.[\w]+$/.test(readPath)) {
      await touch($, await absolutePath($, readPath), me, readRole((await read($, agents))[me]))
    }

    const field = EDIT_TOOLS[String(e.tool)]
    const given = field === undefined ? undefined : input[field]
    if (typeof given !== 'string') return next(e)
    const path = await absolutePath($, given)

    const live = await read($, agents)
    const owner = (all: Record<string, OrchestraClaim>) => {
      const held = all[path]
      return held !== undefined && held.agentId !== me && live[held.agentId]?.isRunning ? held : undefined
    }
    const myLabel = me === undefined ? 'orchestrator' : (live[me]?.label ?? me)
    // The orchestrator takes no claims; a subagent claims the file unless a live agent holds it.
    const wasMine = me !== undefined && (await read($, claims))[path]?.agentId === me
    if (me !== undefined) await update($, claims, all => (owner(all) ? all : { ...all, [path]: { agentId: me, label: myLabel } }))
    let held: { label: string } | undefined = owner(await read($, claims))
    // Memory answers first; the other hosts are asked only about a file this agent does not hold yet.
    if (held === undefined && !wasMine) {
      held = me === undefined ? await foreignOwner($, path) : await claimShared($, me, myLabel, [path])
      if (me !== undefined && held !== undefined) {
        await update($, claims, all => Object.fromEntries(Object.entries(all).filter(([p, c]) => p !== path || c.agentId !== me)))
      } else if (me !== undefined) {
        await logEvent($, { kind: 'claim', from: myLabel, text: `editing ${fileName(path)}` })
      }
    }
    if (held === undefined && me !== undefined) {
      const edits = Array.isArray(input.edits) ? (input.edits as Record<string, unknown>[]) : [input]
      const symbols = e.tool === 'Write' ? ['whole file'] : edits.map(x => symbolOf(x.old_string) ?? symbolOf(x.new_string)).filter((x): x is string => x !== undefined)
      if (symbols.length === 0) await touch($, path, me, 'edits')
      for (const symbol of symbols) await touch($, path, me, 'edits', symbol)
    }
    if (held !== undefined) {
      await logEvent($, { kind: 'blocked', from: myLabel, to: held.label, text: `wants ${fileName(path)}, waits` })
      return {
        deny: `orchestra: ${path} is being edited by agent "${held.label}". Do not write it another way. Post to mcp__orchestra__board or wait until that agent finishes.`,
      }
    }
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const ui = $.ui.resolve(e)
    const { Box, Text, Button } = ui
    // The phone's table has no Input or Select: there the messaging part is read-only.
    const Input = 'Input' in ui ? ui.Input : undefined
    const Select = 'Select' in ui ? ui.Select : undefined
    const top = await read($, main)
    const agentsById = await read($, agents)
    const everyone = Object.values(agentsById)
    const running = everyone.filter(a => a.isRunning)
    const goals = await read($, groups)
    const held = Object.entries(await read($, claims))
    const files = await read($, touches)
    const feed = await read($, log)
    const allNotes = await read($, notes)
    const plan = await read($, limits)
    const premium = await premiumUsed($)
    const view = await read($, team)
    const relayNow = await read($, relayState)
    const lean = await isLean($)
    const profile = (await $.store.get('routingProfile').catch(() => undefined)) as { name?: string } | undefined
    const now = await $.clock.now()
    const isOpen = (section: string) => (view.open ?? []).includes(section)
    const toggle = (section: string) =>
      void update($, team, v => ({ ...v, open: isOpen(section) ? (v.open ?? []).filter(x => x !== section) : [...(v.open ?? []), section] }))
    const setView = (patch: Partial<OrchestraTeamView>) => update($, team, v => ({ ...v, ...patch }))
    const byLabel = (label: string) => everyone.find(a => a.label === label)
    const tag = (label: string) => {
      const a = byLabel(label)
      return a ? `${label} (${PROVIDER_NAMES[a.provider]})` : label
    }
    const pct = (used: number, total: number) => `${Math.round((used / Math.max(1, total)) * 100)}%`
    const PROVIDER_COLOR: Record<OrchestraProvider, string> = { claude: 'magenta', codex: 'blue', agy: 'yellow', opencode: 'green', copilot: 'white', kimi: 'red', junie: 'cyan', gemini: 'yellow', qwen: 'magenta' }
    const ROLE_ICON: Record<OrchestraTouch['role'], string> = { edits: '✎', audits: '◉', reads: '◎', plans: '◇' }

    const card = (title: string, hint: string | undefined, ...body: RenderChildren[]) => (
      <Box flexDirection="column" borderStyle="round" borderDimColor paddingX={1} marginBottom={1}>
        <Text>
          <Text bold color="cyan">
            {title}
          </Text>
          {hint !== undefined && <Text dimColor> · {hint}</Text>}
        </Text>
        {body}
      </Box>
    )
    // A header that opens and shuts its section; in the terminal its digit does too while the pane has the focus.
    const fold = (section: string, hotkey: string | undefined, title: RenderChildren, summary: string) => (
      <Button key={`fold-${section}`} plain {...(hotkey ? { hotkey } : {})} onPress={() => toggle(section)}>
        <Text>
          <Text bold>
            {isOpen(section) ? '▾' : '▸'} {title}
          </Text>
          <Text dimColor> {summary}</Text>
        </Text>
      </Button>
    )

    // --- Usage: always on top -------------------------------------------------
    const limitRow = (l: OrchestraLimit) => {
      const used = Math.min(100, l.percentUsed)
      const color = used >= 90 ? 'red' : used >= 70 ? 'yellow' : 'green'
      return (
        <Text>
          {(LIMIT_NAMES[l.kind] ?? l.kind).padEnd(5)} <Text color={color}>{bar(used, 100)}</Text> {Math.round(used)}% used · {Math.round(100 - used)}% left
          <Text dimColor>{resetLabel(l.resetsAt, now)}</Text>
        </Text>
      )
    }

    // --- Quotas: each CLI's usage, or its last refusal where it exposes none --------
    const cat = await liveCatalog($).catch(() => [] as OrchestraModel[])
    const blocks = await readBlocks($).catch((): Blocks => ({}))
    const usageBy = await read($, quotas)
    const KIND_LABEL: Record<BlockKind, string> = { limit: 'limited', credits: 'out of credits', refused: 'refused' }
    const KIND_COLOR: Record<BlockKind, string> = { limit: 'yellow', credits: 'red', refused: 'red' }
    const NO_USAGE: Record<OrchestraExternal, string> = {
      codex: 'no reading yet: codex /status runs in a hidden terminal',
      agy: 'no reading yet: agy /usage runs in a hidden terminal',
      opencode: 'quota unknown; billing depends on the model',
      copilot: `${premium} premium request${premium === 1 ? '' : 's'} this month · counted by the mod (gh api gave no reading)`,
      kimi: 'no reading yet: kimi /usage runs in a hidden terminal',
      junie: 'quota unknown; check your JetBrains account',
      gemini: 'quota unknown; check Gemini CLI',
      qwen: 'quota unknown; check Qwen Code',
    }
    const liveBlock = (key: string) => {
      const b = blocks[key]
      return b !== undefined && now < b.until ? b : undefined
    }
    const blockLine = (name: string, b: Block) => {
      const kind = b.kind ?? kindOfRefusal(b.reason)
      // A limit lifts at its reset; a plan or credits block lifts when a probe sees the model answer, or at its default end.
      const lifts = kind === 'limit' || b.until - now < 86_400_000 ? `until ${clockAt(b.until, now)} (in ${until(b.until - now)})` : `until a probe answers, or ${clockAt(b.until, now)}`
      return (
        <Text>
          {'  '}
          <Text color={KIND_COLOR[kind]}>
            {name}: {KIND_LABEL[kind]}
          </Text>
          <Text dimColor>
            {' '}
            · {lifts}
            {b.at !== undefined ? ` · seen ${clockAt(b.at, now)}` : ''} · {oneLine(b.reason, 70)}
          </Text>
        </Text>
      )
    }
    const quotaBlock = (p: OrchestraExternal) => {
      const models = cat.filter(m => m.provider === p)
      const key = keyOf(p)
      const q = key === p ? usageBy[p] : undefined
      const wide = liveBlock(key)
      const modelBlocks = models.flatMap(m => {
        const b = liveBlock(`${key}:${m.id}`)
        return b ? [[m.id, b] as const] : []
      })
      if (models.length === 0 && q === undefined && wide === undefined) return null
      const open = models.filter(m => m.blocked === undefined).length
      const wideKind = wide ? (wide.kind ?? kindOfRefusal(wide.reason)) : undefined
      const state = wideKind ? KIND_LABEL[wideKind] : models.length > 0 && open === 0 ? 'all models blocked' : modelBlocks.length > 0 ? `${open}/${models.length} models available` : 'available'
      const color = wideKind ? KIND_COLOR[wideKind] : models.length > 0 && open === 0 ? 'red' : modelBlocks.length > 0 ? 'yellow' : 'green'
      return (
        <Box flexDirection="column">
          <Text>
            <Text bold color={PROVIDER_COLOR[p]}>
              {PROVIDER_NAMES[p]}
            </Text>{' '}
            <Text color={color}>{state}</Text>
            <Text dimColor>
              {q?.plan ? ` · ${q.plan}` : ''}
              {q?.credits ? ` · ${q.credits}` : ''}
            </Text>
          </Text>
          {(q?.windows ?? []).map(w => (
            <Box paddingLeft={2}>{limitRow(current(w, now))}</Box>
          ))}
          {(q?.groups ?? []).map(g => (
            <Box flexDirection="column" paddingLeft={2}>
              <Text>
                {g.name}
                {g.models.join(', ') !== g.name && <Text dimColor> · {oneLine(g.models.join(', '), 70)}</Text>}
              </Text>
              {g.windows.map(w => (
                <Box paddingLeft={2}>{limitRow(current(w, now))}</Box>
              ))}
            </Box>
          ))}
          {q?.note !== undefined && <Text dimColor>{'  '}{q.note}</Text>}
          {wide !== undefined && blockLine('whole CLI', wide)}
          {modelBlocks.slice(0, 6).map(([id, b]) => blockLine(id, b))}
          {modelBlocks.length > 6 && <Text dimColor>{'  '}…and {modelBlocks.length - 6} more blocked</Text>}
          <Text dimColor>
            {'  '}
            {q ? `read ${clockAt(q.at, now)} from ${q.source}` : key === p ? NO_USAGE[p] : `account ${signIns[p]!.account}: usage not read here`}
          </Text>
        </Box>
      )
    }

    // --- Agents, by provider ----------------------------------------------------
    const filesOf = (id: string, edits: boolean) =>
      Object.entries(files)
        .filter(([, by]) => by[id] !== undefined && (by[id]!.role === 'edits') === edits)
        .map(([path, by]) => `${fileName(path)}${by[id]!.symbols.length > 0 ? ` (${by[id]!.symbols.join(', ')})` : ''}`)
    const peers = (label: string) => {
      const seen: string[] = []
      for (const n of [...allNotes].reverse()) {
        const other = n.from === label ? n.to : n.to === label ? n.from : undefined
        if (other !== undefined && !seen.includes(other)) seen.push(other)
        if (seen.length === 3) break
      }
      return seen
    }
    const agentRow = (a: OrchestraAgent) => {
      // Claims cover what a CLI edited before the pane saw how; touches add the functions and the reads.
      const edits = filesOf(a.id, true)
      const claimed = held.filter(([path, c]) => c.agentId === a.id && !edits.some(x => x.startsWith(fileName(path)))).map(([path]) => fileName(path))
      const editing = [...edits, ...claimed]
      const reading = filesOf(a.id, false)
      const role = readRole(a)
      return (
        <Box flexDirection="column" marginTop={1}>
          <Text>
            <Text color={a.isRunning ? 'green' : undefined} dimColor={!a.isRunning}>
              {a.isRunning ? '●' : '○'}
            </Text>{' '}
            <Text bold>{a.label}</Text>
            <Text dimColor>
              {' '}
              {a.group} · {a.type}
            </Text>
          </Text>
          <Text dimColor>
            {'  '}
            {short(a.model)} · effort {a.effort} · {a.window > 0 ? `ctx ${bar(a.tokens, a.window)} ${kTokens(a.tokens)}/${kTokens(a.window)} ${pct(a.tokens, a.window)}` : a.tokens > 0 ? `ctx ${kTokens(a.tokens)} used` : 'context unknown'}
          </Text>
          <Text dimColor>
            {'  '}task from {a.from}: {oneLine(a.task, 110)}
          </Text>
          <Text dimColor>
            {'  '}now: {a.doing}
          </Text>
          {a.isRunning && editing.length > 0 && (
            <Text color="cyan">
              {'  '}✎ edits {editing.join(', ')}
            </Text>
          )}
          {a.isRunning && reading.length > 0 && (
            <Text dimColor>
              {'  '}
              {ROLE_ICON[role]} {role} {reading.slice(-4).join(', ')}
            </Text>
          )}
          {a.report !== undefined && (
            <Text dimColor>
              {'  '}▤ report: {a.report}
            </Text>
          )}
          {peers(a.label).length > 0 && (
            <Text color="cyan">
              {'  '}↔ {peers(a.label).join(', ')}
            </Text>
          )}
        </Box>
      )
    }
    const providerBlock = (provider: OrchestraProvider, index: number) => {
      const mine = everyone.filter(a => (a.provider ?? 'claude') === provider)
      if (mine.length === 0) return null
      const live = mine.filter(a => a.isRunning)
      const shown = [...live, ...mine.filter(a => !a.isRunning).slice(-5)]
      const summary = `· ${live.length} running · ${mine.length - live.length} done${live.length > 0 ? ` · ${live.map(a => a.label).join(', ')}` : ''}`
      return (
        <Box flexDirection="column">
          {fold(provider, String(index + 1), <Text color={PROVIDER_COLOR[provider]}>{PROVIDER_NAMES[provider]}</Text>, oneLine(summary, 90))}
          {isOpen(provider) && <Box flexDirection="column" paddingLeft={2}>{shown.map(agentRow)}</Box>}
        </Box>
      )
    }
    const groupNames = [...new Set(everyone.map(a => a.group ?? GENERAL))]

    // --- Files: who does what on each file ------------------------------------
    const liveFiles = Object.entries(files)
      .map(([path, by]) => [path, Object.entries(by).filter(([id]) => (agentsById[id]?.isRunning ?? false))] as const)
      .filter(([, by]) => by.length > 0)
      .sort((x, y) => y[1].length - x[1].length)
      .slice(0, 10)

    // --- Working together ---------------------------------------------------------
    const pairs = new Map<string, { a: string; b: string; count: number; last: OrchestraNote }>()
    for (const n of allNotes) {
      if (n.to === undefined || n.to === n.from) continue
      const [a, b] = [n.from, n.to].sort() as [string, string]
      const key = `${a}\u0000${b}`
      pairs.set(key, { a, b, count: (pairs.get(key)?.count ?? 0) + 1, last: n })
    }
    const links = [...pairs.values()].sort((x, y) => y.count - x.count).slice(0, 8)
    const waits = feed.filter(ev => ev.kind === 'blocked' && byLabel(ev.from)?.isRunning && ev.to !== undefined && byLabel(ev.to)?.isRunning).slice(-5)
    const ICON: Record<OrchestraEvent['kind'], string> = { spawn: '⇢', claim: '✎', blocked: '⏸', note: '✉', done: '✓' }
    const COLOR: Partial<Record<OrchestraEvent['kind'], string>> = { blocked: 'yellow', done: 'green', note: 'cyan' }
    const eventRow = (ev: OrchestraEvent) => (
      <Text>
        <Text color={COLOR[ev.kind]}>{ICON[ev.kind]}</Text> <Text bold>{ev.from}</Text>
        {ev.to !== undefined && <Text dimColor> → </Text>}
        {ev.to !== undefined && <Text bold>{ev.to}</Text>}
        <Text dimColor>: {ev.text.slice(0, 90)}</Text>
        {ev.relayed && <Text color="magenta"> ⚡haiku</Text>}
      </Text>
    )
    const noteRow = (n: OrchestraNote) => (
      <Text>
        <Text bold>{n.from}</Text>
        {n.to !== undefined && <Text dimColor> → </Text>}
        {n.to !== undefined && <Text bold>{n.to}</Text>}
        <Text dimColor>: {oneLine(n.text, 160)}</Text>
        {n.relayed && <Text color="magenta"> ⚡</Text>}
      </Text>
    )

    // --- One agent up close, and the composer --------------------------------------
    const picked = everyone.find(a => a.id === view.selected) ?? running.at(-1) ?? everyone.at(-1)
    const thread = picked === undefined ? [] : allNotes.filter(n => n.from === picked.label || n.to === picked.label || n.to === picked.group).slice(-8)
    const recipients = [...new Set([...running.map(a => a.label), ...everyone.map(a => a.group), 'orchestrator'])]
    const to = recipients.includes(view.to) ? view.to : (picked?.label ?? 'orchestrator')
    const recipientLabel = (r: string) => {
      if (r === 'orchestrator') return 'orchestrator · this chat'
      const a = running.find(x => x.label === r)
      if (a) return `${r} · ${PROVIDER_NAMES[a.provider]} · running`
      const members = everyone.filter(x => x.group === r)
      return `▣ ${r} · group of ${members.length} (${members.filter(x => x.isRunning).length} running)`
    }
    const sentByYou = allNotes.filter(n => n.from === 'you').slice(-3)

    return (
      <Box flexDirection="column">
        {card(
          '◔ Usage',
          'live · a used-up model waits for its reset',
          <Text>
            <Text bold color={PROVIDER_COLOR.claude}>
              Claude
            </Text>
            <Text dimColor> this chat's plan</Text>
          </Text>,
          plan.length === 0 ? <Text dimColor>{'  '}No reading yet (shows after the first reply on a subscription).</Text> : plan.map(l => <Box paddingLeft={2}>{limitRow(l)}</Box>),
          top === null ? (
            <Text dimColor>{'  '}Chat  no request yet</Text>
          ) : (
            <Text>
              {'  '}Chat {'  '}
              <Text color={top.tokens / Math.max(1, top.window) >= 0.8 ? 'yellow' : 'cyan'}>{bar(top.tokens, top.window)}</Text> {kTokens(top.tokens)}/
              {kTokens(top.window)} ({pct(top.tokens, top.window)}){top.model !== '' && <Text dimColor> · {short(top.model)} · effort {top.effort}</Text>}
            </Text>
          ),
          <Text dimColor>Routing profile · {profile?.name ?? 'balanced'}</Text>,
          EXTERNAL.map(quotaBlock),
        )}
        {card(
          'Orchestra',
          `${lean ? 'lean · ' : ''}${running.length} running${PROVIDER_ORDER.map(p => {
            const count = running.filter(a => (a.provider ?? 'claude') === p).length
            return count > 0 ? ` · ${PROVIDER_NAMES[p]} ${count}` : ''
          }).join('')}`,
          everyone.length === 0 && <Text dimColor>No agents yet.</Text>,
          groupNames.map(name => {
            const members = everyone.filter(a => (a.group ?? GENERAL) === name)
            return (
              <Box flexDirection="column">
                <Text>
                  <Text bold color="cyan">
                    ▣ {name}
                  </Text>
                  <Text dimColor>
                    {' '}
                    · {members.filter(a => a.isRunning).length}/{members.length} running
                  </Text>
                </Text>
                {goalOf(name, goals, members) !== undefined && <Text dimColor>{'  '}{oneLine(goalOf(name, goals, members)!, 110)}</Text>}
              </Box>
            )
          }),
          PROVIDER_ORDER.map(providerBlock),
        )}
        {card(
          '▤ Files',
          liveFiles.length === 0 ? 'nobody on a file' : `${liveFiles.length} in use`,
          liveFiles.map(([path, by]) => (
            <Box flexDirection="column">
              <Text>
                <Text bold>{fileName(path)}</Text>
                {by.length > 1 && <Text color="yellow"> · {by.length} agents</Text>}
              </Text>
              {by.map(([id, t]) => (
                <Text color={t.role === 'edits' ? 'cyan' : undefined} dimColor={t.role !== 'edits'}>
                  {'  '}
                  {ROLE_ICON[t.role]} {tag(agentsById[id]?.label ?? id)} {t.role}
                  {t.symbols.length > 0 ? ` · ${t.symbols.map(x => (x === 'whole file' ? x : `${x}()`)).join(', ')}` : ''}
                </Text>
              ))}
            </Box>
          )),
        )}
        {card(
          '⇄ Working together',
          waits.length > 0 ? `${waits.length} waiting` : undefined,
          links.length === 0 && <Text dimColor>No messages between agents yet.</Text>,
          links.map(l => (
            <Text>
              <Text bold>{tag(l.a)}</Text>
              <Text color="cyan"> ⇄ </Text>
              <Text bold>{tag(l.b)}</Text>
              <Text dimColor>
                {' '}· {l.count} msg{l.count === 1 ? '' : 's'} · last {l.last.from}: {oneLine(l.last.text, 60)}
              </Text>
            </Text>
          )),
          waits.map(w => (
            <Text color="yellow">
              ⏸ {w.from} waits on {w.to}: {w.text}
            </Text>
          )),
          feed.length > 0 && fold('activity', 'a', 'Activity', `· last ${Math.min(14, feed.length)}`),
          isOpen('activity') && feed.slice(-14).map(eventRow),
        )}
        {card(
          '● Agent',
          picked === undefined ? undefined : picked.isRunning ? 'running' : 'finished',
          everyone.length === 0 && <Text dimColor>No agents yet.</Text>,
          Select !== undefined && everyone.length > 0 && (
            <Select
              key="team-agent"
              label="Show"
              value={picked?.id ?? ''}
              options={[...everyone].reverse().map(a => ({ value: a.id, label: `${a.isRunning ? '● ' : '○ '}${a.group} / ${a.label} · ${PROVIDER_NAMES[a.provider]}` }))}
              onSelect={value => void setView({ selected: value })}
            />
          ),
          picked !== undefined && (
            <Box flexDirection="column" marginTop={1}>
              {agentRow(picked)}
              <Text> </Text>
              {thread.length === 0 ? <Text dimColor>No messages to or from it.</Text> : thread.map(noteRow)}
              <Box flexDirection="row" gap={1} marginTop={1}>
                <Button key="team-status" label="Status (Haiku)" onPress={() => void haikuStatus($, picked).catch(() => {})} />
                {picked.isRunning && picked.provider === 'claude' && (
                  <Button
                    key="team-ask"
                    label="Ask the agent"
                    onPress={() => void postNote($, { from: 'you', to: picked.label, text: 'Post a one-line status on the board: done, doing, blocked on.' })}
                  />
                )}
                {picked.isRunning && picked.provider !== 'claude' && (
                  <Button
                    key="team-stop"
                    label="Stop"
                    onPress={() => {
                      stopRequested.add(picked.id)
                      void patchAgent($, picked.id, { doing: 'stopping' })
                    }}
                  />
                )}
              </Box>
            </Box>
          ),
        )}
        {card(
          '✉ Message the team',
          '✓ delivered now · ◌ waits on the board',
          Select !== undefined && (
            <Select
              key="team-to"
              label="To"
              value={to}
              options={recipients.map(r => ({ value: r, label: recipientLabel(r) }))}
              onSelect={value => void setView({ to: value })}
            />
          ),
          Input !== undefined && (
            <Box marginTop={1} flexDirection="column">
              <Input
                key="team-message"
                rows={2}
                placeholder={`Message for ${to}…`}
                submitLabel="Send"
                onSubmit={text => {
                  if (text.trim()) void postNote($, { from: 'you', to, text: text.trim() })
                }}
              />
            </Box>
          ),
          Input === undefined && <Text dimColor>Open this pane on the computer to send messages.</Text>,
          sentByYou.length > 0 && (
            <Box marginTop={1} flexDirection="column">
              {sentByYou.map(n => (
                <Text>
                  <Text color={n.delivered ? 'green' : undefined} dimColor={!n.delivered}>
                    {n.delivered ? '✓' : '◌'}
                  </Text>{' '}
                  <Text bold>{n.to}</Text>
                  <Text dimColor>
                    : {oneLine(n.text, 70)} · {n.delivered ? `delivered to ${n.delivered}` : 'on the board'}
                  </Text>
                </Text>
              ))}
            </Box>
          ),
        )}
        {card(
          '⚡ Haiku relay',
          undefined,
          <Box flexDirection="row" justifyContent="space-between" alignItems="center">
            <Text>
              <Text bold color={relayNow.isOn ? 'green' : undefined} dimColor={!relayNow.isOn}>
                {relayNow.isOn ? 'ON' : 'OFF'}
              </Text>
              <Text dimColor>
                {' '}
                · {relayNow.count} condensed · {relayNow.saved} fewer characters
              </Text>
            </Text>
            <Button key="team-relay" label={relayNow.isOn ? 'Turn off' : 'Turn on'} onPress={() => void update($, relayState, r => ({ ...r, isOn: !r.isOn }))} />
          </Box>,
        )}
      </Box>
    )
  })
}
