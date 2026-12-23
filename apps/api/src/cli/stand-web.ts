// Веб-часть стендов — e2e (e2e/support/stack.ts) и локального (local-stand-server.ts): собранный
// клиент и прокси /api → API, как Caddy (apps/web/Caddyfile). Слушает только 127.0.0.1.
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import {
  createServer,
  type IncomingMessage,
  request,
  type Server,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'

export function listen(server: Server, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject)
      resolve((server.address() as AddressInfo).port)
    })
  })
}

// shortcut: порт освобождается до запуска API, и его может занять другой процесс; переделать
// на повтор с новым портом, если запуски начнут падать с «address already in use».
export async function freePort(): Promise<number> {
  const probe = createServer()
  const port = await listen(probe)
  await new Promise((resolve) => probe.close(resolve))
  return port
}

/** Ждёт ответа API до минуты; `stopped` — процесс API уже завершился. */
export async function waitForHealth(url: string, stopped: () => boolean): Promise<void> {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (stopped()) throw new Error('API завершился, не ответив на /health')
    const ok = await fetch(url)
      .then((res) => res.ok)
      .catch(() => false)
    if (ok) return
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`API не ответил на ${url} за 60 с`)
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
}

export interface WebTarget {
  apiPort: number
  /** Папка собранного клиента (apps/web/dist). */
  webDist: string
}

/** /api/* — на API без префикса, остальное — сборка клиента. */
export function serveWeb(req: IncomingMessage, res: ServerResponse, target: WebTarget) {
  // Чужой сайт, чьё имя указывает на 127.0.0.1 (DNS rebinding), открыл бы стенд в браузере как
  // свой. localhost тоже чужой: вход в CRM работает только с адреса BETTER_AUTH_URL.
  const own = `127.0.0.1:${req.socket.localPort}`
  if (req.headers.host !== own) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
    res.end(`Откройте http://${own}`)
    return
  }
  const url = req.url ?? '/'
  if (url === '/api' || url.startsWith('/api/')) {
    const upstream = request(
      {
        host: '127.0.0.1',
        port: target.apiPort,
        method: req.method,
        path: url.slice('/api'.length) || '/',
        headers: { ...req.headers, 'x-forwarded-for': req.socket.remoteAddress ?? '127.0.0.1' },
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
        upstreamRes.pipe(res)
      },
    )
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502)
      res.end()
    })
    req.pipe(upstream)
    return
  }
  // Адрес, который не разобрать (`/%`), не должен ронять стенд.
  void sendStatic(url, res, target.webDist).catch(() => {
    if (!res.headersSent) res.writeHead(400)
    res.end()
  })
}

async function sendStatic(url: string, res: ServerResponse, webDist: string) {
  const isFile = (file: string) =>
    stat(file)
      .then((s) => s.isFile())
      .catch(() => false)
  const index = path.join(webDist, 'index.html')
  const pathname = decodeURIComponent(new URL(url, 'http://localhost').pathname)
  const requested = path.join(webDist, path.normalize(pathname))
  // Адреса экранов (/p/alpi/deals) — одностраничное приложение: отдаём index.html.
  const file = requested.startsWith(webDist) && (await isFile(requested)) ? requested : index
  if (file === index && !(await isFile(index))) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Клиент не собран: pnpm --filter @alpi/web build')
    return
  }
  res.writeHead(200, {
    'content-type': CONTENT_TYPES[path.extname(file)] ?? 'application/octet-stream',
  })
  createReadStream(file)
    .on('error', () => res.destroy())
    .pipe(res)
}
