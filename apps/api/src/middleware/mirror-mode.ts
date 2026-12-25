import type { Context } from 'hono'
import { createMiddleware } from 'hono/factory'
import { problem } from '../http/problem.ts'
import type { ProjectEnv } from './project-context.ts'

// Режим зеркала Pipedrive (тикет crm-pipedrive-sync/04, ADR 0008; .scratch/crm-pipedrive-sync/
// spec.md, «Режим только чтения»): пока у проекта `pipedrive_mirror = true`, данные проекта
// приходят из Pipedrive синхронизацией, а CRM их только показывает. Изменяющий запрос к
// разделам ниже — 409 PROJECT_MIRROR_READ_ONLY, и сессией, и ключом API.
//
// - Разделы, которые готовят к дню перехода (фильтры, «Обране», закреплённые, виды,
//   уведомления, роли, участники, команды, ключи API, вебхуки CRM, источники регистраций,
//   настройки проекта, результаты задач, языки контакта и валюты), в список не входят и остаются
//   изменяемыми.
// - Синхронизация (apps/api/src/pipedrive-sync/) пишет мимо HTTP — слой её не касается.
// - Приём регистраций (/intake) идёт мимо контекста проекта: его отказ — в intake/auth.ts.
// - Слой ставится в app.ts сразу после projectContext: до Idempotency-Key (отказ не
//   запоминается как ответ) и до обработчиков.

/**
 * Разделы только для чтения в зеркале: префиксы путей приложения (как их видит API, без /api).
 * Сегмент `*` — любой один сегмент пути. Префикс совпадает с путём целиком или с его началом
 * до границы сегмента: `/v1/deals` закрывает `/v1/deals/:id/notes`, но не `/v1/deals-x`.
 */
export const MIRROR_READ_ONLY_PREFIXES = [
  // Сделки с заметками, файлами, товарами сделки, участниками, метками сделки, слиянием,
  // корзиной (восстановление, окончательное удаление).
  '/v1/deals',
  '/v1/contacts',
  '/v1/organizations',
  '/v1/tasks',
  '/v1/products',
  // Воронки и этапы.
  '/v1/pipelines',
  '/v1/lost-reasons',
  '/v1/task-types',
  // Справочник меток сделок: метки сделок в Pipedrive — варианты поля сделки.
  '/v1/deal-labels',
  '/v1/fields',
  '/v1/field-groups',
  // Откат слияний и «не дубль».
  '/v1/merges',
  '/v1/duplicates',
  '/v1/trash',
  '/v1/bulk-jobs',
  // Откат истории: операции и изменения ключа API за период.
  '/v1/history',
  '/v1/api-keys/*/undo',
  // Передача сделок участника (members/transfer.ts).
  '/v1/members',
  // «Провести заново входящие»: создаёт контакты и сделки.
  '/v1/inbound',
] as const

/** Методы, которые не меняют данных; любой другой метод — запись. */
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

function segments(path: string): string[] {
  return path
    .toLowerCase()
    .split('/')
    .filter((s) => s !== '')
}

const PREFIX_SEGMENTS = MIRROR_READ_ONLY_PREFIXES.map(segments)

/**
 * Путь (запроса или шаблон маршрута Hono, например `/v1/deals/:id`) входит в разделы только для
 * чтения. Сравнение без учёта регистра и пустых сегментов (`//`, `/` в конце): для запрета
 * лишнее совпадение безопасно, пропущенное — нет.
 */
export function isMirrorReadOnlyPath(path: string): boolean {
  const parts = segments(path)
  return PREFIX_SEGMENTS.some(
    (prefix) =>
      prefix.length <= parts.length &&
      prefix.every((segment, index) => segment === '*' || segment === parts[index]),
  )
}

/** Запрос меняет данные раздела только для чтения: метод записи и путь из списка. */
function isMirrorWrite(c: Context): boolean {
  // c.req.path — тот же путь, по которому Hono выбирает маршрут (процент-кодирование раскрыто).
  return !READ_METHODS.has(c.req.method.toUpperCase()) && isMirrorReadOnlyPath(c.req.path)
}

/**
 * Промежуточный слой режима зеркала; ставится после projectContext. Флаг проекта читается
 * транзакцией проекта только у изменяющего запроса к разделу из списка.
 */
export function mirrorMode() {
  return createMiddleware<ProjectEnv>(async (c, next) => {
    if (isMirrorWrite(c)) {
      const project = await c
        .get('db')
        .selectFrom('project')
        .select('pipedrive_mirror')
        .where('id', '=', c.get('projectId'))
        .executeTakeFirst()
      if (project?.pipedrive_mirror !== false) {
        return problem(c, 409, 'PROJECT_MIRROR_READ_ONLY')
      }
    }
    await next()
  })
}
