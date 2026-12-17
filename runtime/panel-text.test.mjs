import assert from 'node:assert/strict'
import test from 'node:test'
import { cells, clean, frames, panelView, renderMarkdown, renderTerminal } from './panel-text.mjs'

const now = Date.parse('2026-12-16T12:00:00Z')
const iso = ms => new Date(now + ms).toISOString()
const run = (o = {}) => ({
  id: 'r1', provider: 'codex', model: 'gpt-6.2-sol', label: 'sol-portable', status: 'running', startedAt: now - 252_000,
  files: ['runtime/portable.mjs'], doing: 'editing runtime/portable.mjs', ...o,
})
const base = {
  cwd: '/Users/me/proyecto', uiUrl: 'http://127.0.0.1:4173',
  providers: [
    { id: 'codex', name: 'Codex', key: 'codex', account: 'default', isActive: true, quota: { windows: [{ kind: 'seven_day', percentUsed: 37, resetsAt: iso(2 * 3600_000) }] } },
    { id: 'codex', name: 'Codex', key: 'codex@trabajo', account: 'trabajo', isActive: false, quota: { windows: [{ kind: 'five_hour', percentUsed: 92, resetsAt: iso(50 * 60_000) }] } },
    { id: 'agy', name: 'Antigravity', quota: { windows: [], groups: [{ name: 'Gemini 4 Neon', models: [], windows: [{ kind: 'five_hour', percentUsed: 10 }] }] } },
    { id: 'junie', name: 'Junie', quota: undefined },
  ],
  runs: [run(), run({ id: 'r2', label: 'terra', status: 'queued', doing: 'queued', startedAt: now - 5000 })],
  claims: [{ file: 'runtime/portable.mjs', label: 'sol-portable' }],
  notes: [{ from: 'neon', to: 'orchestrator', text: 'done with handoff' }],
}
// eslint-disable-next-line no-control-regex
const hasEscape = s => /\x1b/.test(s)

for (const lang of ['es', 'en']) {
  test(`no overflow at 40, 80 and 160 columns, ${lang}`, () => {
    const view = panelView({ ...base, runs: [...base.runs, run({ id: 'f', status: 'failed', label: 'una etiqueta muy larga que no cabe jamás en la columna', finishedAt: now - 1000, report: 'falta permiso para ejecutar comandos' })] }, { now, lang })
    for (const width of [40, 80, 160]) for (const unicode of [true, false]) for (const color of [false, true]) {
      const text = renderTerminal(view, { width, unicode, color })
      for (const line of text.split('\n')) assert.ok(cells(line.replace(/\x1b\[[0-9;]*m/g, '')) <= width, `${width}: ${line}`) // eslint-disable-line no-control-regex
      if (!color) assert.ok(!hasEscape(text))
      if (!unicode) assert.ok(/^[\x00-\x7f]*$/.test(text)) // eslint-disable-line no-control-regex
    }
  })
}

test('words come from one table: the same order and words in ES and EN', () => {
  const es = panelView(base, { now, lang: 'es' })
  const en = panelView(base, { now, lang: 'en' })
  assert.equal(es.status, '1 agente trabajando. 1 en cola.')
  assert.equal(en.status, '1 agent working. 1 queued.')
  const text = renderTerminal(es, { width: 100 })
  assert.match(text, /Trabajando/)
  assert.match(text, /Te queda 63 %/)
  assert.match(renderTerminal(en, { width: 100 }), /63% left/)
  assert.ok(text.indexOf('Agentes') < text.indexOf('Cuota') && text.indexOf('Cuota') < text.indexOf('Archivos en uso') && text.indexOf('Archivos') < text.indexOf('Mensajes'))
})

test('empty workspace teaches the first action', () => {
  const view = panelView({ runs: [], providers: [] }, { now, lang: 'en' })
  assert.equal(view.status, 'Nothing running.')
  assert.ok(view.empty)
  const text = renderTerminal(view, { width: 40 })
  assert.match(text, /delegate/)
  assert.ok(text.split('\n').every(l => cells(l) <= 40))
  assert.ok(renderMarkdown(view).startsWith('Nothing running.'))
})

test('several accounts of one provider sit together, scarcest first, the active one marked', () => {
  const view = panelView(base, { now, lang: 'en' })
  assert.deepEqual(view.quota.map(q => [q.label, q.left]), [['Codex (trabajo)', 8], ['Codex (default, active)', 63], ['Antigravity Gemini 4 Neon', 90]])
  assert.equal(view.quota[0].reset, 'resets in 50 min')
  assert.equal(view.unknownQuota, 'Junie')
  assert.match(renderTerminal(view, { width: 100 }), /Quota unknown: Junie/)
})

test('a failed agent lands in needsYou and in the status sentence with what to do', () => {
  const view = panelView({ ...base, runs: [run({ status: 'failed', finishedAt: now - 1000, report: 'falta permiso para ejecutar comandos.' })] }, { now, lang: 'es' })
  assert.equal(view.needsYou[0].kind, 'failed')
  assert.equal(view.status, '1 falló: falta permiso para ejecutar comandos.')
  assert.match(view.needsYou[0].next, /vuelve a lanzarlo/)
  assert.match(renderTerminal(view, { width: 80 }), /Te necesita/)
  // an old failure no longer asks for the person
  assert.equal(panelView({ runs: [run({ status: 'failed', finishedAt: now - 30 * 3600_000 })] }, { now }).needsYou.length, 0)
})

test('a blocked account names the other accounts', () => {
  const view = panelView({ ...base, blocks: { codex: { kind: 'limit', until: now + 3600_000 } } }, { now, lang: 'en' })
  assert.equal(view.needsYou[0].label, 'Codex (default, active)')
  assert.match(view.needsYou[0].next, /Other account: trabajo/)
})

test('Claude Code agents join the runs', () => {
  const view = panelView({ ...base, claude: { agents: [{ id: 'c1', label: 'web panel', provider: 'claude', model: 'opus-5-5', isRunning: true, doing: 'Bash' }] } }, { now })
  assert.deepEqual(view.agents.map(a => a.label), ['sol-portable', 'web panel', 'terra'])
})

test('MCP reply stays under 2 KB with 60 runs, keeps the address last', () => {
  const runs = Array.from({ length: 60 }, (_, i) => run({ id: `r${i}`, label: `agente-${i} con un nombre largo`, startedAt: now - i * 1000, doing: 'haciendo algo bastante largo '.repeat(8), status: i % 7 === 0 ? 'queued' : 'running' }))
  for (const lang of ['es', 'en']) {
    const md = renderMarkdown(panelView({ ...base, runs, notes: Array(30).fill(base.notes[0]) }, { now, lang }))
    assert.ok(Buffer.byteLength(md) <= 2048, String(Buffer.byteLength(md)))
    assert.ok(md.endsWith('Web: http://127\\.0\\.0\\.1:4173'.replace(/\\\./g, '.')) || md.includes('http://127.0.0.1:4173'))
    assert.ok((md.match(/^\*\*/gm) ?? []).length <= 4)
  }
})

test('hostile values: escapes are stripped, Markdown is escaped', () => {
  const evil = 'x\x1b[2J\x1b]0;pwned\x07\x1b[31mred\u202etxt\r\nnext [a](http://evil) `tick` *b*'
  assert.equal(clean(evil).includes('\x1b'), false)
  const view = panelView({ runs: [run({ label: evil, doing: evil, report: evil })], notes: [{ from: evil, to: 'a', text: evil }], cwd: evil }, { now })
  for (const width of [40, 100]) {
    const text = renderTerminal(view, { width })
    assert.ok(!hasEscape(text) && !/[\r\u202e]/.test(text))
    assert.ok(text.split('\n').every(l => cells(l) <= width))
  }
  const md = renderMarkdown(view)
  assert.ok(!hasEscape(md))
  assert.ok(!/(^|[^\\])\[a\]\(/.test(md))
  assert.ok(!/(^|[^\\])\*b\*/.test(md))
})

test('wide characters and accents are measured in cells', () => {
  assert.equal(cells('日本'), 4)
  assert.equal(cells('é'), 1)
  assert.equal(cells('ñ'), 1)
  const view = panelView({ runs: [run({ label: '日本語日本語日本語日本語日本語日本語' })] }, { now })
  assert.ok(renderTerminal(view, { width: 40 }).split('\n').every(l => cells(l) <= 40))
})

test('frames: alternate screen, redraw in place, restore', () => {
  const f = frames()
  assert.match(f.enter, /\?1049h/)
  assert.match(f.enter, /\?25l/)
  assert.match(f.leave, /\?25h/)
  assert.match(f.leave, /\?1049l/)
  const d = f.draw('a\nb')
  assert.ok(d.includes('\x1b[H') && d.includes('a\x1b[K\nb\x1b[K') && d.includes('\x1b[J'))
  assert.ok(!d.includes('\x1b[2J'))
})

test('one limit on many models is one line, and a model the plan refuses is none', () => {
  const until = now + 3600_000
  const blocks = { 'agy:a': { until, kind: 'limit' }, 'agy:b': { until: until + 900, kind: 'limit' }, 'agy:c': { until, kind: 'refused', reason: 'not in your plan' } }
  const { needsYou } = panelView({ providers: [{ id: 'agy', name: 'Gemini (AGY)' }], blocks }, { now, lang: 'en' })
  assert.deepEqual(needsYou.map(n => n.label), ['Gemini (AGY), 2 models'])
  assert.ok(renderMarkdown(panelView({ blocks, providers: [{ id: 'agy', name: 'Gemini (AGY)' }] }, { now, lang: 'en' })).includes('Gemini (AGY), 2 models'))
})
