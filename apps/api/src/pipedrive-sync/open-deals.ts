import { idField, recordId, updateTime } from './entities.ts'
import { pdTime } from './pd-schema.ts'

// Открытые сделки архива первичной загрузки (тикет crm-pipedrive-sync/31). У контакта в воронке
// CRM одна открытая сделка (индекс deal_one_open_per_contact), и место раньше получал тот, кто
// записан первым: порядок списка, обрыв и чужая ошибка меняли, какие записи окажутся в CRM. Теперь
// место раздаёт архив, до первой записи: последней изменённой сделке (В12), а лиду — ни у одной.

export interface OpenDeals {
  /** Персона Pipedrive → воронки её открытых сделок. */
  pipelines: ReadonlyMap<number, ReadonlySet<number>>
  /** Сделки, у которых есть соперница, изменённая позже (при равном времени — с большим id). */
  later: ReadonlySet<number>
}

/** Сделка открыта в Pipedrive (и в его архиве — тоже) и не удалена. */
export function isOpenDeal(raw: unknown): boolean {
  const deal = raw as { status?: unknown; is_deleted?: unknown } | null
  return deal?.status === 'open' && deal.is_deleted !== true
}

/** Места открытых сделок списка `deals`; повтор id — последний, как у записи. */
export function openDealsOf(deals: readonly unknown[]): OpenDeals {
  const byId = new Map<number, unknown>()
  for (const raw of deals) {
    const id = recordId(raw)
    if (id !== null) byId.set(id, raw)
  }
  const pipelines = new Map<number, Set<number>>()
  const last = new Map<string, { id: number; time: number }>()
  const later = new Set<number>()
  for (const [id, raw] of byId) {
    const person = idField(raw, 'person_id')
    const pipeline = idField(raw, 'pipeline_id')
    // Архивная сделка Pipedrive и в CRM в архиве: места не занимает.
    if (!isOpenDeal(raw) || (raw as { is_archived?: unknown }).is_archived === true) continue
    if (person === null || pipeline === null) continue
    const own = pipelines.get(person) ?? new Set<number>()
    own.add(pipeline)
    pipelines.set(person, own)
    // Время — как у записи (pdTimes); сделку без времени она не примет.
    const add = (raw as { add_time?: unknown }).add_time
    const time = updateTime(raw) ?? pdTime(typeof add === 'string' ? add : null)
    if (time === null) continue
    const mine = { id, time: time.getTime() }
    const key = `${person}:${pipeline}`
    const rival = last.get(key)
    const wins =
      !rival || mine.time > rival.time || (mine.time === rival.time && mine.id > rival.id)
    if (wins) last.set(key, mine)
    if (rival) later.add(wins ? rival.id : id)
  }
  return { pipelines, later }
}
