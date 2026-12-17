import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chooseRoute } from './router.ts'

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
