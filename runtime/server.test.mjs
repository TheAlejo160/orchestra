import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { startWebServer } from './server.mjs'

const serverModuleUrl = pathToFileURL(join(process.cwd(), 'runtime/server.mjs')).href

async function makeTempDir(t, prefix = 'orchestra-srv-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function createFakeRuntime(t, overrides = {}) {
  const root = await makeTempDir(t)
  const listeners = new Set()
  const runtime = {
    root,
    host: 'test',
    on(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    panel: async () => ({ host: 'test', cwd: root, providers: [], runs: [], chats: [] }),
    route: async body => ({ selected: null, echo: body }),
    start: async body => ({ run: { id: 'run-1', ...body }, done: Promise.resolve() }),
    chat: async body => ({ chat: { id: 'chat-1' }, run: { id: 'run-2', ...body }, done: Promise.resolve() }),
    board: async body => ({ ok: true, body }),
    stop: async id => ({ ok: true, id }),
    feedback: async (id, verdict) => ({ ok: true, id, verdict }),
    probe: async (provider, model) => ({ ok: true, provider, model }),
    doctor: async () => ({}),
    usage: async () => ({}),
    setSettings: async body => ({ ok: true, ...body }),
    ...overrides,
  }
  return {
    root,
    runtime,
    emit(ev) {
      for (const fn of [...listeners]) fn(ev)
    },
  }
}

function rawHttpRequest(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      })
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

function rawTcpRequest(port, payload) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port })
    const chunks = []
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error('TCP request timed out'))
    }, 2000)
    socket.on('connect', () => {
      socket.write(payload)
    })
    socket.on('data', chunk => chunks.push(chunk))
    socket.on('end', () => {
      clearTimeout(timer)
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    socket.on('close', () => {
      clearTimeout(timer)
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    socket.on('error', err => {
      clearTimeout(timer)
      if (chunks.length) resolve(Buffer.concat(chunks).toString('utf8'))
      else reject(err)
    })
  })
}

async function assertHealthy(port) {
  const res = await rawHttpRequest(port, { path: '/api/health' })
  assert.equal(res.status, 200)
  assert.equal(res.json?.ok, true)
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for condition')
    await new Promise(r => setTimeout(r, 10))
  }
}

test('malformed URLs and percent-encoding return 400 and leave server healthy', async t => {
  const { runtime } = await createFakeRuntime(t)
  const srv = await startWebServer(runtime, { quiet: true })
  t.after(() => srv.close())

  const badPercent = await rawHttpRequest(srv.port, { path: '/api/reports/%zz' })
  assert.equal(badPercent.status, 400)
  assert.ok(badPercent.json?.error)
  await assertHealthy(srv.port)

  const doubleSlash = await rawHttpRequest(srv.port, { path: '//' })
  assert.equal(doubleSlash.status, 400)
  assert.ok(doubleSlash.json?.error)
  await assertHealthy(srv.port)

  const badRunId = await rawHttpRequest(srv.port, { path: '/api/reports/not-a-valid-id' })
  assert.equal(badRunId.status, 400)
  assert.ok(badRunId.json?.error)
  await assertHealthy(srv.port)
})

test('unexpected handler errors return 500 with a short message and keep server healthy', async t => {
  const { runtime } = await createFakeRuntime(t, {
    panel: async () => { throw new Error('boom '.repeat(100)) },
    route: async () => { throw new TypeError('unexpected route crash') },
  })
  const srv = await startWebServer(runtime, { quiet: true })
  t.after(() => srv.close())

  const stateRes = await rawHttpRequest(srv.port, { path: '/api/state' })
  assert.equal(stateRes.status, 500)
  assert.ok(stateRes.json?.error)
  assert.ok(stateRes.json.error.length <= 200)
  await assertHealthy(srv.port)

  const routeRes = await rawHttpRequest(srv.port, {
    method: 'POST',
    path: '/api/route',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
  assert.equal(routeRes.status, 500)
  assert.equal(routeRes.json?.error, 'unexpected route crash')
  await assertHealthy(srv.port)
})

test('what the runtime refuses is a 400 that says why', async t => {
  const { runtime } = await createFakeRuntime(t, { route: async () => { throw new Error('Unknown provider') } })
  const srv = await startWebServer(runtime, { quiet: true })
  t.after(() => srv.close())
  const refused = await rawHttpRequest(srv.port, { method: 'POST', path: '/api/route', headers: { 'Content-Type': 'application/json' }, body: '{}' })
  assert.deepEqual([refused.status, refused.json?.error], [400, 'Unknown provider'])
})

test('clientError returns HTTP 400 and keeps server healthy', async t => {
  const { runtime } = await createFakeRuntime(t)
  const srv = await startWebServer(runtime, { quiet: true })
  t.after(() => srv.close())

  const rawRes = await rawTcpRequest(srv.port, 'GET /bad path HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n')
  assert.match(rawRes, /^HTTP\/1\.1 400 Bad Request\r\n/)
  await assertHealthy(srv.port)
})

test('Host header is required and restricted to loopback', async t => {
  const { runtime } = await createFakeRuntime(t)
  const srv = await startWebServer(runtime, { quiet: true })
  t.after(() => srv.close())

  // Node itself answers 400 to HTTP/1.1 without Host; HTTP/1.0 may leave it out, and that reaches our check.
  assert.match(await rawTcpRequest(srv.port, 'GET /api/health HTTP/1.1\r\nConnection: close\r\n\r\n'), /^HTTP\/1\.1 400 /)
  assert.match(await rawTcpRequest(srv.port, 'GET /api/health HTTP/1.0\r\n\r\n'), /^HTTP\/1\.1 403 /)
  await assertHealthy(srv.port)

  const badHost = await rawHttpRequest(srv.port, {
    path: '/api/health',
    headers: { Host: 'evil.example:3000' },
  })
  assert.equal(badHost.status, 403)
  await assertHealthy(srv.port)
})

test('POST requires application/json (415) and a JSON object body (400)', async t => {
  const { runtime } = await createFakeRuntime(t)
  const srv = await startWebServer(runtime, { quiet: true })
  t.after(() => srv.close())

  const noType = await rawHttpRequest(srv.port, { method: 'POST', path: '/api/route', body: '{}' })
  assert.equal(noType.status, 415)
  await assertHealthy(srv.port)

  const wrongType = await rawHttpRequest(srv.port, {
    method: 'POST',
    path: '/api/route',
    headers: { 'Content-Type': 'text/plain' },
    body: '{}',
  })
  assert.equal(wrongType.status, 415)
  await assertHealthy(srv.port)

  for (const badBody of ['[]', 'null', '"text"', '123', '{invalid']) {
    const res = await rawHttpRequest(srv.port, {
      method: 'POST',
      path: '/api/route',
      headers: { 'Content-Type': 'application/json' },
      body: badBody,
    })
    assert.equal(res.status, 400, `expected 400 for body: ${badBody}`)
    await assertHealthy(srv.port)
  }

  const ok = await rawHttpRequest(srv.port, {
    method: 'POST',
    path: '/api/route',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: '{"tier":"low"}',
  })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json?.echo, { tier: 'low' })
  await assertHealthy(srv.port)
})

test('serves /score.js as application/javascript', async t => {
  const { runtime } = await createFakeRuntime(t)
  const webDir = await makeTempDir(t, 'orchestra-web-')
  const scriptBody = 'export const renderScore = () => "ok"\n'
  await writeFile(join(webDir, 'score.js'), scriptBody, 'utf8')

  const srv = await startWebServer(runtime, { quiet: true, webDir })
  t.after(() => srv.close())

  const res = await rawHttpRequest(srv.port, { path: '/score.js' })
  assert.equal(res.status, 200)
  assert.match(String(res.headers['content-type']), /^application\/javascript\b/i)
  assert.equal(res.text, scriptBody)
  await assertHealthy(srv.port)
})

test('closing a server only removes ui.json when both pid and url match', async t => {
  const { root, runtime } = await createFakeRuntime(t)
  const s1 = await startWebServer(runtime, { quiet: true })
  const s2 = await startWebServer(runtime, { quiet: true })
  const uiPath = join(root, '.orchestra', 'ui.json')

  const beforeClose = JSON.parse(await readFile(uiPath, 'utf8'))
  assert.equal(beforeClose.url, s2.url)

  await s1.close()
  const afterS1 = JSON.parse(await readFile(uiPath, 'utf8'))
  assert.equal(afterS1.url, s2.url)
  await assertHealthy(s2.port)

  await s2.close()
  await assert.rejects(readFile(uiPath, 'utf8'), { code: 'ENOENT' })
})

test('two processes starting UI for one folder keep ui.json pointing at the live server', async t => {
  const root = await makeTempDir(t, 'orchestra-multi-ui-')
  const uiPath = join(root, '.orchestra', 'ui.json')
  const execArgs = process.execArgv.filter(arg => !arg.startsWith('--test'))
  const childCode = `
    const { startWebServer } = await import(process.argv[2])
    const rt = { root: process.argv[1], host: 'test', on: () => () => {}, panel: async () => ({}) }
    const srv = await startWebServer(rt, { quiet: true })
    process.stdout.write(JSON.stringify({ url: srv.url, port: srv.port, pid: process.pid }) + '\\n')
    process.stdin.resume()
    process.stdin.on('end', async () => {
      await srv.close()
      process.exit(0)
    })
  `

  const spawnUi = () => new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [...execArgs, '--input-type=module', '-e', childCode, root, serverModuleUrl], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    t.after(() => { try { proc.kill() } catch {} })
    let out = ''
    let err = ''
    proc.stderr.on('data', chunk => { err += chunk })
    proc.stdout.on('data', chunk => {
      out += chunk
      const nl = out.indexOf('\n')
      if (nl >= 0) {
        try {
          const info = JSON.parse(out.slice(0, nl))
          resolve({ proc, info })
        } catch (e) {
          reject(e)
        }
      }
    })
    proc.on('error', reject)
    proc.on('exit', code => {
      if (!out.includes('\n')) reject(new Error(`Child exited early (${code}): ${err}`))
    })
  })

  const closeChild = ({ proc }) => new Promise((resolve, reject) => {
    proc.once('exit', code => code === 0 ? resolve() : reject(new Error(`Child exited with ${code}`)))
    proc.stdin.end()
  })

  const p1 = await spawnUi()
  const p2 = await spawnUi()

  const metaBefore = JSON.parse(await readFile(uiPath, 'utf8'))
  assert.equal(metaBefore.pid, p2.info.pid)
  assert.equal(metaBefore.url, p2.info.url)

  await closeChild(p1)
  const metaAfterP1 = JSON.parse(await readFile(uiPath, 'utf8'))
  assert.equal(metaAfterP1.pid, p2.info.pid)
  assert.equal(metaAfterP1.url, p2.info.url)
  await assertHealthy(p2.info.port)

  await closeChild(p2)
  await assert.rejects(readFile(uiPath, 'utf8'), { code: 'ENOENT' })
})

test('SSE client that stops reading is dropped past ~1 MB while healthy clients continue', async t => {
  const { runtime, emit } = await createFakeRuntime(t)
  const srv = await startWebServer(runtime, { quiet: true })
  t.after(() => srv.close())

  const openSse = () => new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: srv.port, path: '/api/events' }, res => resolve({ req, res }))
    req.on('error', reject)
  })

  const slow = await openSse()
  const fast = await openSse()
  t.after(() => {
    slow.req.destroy()
    fast.req.destroy()
  })

  slow.res.pause()
  slow.req.on('error', () => {})
  slow.res.on('error', () => {})
  let slowClosed = false
  let slowBytes = 0
  const markClosed = () => { slowClosed = true }
  slow.res.on('end', markClosed)
  slow.res.on('close', markClosed)

  let fastData = ''
  fast.res.on('data', chunk => { fastData += chunk.toString('utf8') })
  await waitFor(() => fastData.includes('event: hello'))

  const chunkPayload = { data: 'x'.repeat(64 * 1024) }
  const totalFrames = 64
  for (let i = 0; i < totalFrames; i++) {
    emit({ type: 'stream', payload: chunkPayload })
    await new Promise(r => setTimeout(r, 2))
  }

  // Attach 'data' and resume only now so Node drains buffered data and observes the server-side close.
  slow.res.on('data', chunk => { slowBytes += chunk.length })
  slow.res.resume()
  await waitFor(() => slowClosed)
  assert.ok(slowBytes < totalFrames * 64 * 1024, `expected slow client to be dropped early, got ${slowBytes} bytes`)

  fastData = ''
  emit({ type: 'note', payload: { marker: 'still-alive' } })
  await waitFor(() => fastData.includes('still-alive'))
  assert.match(fastData, /still-alive/)
  await assertHealthy(srv.port)
})
