import { z } from 'zod'

// Разбор записей Pipedrive v2 для записи в CRM (тикет crm-pipedrive-sync/29): схемы id и времени,
// разбор с ошибкой без данных записи, время Pipedrive и сравнение версий. Общее у организаций,
// контактов (тикет 09) и сделок (тикет 11); тикеты 12, 13, 14 берут отсюда.

/** id записи Pipedrive: целое больше нуля. */
export const pipedriveIdSchema = z.number().int().positive()

/** Необязательный id (пользователя, персоны, организации): 0 и null у Pipedrive — «нет». */
export const optionalIdSchema = z.number().int().nonnegative().nullish()

/** Время Pipedrive строкой (`add_time`, `update_time`…); разбирает `pdTime`. */
export const timeSchema = z.string().nullish()

/** Разбирает запись Pipedrive; не той формы — ошибка с сущностью и путём, без данных. */
export function parse<T>(schema: z.ZodType<T>, entity: string, raw: unknown): T {
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    throw new Error(
      `Pipedrive ${entity}: запись не той формы (${parsed.error.issues[0]?.path.join('.')})`,
    )
  }
  return parsed.data
}

/** Время Pipedrive: v2 — RFC 3339; v1 и без зоны — UTC. Не разбирается — null. */
export function pdTime(value: string | null | undefined): Date | null {
  if (!value) return null
  const trimmed = value.trim()
  const withZone = /(Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)
    ? trimmed
    : `${trimmed.replace(' ', 'T')}Z`
  const date = new Date(withZone)
  return Number.isNaN(date.getTime()) ? null : date
}

/**
 * Время создания и изменения записи: без `update_time` — `add_time`; без обоих сравнивать
 * нечего — ошибка.
 */
export function pdTimes(
  entity: string,
  id: number,
  add: string | null | undefined,
  upd: string | null | undefined,
): { createdAt: Date; updatedAt: Date } {
  const updatedAt = pdTime(upd) ?? pdTime(add)
  if (!updatedAt) throw new Error(`Pipedrive ${entity} ${id}: нет update_time`)
  return { createdAt: pdTime(add) ?? updatedAt, updatedAt }
}

/** id Pipedrive или null: 0 и пусто — «нет». */
export const idOrNull = (id: number | null | undefined): number | null => (id ? id : null)

/** Версия Pipedrive `pd` новее времени `stored` из базы. */
export const isNewer = (pd: Date, stored: Date | string): boolean =>
  pd.getTime() > new Date(stored).getTime()

/** У версии Pipedrive `pd` то же время, что `stored` из базы. */
export const sameTime = (pd: Date, stored: Date | string): boolean =>
  pd.getTime() === new Date(stored).getTime()
