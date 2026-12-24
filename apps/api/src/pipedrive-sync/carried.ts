import type { Database } from '@alpi/db'
import { sql, type Transaction } from 'kysely'
import { CARRIED_KEY, replaceUnmappedSection } from './fields.ts'
import { sameTime } from './pd-schema.ts'

// Копия задачи или заметки, которая приехала за сделкой из другого проекта такой, какой её оставили в CRM
// (тикет crm-pipedrive-sync/41). Не всё в ней есть в новом проекте: контакт, организация и тип задачи, заведённые в
// CRM, картинка, загруженная в CRM. Поэтому новая копия помнит, у каких копий в корзине то же содержимое:
// сделка вернулась, а копию с тех пор не меняли — прежняя выходит из корзины целой, а не переписывается
// обеднённой. Память — раздел CARRIED_KEY строки `pipedrive_unmapped` записи.

type CarriedEntity = 'task' | 'note'

/** Раздел CARRIED_KEY. */
export interface Carried {
  /** Время копии, с которым она приехала: у копии оно другое — её с тех пор меняли. */
  version: string
  /** id копий прежних проектов с тем же содержимым. */
  copies: string[]
  /** Люди и организация задачи из Pipedrive, которых в этом проекте ещё нет (tasks.ts). */
  persons?: number[]
  organization?: number
  /** Результат задачи, которого в справочнике этого проекта нет, и время выполнения, к которому он относится. */
  result?: { code: string; doneAt: string }
}

/** Раздел копии записи Pipedrive `pipedriveId` в проекте транзакции; нет — null. */
export async function readCarried(
  trx: Transaction<Database>,
  entity: CarriedEntity,
  pipedriveId: number,
): Promise<Carried | null> {
  const row = await trx
    .selectFrom('pipedrive_unmapped')
    .select(sql<Carried | null>`data -> ${CARRIED_KEY}::text`.as('carried'))
    .where('entity_type', '=', entity)
    .where('entity_id', '=', String(pipedriveId))
    .executeTakeFirst()
  return row?.carried ?? null
}

/** Пишет раздел; null — снимает: содержимое копии — из Pipedrive. */
export const writeCarried = (
  trx: Transaction<Database>,
  entity: CarriedEntity,
  pipedriveId: number,
  carried: Carried | null,
): Promise<void> =>
  replaceUnmappedSection(trx, entity, String(pipedriveId), CARRIED_KEY, { ...carried })

/** Копии с тем же содержимым, что у `row` сейчас: она сама и, пока её не меняли, те, от которых приехала. */
export const sameContent = (
  row: { id: string; updated_at: Date | string },
  carried: Carried | null,
): string[] => {
  const same = carried !== null && sameTime(new Date(carried.version), row.updated_at)
  return [...new Set([...(same ? carried.copies : []), row.id])]
}
