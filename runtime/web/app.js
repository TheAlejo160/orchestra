const I18N = {
  es: {
    tabOverview: 'Resumen',
    tabChat: 'Chat CLI',
    tabBoard: 'Tablero & Informes',
    refresh: 'Actualizar cuotas',
    quotasTitle: 'Cuotas y proveedores',
    teamTitle: 'Agentes y grupos',
    filesTitle: 'Archivos, reservas y símbolos',
    collabTitle: 'Trabajo conjunto y mensajes',
    collabHint: 'Tablero compartido en vivo',
    toLabel: 'Para',
    noteLabel: 'Nota al equipo',
    send: 'Enviar',
    activityTitle: 'Actividad reciente',
    threadsTitle: 'Sesiones',
    newChat: '+ Nuevo',
    chatTitle: 'Chat directo con agentes locales',
    tosNotice: 'Ejecuta los binarios oficiales locales en su propio sandbox y sesión nativa (--resume). Sin proxies de inferencia.',
    sendToSidecar: 'Enviar al chat de AGY',
    previewRoute: 'Ver enrutado',
    providerLabel: 'Proveedor',
    modelLabel: 'Modelo',
    effortLabel: 'Esfuerzo',
    modeLabel: 'Permisos',
    filesScopeLabel: 'Archivos permitidos (coma)',
    chatInputLabel: 'Mensaje para el agente',
    stop: 'Detener',
    reportsTitle: 'Historial e informes',
    setGroupGoal: '+ Objetivo de grupo',
    groupNameLabel: 'Grupo',
    groupGoalLabel: 'Objetivo',
    close: 'Cerrar',
    cancel: 'Cancelar',
    save: 'Guardar',
    connected: 'En vivo',
    reconnecting: 'Reconectando…',
    noAgents: 'Sin agentes ejecutados aún.',
    noFiles: 'Ningún archivo en uso ahora.',
    noPairs: 'Sin mensajes entre agentes aún.',
    noThreads: 'Crea un chat o envía el primer mensaje.',
    viewReport: 'Ver informe',
    accept: 'Aceptar',
    reject: 'Rechazar',
    reviewWith: 'Revisar con',
    probe: 'Probar',
  },
  en: {
    tabOverview: 'Overview',
    tabChat: 'CLI Chat',
    tabBoard: 'Board & Reports',
    refresh: 'Refresh quotas',
    quotasTitle: 'Quotas & providers',
    teamTitle: 'Agents & groups',
    filesTitle: 'Files, claims & symbols',
    collabTitle: 'Working together & messages',
    collabHint: 'Live shared board',
    toLabel: 'To',
    noteLabel: 'Team note',
    send: 'Send',
    activityTitle: 'Recent activity',
    threadsTitle: 'Threads',
    newChat: '+ New',
    chatTitle: 'Direct chat with local CLI agents',
    tosNotice: 'Runs official unmodified local CLIs inside their own sandbox & native session (--resume). No inference proxying.',
    sendToSidecar: 'Send to AGY chat',
    previewRoute: 'Preview route',
    providerLabel: 'Provider',
    modelLabel: 'Model',
    effortLabel: 'Effort',
    modeLabel: 'Permissions',
    filesScopeLabel: 'Owned files (comma)',
    chatInputLabel: 'Message for agent',
    stop: 'Stop',
    reportsTitle: 'Run history & reports',
    setGroupGoal: '+ Group goal',
    groupNameLabel: 'Group',
    groupGoalLabel: 'Goal',
    close: 'Close',
    cancel: 'Cancel',
    save: 'Save',
    connected: 'Live',
    reconnecting: 'Reconnecting…',
    noAgents: 'No agents yet.',
    noFiles: 'No files currently in use.',
    noPairs: 'No agent-to-agent messages yet.',
    noThreads: 'Start a new chat or send a message below.',
    viewReport: 'View report',
    accept: 'Accept',
    reject: 'Reject',
    reviewWith: 'Review with',
    probe: 'Probe',
  },
}

const el = id => document.getElementById(id)
const h = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue
    if (k === 'class') node.className = v
    else if (k === 'hidden') node.hidden = Boolean(v)
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v)
    else node.setAttribute(k, v === true ? '' : String(v))
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue
    node.append(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child)
  }
  return node
}

let lang = (() => {
  try { return localStorage.getItem('orchestra-lang') || (navigator.language?.startsWith('es') ? 'es' : 'en') }
  catch { return 'es' }
})()
const t = key => I18N[lang]?.[key] ?? I18N.en[key] ?? key

let state = null
let activeChatId = null
let liveStreamText = {}
let sse = null

const apiFetch = (url, opts = {}) => {
  if (window.sidecar?.fetch) return window.sidecar.fetch(url, opts)
  const headers = new Headers(opts.headers || {})
  if (opts.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  return fetch(url, { ...opts, headers })
}

const apiPost = async (url, body) => {
  const res = await apiFetch(url, { method: 'POST', body: JSON.stringify(body) })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}

const fmtClock = ms => {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

const fmtUntil = resetsAt => {
  if (!resetsAt) return ''
  const diff = Date.parse(resetsAt) - Date.now()
  if (Number.isNaN(diff) || diff <= 0) return 'resets now'
  const mins = Math.round(diff / 60_000)
  const d = Math.floor(mins / 1440)
  const hr = Math.floor((mins % 1440) / 60)
  return `resets ${fmtClock(Date.parse(resetsAt))} (${d > 0 ? `${d}d ${hr}h` : hr > 0 ? `${hr}h ${mins % 60}m` : `${mins % 60}m`})`
}

function applyTranslations() {
  for (const node of document.querySelectorAll('[data-i18n]')) {
    node.textContent = t(node.getAttribute('data-i18n'))
  }
  el('lang-toggle').textContent = lang.toUpperCase()
}

function setThemeToggleLabel() {
  const meta = document.querySelector('meta[name="color-scheme"]')
  const current = meta?.content || 'light dark'
  el('theme-toggle').textContent = current === 'dark' ? 'Tema: Dark' : current === 'light' ? 'Tema: Light' : 'Tema: Auto'
}

function cycleTheme() {
  const meta = document.querySelector('meta[name="color-scheme"]')
  const current = meta.content || 'light dark'
  const systemDark = matchMedia('(prefers-color-scheme: dark)').matches
  const currentlyDark = current === 'dark' || (current === 'light dark' && systemDark)
  const target = currentlyDark ? 'light' : 'dark'
  const systemMatchesTarget = (target === 'dark') === systemDark
  if (systemMatchesTarget) {
    try { localStorage.removeItem('orchestra-theme') } catch {}
    meta.content = 'light dark'
  } else {
    try { localStorage.setItem('orchestra-theme', target) } catch {}
    meta.content = target
  }
  setThemeToggleLabel()
}

function renderMeterRow(label, usedPct, resetsAt) {
  const pct = Math.max(0, Math.min(100, Math.round(usedPct)))
  const cls = pct >= 90 ? 'danger' : pct >= 70 ? 'warn' : ''
  return h('div', { class: 'meter-row' },
    h('span', { class: 'mono muted' }, label),
    h('div', { class: 'meter', role: 'progressbar', 'aria-valuenow': pct, 'aria-valuemin': 0, 'aria-valuemax': 100 },
      h('div', { class: `meter-fill ${cls}`, style: `width:${pct}%` }),
    ),
    h('span', { class: 'small muted' }, `${pct}% used · ${100 - pct}% left${resetsAt ? ` · ${fmtUntil(resetsAt)}` : ''}`),
  )
}

function renderQuotas() {
  const box = el('quotas-list')
  box.replaceChildren()
  if (!state) return
  if (state.claude) {
    const c = state.claude
    const card = h('div', { class: 'subcard' },
      h('div', { class: 'subcard-head' },
        h('strong', {}, 'Claude Code (Live Session)'),
        h('span', { class: 'pill pill-accent' }, c.main?.model || 'active'),
      ),
      ...(c.limits ?? []).map(l => renderMeterRow(l.kind === 'five_hour' ? '5h' : l.kind === 'seven_day' ? 'Week' : l.kind, l.percentUsed, l.resetsAt)),
      c.main?.window ? renderMeterRow('Context', (c.main.tokens / Math.max(1, c.main.window)) * 100) : null,
      c.relay ? h('div', { class: 'small muted' }, `Haiku relay: ${c.relay.isOn ? 'ON' : 'OFF'} · ${c.relay.count} condensed · ${c.relay.saved} chars saved`) : null,
    )
    box.append(card)
  }

  for (const p of state.providers ?? []) {
    const q = p.quota
    const blockedCount = (p.models ?? []).filter(m => m.blocked).length
    const pillCls = p.status === 'unavailable' ? 'pill-danger' : blockedCount > 0 && p.available === 0 ? 'pill-danger' : blockedCount > 0 ? 'pill-warn' : 'pill-ok'
    const stateText = p.status === 'unavailable' ? (p.detail || 'unavailable') : p.available === 0 && blockedCount > 0 ? 'blocked' : `${p.available}/${p.modelCount} models`
    const sub = h('div', { class: 'subcard' },
      h('div', { class: 'subcard-head' },
        h('strong', {}, p.name),
        h('span', { class: `pill ${pillCls}` }, stateText),
      ),
      ...(q?.windows ?? []).map(w => renderMeterRow(w.kind === 'five_hour' ? '5h' : w.kind === 'seven_day' ? 'Week' : w.kind, w.percentUsed, w.resetsAt)),
      ...(q?.groups ?? []).map(g => h('div', { class: 'small' },
        h('div', { class: 'muted' }, `${g.name} (${g.models.join(', ')})`),
        ...g.windows.map(w => renderMeterRow(w.kind === 'five_hour' ? '5h' : w.kind === 'seven_day' ? 'Week' : w.kind, w.percentUsed, w.resetsAt)),
      )),
      q?.credits || q?.note ? h('div', { class: 'small muted' }, q.credits || q.note) : null,
      q?.source ? h('div', { class: 'small muted' }, `source: ${q.source} · ${fmtClock(q.at)}`) : null,
      ...(p.models ?? []).filter(m => m.blocked).slice(0, 3).map(m =>
        h('div', { class: 'small row-gap' },
          h('span', { class: 'pill pill-warn' }, `${m.id}: ${m.blocked}`),
          h('button', {
            type: 'button', class: 'btn-ghost btn-sm',
            onClick: async () => {
              await apiPost('/api/probe', { provider: p.id, model: m.id }).catch(e => alert(e.message))
              await loadState()
            },
          }, t('probe')),
        ),
      ),
    )
    box.append(sub)
  }
  el('quotas-meta').textContent = `${(state.providers ?? []).length} active`
}

function renderTeam() {
  const gBox = el('groups-row')
  const aBox = el('agents-list')
  gBox.replaceChildren()
  aBox.replaceChildren()
  if (!state) return

  for (const [name, goal] of Object.entries(state.groups ?? {})) {
    gBox.append(h('span', { class: 'pill pill-accent', title: goal }, `▣ ${name}: ${goal}`))
  }

  const allAgents = [
    ...Object.values(state.claude?.agents ?? {}).map(a => ({
      id: a.id, label: a.label, group: a.group, provider: 'claude', model: a.model,
      effort: a.effort, status: a.isRunning ? 'running' : 'done', doing: a.doing,
      task: a.task, files: [], tokens: a.tokens, window: a.window, report: a.report,
    })),
    ...(state.runs ?? []).slice().reverse().slice(0, 20),
  ]

  el('team-meta').textContent = `${allAgents.filter(a => a.status === 'running').length} running`
  if (!allAgents.length) {
    aBox.append(h('p', { class: 'muted small' }, t('noAgents')))
    return
  }

  for (const a of allAgents) {
    const statusCls = a.status === 'running' ? 'pill-ok' : a.status === 'queued' ? 'pill-warn' : a.status === 'failed' ? 'pill-danger' : 'pill-muted'
    const card = h('div', { class: 'subcard' },
      h('div', { class: 'subcard-head' },
        h('div', { class: 'row-gap' },
          h('span', { class: `pill ${statusCls}` }, a.status),
          h('strong', {}, a.label),
          h('span', { class: 'muted small' }, `${a.group || 'General'} · ${a.provider}:${a.model}${a.effort && a.effort !== 'default' ? ` (${a.effort})` : ''}`),
        ),
        h('div', { class: 'row-gap' },
          a.status === 'running' || a.status === 'queued'
            ? h('button', { type: 'button', class: 'btn-danger btn-sm', onClick: () => apiPost('/api/stop', { id: a.id }).then(loadState) }, t('stop'))
            : null,
          a.report
            ? h('button', { type: 'button', class: 'btn-ghost btn-sm', onClick: () => openReportDialog(a) }, t('viewReport'))
            : null,
        ),
      ),
      a.task ? h('div', { class: 'small muted' }, a.task) : null,
      a.activity || a.doing ? h('div', { class: 'small mono' }, `now: ${a.activity || a.doing}`) : null,
      a.files?.length ? h('div', { class: 'small mono muted' }, `✎ ${a.files.join(', ')}`) : null,
      a.tokens ? h('div', { class: 'small muted mono' }, `${Math.round(a.tokens / 1000)}k tokens${a.feedback ? ` · ${a.feedback}` : ''}`) : null,
    )
    aBox.append(card)
  }
}

function renderFiles() {
  const box = el('files-list')
  box.replaceChildren()
  if (!state) return
  const touches = Object.entries(state.touches ?? {})
  const claims = state.claims ?? []
  el('files-meta').textContent = `${claims.length} claimed · ${touches.length} touched`
  if (!claims.length && !touches.length) {
    box.append(h('p', { class: 'muted small' }, t('noFiles')))
    return
  }
  for (const c of claims) {
    box.append(h('div', { class: 'subcard row-gap' },
      h('span', { class: 'pill pill-warn' }, 'LOCK'),
      h('span', { class: 'mono small' }, c.file || c.hash.slice(0, 12)),
      h('span', { class: 'muted small' }, `by ${c.label || c.id}`),
    ))
  }
  for (const [path, byAgent] of touches.slice(-15)) {
    const entries = Object.entries(byAgent)
    box.append(h('div', { class: 'subcard' },
      h('strong', { class: 'mono small' }, path),
      ...entries.map(([id, info]) =>
        h('div', { class: 'small muted' }, `${info.role === 'edits' ? '✎' : '◎'} ${info.label || id} (${info.provider || 'cli'}) ${info.role}${(info.symbols ?? []).length ? ` · ${info.symbols.join(', ')}` : ''}`),
      ),
    ))
  }
}

function renderCollab() {
  const pairsBox = el('pairs-list')
  const eventsBox = el('events-list')
  const toSelect = el('board-to')
  pairsBox.replaceChildren()
  eventsBox.replaceChildren()
  if (!state) return

  const notes = state.notes ?? []
  const pairs = new Map()
  for (const n of notes) {
    if (!n.to || n.to === n.from) continue
    const [a, b] = [n.from, n.to].sort()
    const key = `${a}\0${b}`
    pairs.set(key, { a, b, count: (pairs.get(key)?.count ?? 0) + 1, last: n })
  }
  if (!pairs.size) {
    pairsBox.append(h('p', { class: 'muted small' }, t('noPairs')))
  } else {
    for (const p of [...pairs.values()].slice(0, 8)) {
      pairsBox.append(h('div', { class: 'subcard small' },
        h('strong', {}, `${p.a} ⇄ ${p.b}`),
        h('span', { class: 'muted' }, ` · ${p.count} · ${p.last.from}: ${p.last.text}`),
      ))
    }
  }

  for (const ev of (state.events ?? []).slice(-16).reverse()) {
    eventsBox.append(h('li', { class: 'event-item' },
      h('strong', {}, ev.from || 'system'),
      ev.to ? ` → ${ev.to}` : '',
      `: ${ev.text}`,
    ))
  }

  const prevTo = toSelect.value
  const recipients = [...new Set([
    'orchestrator',
    'team',
    ...Object.keys(state.groups ?? {}),
    ...(state.runs ?? []).map(r => r.label),
  ].filter(Boolean))]
  toSelect.replaceChildren(...recipients.map(r => h('option', { value: r }, r)))
  if (recipients.includes(prevTo)) toSelect.value = prevTo
}

function renderChatSelectors() {
  if (!state) return
  const pSelect = el('chat-provider')
  const mSelect = el('chat-model')
  const prevP = pSelect.value || 'auto'
  const prevM = mSelect.value || ''

  const providers = (state.providers ?? []).filter(p => p.status !== 'unavailable')
  pSelect.replaceChildren(
    h('option', { value: 'auto' }, 'Auto (Router)'),
    ...providers.map(p => h('option', { value: p.id }, p.name)),
  )
  if (prevP === 'auto' || providers.some(p => p.id === prevP)) pSelect.value = prevP

  const chosenP = pSelect.value
  const models = chosenP === 'auto'
    ? providers.flatMap(p => (p.models ?? []).map(m => ({ ...m, label: `${p.id}:${m.id}` })))
    : (providers.find(p => p.id === chosenP)?.models ?? []).map(m => ({ ...m, label: m.id }))
  mSelect.replaceChildren(
    h('option', { value: '' }, 'Auto'),
    ...models.map(m => h('option', { value: m.id, disabled: Boolean(m.blocked) }, m.blocked ? `${m.label} (${m.blocked})` : m.label)),
  )
  if (models.some(m => m.id === prevM)) mSelect.value = prevM
}

function renderChatView() {
  if (!state) return
  const threads = [...(state.chats ?? [])].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  const list = el('chat-threads')
  list.replaceChildren()
  if (!threads.length) {
    list.append(h('li', { class: 'muted small' }, t('noThreads')))
  } else {
    for (const th of threads) {
      list.append(h('li', {},
        h('button', {
          type: 'button',
          class: `thread-btn ${th.id === activeChatId ? 'active' : ''}`,
          onClick: () => { activeChatId = th.id; renderChatView() },
        },
        h('div', { class: 'small' }, h('strong', {}, th.title || th.id)),
        h('div', { class: 'small muted mono' }, `${th.provider || 'auto'}${th.activeRunId ? ' · running' : ''}`),
        ),
      ))
    }
  }

  const current = threads.find(th => th.id === activeChatId)
  const msgsBox = el('chat-messages')
  msgsBox.replaceChildren()
  if (current) {
    for (const m of current.messages ?? []) {
      msgsBox.append(h('article', { class: `msg ${m.role}` },
        h('div', { class: 'row-gap small muted' },
          h('strong', {}, m.role === 'user' ? 'You' : `${m.provider || ''} ${m.model || ''}`.trim() || 'Agent'),
          m.tokens ? h('span', { class: 'mono' }, `${Math.round(m.tokens / 1000)}k tok`) : null,
          m.report ? h('button', { type: 'button', class: 'btn-ghost btn-sm', onClick: () => openReportById(current.activeRunId || m.report.split('/').pop().replace(/\.md$/, ''), m.report) }, t('viewReport')) : null,
        ),
        h('p', { class: 'msg-text' }, m.text),
      ))
    }
    const activeRun = (state.runs ?? []).find(r => r.id === current.activeRunId)
    if (activeRun && ['running', 'queued'].includes(activeRun.status)) {
      const live = liveStreamText[activeRun.id] || activeRun.activity || activeRun.doing || 'working…'
      msgsBox.append(h('article', { class: 'msg assistant' },
        h('div', { class: 'small muted mono' }, `${activeRun.provider}:${activeRun.model} · ${activeRun.status}`),
        h('p', { class: 'msg-text' }, live),
      ))
      el('chat-stop-btn').hidden = false
      el('chat-stop-btn').onclick = () => apiPost('/api/stop', { id: activeRun.id }).then(loadState)
    } else {
      el('chat-stop-btn').hidden = true
    }
    el('chat-session-meta').textContent = current.sessionId ? `session: ${current.sessionId}` : 'new session'
  } else {
    el('chat-stop-btn').hidden = true
    el('chat-session-meta').textContent = ''
  }
  msgsBox.scrollTop = msgsBox.scrollHeight
}

function renderBoardAndReports() {
  if (!state) return
  el('board-md').textContent = state.board || '(Empty board)'
  const q = (el('reports-filter').value || '').trim().toLowerCase()
  const box = el('reports-list')
  box.replaceChildren()
  const runs = [...(state.runs ?? [])].reverse().filter(r =>
    !q || `${r.label} ${r.provider} ${r.model} ${r.status} ${r.task}`.toLowerCase().includes(q),
  )
  for (const r of runs) {
    box.append(h('div', { class: 'subcard' },
      h('div', { class: 'subcard-head' },
        h('div', { class: 'row-gap' },
          h('span', { class: `pill ${r.status === 'done' ? 'pill-ok' : r.status === 'failed' ? 'pill-danger' : 'pill-muted'}` }, r.status),
          h('strong', {}, r.label),
          h('span', { class: 'mono small muted' }, `${r.provider}:${r.model}`),
        ),
        r.report ? h('button', { type: 'button', class: 'btn-ghost btn-sm', onClick: () => openReportDialog(r) }, t('viewReport')) : null,
      ),
      h('div', { class: 'small muted' }, r.task || r.doing || ''),
    ))
  }
}

async function openReportById(id, label) {
  const res = await apiFetch(`/api/reports/${encodeURIComponent(id)}`)
  if (!res.ok) return
  const data = await res.json()
  el('report-dialog-title').textContent = label || id
  el('report-dialog-body').textContent = data.content
  el('report-dialog-actions').replaceChildren()
  el('report-dialog').showModal()
}

async function openReportDialog(run) {
  const id = run.id
  const res = await apiFetch(`/api/reports/${encodeURIComponent(id)}`)
  const data = res.ok ? await res.json() : { content: run.detail || 'Report unavailable.' }
  el('report-dialog-title').textContent = `${run.label} · ${run.provider}:${run.model}`
  el('report-dialog-body').textContent = data.content
  const actions = el('report-dialog-actions')
  actions.replaceChildren()
  if (run.status === 'done') {
    actions.append(
      h('button', { type: 'button', class: 'btn-ghost btn-sm', onClick: async () => { await apiPost('/api/feedback', { id, verdict: 'accepted' }); el('report-dialog').close(); loadState() } }, t('accept')),
      h('button', { type: 'button', class: 'btn-danger btn-sm', onClick: async () => { await apiPost('/api/feedback', { id, verdict: 'rejected' }); el('report-dialog').close(); loadState() } }, t('reject')),
    )
    const other = (state.providers ?? []).find(p => p.id !== run.provider && p.status !== 'unavailable')
    if (other) {
      actions.append(h('button', {
        type: 'button', class: 'btn-primary btn-sm',
        onClick: async () => {
          await apiPost('/api/delegate', {
            provider: other.id, write: false, tier: 'medium', kind: 'review',
            label: `review-${run.label}`,
            task: `Review ${run.report} from "${run.label}" (${run.provider}:${run.model}). Check accuracy, code/domain quality, and tests.`,
          })
          el('report-dialog').close()
          loadState()
        },
      }, `${t('reviewWith')} ${other.name}`))
    }
  }
  el('report-dialog').showModal()
}

function renderAll() {
  if (!state) return
  el('host-badge').textContent = state.host
  el('cwd-label').textContent = state.cwd
  const c = state.concurrency ?? {}
  el('concurrency-badge').textContent = `${c.activeTotal ?? 0}/${c.maxTotal ?? 4}${c.queued ? ` (+${c.queued})` : ''}`
  el('lean-toggle').textContent = `Lean: ${state.lean ? 'ON' : 'OFF'}`
  el('lean-toggle').setAttribute('aria-pressed', String(Boolean(state.lean)))
  el('profile-toggle').textContent = state.profile || 'balanced'
  renderQuotas()
  renderTeam()
  renderFiles()
  renderCollab()
  renderChatSelectors()
  renderChatView()
  renderBoardAndReports()
}

async function loadState() {
  const res = await apiFetch('/api/state')
  if (!res.ok) return
  state = await res.json()
  renderAll()
}

function connectEvents() {
  if (window.sidecar) {
    el('sse-badge').textContent = t('connected')
    el('sse-badge').className = 'pill pill-ok'
    setInterval(loadState, 2000)
    return
  }
  sse = new EventSource('/api/events')
  sse.addEventListener('hello', () => {
    el('sse-badge').textContent = t('connected')
    el('sse-badge').className = 'pill pill-ok'
  })
  sse.addEventListener('stream', ev => {
    const d = JSON.parse(ev.data)
    if (d.text) liveStreamText[d.runId] = (liveStreamText[d.runId] || '') + d.text
    else if (d.doing) liveStreamText[d.runId] = d.doing
    renderChatView()
  })
  for (const name of ['run', 'chat', 'note', 'board', 'quota', 'settings', 'event']) {
    sse.addEventListener(name, () => { void loadState() })
  }
  sse.onerror = () => {
    el('sse-badge').textContent = t('reconnecting')
    el('sse-badge').className = 'pill pill-warn'
  }
}

function setupEvents() {
  for (const btn of document.querySelectorAll('.tab-btn')) {
    btn.addEventListener('click', () => {
      const target = btn.getAttribute('data-tab')
      for (const b of document.querySelectorAll('.tab-btn')) {
        const active = b === btn
        b.classList.toggle('active', active)
        b.setAttribute('aria-pressed', String(active))
      }
      for (const panel of document.querySelectorAll('.tab-panel')) {
        const show = panel.id === `view-${target}`
        panel.hidden = !show
        panel.classList.toggle('active', show)
      }
    })
  }

  el('theme-toggle').addEventListener('click', cycleTheme)
  el('lang-toggle').addEventListener('click', () => {
    lang = lang === 'es' ? 'en' : 'es'
    try { localStorage.setItem('orchestra-lang', lang) } catch {}
    applyTranslations()
    renderAll()
  })
  el('lean-toggle').addEventListener('click', () => apiPost('/api/settings', { lean: !state?.lean }).then(loadState))
  el('profile-toggle').addEventListener('click', () => apiPost('/api/settings', { profile: state?.profile === 'personal' ? 'balanced' : 'personal' }).then(loadState))
  el('refresh-btn').addEventListener('click', async () => {
    el('refresh-btn').disabled = true
    try { state = await apiPost('/api/refresh', {}); renderAll() }
    finally { el('refresh-btn').disabled = false }
  })

  el('board-form').addEventListener('submit', async e => {
    e.preventDefault()
    const text = el('board-text').value.trim()
    if (!text) return
    await apiPost('/api/board', { action: 'post', to: el('board-to').value, text })
    el('board-text').value = ''
    await loadState()
  })

  el('chat-provider').addEventListener('change', renderChatSelectors)
  el('chat-mode').addEventListener('change', () => {
    el('chat-files-wrap').hidden = el('chat-mode').value !== 'write'
  })
  el('new-chat-btn').addEventListener('click', () => {
    activeChatId = null
    renderChatView()
    el('chat-input').focus()
  })

  el('route-preview-btn').addEventListener('click', async () => {
    const provider = el('chat-provider').value
    const model = el('chat-model').value
    const effort = el('chat-effort').value
    const write = el('chat-mode').value === 'write'
    const res = await apiPost('/api/route', {
      ...(provider !== 'auto' ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      write,
      tier: 'medium',
      kind: 'research',
    })
    const hint = el('route-hint')
    hint.hidden = false
    hint.textContent = res.selected
      ? `Route (${res.action}): ${res.selected.model.provider}:${res.selected.model.id} · effort ${res.selected.effort ?? 'default'} · ${res.selected.reason}`
      : `No match: ${(res.excluded ?? []).slice(0, 3).join('; ')}`
  })

  el('chat-input').addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault()
      el('chat-form').requestSubmit()
    }
  })

  el('chat-form').addEventListener('submit', async e => {
    e.preventDefault()
    const message = el('chat-input').value.trim()
    if (!message) return
    const provider = el('chat-provider').value
    const model = el('chat-model').value
    const effort = el('chat-effort').value
    const write = el('chat-mode').value === 'write'
    const files = write ? el('chat-files').value.split(',').map(s => s.trim()).filter(Boolean) : []
    el('chat-send-btn').disabled = true
    try {
      const data = await apiPost('/api/chat', {
        ...(activeChatId ? { chatId: activeChatId } : {}),
        message,
        ...(provider !== 'auto' ? { provider } : {}),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        write,
        files,
      })
      activeChatId = data.chat.id
      el('chat-input').value = ''
      await loadState()
    } catch (err) {
      alert(err.message)
    } finally {
      el('chat-send-btn').disabled = false
    }
  })

  el('reports-filter').addEventListener('input', renderBoardAndReports)
  el('group-modal-btn').addEventListener('click', () => el('group-dialog').showModal())
  el('group-cancel').addEventListener('click', () => el('group-dialog').close())
  el('group-form').addEventListener('submit', async e => {
    e.preventDefault()
    await apiPost('/api/board', { action: 'group', group: el('group-name').value.trim(), text: el('group-goal').value.trim() })
    el('group-dialog').close()
    await loadState()
  })

  if (window.sidecar?.agent) {
    const btn = el('send-sidecar-btn')
    btn.hidden = false
    btn.addEventListener('click', async () => {
      const msg = el('chat-input').value.trim()
      if (!msg) return
      await window.sidecar.agent.sendMessage(msg)
      el('chat-input').value = ''
    })
  }

  addEventListener('storage', e => {
    if (e.key === 'orchestra-theme') {
      document.querySelector('meta[name="color-scheme"]').content = e.newValue || 'light dark'
      setThemeToggleLabel()
    }
  })
}

applyTranslations()
setThemeToggleLabel()
setupEvents()
void loadState().then(connectEvents)
