import type { KeyAnswer } from './history-automation.ts'

// Только для тестов: внешняя автоматизация задач приёмки эпика crm-tasks (тикет crm-tasks/13;
// .scratch/crm-tasks/spec.md, «Приёмка владельцем», шаг 9), как её делает владелец в n8n или
// `curl`: настоящий HTTP-запрос (`fetch`) к `/v1/tasks`, заголовки — только
// `Authorization: Bearer <секрет ключа>`, `Content-Type: application/json` и у POST —
// `Idempotency-Key`, как у повторяемого узла n8n; без cookie, Origin и X-Project-Id.
//
// Приёмник событий — тестовый вебхук приёмки crm-history (`startTestWebhook`,
// ./history-automation.ts): проверяет подпись каждого события и складывает тела по порядку.
// Им пользуются сценарий apps/api/src/acceptance/crm-tasks.acceptance.test.ts (API на своём
// порту) и экраны e2e/crm-tasks-acceptance.spec.ts (через прокси стенда, `<адрес>/api`).
// Все данные — выдуманные.

/** Задача в ответе API (tasks/store.ts, TaskView) — поля, которые смотрит автоматизация. */
export interface KeyTask {
  id: string
  typeId: string
  subject: string
  startDate: string
  startTime: string | null
  endDate: string
  endTime: string | null
  ownerId: string
  dealId: string | null
  doneAt: string | null
  result: string | null
  createdByApiKeyId: string | null
  [field: string]: unknown
}

/** Новая задача ключом: у ключа «я» нет, поэтому ответственный обязателен. */
export interface KeyTaskInput {
  typeId: string
  subject: string
  startDate: string
  startTime?: string | null
  endDate?: string
  endTime?: string | null
  priority?: 'low' | 'medium' | 'high' | null
  note?: string | null
  ownerId: string
  dealId?: string | null
}

/** Изменение задачи ключом: только переданные поля. */
export type KeyTaskChange = Partial<Omit<KeyTaskInput, 'ownerId'>> & { ownerId?: string }

export interface TaskAutomation {
  /** `POST <base>/v1/tasks` с `Idempotency-Key`; ответ 201. */
  createTask(input: KeyTaskInput): Promise<KeyAnswer<KeyTask>>
  /** `PATCH <base>/v1/tasks/:id`. */
  updateTask(taskId: string, change: KeyTaskChange): Promise<KeyAnswer<KeyTask>>
  /** `POST <base>/v1/tasks/:id/complete` с результатом и `Idempotency-Key`. */
  completeTask(taskId: string, result: string | null): Promise<KeyAnswer<KeyTask>>
}

/**
 * Автоматизация с секретом ключа `secret`, шлёт на `base` — адрес, под которым API отвечает на
 * `/v1/…`: сам API (`http://127.0.0.1:<порт>`) или стенд за прокси (`http://127.0.0.1:<порт>/api`).
 */
export function taskAutomation(base: string, secret: string): TaskAutomation {
  void base
  void secret
  throw new Error('not implemented')
}
