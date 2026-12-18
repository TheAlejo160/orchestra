import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chooseRoute, roomLevel, roomOf } from './router.ts'

const model = (provider, id) => ({ provider, id, name: id, window: 100_000, efforts: ['low', 'medium', 'high'] })

test('personal preferences choose the newest advertised model line', () => {
  const models = [model('codex', 'gpt-6.2-astra'), model('codex', 'gpt-6.3-astra')]
  const route = chooseRoute(models, { provider: 'codex', tier: 'critical' }, { profile: { name: 'personal' } })
  assert.equal(route.selected.model.id, 'gpt-6.3-astra')
})

test('an explicitly requested older model remains selectable', () => {
  const models = [model('codex', 'gpt-6.2-astra'), model('codex', 'gpt-6.3-astra')]
  const route = chooseRoute(models, { provider: 'codex', model: 'gpt-6.2-astra', tier: 'critical' }, {
    profile: { name: 'personal' },
  })
  assert.equal(route.selected.model.id, 'gpt-6.2-astra')
})

test('user preferences still honor an exact older model id', () => {
  const models = [model('codex', 'gpt-6.2-astra'), model('codex', 'gpt-6.3-astra')]
  const route = chooseRoute(models, { provider: 'codex', tier: 'critical' }, {
    profile: { name: 'personal', prefer: { critical: ['gpt-6.2-astra'] } },
  })
  assert.equal(route.selected.model.id, 'gpt-6.2-astra')
})

test('personal preferences recognize Claude and Gemini model lines', () => {
  const claude = chooseRoute([
    model('claude', 'claude-opus-5-5'),
    model('claude', 'claude-opus-5-6-high'),
  ], { provider: 'claude', tier: 'complex' }, { profile: { name: 'personal' } })
  assert.equal(claude.selected.model.id, 'claude-opus-5-6-high')

  const gemini = chooseRoute([
    model('agy', 'gemini-4-neon-high'),
    model('agy', 'gemini-5-neon-high'),
  ], { provider: 'agy', tier: 'complex' }, {
    profile: { name: 'personal', billing: { agy: 'subscription' } },
  })
  assert.equal(gemini.selected.model.id, 'gemini-5-neon-high')
})

test('a blocked newer model does not hide its open sibling, and ties go to the newer version', () => {
  const models = [{ ...model('codex', 'gpt-6.3-sol'), blocked: 'not in your plan' }, model('codex', 'gpt-6.2-sol')]
  const route = chooseRoute(models, { provider: 'codex', tier: 'complex' }, { profile: { name: 'personal' } })
  assert.match(route.selected.reason, /profile preference/)
  const tie = chooseRoute([model('agy', 'gemini-4-neon-high'), model('agy', 'gemini-5-neon-high')], { provider: 'agy', tier: 'complex' })
  assert.equal(tie.selected.model.id, 'gemini-5-neon-high')
})

const now = Date.UTC(2026, 0, 1)
const hour = 3_600_000
const reset = (offset) => new Date(now + offset).toISOString()
const quota = (percentUsed, at = now) => ({ at, source: 'fixture', windows: [{ kind: 'five_hour', percentUsed }] })

test('room uses the tightest finite window and accounts for resets', () => {
  assert.equal(roomOf([{ kind: 'five_hour', percentUsed: 40 }, { kind: 'month', percentUsed: 80 }], now), 20)
  assert.equal(roomOf([{ kind: 'five_hour', percentUsed: 100, resetsAt: reset(0) }], now), 100)
  for (const kind of ['five_hour', 'seven_day_sonnet', 'month']) {
    assert.equal(roomOf([{ kind, percentUsed: 70, resetsAt: reset(hour) }], now), 40)
  }
  assert.equal(roomOf([{ kind: 'unknown', percentUsed: 70, resetsAt: reset(hour) }], now), 30)
  assert.equal(roomOf([{ kind: 'month', percentUsed: 70, resetsAt: 'invalid' }], now), 30)
  assert.equal(roomOf([], now), undefined)
  assert.equal(roomOf([{ kind: 'month', percentUsed: NaN }], now), undefined)
  assert.deepEqual([24, 25, 59, 60].map(roomLevel), ['tight', 'some', 'some', 'plenty'])
})

test('an hour-old reading can put idle Codex ahead of a free model', () => {
  const models = [model('codex', 'gpt-6.1-terra'), model('opencode', 'opencode/deepseek-flash-free')]
  const request = { tier: 'medium', kind: 'implementation' }
  const idle = chooseRoute(models, request, { now, usage: { codex: quota(11, now - hour) } })
  assert.equal(idle.selected.model.id, 'gpt-6.1-terra')
  assert.equal(idle.selected.room, 89)
  assert.match(idle.selected.reason, /11% used · plenty of room/)

  const busy = chooseRoute(models, request, { now, usage: { codex: quota(60) } })
  assert.equal(busy.selected.model.provider, 'opencode')
  assert.match(busy.alternatives[0].reason, /60% used · some room/)
  const stale = chooseRoute(models, request, { now, usage: { codex: quota(11, now - 6 * hour - 1) } })
  assert.equal(stale.alternatives[0].room, undefined)
})

test('a tight host can delegate small tasks without a host score bonus', () => {
  const models = [model('claude', 'haiku'), model('codex', 'gpt-6-luna')]
  const request = { host: 'claude', tier: 'small' }
  const options = { now, usage: { claude: quota(85) } }
  const tight = chooseRoute(models, request, options)
  assert.equal(tight.action, 'delegate')
  assert.equal(tight.selected.model.provider, 'codex')
  assert.match(tight.alternatives[0].reason, /85% used · tight quota/)
  assert.equal(tight.alternatives[0].score, chooseRoute(models, { tier: 'small' }, options).alternatives[0].score)

  const open = chooseRoute(models, request, { now, usage: { claude: quota(35) } })
  assert.equal(open.action, 'stay')
  assert.equal(open.selected.model.provider, 'claude')
})

test('each running agent costs five points and spreads implementation work', () => {
  const models = [model('codex', 'gpt-6.1-terra'), model('claude', 'claude-sonnet-5')]
  const request = { tier: 'medium', kind: 'implementation' }
  const route = (count) => chooseRoute(models, request, { running: { codex: count } })
  const idle = route(0)
  assert.equal(idle.selected.model.provider, 'codex')
  assert.equal(route(1).selected.score, idle.selected.score - 5)
  assert.equal(route(2).selected.model.provider, 'claude')
})

test('AGY group quota matches model IDs and display names', () => {
  const models = [
    { ...model('agy', 'claude-opus-5'), name: undefined },
    { ...model('agy', 'gemini-pro-orchestrator'), name: 'Orchestrator (Carbon)' },
  ]
  const usage = { agy: {
    ...quota(100),
    windows: [{ kind: 'month', percentUsed: 100, resetsAt: reset(-1) }],
    groups: [
      { models: ['Claude Opus'], windows: quota(71).windows },
      { models: ['Orchestrator (Neon)', 'Orchestrator (Carbon'], windows: quota(12).windows },
    ],
  } }
  const route = chooseRoute(models, { tier: 'complex' }, { now, usage })
  assert.equal(route.selected.model.id, 'gemini-pro-orchestrator')
  assert.equal(route.selected.quotaUsed, 12)
  assert.equal(route.alternatives[0].quotaUsed, 71)
  assert.equal(chooseRoute(models, { tier: 'complex' }, { now, usage: { agy: { ...usage.agy, groups: [] } } }).selected.quotaUsed, 0)
})

test('Gemini effort variants count as medium models, so a medium survey goes to an idle Gemini plan', () => {
  const models = [model('agy', 'gemini-4-hydrogen-medium'), model('agy', 'gemini-4-hydrogen-low'), model('codex', 'gpt-6.1-terra')]
  const windows = [{ kind: 'five_hour', percentUsed: 10 }]
  const usage = { agy: { windows, at: 0 }, codex: { windows, at: 0 } }
  const route = kind => chooseRoute(models, { tier: 'medium', kind }, { usage, now: 0 }).selected.model.id
  assert.equal(route('research'), 'gemini-4-hydrogen-medium')
  assert.equal(route('implementation'), 'gpt-6.1-terra')
})

test('a tight host keeps a small task when no other provider can take it', () => {
  const usage = { claude: { windows: [{ kind: 'five_hour', percentUsed: 85 }], at: 0 } }
  const route = chooseRoute([model('claude', 'haiku')], { host: 'claude', tier: 'small' }, { usage, now: 0 })
  assert.equal(route.action, 'stay')
})

test('a plan with half its quota beats a free model, and the newest version of a line beats an older one', () => {
  const half = [{ kind: 'five_hour', percentUsed: 50 }]
  const models = [model('codex', 'gpt-6.1-terra'), { ...model('opencode', 'opencode/deepseek-v4.1-flash-free'), efforts: [] },
    model('agy', 'gemini-3-carbon-high'), model('agy', 'gemini-4-carbon-high')]
  const usage = { codex: { windows: half, at: 0 }, agy: { windows: half, at: 0 } }
  assert.equal(chooseRoute(models, { tier: 'medium', kind: 'implementation' }, { usage, now: 0 }).selected.model.id, 'gpt-6.1-terra')
  const low = { ...usage, codex: { windows: [{ kind: 'five_hour', percentUsed: 80 }], at: 0 } }
  assert.equal(chooseRoute(models, { tier: 'medium', kind: 'implementation' }, { usage: low, now: 0 }).selected.model.provider, 'opencode')
  const critical = chooseRoute(models, { provider: 'agy', tier: 'critical' }, { usage, now: 0 })
  assert.equal(critical.selected.model.id, 'gemini-4-carbon-high')
  assert.ok(critical.alternatives[0].score < critical.selected.score)
})

test('agy Orchestrator (Carbon) counts as a Carbon model', () => {
  const models = [{ ...model('agy', 'gemini-pro-orchestrator'), name: 'Orchestrator (Carbon)' }, { ...model('agy', 'gemini-pro-orchestrator-neon'), name: 'Orchestrator (Neon)' }]
  const route = chooseRoute(models, { provider: 'agy', tier: 'critical' }, { now: 0 })
  assert.equal(route.selected.model.id, 'gemini-pro-orchestrator')
  assert.match(route.excluded.join(), /gemini-pro-orchestrator-neon: outside the critical tier/)
})
