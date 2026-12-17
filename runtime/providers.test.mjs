import assert from 'node:assert/strict'
import { test } from 'node:test'
import { argvFor, parseAgyModels, readStreamLine } from './providers.ts'
import { REFUSAL_RE } from './text.ts'

test('Qwen parses Claude-style stream-json while Gemini keeps its schema', () => {
  assert.deepEqual(readStreamLine('qwen', '{"type":"system","subtype":"init","session_id":"qwen-session","model":"qwen-model"}'), {
    sessionId: 'qwen-session', model: 'qwen-model',
  })
  assert.deepEqual(readStreamLine('qwen', '{"type":"assistant","session_id":"qwen-session","message":{"content":[{"type":"text","text":"Hello"}]}}'), {
    sessionId: 'qwen-session', text: 'Hello',
  })
  assert.deepEqual(readStreamLine('qwen', '{"type":"result","subtype":"success","is_error":false,"result":"Done","session_id":"qwen-session","usage":{"input_tokens":12}}'), {
    sessionId: 'qwen-session', finalText: 'Done', tokens: 12,
  })
  assert.deepEqual(readStreamLine('qwen', '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Failed","session_id":"qwen-session"}'), {
    sessionId: 'qwen-session', error: 'Failed',
  })
  assert.deepEqual(readStreamLine('gemini', '{"type":"init","session_id":"gemini-session","model":"gemini-model"}'), {
    sessionId: 'gemini-session', model: 'gemini-model',
  })
})

test('Gemini and Qwen use their distinct write approval modes', () => {
  for (const [provider, mode] of [['gemini', 'auto_edit'], ['qwen', 'auto-edit']]) {
    const write = argvFor({ provider, write: true }, 'Write something')
    assert.equal(write[write.indexOf('--approval-mode') + 1], mode)
    const readOnly = argvFor({ provider, write: false }, 'Inspect something')
    assert.equal(readOnly[readOnly.indexOf('--approval-mode') + 1], 'plan')
  }
})

test('Agy effort-suffixed model ids and configurable models advertise the right efforts', () => {
  const suffixes = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
  const rows = [
    ...suffixes.map(suffix => `gemini-4-hydrogen-${suffix}\tGemini ${suffix}`),
    'claude-sonnet-5-5\tClaude Sonnet 5.5',
    'gpt-oss-120b\tGPT OSS 120B',
  ]
  const models = parseAgyModels(rows.join('\n'))
  assert.deepEqual(models.map(({ id, window, efforts }) => ({ id, window, efforts })), [
    ...suffixes.map(suffix => ({ id: `gemini-4-hydrogen-${suffix}`, window: 0, efforts: [] })),
    { id: 'claude-sonnet-5-5', window: 0, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'gpt-oss-120b', window: 0, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  ])
})

test('Codex resume preserves sandbox, reasoning effort and fast service tier', () => {
  for (const [write, sandbox] of [[false, 'read-only'], [true, 'workspace-write']]) {
    const args = argvFor({ provider: 'codex', sessionId: 'session-1', write, effort: 'high', fast: true }, 'Continue')
    assert.ok(args.some((arg, index) => arg === '-c' && args[index + 1] === `sandbox_mode="${sandbox}"`))
    assert.ok(args.some((arg, index) => arg === '-c' && args[index + 1] === 'model_reasoning_effort="high"'))
    assert.ok(args.some((arg, index) => arg === '-c' && args[index + 1] === 'service_tier="priority"'))
  }
})
test('an agy turn ended by a denied tool is an error, not an empty success', () => {
  const line = result => JSON.stringify({ event: 'result', result: { status: 'SUCCESS', ...result } })
  const denied_actions = [{ action: 'command', display_name: 'Bash' }]
  const { error } = readStreamLine('agy', line({ response: '', denied_actions }))
  assert.match(error, /Bash needs a person's approval/)
  assert.doesNotMatch(error, REFUSAL_RE)
  assert.equal(readStreamLine('agy', line({ response: 'Done', denied_actions })).error, undefined)
})
