// The score: one line per agent on a shared time axis. Positions are CSS math over
// --now, --t0 and --span, so moving time forward is three style writes and no DOM work.

const MINUTE = 60_000
const RECENT = 180 * MINUTE
const MAX_ROWS = 24
// [visible minutes, minutes between ticks]
const SPANS = [[5, 1], [10, 2], [15, 3], [30, 5], [60, 10], [120, 20], [180, 30], [360, 60], [720, 120]]
const BASE = Date.now()

const seconds = ms => ((ms - BASE) / 1000).toFixed(2)
const lower = value => String(value ?? '').trim().toLowerCase()

export const isActive = agent => agent.status === 'running' || agent.status === 'queued'

/** Runs of this runtime plus the agents Claude Code reports, in one shape. `seen` keeps the times this page observed. */
export function collectAgents(state, seen, now = Date.now()) {
  const runs = state.runs ?? []
  const known = new Set(runs.map(run => run.id))
  const reported = Object.values(state.claude?.agents ?? {}).filter(agent => agent?.id && !known.has(agent.id)).map(agent => {
    const status = agent.isRunning ? 'running' : /^(failed|stopped)/.exec(agent.doing ?? '')?.[1] ?? 'done'
    const times = seen.get(agent.id) ?? {}
    if (agent.isRunning) times.start ??= now
    else if (times.start) times.end ??= now
    seen.set(agent.id, times)
    return {
      ...agent,
      status,
      detail: agent.detail ?? (status === 'failed' ? agent.doing.replace(/^failed:?\s*/, '') : undefined),
      startedAt: agent.startedAt ?? times.start,
      finishedAt: agent.finishedAt ?? times.end,
      isStartUnknown: !agent.startedAt,
      isExternal: true,
    }
  })
  return [...reported, ...runs]
}

/** Which agents fit the score and the stretch of time it shows. */
export function scoreView(agents, now = Date.now()) {
  const lastSeen = agent => agent.finishedAt ?? agent.startedAt
  const times = agents.map(lastSeen).filter(Number.isFinite)
  const latest = times.length ? Math.max(...times) : now
  const isLive = agents.some(agent => isActive(agent) || !lastSeen(agent)) || now - latest < RECENT
  const end = isLive ? now : latest
  const shown = agents
    .filter(agent => isActive(agent) || !lastSeen(agent) || end - lastSeen(agent) < RECENT)
    .sort((a, b) => Number(isActive(b)) - Number(isActive(a)) || (b.startedAt ?? 0) - (a.startedAt ?? 0))
    .slice(0, MAX_ROWS)
    .sort((a, b) => (a.startedAt ?? end) - (b.startedAt ?? end))
  const first = Math.min(end, ...shown.map(agent => agent.startedAt).filter(Number.isFinite))
  const [minutes, step] = SPANS.find(([m]) => m * MINUTE >= (end - first) * 1.04) ?? SPANS.at(-1)
  return { shown, hidden: agents.length - shown.length, isLive, end, span: minutes * MINUTE, step: step * MINUTE }
}

function ticksOf({ end, span, step }) {
  const offset = new Date(end).getTimezoneOffset() * MINUTE
  const ticks = []
  for (let at = Math.ceil((end - span - offset) / step) * step + offset; at < end - span * 0.05; at += step) ticks.push(at)
  return ticks
}

/** `ui` = { h, icon, t, clock, duration, name, doing, who, provider, detail }: rendering helpers owned by app.js. */
export function createScore(root, ui) {
  const { h, icon, t } = ui
  let view
  let tickKey = ''

  const axis = () => {
    const ticks = ticksOf(view)
    tickKey = String(ticks[0])
    return h('div', { class: 'score-axis', 'aria-hidden': 'true', 'data-key': 'axis' },
      ticks.map(at => h('span', { class: 'tick', 'data-key': `t${at}`, style: { '--s': seconds(at) } }, h('span', {}, ui.clock(at)))),
      view.isLive ? h('span', { class: 'now', 'data-key': 'now' }, h('span', {}, t('nowMark'))) : null,
    )
  }

  const bar = agent => {
    if (!agent.startedAt) return null
    const end = isActive(agent) ? 'var(--now)' : seconds(agent.finishedAt ?? agent.startedAt)
    return h('span', { class: `bar${agent.isStartUnknown ? ' open-start' : ''}`, style: { '--s': seconds(agent.startedAt), '--e': end } })
  }

  const row = (agent, selectedId) => {
    const isOpen = agent.id === selectedId
    const ended = agent.finishedAt && agent.startedAt ? ui.duration(agent.finishedAt - agent.startedAt) : ''
    return h('li', { class: 'agent', 'data-key': agent.id, 'data-status': agent.status, 'data-label': lower(agent.label) },
      h('button', {
        type: 'button', class: 'agent-row', 'data-act': 'toggleAgent', 'data-id': agent.id,
        'aria-expanded': String(isOpen), 'aria-controls': isOpen ? `detail-${agent.id}` : undefined,
      },
      h('span', { class: 'agent-who' },
        h('span', { class: 'agent-name' }, h('b', {}, ui.name(agent)), ' ', h('span', { class: 'quiet' }, ui.provider(agent))),
        h('span', { class: 'agent-doing' }, ui.doing(agent)),
      ),
      h('span', { class: 'agent-state' },
        icon(agent.status),
        h('span', {}, h('span', { class: 'state-word' }, t(agent.status)), ' ',
          isActive(agent) && !agent.isStartUnknown
            ? h('span', { class: 'elapsed', 'data-since': agent.startedAt }, ui.duration(Date.now() - agent.startedAt))
            : h('span', { class: 'elapsed' }, agent.isStartUnknown ? '' : ended)),
      )),
      h('span', { class: 'track', 'aria-hidden': 'true' }, bar(agent)),
      isOpen ? h('div', { class: 'agent-detail', id: `detail-${agent.id}`, 'data-key': 'detail', role: 'group', 'aria-label': t('detailOf', ui.name(agent)) }, ui.detail(agent)) : null,
    )
  }

  const messages = state => {
    const rows = new Set(view.shown.map(agent => lower(agent.label)))
    const inView = at => at > view.end - view.span && at <= view.end
    const notes = (state.notes ?? []).map(note => ({ ...note, title: `${t('noteTo', note.from, ui.who(note.to))} ${ui.clock(note.at)}. ${note.text}` }))
    const handed = (state.events ?? []).filter(event => event.kind === 'done' && rows.has(lower(event.to)))
      .map(event => ({ ...event, title: `${t('handedTo', event.from, event.to)} ${ui.clock(event.at)}` }))
    return h('div', { class: 'score-notes', 'aria-hidden': 'true', 'data-key': 'notes' },
      [...notes, ...handed].filter(note => rows.has(lower(note.from)) && inView(note.at)).slice(-40).map(note =>
        h('span', {
          class: 'note', title: note.title, 'data-key': `${note.at}-${lower(note.from)}-${lower(note.to)}`,
          'data-from': lower(note.from), 'data-to': lower(note.to), style: { '--s': seconds(note.at) },
        }, h('span', { class: 'note-head' }), h('span', { class: 'note-stem' }))))
  }

  return {
    render(state, nextView, selectedId) {
      view = nextView
      const groups = new Map()
      for (const agent of view.shown) {
        const name = agent.group || t('noGroup')
        groups.set(name, [...(groups.get(name) ?? []), agent])
      }
      return [
        axis(),
        ...[...groups].map(([name, agents], index) => h('section', { class: 'team', 'data-key': `g-${name}`, 'data-label': lower(name), 'aria-labelledby': `team-${index}` },
          h('h3', { id: `team-${index}` }, name, state.groups?.[name] ? h('span', { class: 'quiet team-goal' }, state.groups[name]) : null),
          h('ul', { class: 'staff' }, agents.map(agent => row(agent, selectedId))),
        )),
        messages(state),
      ]
    },

    /** Moves time. Returns true when the axis needs new ticks, which takes a render. */
    tick(now = Date.now()) {
      if (!view) return false
      if (view.isLive) view.end = now
      root.style.setProperty('--now', seconds(view.end))
      root.style.setProperty('--t0', seconds(view.end - view.span))
      root.style.setProperty('--span', String(view.span / 1000))
      return view.isLive && String(ticksOf(view)[0]) !== tickKey
    },

    /** Ties each note's stem to the line of whoever received it. */
    layout() {
      const top = root.getBoundingClientRect().top
      const middle = node => {
        const box = node.getBoundingClientRect()
        return box.top - top + box.height / 2
      }
      const lines = new Map()
      for (const team of root.querySelectorAll('.team')) lines.set(team.dataset.label, middle(team.querySelector('h3')))
      for (const agent of root.querySelectorAll('.agent')) lines.set(agent.dataset.label, middle(agent.querySelector('.track')))
      for (const note of root.querySelectorAll('.note')) {
        const from = lines.get(note.dataset.from) ?? 0
        const to = lines.get(note.dataset.to)
        const isLinked = to !== undefined && to !== from
        note.classList.toggle('linked', isLinked)
        note.classList.toggle('down', isLinked && to > from)
        note.style.setProperty('--y', `${from}px`)
        note.style.setProperty('--stem', `${isLinked ? Math.abs(to - from) : 16}px`)
      }
    },
  }
}
