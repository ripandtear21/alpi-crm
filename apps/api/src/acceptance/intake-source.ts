import { randomBytes, randomInt } from 'node:crypto'
import type { RegistrationAccepted, WebinarViewAccepted } from '@alpi/shared'

// Только для тестов: тестовый источник регистраций приёмки эпика crm-intake (тикет crm-intake/11;
// .scratch/crm-intake/spec.md, «Приёмка владельцем»). Ведёт себя как HTTP-узел n8n: настоящий
// HTTP-запрос к API (`fetch`), заголовки — только `Authorization: Bearer <ключ источника>` и
// `Content-Type: application/json`, без cookie, Origin и X-Project-Id. Ключ ему «вписывает»
// администратор — тот, что экран показал один раз.
//
// Им пользуются сценарий apps/api/src/acceptance/crm-intake.acceptance.test.ts (API на своём
// порту) и экраны e2e/crm-intake-acceptance.spec.ts (через прокси стенда, `<адрес>/api`).
// Все данные — выдуманные: телефоны из диапазона +380 70 (код абонентам не выдан), email на
// example.com.

/** Тело ответа с ошибкой: RFC 9457 с кодом (apps/api/src/http/problem.ts). */
export interface IntakeProblem {
  type: string
  title: string
  status: number
  code: string
  [field: string]: unknown
}

/** Ответ CRM источнику: код и тело как есть — при 2xx `T`, иначе ошибка RFC 9457. */
export interface IntakeAnswer<T> {
  status: number
  body: T | IntakeProblem
}

/** Тело регистрации: ключи заметки Pipedrive в snake_case (REGISTRATION_BODY_FIELDS) и лишние. */
export type RegistrationBody = { event_id: string } & Record<string, unknown>

/** Тело просмотра вебинара (WEBINAR_VIEW_BODY_FIELDS) и лишние ключи. */
export type WebinarViewBody = { event_id: string; webinar: string } & Record<string, unknown>

export interface TestSource {
  /** `POST <base>/intake/registrations`. */
  register(body: RegistrationBody): Promise<IntakeAnswer<RegistrationAccepted>>
  /** `POST <base>/intake/webinar-views`. */
  view(body: WebinarViewBody): Promise<IntakeAnswer<WebinarViewAccepted>>
}

/**
 * Источник с ключом `key`, шлёт на `base` — адрес, под которым API отвечает на `/intake/…`:
 * сам API (`http://127.0.0.1:<порт>`) или стенд за прокси (`http://127.0.0.1:<порт>/api`).
 */
export function testSource(base: string, key: string): TestSource {
  async function send<T>(path: string, body: unknown): Promise<IntakeAnswer<T>> {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: JSON.parse(text) as T | IntakeProblem }
  }
  return {
    register: (body) => send('/intake/registrations', body),
    view: (body) => send('/intake/webinar-views', body),
  }
}

/** Выдуманный человек: имя, телефон в E.164 из +380 70 9…, email на example.com. */
export interface FakePerson {
  name: string
  /** E.164: `+380709NNNNNN`. */
  phone: string
  /** Как телефон пишут в форме: `070 9NN NN NN` — его CRM приводит к `phone`. */
  phoneRaw: string
  email: string
}

/** Новый выдуманный человек с уникальными телефоном и email; `name` — имя и фамилия. */
export function fakePerson(name: string): FakePerson {
  const digits = `9${String(randomInt(0, 1_000_000)).padStart(6, '0')}`
  return {
    name,
    phone: `+38070${digits}`,
    phoneRaw: `070 ${digits.slice(0, 3)} ${digits.slice(3, 5)} ${digits.slice(5)}`,
    email: `pryimannia.${randomBytes(4).toString('hex')}@example.com`,
  }
}
