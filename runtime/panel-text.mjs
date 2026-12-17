// Terminal and MCP views of the panel: the same order and words as the web panel (.orchestra/DESIGN.md).
// Pure functions: no I/O, no process.* reads. Callers pass `now`, `lang`, width, color.

const STALE_FAILURE_MS = 6 * 3600_000 // a failure older than this no longer asks for the person
const clamp = (n, a, b) => Math.min(b, Math.max(a, n))
const plural = (n, one, many) => (n === 1 ? one : many)

const T = {
  es: {
    title: 'Orchestra',
    idle: 'Nada en marcha.',
    working: n => `${n} ${plural(n, 'agente trabajando', 'agentes trabajando')}`,
    queued: n => `${n} en cola`,
    failed: n => (n === 1 ? '1 falló' : `${n} fallaron`),
    needs: n => `${n} ${plural(n, 'cosa necesita', 'cosas necesitan')} tu atención`,
    hint: 'Orchestra reparte el trabajo entre varias IA de programación y muestra aquí quién hace qué. Pide a tu IA que reparta una tarea o lanza un agente con la herramienta delegate.',
    state: { working: 'Trabajando', queued: 'En cola', done: 'Listo', failed: 'Falló', stopped: 'Detenido', interrupted: 'Interrumpido' },
    sec: { needs: 'Te necesita', agents: 'Agentes', quota: 'Cuota', files: 'Archivos en uso', notes: 'Mensajes' },
    left: p => `Te queda ${p} %`,
    leftShort: p => `${p} %`,
    resets: r => `se renueva en ${r}`,
    win: { five_hour: '5 h', seven_day: 'semana', month: 'mes', day: 'día' },
    account: 'cuenta',
    active: 'activa',
    default: 'principal',
    unknown: names => `Sin dato de cuota: ${names}`,
    more: n => `y ${n} más`,
    models: n => `${n} modelos`,
    failedText: 'Terminó con error.',
    failedNext: 'Revisa su informe o vuelve a lanzarlo.',
    interruptedText: 'Se interrumpió antes de terminar.',
    interruptedNext: 'Vuelve a lanzarlo.',
    limit: r => `Límite alcanzado. Vuelve en ${r}.`,
    otherAccount: names => `Otra cuenta: ${names}. Cámbiala en el panel web.`,
    otherAi: 'Usa otra IA mientras tanto.',
    web: 'Web',
    leave: 'Ctrl+C para salir',
  },
  en: {
    title: 'Orchestra',
    idle: 'Nothing running.',
    working: n => `${n} ${plural(n, 'agent', 'agents')} working`,
    queued: n => `${n} queued`,
    failed: n => `${n} failed`,
    needs: n => `${n} ${plural(n, 'thing needs', 'things need')} you`,
    hint: 'Orchestra splits work across several coding AIs and shows here who does what. Ask your AI to split a task or start an agent with the delegate tool.',
    state: { working: 'Working', queued: 'Queued', done: 'Done', failed: 'Failed', stopped: 'Stopped', interrupted: 'Interrupted' },
    sec: { needs: 'Needs you', agents: 'Agents', quota: 'Quota', files: 'Files in use', notes: 'Messages' },
    left: p => `${p}% left`,
    leftShort: p => `${p}%`,
    resets: r => `resets in ${r}`,
    win: { five_hour: '5 h', seven_day: 'week', month: 'month', day: 'day' },
    account: 'account',
    active: 'active',
    default: 'default',
    unknown: names => `Quota unknown: ${names}`,
    more: n => `and ${n} more`,
    models: n => `${n} models`,
    failedText: 'It ended with an error.',
    failedNext: 'Read its report or run it again.',
    interruptedText: 'It stopped before it finished.',
    interruptedNext: 'Run it again.',
    limit: r => `Limit reached. Back in ${r}.`,
    otherAccount: names => `Other account: ${names}. Switch it in the web panel.`,
    otherAi: 'Use another AI meanwhile.',
    web: 'Web',
    leave: 'Ctrl+C to leave',
  },
}
const tr = lang => T[lang] ?? T.en

// Everything that comes from an agent passes here: no escape sequences, no controls, no bidi tricks.
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[P^_X][^\x1b]*(?:\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g
export const clean = (v, max = 200) => {
  const s = String(v ?? '').replace(ANSI, '').replace(CONTROLS, ' ').replace(/\s+/g, ' ').trim()
  const cps = [...s]
  return cps.length > max ? `${cps.slice(0, max - 1).join('')}…` : s
}

const rel = ms => {
  const m = Math.max(1, Math.round(ms / 60_000))
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  if (h >= 48) return `${Math.round(h / 24)} d`
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`
}
const elapsed = ms => {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(s / 3600)}h ${String(Math.floor(s / 60) % 60).padStart(2, '0')}m`
}
const stateOf = status => (
  { running: 'working', stopping: 'working', queued: 'queued', failed: 'failed', stopped: 'stopped', interrupted: 'interrupted' }[status] ?? 'done'
)

// panel -> the model both renderers draw from.
export function panelView(panel = {}, { now = Date.now(), lang = 'es' } = {}) {
  const t = tr(lang)
  const providers = Array.isArray(panel.providers) ? panel.providers : []
  const rowKey = p => p.key ?? p.id
  const acct = p => (p.account && p.account !== 'default' ? p.account : 'default')
  const multi = id => providers.filter(p => p.id === id).length > 1
  const baseName = p => clean(p.name ?? p.id, 30)
  const provLabel = p => {
    const bits = []
    if (acct(p) !== 'default') bits.push(clean(acct(p), 24))
    else if (multi(p.id)) bits.push(t.default)
    if (multi(p.id) && p.isActive) bits.push(t.active)
    return bits.length ? `${baseName(p)} (${bits.join(', ')})` : baseName(p)
  }

  // Agents: portable runs plus the Claude Code mod's live subagents.
  const seen = new Set()
  const all = []
  for (const run of Array.isArray(panel.runs) ? panel.runs : []) {
    if (!run || seen.has(run.id)) continue
    seen.add(run.id)
    const state = stateOf(run.status)
    const ended = run.finishedAt ?? (['done', 'failed', 'stopped', 'interrupted'].includes(state) ? run.startedAt : undefined)
    all.push({
      id: clean(run.id, 40), state, label: clean(run.label ?? run.id, 60), provider: clean(run.provider, 20), model: clean(run.model, 60),
      account: run.account && run.account !== 'default' ? clean(run.account, 24) : '',
      doing: state === 'queued' || state === 'interrupted' ? '' : clean(run.activity ?? run.doing, 160),
      ms: run.startedAt ? Math.max(0, (state === 'working' || state === 'queued' ? now : ended ?? now) - run.startedAt) : undefined,
      files: (Array.isArray(run.files) ? run.files : []).map(f => clean(f, 120)).filter(Boolean),
      report: clean(run.report, 200), error: clean(run.error, 160), at: ended ?? run.startedAt ?? 0, started: run.startedAt ?? 0,
    })
  }
  for (const a of Array.isArray(panel.claude?.agents) ? panel.claude.agents : []) {
    if (!a || seen.has(a.id)) continue
    seen.add(a.id)
    all.push({
      id: clean(a.id, 40), state: a.isRunning ? 'working' : 'done', label: clean(a.label ?? a.id, 60), provider: clean(a.provider ?? 'claude', 20), model: clean(a.model, 60),
      account: '', doing: clean(a.doing, 160), ms: a.startedAt ? Math.max(0, now - a.startedAt) : undefined,
      files: (Array.isArray(a.files) ? a.files : []).map(f => clean(f, 120)).filter(Boolean),
      report: clean(a.report, 200), error: '', at: a.finishedAt ?? a.startedAt ?? 0, started: a.startedAt ?? 0,
    })
  }
  const byStart = (a, b) => (a.started || now) - (b.started || now)
  const running = all.filter(a => a.state === 'working').sort(byStart)
  const queued = all.filter(a => a.state === 'queued').sort(byStart)
  const finished = all.filter(a => !['working', 'queued'].includes(a.state)).sort((a, b) => b.at - a.at)
  const shape = ({ at, started, error, ...a }) => {
    const { ms, ...rest } = a
    return { ...rest, elapsed: ms === undefined ? '' : elapsed(ms) }
  }
  const agents = [...running, ...queued, ...finished.slice(0, 1)].map(shape)

  // Quota left per account and model group, scarcest first.
  const leftOf = w => {
    const p = Number(w?.percentUsed)
    if (!Number.isFinite(p)) return undefined
    if (w.resetsAt && Date.parse(w.resetsAt) <= now) return 100
    return clamp(Math.floor(100 - p + 1e-9), 0, 100)
  }
  const scarcest = windows => (windows ?? []).map(w => ({ w, left: leftOf(w) })).filter(x => x.left !== undefined).sort((a, b) => a.left - b.left)[0]
  const quota = []
  const unknown = []
  const liveClaude = panel.claude?.limits?.length ? panel.claude.limits : null
  const liveRow = liveClaude ? providers.find(p => p.id === 'claude' && acct(p) === (panel.claude.account ?? 'default')) : null
  const rows = liveClaude && !liveRow ? [...providers, { id: 'claude', name: 'Claude', quota: undefined }] : providers
  for (const p of rows) {
    const q = p === liveRow || (liveClaude && !liveRow && p.id === 'claude' && !p.key) ? { windows: liveClaude } : p.quota
    const entries = []
    const own = scarcest(q?.windows)
    if (own) entries.push({ label: provLabel(p), ...own })
    for (const g of q?.groups ?? []) {
      const s = scarcest(g.windows)
      if (s) entries.push({ label: `${provLabel(p)} ${clean(g.name, 30)}`, ...s })
      else if (g.name) unknown.push(`${provLabel(p)} ${clean(g.name, 30)}`)
    }
    if (!entries.length && !(q?.groups ?? []).length) unknown.push(provLabel(p))
    for (const e of entries) {
      const at = e.w.resetsAt ? Date.parse(e.w.resetsAt) : NaN
      quota.push({
        label: e.label, provider: p.id, account: acct(p), active: multi(p.id) && Boolean(p.isActive), left: e.left,
        window: t.win[e.w.kind] ?? clean(e.w.kind, 12),
        reset: e.left < 100 && at > now ? t.resets(rel(at - now)) : '',
      })
    }
  }
  quota.sort((a, b) => a.left - b.left || a.label.localeCompare(b.label))

  // What needs the person: recent failures, interruptions, providers blocked by a limit.
  const needsYou = []
  for (const a of finished) {
    if (a.state === 'failed' && now - a.at <= STALE_FAILURE_MS) {
      needsYou.push({ kind: 'failed', label: a.label, text: a.error || a.report || a.doing || t.failedText, next: t.failedNext })
    } else if (a.state === 'interrupted' && now - a.at <= STALE_FAILURE_MS) {
      needsYou.push({ kind: 'interrupted', label: a.label, text: t.interruptedText, next: t.interruptedNext })
    }
  }
  const failedList = needsYou.filter(n => n.kind === 'failed')
  // One limit often blocks many models: one line per account and reset time. A single model the plan refuses needs nobody.
  const limits = new Map()
  for (const [key, b] of Object.entries(panel.blocks ?? {})) {
    if (!(b?.until > now)) continue
    const owner = key.split(':')[0]
    if (owner !== key && b.kind !== 'limit') continue
    const id = owner === key ? key : `${owner}:${Math.round(b.until / 60_000)}`
    const seen = limits.get(id)
    limits.set(id, { owner, b, key, models: (seen?.models ?? 0) + (owner === key ? 0 : 1) })
  }
  for (const { owner, b, key, models } of limits.values()) {
    const p = providers.find(x => rowKey(x) === owner)
    const others = p ? providers.filter(x => x.id === p.id && rowKey(x) !== owner).map(x => clean(acct(x), 24)) : []
    needsYou.push({
      kind: 'limit', label: models === 1 ? clean(key, 60) : `${p ? provLabel(p) : clean(owner, 40)}${models ? `, ${t.models(models)}` : ''}`,
      text: b.kind === 'limit' || !b.reason ? t.limit(rel(b.until - now)) : clean(b.reason, 120),
      next: others.length ? t.otherAccount(others.join(', ')) : t.otherAi,
    })
  }

  const parts = []
  if (running.length) parts.push(t.working(running.length))
  if (queued.length) parts.push(t.queued(queued.length))
  if (failedList.length) parts.push(`${t.failed(failedList.length)}: ${clean(failedList[0].text, 90).replace(/[.!]+$/, '')}`)
  const rest = needsYou.length - failedList.length
  if (rest > 0) parts.push(t.needs(rest))
  const status = parts.length ? `${parts.join('. ')}.` : t.idle

  // Files in use: claims first, then what agents touched.
  const byFile = new Map()
  const addFile = (path, who) => {
    const p = clean(path, 120)
    if (!p) return
    const set = byFile.get(p) ?? new Set()
    if (who) set.add(clean(who, 40))
    byFile.set(p, set)
  }
  for (const c of Array.isArray(panel.claims) ? panel.claims : []) addFile(c.file, c.label ?? c.id)
  for (const [path, by] of Object.entries(panel.touches ?? {})) for (const [id, x] of Object.entries(by ?? {})) addFile(path, x?.label ?? id)
  const files = [...byFile].slice(0, 8).map(([path, who]) => ({ path, by: [...who].join(', ') }))

  const notes = (Array.isArray(panel.notes) ? panel.notes : []).slice(-4).reverse()
    .map(n => ({ from: clean(n.from, 30), to: clean(n.to, 30), text: clean(n.text, 200) }))

  const cwd = clean(panel.cwd, 200)
  return {
    lang: T[lang] ? lang : 'en', folder: cwd.split(/[\\/]/).filter(Boolean).pop() ?? '', url: clean(panel.uiUrl, 120),
    status, empty: !agents.length && !needsYou.length && !quota.length && !files.length && !notes.length,
    needsYou, agents, quota, unknownQuota: unknown.length ? unknown.join(', ') : '', files, notes,
  }
}

// ---- display width -------------------------------------------------------------------------------------------
const segmenter = new Intl.Segmenter()
const wideCp = cp => (
  (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) ||
  (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) ||
  (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f000 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd)
)
const graphemeWidth = g => {
  const cp = g.codePointAt(0)
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0) || /^[\p{M}\u200b-\u200f\u2060\ufeff]/u.test(g)) return 0
  return wideCp(cp) || /^\p{Emoji_Presentation}/u.test(g) || /\u{fe0f}/u.test(g) ? 2 : 1
}
export const cells = s => {
  let n = 0
  for (const { segment } of segmenter.segment(s)) n += graphemeWidth(segment)
  return n
}
const asAscii = s => s.normalize('NFD').replace(/\p{M}/gu, '').replace(/[^\x00-\x7f]/g, '?') // eslint-disable-line no-control-regex
// Cut to at most n cells; an ellipsis marks the cut.
const fit = (s, n, unicode = true) => {
  s = unicode ? s : asAscii(s)
  if (n <= 0) return ''
  if (cells(s) <= n) return s
  const dots = unicode ? '…' : '...'
  const room = n - cells(dots)
  if (room < 0) return dots.slice(0, n)
  let out = ''
  let w = 0
  for (const { segment } of segmenter.segment(s)) {
    const gw = graphemeWidth(segment)
    if (w + gw > room) break
    out += segment
    w += gw
  }
  return out + dots
}
const pad = (s, n, right = false) => {
  const gap = ' '.repeat(Math.max(0, n - cells(s)))
  return right ? gap + s : s + gap
}
const wrap = (text, n) => {
  const lines = []
  let line = ''
  for (const word of text.split(' ')) {
    if (line && cells(`${line} ${word}`) > n) { lines.push(line); line = word } else line = line ? `${line} ${word}` : word
  }
  return line ? [...lines, line] : lines
}

// Shrinks columns, lowest `pri` first, until they fit; a droppable column goes whole when it gets too small.
const layout = (cols, avail, gap = 2) => {
  const w = cols.map(c => c.nat)
  const total = () => w.reduce((s, x) => s + x, 0) + gap * Math.max(0, w.filter(x => x > 0).length - 1)
  const order = cols.map((c, i) => i).sort((a, b) => cols[a].pri - cols[b].pri)
  while (total() > avail) {
    const i = order.find(k => w[k] > (cols[k].drop ? 0 : cols[k].min))
    if (i === undefined) break
    const c = cols[i]
    const cut = Math.min(total() - avail, w[i] - (c.drop ? 0 : c.min))
    w[i] -= cut
    if (c.drop && w[i] < c.min) w[i] = 0
  }
  return w
}

const SYM = {
  true: { working: '●', queued: '○', done: '✓', failed: '✗', stopped: '■', interrupted: '!' },
  false: { working: '*', queued: 'o', done: '+', failed: 'x', stopped: '#', interrupted: '!' },
}
const STYLE = { working: '94', queued: '33', done: '2', failed: '91', stopped: '2', interrupted: '33' }

export function renderTerminal(view, { width = 80, color = false, unicode = true, watch = false } = {}) {
  const t = tr(view.lang)
  const W = Math.max(20, Math.floor(width) || 80)
  const ind = 2
  const paint = (s, code) => (color && code && s ? `\x1b[${code}m${s}\x1b[0m` : s)
  const out = []
  // A row is parts [text, style?]; every part is cut so the whole row never passes W cells.
  const row = (...parts) => {
    let room = W
    const done = []
    for (const p of parts) {
      const [text, st] = Array.isArray(p) ? p : [p]
      const s = fit(text, room, unicode)
      room -= cells(s)
      done.push([s, st])
    }
    let last = done.length - 1
    while (last > 0 && !done[last][0].trim()) last--
    if (last >= 0) done[last][0] = done[last][0].replace(/\s+$/, '')
    out.push(done.slice(0, last + 1).map(([s, st]) => paint(s, st)).join(''))
  }
  const section = name => { out.push(''); row([name, '1']) }
  const arrow = unicode ? '→' : '->'
  const sp = n => ' '.repeat(n)

  row(['Orchestra', '1'], view.folder ? ['  ', undefined] : '', [view.folder, '2'])
  out.push('')
  row([view.status, view.needsYou.some(n => n.kind === 'failed') ? '91;1' : '1'])
  if (view.empty) {
    out.push('')
    for (const line of wrap(unicode ? view.hint ?? t.hint : asAscii(t.hint), W - ind)) row(sp(ind), [line, '2'])
  }

  if (view.needsYou.length) {
    section(t.sec.needs)
    for (const n of view.needsYou.slice(0, 5)) {
      const sym = SYM[unicode][n.kind === 'limit' ? 'interrupted' : n.kind]
      row(sp(ind), [`${sym} ${n.label}`, STYLE[n.kind === 'limit' ? 'interrupted' : n.kind] + ';1'], [': ', undefined], n.text)
      row(sp(ind + 2), [n.next, '2'])
    }
  }

  if (view.agents.length) {
    section(t.sec.agents)
    const list = view.agents.slice(0, 12)
    const stateW = Math.max(...list.map(a => 2 + cells(t.state[a.state] ?? a.state)))
    const who = a => `${a.provider}${a.account ? `@${a.account}` : ''}${a.model ? ` ${a.model}` : ''}`
    const timeW = Math.max(0, ...list.map(a => cells(a.elapsed)))
    const labelNat = Math.min(26, Math.max(...list.map(a => cells(a.label))))
    const whoNat = Math.min(34, Math.max(...list.map(a => cells(who(a)))))
    const [sw, lw, ww, tw] = layout([
      { nat: stateW, min: stateW, pri: 9 },
      { nat: labelNat, min: 10, pri: 2 },
      { nat: whoNat, min: 18, pri: 1, drop: true },
      { nat: timeW, min: timeW, pri: 9 },
    ], W - ind)
    for (const a of list) {
      const sym = SYM[unicode][a.state] ?? '?'
      const st = STYLE[a.state] ?? '2'
      row(
        sp(ind), [pad(`${sym} ${t.state[a.state] ?? a.state}`, sw), st], '  ',
        [pad(fit(a.label, lw, unicode), lw), '1'],
        ww ? ['  ', undefined] : '', ww ? [pad(fit(who(a), ww, unicode), ww), '2'] : '',
        tw ? ['  ', undefined] : '', [pad(a.elapsed, tw, true), '2'],
      )
      const done = !['working', 'queued'].includes(a.state)
      const detail = done ? a.report || a.doing || a.files.join(', ') : a.doing || a.files.join(', ')
      const prefix = ww ? '' : `${who(a)}: `
      if (detail || prefix.length > 2) row(sp(ind + sw + 2), [`${prefix}${detail}`.replace(/: $/, ''), '2'])
    }
    if (view.agents.length > list.length) row(sp(ind), [t.more(view.agents.length - list.length), '2'])
  }

  if (view.quota.length || view.unknownQuota) {
    section(t.sec.quota)
    const list = view.quota.slice(0, 10)
    const wide = W >= 70
    const barNat = W >= 60 ? 10 : W >= 40 ? 6 : 0
    const pctText = q => (wide ? t.left(q.left) : t.leftShort(q.left))
    const detail = q => [q.window, q.reset].filter(Boolean).join(', ')
    const [lw, bw, pw, dw] = layout([
      { nat: Math.min(34, Math.max(0, ...list.map(q => cells(q.label)))), min: 12, pri: 2 },
      { nat: barNat, min: 6, pri: 3, drop: true },
      { nat: Math.max(0, ...list.map(q => cells(pctText(q)))), min: 3, pri: 9 },
      { nat: Math.min(40, Math.max(0, ...list.map(q => cells(detail(q))))), min: 12, pri: 1, drop: true },
    ], W - ind)
    for (const q of list) {
      const code = q.left <= 15 ? '91' : q.left <= 40 ? '33' : undefined
      const filled = Math.round((q.left / 100) * Math.max(0, bw - (unicode ? 0 : 2)))
      const bar = unicode ? '█'.repeat(filled) + '░'.repeat(bw - filled) : `[${'#'.repeat(filled)}${'-'.repeat(bw - 2 - filled)}]`
      row(
        sp(ind), [pad(fit(q.label, lw, unicode), lw), undefined],
        bw ? ['  ', undefined] : '', bw ? [bar, code] : '',
        '  ', [pad(pctText(q), pw, true), code],
        dw ? ['  ', undefined] : '', dw ? [fit(detail(q), dw, unicode), '2'] : '',
      )
    }
    if (view.quota.length > list.length) row(sp(ind), [t.more(view.quota.length - list.length), '2'])
    if (view.unknownQuota) row(sp(ind), [t.unknown(view.unknownQuota), '2'])
  }

  if (view.files.length) {
    section(t.sec.files)
    const pw = Math.min(44, Math.max(...view.files.map(f => cells(f.path))), Math.max(12, W - ind - 14))
    for (const f of view.files) row(sp(ind), [pad(fit(f.path, pw, unicode), pw), undefined], '  ', [f.by, '2'])
  }

  if (view.notes.length) {
    section(t.sec.notes)
    const who = n => `${n.from} ${arrow} ${n.to}`
    const nw = Math.min(Math.max(...view.notes.map(n => cells(who(n)))), Math.floor((W - ind) / 2))
    for (const n of view.notes) row(sp(ind), [pad(fit(who(n), nw, unicode), nw), '1'], '  ', n.text)
  }

  out.push('')
  const leave = watch ? t.leave : ''
  const room = W - ind
  const foot = view.url && cells(view.url) + 2 + cells(leave) <= room ? [view.url, leave] : view.url && room - cells(leave) - 2 >= 12 ? [fit(view.url, room - cells(leave) - 2, unicode), leave] : [leave]
  row(sp(ind), [foot.join('  '), '2'])
  return out.join('\n')
}

// ---- MCP reply ------------------------------------------------------------------------------------------------
const MD_LIMIT = 2048
const mdEsc = s => s.replace(/[\\`*_[\]#|<>~&]/g, '\\$&')
const mdCode = s => `\`${s.replace(/`/g, "'")}\``
const bytes = s => Buffer.byteLength(s)
const cutBytes = (s, n) => {
  let out = ''
  for (const ch of s) { if (bytes(out + ch) > n) break; out += ch }
  return out
}

export function renderMarkdown(view) {
  const t = tr(view.lang)
  const short = (s, n) => mdEsc(clean(s, n))
  const levels = [
    { chars: 110, needs: 4, agents: 8, quota: 6, files: 5 },
    { chars: 80, needs: 3, agents: 6, quota: 4, files: 3 },
    { chars: 56, needs: 2, agents: 4, quota: 3, files: 2 },
    { chars: 36, needs: 2, agents: 3, quota: 2, files: 0 },
    { chars: 24, needs: 1, agents: 2, quota: 1, files: 0 },
  ]
  const tail = view.url ? `\n\n${t.web}: ${mdEsc(view.url)}` : ''
  const build = lv => {
    const lists = []
    const add = (title, items, total, cap) => {
      if (!items.length || cap <= 0) return
      const shown = items.slice(0, cap)
      if (total > shown.length) shown.push(mdEsc(t.more(total - shown.length)))
      lists.push(`**${mdEsc(title)}**\n${shown.map(i => `- ${i}`).join('\n')}`)
    }
    add(t.sec.needs, view.needsYou.map(n => `${short(n.label, 30)}: ${short(n.text, lv.chars)} ${short(n.next, lv.chars)}`), view.needsYou.length, lv.needs)
    add(t.sec.agents, view.agents.map(a => {
      const done = !['working', 'queued'].includes(a.state)
      const who = `${a.provider}${a.account ? `@${a.account}` : ''}${a.model ? ` ${a.model}` : ''}`
      const detail = done ? a.report || a.doing : a.doing || a.files.join(', ')
      return `${mdEsc(t.state[a.state] ?? a.state)}: ${short(a.label, 40)} (${short(who, 40)})${a.elapsed ? `, ${a.elapsed}` : ''}${detail ? `. ${short(detail, lv.chars)}` : ''}`
    }), view.agents.length, lv.agents)
    const unknown = view.unknownQuota ? [short(t.unknown(view.unknownQuota), lv.chars)] : []
    add(t.sec.quota, [...view.quota.map(q => `${short(q.label, 50)}: ${mdEsc(t.left(q.left))}${[q.window, q.reset].some(Boolean) ? `, ${mdEsc([q.window, q.reset].filter(Boolean).join(', '))}` : ''}`), ...unknown], view.quota.length + unknown.length, lv.quota + unknown.length)
    add(t.sec.files, view.files.map(f => `${mdCode(clean(f.path, 80))}${f.by ? `: ${short(f.by, 40)}` : ''}`), view.files.length, lv.files)
    const body = `${mdEsc(view.status)}\n\n${lists.slice(0, 4).join('\n\n')}`.trimEnd()
    return body
  }
  let body = ''
  for (const lv of levels) {
    body = build(lv)
    if (bytes(body + tail) <= MD_LIMIT) return body + tail
  }
  return cutBytes(body, MD_LIMIT - bytes(tail)).trimEnd() + tail
}

// ---- --watch --------------------------------------------------------------------------------------------------
// Alternate screen, no cursor, redraw in place (home, clear each line's leftovers, clear below), restore on leave.
export function frames() {
  return {
    enter: '\x1b[?1049h\x1b[?25l',
    draw: text => `\x1b[?2026h\x1b[H${String(text).split('\n').map(l => `${l}\x1b[K`).join('\n')}\x1b[J\x1b[?2026l`,
    leave: '\x1b[?25h\x1b[?1049l',
  }
}
