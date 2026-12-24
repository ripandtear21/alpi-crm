import type { Database } from '@alpi/db'
import { z } from '@hono/zod-openapi'
import { type Kysely, sql } from 'kysely'
import { PIPEDRIVE_SOURCE } from '../pipedrive-sync/links.ts'
import { recordWithMerged } from '../trash/unmapped.ts'

// Блок «Из Pipedrive» карточки контакта (тикет crm-deals/23): метки и мессенджеры персоны — только
// для показа. Своей таблицы у них нет: они лежат в разделе CONTACT_INFO_KEY строки
// `pipedrive_unmapped` персоны (пишет загрузка, тикет crm-pipedrive-sync/36). У этой таблицы уже есть
// изоляция проектов и стирание вместе с записью (trash/unmapped.ts), а CRM эти данные не меняет.
//
// - Раздел отдельный: телефоны, которые не приняли, и значения своих полей лежат в соседних
//   разделах той же строки, и сюда не попадают. Скрытая от роли группа полей через блок не видна.
// - В ответ идут только подписи и значения: InfoSchema отбрасывает остальные ключи (id, коды).
// - Право и охват — как у самого контакта: блок отдаёт только тот, кто уже нашёл контакт.

/** Раздел `pipedrive_unmapped.data` персоны: метки и мессенджеры (ContactPipedriveInfo). */
export const CONTACT_INFO_KEY = 'contact_info'

/** Мессенджер персоны Pipedrive (поле `im`). */
export interface PipedriveMessenger {
  /** Подпись, например «telegram»; null — нет. */
  label: string | null
  value: string
}

/** Данные персоны Pipedrive, которым в CRM нет поля: их пишет загрузка и показывает карточка. */
export interface ContactPipedriveInfo {
  /** Названия меток, не id. */
  labels: string[]
  messengers: PipedriveMessenger[]
}

const Text = z.string().trim().min(1)

/** Элементы списка по одному: негодный пропускается, остальные остаются; не список — пусто. */
const each = <T>(item: z.ZodType<T>) =>
  z
    .array(z.unknown())
    .catch([])
    .transform((list) =>
      list.flatMap((value) => {
        const read = item.safeParse(value)
        return read.success ? [read.data] : []
      }),
    )

const InfoSchema = z.object({
  labels: each(Text),
  messengers: each(z.object({ label: Text.nullable().catch(null), value: Text })),
})

/**
 * Метки и мессенджеры контакта `id` и всех слитых в него — по их ссылкам Pipedrive, без повторов;
 * нечего показать — null. Слияние данные не переносит: они остаются у персоны слитого контакта, и
 * откат слияния возвращает их сам.
 */
export async function contactPipedriveInfo(
  db: Kysely<Database>,
  id: string,
): Promise<ContactPipedriveInfo | null> {
  // Цепочка — отдельным запросом, а id — готовым текстом: приведение `id::text` под row-level
  // security в условие индекса external_link_record_idx не попадает, и на 150 тыс. контактов
  // карточка читала бы все ссылки проекта (план — pipedrive-info-plan.test.ts).
  const ids = await recordWithMerged(db, { type: 'contact', id })
  const { rows } = await sql<{ info: unknown }>`
    select u.data -> ${CONTACT_INFO_KEY}::text as info
    from external_link l
    join pipedrive_unmapped u
      on u.project_id = l.project_id and u.entity_type = l.entity_type and u.entity_id = l.external_id
    where l.entity_type = 'contact' and l.source = ${PIPEDRIVE_SOURCE}
      and l.entity_id = any(cast(${ids} as text[]))
      and u.data ? ${CONTACT_INFO_KEY}::text
    order by (l.entity_id = ${id}) desc, l.created_at, l.external_id
  `.execute(db)
  const labels = new Set<string>()
  const messengers = new Map<string, PipedriveMessenger>()
  for (const { info } of rows) {
    const read = InfoSchema.safeParse(info)
    if (!read.success) continue
    for (const label of read.data.labels) labels.add(label)
    for (const item of read.data.messengers) {
      const key = JSON.stringify([item.label, item.value])
      if (!messengers.has(key)) messengers.set(key, item)
    }
  }
  if (labels.size === 0 && messengers.size === 0) return null
  return { labels: [...labels], messengers: [...messengers.values()] }
}
