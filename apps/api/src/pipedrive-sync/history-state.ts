import type { Database } from '@alpi/db'
import type { Kysely } from 'kysely'
import { z } from 'zod'

// Состояние фоновой загрузки истории сделок (тикет crm-pipedrive-sync/19) в
// `pipedrive_cursor.backfill_state` строки HISTORY_STATE_ENTITY и точка опроса и сверки
// (queueDealHistory): отдельно от задачи (history.ts), чтобы poll.ts и reconcile.ts не зависели от
// неё. Поля `done` и `total` читает страница состояния синхронизации (тикет 21).

/** Строка `pipedrive_cursor` с состоянием фоновой загрузки истории. */
export const HISTORY_STATE_ENTITY = 'deal_history'

/**
 * Длина очереди повтора самое большее: сделки сверх неё не ставятся (их историю перечитает
 * следующее изменение в Pipedrive — опрос или сверка). Очередь целиком переписывается при каждом
 * шаге задачи.
 */
export const HISTORY_RETRY_LIMIT = 1000

/** Сколько запусков пробовать сделку, которую не удалось записать; дальше — не повторяется. */
export const HISTORY_MAX_ATTEMPTS = 3

/** Отказ по сделке: код последней ошибки и число неудачных запусков. */
export interface HistoryFailure {
  /** `HTTP_<код>` — отказ Pipedrive, `DB_<SQLSTATE>` — ошибка базы, `ERROR` — другое. */
  code: string
  attempts: number
}

/** Итог последнего запуска задачи (для страницы состояния, тикет 21). */
export interface HistoryLastRun {
  at: string
  status: string
  deals: Record<string, number>
  failed: number
  rows: number
  entries: number
  skipped: Record<string, number>
  spent: number
}

/** `pipedrive_cursor.backfill_state` строки HISTORY_STATE_ENTITY. */
export interface HistoryState {
  /**
   * Наименьший id Pipedrive, до которого дошёл проход (от новых к старым): сделки с id не меньше
   * — пройдены или в работе. null — проход не начинался.
   */
  after: number | null
  /** Проход дошёл до самой старой сделки: пройдены все. */
  complete: boolean
  /** Сделки на повтор (id Pipedrive): записаны заново после своего прохода или не дописаны. */
  retry: number[]
  /**
   * Сделки, которые не удалось записать (id → отказ). Меньше HISTORY_MAX_ATTEMPTS попыток — в
   * `retry` следующего запуска; столько и больше — не повторяются. Запись удачная — снимается.
   */
  failures: Record<string, HistoryFailure>
  /** Сделка в работе: оборванная запись (остановка, падение процесса) — снова в `retry`. */
  inFlight: number | null
  /** Сутки (UTC, ГГГГ-ММ-ДД) и израсходованные за них токены задачи. */
  day: string | null
  spent: number
  /** Сделок пройдено и всего (по ссылкам сделок проектов зеркала; копии в двух проектах — дважды). */
  done: number
  total: number
  lastRun: HistoryLastRun | null
  /**
   * Последняя сделка, чей changelog ответил (записана или без копии): её changelog проверяет
   * метод после серии отказов. null — ещё ни одной.
   */
  lastGoodDeal: number | null
}

/** Отказ в `failures` состояния (история и файлы, files.ts). */
export const failureSchema = z.object({ code: z.string(), attempts: z.number().int().positive() })

/** Сутки UTC (ГГГГ-ММ-ДД) — сутки расхода фоновых задач. */
export const utcDay = (at: Date) => at.toISOString().slice(0, 10)

/**
 * Запись серии отказов «Pipedrive не отвечает»: id, её отказ до запуска и место прохода до неё
 * (`place`); undefined — запись из очереди повтора, не из прохода.
 */
export interface StreakEntry<P> {
  id: number
  before: HistoryFailure | undefined
  place: P | undefined
}

/**
 * Отмена серии (история и файлы): отказы записей серии — как до запуска (попытки не засчитаны),
 * записи серии из очереди повтора — снова в её начало, `first` — первая запись серии из прохода
 * (её `place` — куда вернуть место прохода; undefined — все из повтора).
 */
export function undoStreak<P>(
  state: { retry: readonly number[]; failures: Readonly<Record<string, HistoryFailure>> },
  streak: readonly StreakEntry<P>[],
): {
  retry: number[]
  failures: Record<string, HistoryFailure>
  first: StreakEntry<P> | undefined
} {
  const ids = new Set(streak.map((e) => e.id))
  const requeue = streak.filter((e) => e.place === undefined).map((e) => e.id)
  const failures = Object.fromEntries(
    Object.entries(state.failures).filter(([key]) => !ids.has(Number(key))),
  )
  for (const e of streak) if (e.before !== undefined) failures[String(e.id)] = e.before
  return {
    retry: [...requeue, ...state.retry.filter((id) => !requeue.includes(id))],
    failures,
    first: streak.find((e) => e.place !== undefined),
  }
}

const stateSchema = z.object({
  after: z.number().int().positive().nullable().catch(null),
  complete: z.boolean().catch(false),
  retry: z.array(z.number().int().positive()).catch([]),
  failures: z.record(z.string(), failureSchema).catch({}),
  inFlight: z.number().int().positive().nullable().catch(null),
  day: z.string().nullable().catch(null),
  spent: z.number().nonnegative().catch(0),
  done: z.number().int().nonnegative().catch(0),
  total: z.number().int().nonnegative().catch(0),
  lastRun: z
    .object({
      at: z.string(),
      status: z.string(),
      deals: z.record(z.string(), z.number()),
      failed: z.number(),
      rows: z.number(),
      entries: z.number(),
      skipped: z.record(z.string(), z.number()),
      spent: z.number(),
    })
    .nullable()
    .catch(null),
  lastGoodDeal: z.number().int().positive().nullable().catch(null),
})

const EMPTY_STATE: HistoryState = {
  after: null,
  complete: false,
  retry: [],
  failures: {},
  inFlight: null,
  day: null,
  spent: 0,
  done: 0,
  total: 0,
  lastRun: null,
  lastGoodDeal: null,
}

function readState(raw: unknown): HistoryState {
  if (raw === null || typeof raw !== 'object') return { ...EMPTY_STATE }
  return stateSchema.parse({ ...EMPTY_STATE, ...raw })
}

/**
 * Меняет `backfill_state` строки `entity` одной транзакцией со строкой под блокировкой: задача и
 * опрос (queueDealHistory) не затирают изменения друг друга. `read` — разбор сохранённого (нет
 * строки — null); `change` вернул null — без записи. Общая у истории и файлов (files.ts, тикет 20).
 */
export async function updateBackfillState<T>(
  db: Kysely<Database>,
  entity: string,
  read: (raw: unknown) => T,
  change: (state: T) => T | null,
): Promise<T> {
  return db.transaction().execute(async (trx) => {
    const row = await trx
      .selectFrom('pipedrive_cursor')
      .select('backfill_state')
      .where('entity', '=', entity)
      .forUpdate()
      .executeTakeFirst()
    const state = read(row?.backfill_state ?? null)
    const next = change(state)
    if (next === null) return state
    const json = JSON.stringify(next)
    await trx
      .insertInto('pipedrive_cursor')
      .values({ entity, backfill_state: json })
      .onConflict((oc) => oc.column('entity').doUpdateSet({ backfill_state: json }))
      .execute()
    return next
  })
}

/** `backfill_state` строки `entity` (чтение без блокировки), разобранное `read`. */
export async function readBackfillState<T>(
  db: Kysely<Database>,
  entity: string,
  read: (raw: unknown) => T,
): Promise<T> {
  const row = await db
    .selectFrom('pipedrive_cursor')
    .select('backfill_state')
    .where('entity', '=', entity)
    .executeTakeFirst()
  return read(row?.backfill_state ?? null)
}

/** Меняет состояние истории (updateBackfillState строки HISTORY_STATE_ENTITY). */
export async function updateState(
  db: Kysely<Database>,
  change: (state: HistoryState) => HistoryState | null,
): Promise<HistoryState> {
  return updateBackfillState(db, HISTORY_STATE_ENTITY, readState, change)
}

/** Состояние фоновой загрузки истории (чтение без блокировки). */
export async function historyState(db: Kysely<Database>): Promise<HistoryState> {
  return readBackfillState(db, HISTORY_STATE_ENTITY, readState)
}

/**
 * Точка опроса и сверки (poll.ts, reconcile.ts): сделки `pdDealIds`, записанные заново после
 * своего прохода истории, — в очередь на повтор. Сделка ещё не пройдена (id меньше `after`, проход
 * не закончен) — её история и так прочитается проходом позже. Очередь полна — не ставится, число
 * не поставленных — в журнал `log`.
 */
export async function queueDealHistory(
  db: Kysely<Database>,
  pdDealIds: Iterable<number>,
  log?: (line: string) => void,
): Promise<number> {
  const ids = [...new Set(pdDealIds)].filter((id) => Number.isSafeInteger(id) && id > 0)
  if (ids.length === 0) return 0
  let queued = 0
  let dropped = 0
  await updateState(db, (state) => {
    const { after, complete } = state
    if (after === null && !complete) return null
    const present = new Set(state.retry)
    const room = Math.max(0, HISTORY_RETRY_LIMIT - state.retry.length)
    const due = ids.filter((id) => (complete || id >= (after ?? 0)) && !present.has(id))
    const add = due.slice(0, room)
    queued = add.length
    dropped = due.length - add.length
    return add.length === 0 ? null : { ...state, retry: [...state.retry, ...add] }
  })
  if (dropped > 0) {
    log?.(
      `История Pipedrive: очередь повтора полна (${HISTORY_RETRY_LIMIT}) — не поставлено сделок: ${dropped}`,
    )
  }
  return queued
}
