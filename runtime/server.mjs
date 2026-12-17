import { createServer } from 'node:http'
import { readFile, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { oneLine } from './text.ts'
import { workspace } from './workspace.mjs'

const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), 'web')
const MAX_BODY = 64 * 1024
const MAX_SSE_BUFFER = 1024 * 1024

const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
  '/score.js': ['score.js', 'application/javascript; charset=utf-8'],
}

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const httpError = (status, message) => new HttpError(status, message)

function isLoopbackHost(hostHeader) {
  if (!hostHeader) return false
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

function parseRequestUrl(rawUrl) {
  try {
    return new URL(rawUrl || '/', 'http://127.0.0.1')
  } catch {
    throw httpError(400, 'Malformed request URL')
  }
}

async function readJsonBody(req) {
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > MAX_BODY) throw httpError(413, 'Request body too large')
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  if (!raw.trim()) return {}
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw httpError(400, 'Invalid JSON payload')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw httpError(400, 'JSON body must be an object')
  }
  return parsed
}

function sendJson(res, status, data) {
  if (res.headersSent || res.writableEnded || res.destroyed) return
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
export async function startWebServer(runtime, { port = 0, quiet = false, webDir = WEB_DIR } = {}) {
  const sseClients = new Map()
  const dropSse = res => {
    const cleanup = sseClients.get(res)
    if (cleanup) cleanup()
    sseClients.delete(res)
    try { res.destroy() } catch {}
  }
  const writeSse = (res, frame) => {
    if (res.destroyed || res.writableEnded || res.writableLength > MAX_SSE_BUFFER) {
      dropSse(res)
      return
    }
    try {
      res.write(frame)
      if (res.writableLength > MAX_SSE_BUFFER) dropSse(res)
    } catch {
      dropSse(res)
    }
  }
  const broadcast = (event, payload) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
    for (const res of [...sseClients.keys()]) {
      writeSse(res, frame)
    }
  }
  const unsubscribe = runtime.on(ev => broadcast(ev.type, ev.payload))

  const handleRequest = async (req, res) => {
    const boundPort = server.address()?.port
    if (!isLoopbackHost(req.headers.host)) {
      return sendJson(res, 403, { error: 'Forbidden host header' })
    }
    if (req.method === 'POST' && !isAllowedOrigin(req.headers.origin, boundPort)) {
      return sendJson(res, 403, { error: 'Forbidden origin' })
    }

    const url = parseRequestUrl(req.url)

    if (req.method === 'GET' && url.pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' })
      return res.end('/* standalone mode */')
    }

    if (req.method === 'GET' && Object.hasOwn(STATIC_FILES, url.pathname)) {
      const [file, contentType] = STATIC_FILES[url.pathname]
      const body = await readFile(join(webDir, file), 'utf8').catch(() => {
        throw httpError(500, 'UI assets missing')
      })
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:",
      })
      return res.end(body)
    }

    if (req.method === 'GET' && url.pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, cwd: runtime.root, host: runtime.host, pid: process.pid })
    }

    if (req.method === 'GET' && url.pathname === '/api/state') {
      return sendJson(res, 200, await runtime.panel())
    }

    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Content-Type-Options': 'nosniff',
      })
      const keepAlive = setInterval(() => writeSse(res, ': ping\n\n'), 15_000)
      const cleanup = () => {
        clearInterval(keepAlive)
        sseClients.delete(res)
      }
      sseClients.set(res, cleanup)
      req.on('close', cleanup)
      res.on('close', cleanup)
      res.on('error', () => dropSse(res))
      writeSse(res, `event: hello\ndata: ${JSON.stringify({ ok: true, ts: Date.now() })}\n\n`)
      return
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/reports/')) {
      let id
      try {
        id = decodeURIComponent(url.pathname.slice('/api/reports/'.length))
      } catch {
        throw httpError(400, 'Malformed report ID')
      }
      const ws = await workspace(runtime.root)
      let content
      try { content = await ws.report(id) } // Throws at once on an ID that is not one.
      catch (err) { throw httpError(400, err.message) }
      if (!content) return sendJson(res, 404, { error: 'Report not found' })
      return sendJson(res, 200, { id, content })
    }

    if (req.method === 'POST') {
      const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
      if (contentType !== 'application/json') {
        throw httpError(415, 'Content-Type must be application/json')
      }
      const body = await readJsonBody(req)
      // A plain Error is the runtime refusing the request (an unknown model, a claimed file); the rest are faults.
      try { switch (url.pathname) {
        case '/api/route':
          return sendJson(res, 200, await runtime.route(body))
        case '/api/delegate': {
          const { run, done } = await runtime.start(body)
          void done?.catch(() => {})
          return sendJson(res, 202, { run })
        }
        case '/api/chat': {
          const { chat, run, done } = await runtime.chat(body)
          void done?.catch(() => {})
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
      } } catch (err) { throw err?.name === 'Error' && !err.code && !err.status ? httpError(400, err.message) : err }
    }

    return sendJson(res, 404, { error: 'Not found' })
  }

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch(err => {
      if (res.headersSent || res.writableEnded || res.destroyed) return
      const status = err instanceof URIError
        ? 400
        : Number.isInteger(err?.status) && err.status >= 400 && err.status < 600
          ? err.status
          : 500
      const fallback = status === 400 ? 'Bad request' : 'Internal server error'
      const message = oneLine(err?.message || fallback, 200) || fallback
      try {
        sendJson(res, status, { error: message })
      } catch {
        try { res.destroy() } catch {}
      }
    })
  })

  server.on('clientError', (err, socket) => {
    if (err?.code === 'ECONNRESET' || !socket.writable) return
    try {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    } catch {
      try { socket.destroy() } catch {}
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject)
      server.on('error', () => {})
      resolve()
    })
  })

  const actualPort = server.address().port
  const url = `http://127.0.0.1:${actualPort}`
  const ws = await workspace(runtime.root, true)
  const uiMeta = { url, port: actualPort, pid: process.pid, cwd: ws.root, host: runtime.host, startedAt: Date.now() }
  await ws.updateMeta('ui', null, () => uiMeta)
  if (!quiet) process.stderr.write(`Orchestra Web UI listening at ${url}\n`)

  const close = async () => {
    unsubscribe()
    for (const [res, cleanup] of sseClients) {
      cleanup()
      try { res.end() } catch {}
    }
    sseClients.clear()
    try {
      const current = await ws.readMeta('ui', null)
      if (current?.pid === process.pid && current?.url === url) {
        await ws.updateMeta('ui', null, async latest => {
          if (latest?.pid === process.pid && latest?.url === url) {
            await unlink(join(ws.dir, 'ui.json')).catch(() => {})
          }
        })
      }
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
