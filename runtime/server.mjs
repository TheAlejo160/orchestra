import { createServer } from 'node:http'
import { readFile, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { oneLine } from './text.ts'
import { workspace } from './workspace.mjs'

const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), 'web')
const MAX_BODY = 64 * 1024

const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
}

function isLoopbackHost(hostHeader) {
  if (!hostHeader) return true
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(String(hostHeader).trim())
}

function isAllowedOrigin(origin, port) {
  if (!origin) return true
  try {
    const u = new URL(origin)
    return ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) && (!u.port || Number(u.port) === port)
  } catch {
    return false
  }
}

async function readJsonBody(req) {
  let raw = ''
  let bytes = 0
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > MAX_BODY) throw Object.assign(new Error('Request body too large'), { status: 413 })
    raw += chunk
  }
  if (!raw.trim()) return {}
  try { return JSON.parse(raw) }
  catch { throw Object.assign(new Error('Invalid JSON payload'), { status: 400 }) }
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(payload)
}

/**
 * Starts the loopback-only HTTP + SSE server for the Orchestra Web UI.
 * Never binds external interfaces and strictly checks loopback Host/Origin.
 */
export async function startWebServer(runtime, { port = 0, quiet = false } = {}) {
  const sseClients = new Set()
  const broadcast = (event, payload) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
    for (const res of sseClients) {
      try { res.write(frame) } catch { sseClients.delete(res) }
    }
  }
  const unsubscribe = runtime.on(ev => broadcast(ev.type, ev.payload))

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const boundPort = server.address()?.port
    if (!isLoopbackHost(req.headers.host)) {
      return sendJson(res, 403, { error: 'Forbidden host header' })
    }
    if (req.method === 'POST' && !isAllowedOrigin(req.headers.origin, boundPort)) {
      return sendJson(res, 403, { error: 'Forbidden origin' })
    }

    if (req.method === 'GET' && url.pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' })
      return res.end('/* standalone mode */')
    }

    if (req.method === 'GET' && Object.hasOwn(STATIC_FILES, url.pathname)) {
      try {
        const [file, contentType] = STATIC_FILES[url.pathname]
        const body = await readFile(join(WEB_DIR, file), 'utf8')
        res.writeHead(200, {
          'Content-Type': contentType,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:",
        })
        return res.end(body)
      } catch {
        return sendJson(res, 500, { error: 'UI assets missing' })
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, cwd: runtime.root, host: runtime.host, pid: process.pid })
    }

    if (req.method === 'GET' && url.pathname === '/api/state') {
      try { return sendJson(res, 200, await runtime.panel()) }
      catch (err) { return sendJson(res, 500, { error: oneLine(err.message, 300) }) }
    }

    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Content-Type-Options': 'nosniff',
      })
      res.write(`event: hello\ndata: ${JSON.stringify({ ok: true, ts: Date.now() })}\n\n`)
      sseClients.add(res)
      const keepAlive = setInterval(() => {
        try { res.write(': ping\n\n') } catch { clearInterval(keepAlive); sseClients.delete(res) }
      }, 15_000)
      req.on('close', () => { clearInterval(keepAlive); sseClients.delete(res) })
      return
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/reports/')) {
      const id = decodeURIComponent(url.pathname.slice('/api/reports/'.length))
      try {
        const ws = await workspace(runtime.root)
        const content = await ws.report(id)
        if (!content) return sendJson(res, 404, { error: 'Report not found' })
        return sendJson(res, 200, { id, content })
      } catch (err) {
        return sendJson(res, 400, { error: oneLine(err.message, 200) })
      }
    }

    if (req.method === 'POST') {
      try {
        const body = await readJsonBody(req)
        switch (url.pathname) {
          case '/api/route':
            return sendJson(res, 200, await runtime.route(body))
          case '/api/delegate': {
            const { run, done } = await runtime.start(body)
            void done.catch(() => {})
            return sendJson(res, 202, { run })
          }
          case '/api/chat': {
            const { chat, run, done } = await runtime.chat(body)
            void done.catch(() => {})
            return sendJson(res, 202, { chat, run })
          }
          case '/api/board':
            return sendJson(res, 200, await runtime.board(body))
          case '/api/stop':
            return sendJson(res, 200, await runtime.stop(body.id))
          case '/api/feedback':
            return sendJson(res, 200, await runtime.feedback(body.id, body.verdict))
          case '/api/probe':
            return sendJson(res, 200, await runtime.probe(body.provider, body.model))
          case '/api/refresh': {
            await runtime.doctor(true)
            await runtime.usage(true)
            return sendJson(res, 200, await runtime.panel())
          }
          case '/api/settings':
            return sendJson(res, 200, await runtime.setSettings(body))
          default:
            return sendJson(res, 404, { error: 'Endpoint not found' })
        }
      } catch (err) {
        return sendJson(res, err.status || 400, { error: oneLine(err.message, 300) })
      }
    }

    return sendJson(res, 404, { error: 'Not found' })
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })

  const actualPort = server.address().port
  const url = `http://127.0.0.1:${actualPort}`
  const ws = await workspace(runtime.root, true)
  const uiMeta = { url, port: actualPort, pid: process.pid, cwd: ws.root, host: runtime.host, startedAt: Date.now() }
  await ws.writeMeta('ui', uiMeta)
  if (!quiet) process.stderr.write(`Orchestra Web UI listening at ${url}\n`)

  const close = async () => {
    unsubscribe()
    for (const res of sseClients) {
      try { res.end() } catch {}
    }
    sseClients.clear()
    try {
      const current = await ws.readMeta('ui', null)
      if (current?.pid === process.pid) await unlink(join(ws.dir, 'ui.json')).catch(() => {})
    } catch {}
    await new Promise(resolve => server.close(() => resolve()))
  }

  return { url, port: actualPort, reused: false, close }
}

/**
 * Reuses a healthy per-workspace Orchestra Web UI server if already running,
 * otherwise starts a new one.
 */
export async function ensureWebServer(runtime, options = {}) {
  try {
    const ws = await workspace(runtime.root, false)
    const existing = await ws.readMeta('ui', null)
    if (existing?.url) {
      const res = await fetch(`${existing.url}/api/health`, { signal: AbortSignal.timeout(800) })
      if (res.ok) {
        const health = await res.json()
        if (health?.ok && health.cwd === ws.root) {
          return { url: existing.url, port: existing.port, reused: true, close: async () => {} }
        }
      }
    }
  } catch {}
  return startWebServer(runtime, options)
}
