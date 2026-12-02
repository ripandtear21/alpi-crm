import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Webhook } from 'standardwebhooks'

// Только для тестов: внешняя автоматизация приёмки эпика crm-history (тикеты crm-history/10 и
// 14; .scratch/crm-history/spec.md, «Приёмка владельцем»), как её делает владелец в n8n.
//
// - `keyAutomation` — HTTP-узел n8n с ключом API: настоящий HTTP-запрос (`fetch`), заголовки —
//   только `Authorization: Bearer <секрет ключа>` и `Content-Type: application/json` (у DELETE
//   без тела — без него), без cookie, Origin и X-Project-Id. Секрет ей «вписывает» администратор — тот, что экран показал один раз.
//   Второй ключ API (шаг 7а) — вторая такая автоматизация со своим секретом.
// - `startTestWebhook` — узел Webhook n8n: HTTP-сервер на 127.0.0.1, проверяет подпись каждого
//   события пакетом standardwebhooks (неверную — 400), повтор того же webhook-id не записывает
//   второй раз и складывает тела событий по порядку прихода.
// - Источник регистраций шага 7а — `testSource` приёмки crm-intake (./intake-source.ts).
//
// Им пользуются сценарий apps/api/src/acceptance/crm-history.acceptance.test.ts (API на своём
// порту) и экраны e2e/crm-history-acceptance.spec.ts (через прокси стенда, `<адрес>/api`).
// Все данные — выдуманные.

/** Тело ответа с ошибкой: RFC 9457 с кодом (apps/api/src/http/problem.ts). */
export interface KeyProblem {
  type: string
  title: string
  status: number
  code: string
  [field: string]: unknown
}

/** Ответ CRM автоматизации: код и тело как есть — при 2xx `T`, иначе ошибка RFC 9457. */
export interface KeyAnswer<T> {
  status: number
  body: T | KeyProblem
}

/** Сделка в ответе API (deals/store.ts, DealView) — поля, которые смотрит автоматизация. */
export interface KeyDeal {
  id: string
  title: string
  pipelineId: string
  stageId: string
  primaryContactId: string
  archivedAt: string | null
  [field: string]: unknown
}

/** Заметка в ответе API (notes) — поля, которые смотрит автоматизация. */
export interface KeyNote {
  id: string
  text: string
  [field: string]: unknown
}

/** Новая сделка с новым контактом: только выдуманные имя, фамилия и телефон (+380 70). */
export interface KeyDealInput {
  title: string
  pipelineId: string
  contact: { firstName: string; lastName: string; phones?: string[] }
}

export interface KeyAutomation {
  /** `POST <base>/v1/deals` — сделка с новым контактом. */
  createDeal(input: KeyDealInput): Promise<KeyAnswer<KeyDeal>>
  /** `POST <base>/v1/deals/:id/notes`. */
  addNote(dealId: string, text: string): Promise<KeyAnswer<KeyNote>>
  /** `POST <base>/v1/deals/:id/stage` с `Idempotency-Key`, как повторяемый узел n8n. */
  moveStage(dealId: string, stageId: string): Promise<KeyAnswer<KeyDeal>>
  /** `PATCH <base>/v1/deals/:id/notes/:noteId` — новый текст своей заметки. */
  editNote(dealId: string, noteId: string, text: string): Promise<KeyAnswer<KeyNote>>
  /** `DELETE <base>/v1/deals/:id/notes/:noteId` — своя заметка уходит в корзину; ответ 204 без тела. */
  deleteNote(dealId: string, noteId: string): Promise<KeyAnswer<null>>
}

/**
 * Автоматизация с секретом ключа `secret`, шлёт на `base` — адрес, под которым API отвечает на
 * `/v1/…`: сам API (`http://127.0.0.1:<порт>`) или стенд за прокси (`http://127.0.0.1:<порт>/api`).
 */
export function keyAutomation(base: string, secret: string): KeyAutomation {
  let counter = 0
  /** Запрос `method` с телом JSON (`undefined` — без тела); ответ без тела (204) — `null`. */
  async function send<T>(
    method: 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
  ): Promise<KeyAnswer<T>> {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${secret}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    return { status: res.status, body: (text === '' ? null : JSON.parse(text)) as T | KeyProblem }
  }
  const note = (dealId: string, noteId: string) => `/v1/deals/${dealId}/notes/${noteId}`
  return {
    createDeal: (input) => send('POST', '/v1/deals', input),
    addNote: (dealId, text) => send('POST', `/v1/deals/${dealId}/notes`, { text }),
    moveStage: (dealId, stageId) =>
      send(
        'POST',
        `/v1/deals/${dealId}/stage`,
        { stageId },
        { 'idempotency-key': `n8n-stage-${dealId}-${++counter}` },
      ),
    editNote: (dealId, noteId, text) => send('PATCH', note(dealId, noteId), { text }),
    deleteNote: (dealId, noteId) => send('DELETE', note(dealId, noteId), undefined),
  }
}

/** Тело события с проверенной подписью (тонкое событие каталога, packages/shared/src/events). */
export interface ReceivedEvent {
  webhookId: string
  type: string
  data: Record<string, unknown>
}

export interface TestWebhook {
  /** Адрес, который администратор вписывает в вебхук CRM. */
  url: string
  /** События с верной подписью, без повторов webhook-id, по порядку прихода. */
  events: ReceivedEvent[]
  /** Сколько запросов отклонено (400): подписи нет, она неверна или секрет ещё не вписан. */
  rejected(): number
  /** Секрет подписи `whsec_…` вебхука CRM — его «вписывает» администратор. */
  configure(signingSecret: string): void
  close(): Promise<void>
}

/** Приёмник событий на свободном порту 127.0.0.1. */
export function startTestWebhook(): Promise<TestWebhook> {
  const events: ReceivedEvent[] = []
  const seen = new Set<string>()
  let rejected = 0
  let secret: string | undefined

  function handle(headers: IncomingHttpHeaders, body: string): number {
    const webhookId = String(headers['webhook-id'] ?? '')
    if (secret === undefined) {
      rejected++
      return 400
    }
    let event: { type: string; data: Record<string, unknown> }
    try {
      event = new Webhook(secret).verify(body, {
        'webhook-id': webhookId,
        'webhook-timestamp': String(headers['webhook-timestamp'] ?? ''),
        'webhook-signature': String(headers['webhook-signature'] ?? ''),
      }) as typeof event
    } catch {
      rejected++
      return 400
    }
    if (!seen.has(webhookId)) {
      seen.add(webhookId)
      events.push({ webhookId, type: event.type, data: event.data })
    }
    return 200
  }

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      res.writeHead(handle(req.headers, Buffer.concat(chunks).toString('utf8'))).end()
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/crm-events`,
        events,
        rejected: () => rejected,
        configure: (value) => {
          secret = value
        },
        close: async () => {
          server.closeAllConnections()
          await new Promise((done) => server.close(done))
        },
      })
    })
  })
}
