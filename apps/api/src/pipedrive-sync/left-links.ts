import type { Database } from '@alpi/db'
import { type Kysely, sql, type Transaction } from 'kysely'
import { pipedriveIds } from '../contacts/contacts.ts'
import { withSyncProject } from './context.ts'
import { FILES_KEY } from './fields.ts'
import { currentProject, PIPEDRIVE_SOURCE, type PipedriveEntityType } from './links.ts'
import { trashedBySync } from './trash-links.ts'

// Записи о неперенесённых файлах (раздел `files` строки `pipedrive_unmapped`, files.ts) сделки, задачи и
// заметки, которых Pipedrive перенёс в другой проект (тикет crm-pipedrive-sync/45). Остальные разделы
// строки синхронизация пишет у новой копии заново, а этот — только при переносе самого файла: у новой
// копии его нет, а прежнюю вместе со строкой через 30 дней стирает очистка корзины. Контакт и организация
// от переезда сделки из проекта не уходят.
//
// - Сначала запись появляется у живой копии, потом убирается у прежней — две транзакции: обрыв между ними
//   повторит следующий запуск, а повтор второй записи не создаёт. Обратный переезд — то же самое.
// - Берутся только копии, которые убрала синхронизация: копию, удалённую человеком, он может вернуть.
// - Файл, который в новом проекте уже есть или назван у другой записи, второй раз не называется.

/** Записи, которые уходят из проекта вместе со сделкой. */
const LEAVING = ['deal', 'task', 'note'] as const
type LeavingType = (typeof LEAVING)[number]

/** Записи о файлах прежней копии. */
export interface LeftLinks {
  projectId: string
  type: LeavingType
  /** id Pipedrive, под которым лежит строка. */
  id: string
  /** Основной id Pipedrive копии: у слитых в Pipedrive сделок он другой. */
  mainId: string
  files: Record<string, unknown>
}

/**
 * Добавляет записи-ссылки `files` (id файла Pipedrive → запись) в раздел FILES_KEY строки записи Pipedrive
 * `pdId` вида `type` в проекте транзакции; другие файлы и разделы строки остаются. `updated_at` строки —
 * время значений полей (writeUnmappedSection, fields.ts), раздел файлов его не сдвигает.
 */
export async function writeFileLinks(
  trx: Transaction<Database>,
  type: PipedriveEntityType,
  pdId: string,
  files: Record<string, unknown>,
): Promise<void> {
  await sql`
    insert into pipedrive_unmapped (project_id, entity_type, entity_id, data)
    values (${currentProject}, ${type}, ${pdId},
      jsonb_build_object(${FILES_KEY}::text, ${JSON.stringify(files)}::jsonb))
    on conflict (project_id, entity_type, entity_id) do update set
      data = pipedrive_unmapped.data || jsonb_build_object(${FILES_KEY}::text,
        coalesce(pipedrive_unmapped.data -> ${FILES_KEY}::text, '{}'::jsonb)
          || (excluded.data -> ${FILES_KEY}::text))
  `.execute(trx)
}

/** Копия `r` в корзине, и убрала её синхронизация (у заметки слияния нет, а автор есть всегда). */
const left = (type: LeavingType) =>
  type === 'note'
    ? sql<boolean>`(r.deleted_at is not null
        and num_nonnulls(r.deleted_by, r.deleted_by_api_key_id) = 0)`
    : trashedBySync(type, 'r')

/** Записи о файлах у копий, которые убрала синхронизация, — в проекте транзакции. */
export async function leftLinks(
  trx: Transaction<Database>,
  projectId: string,
): Promise<LeftLinks[]> {
  const found: LeftLinks[] = []
  for (const type of LEAVING) {
    const { rows } = await sql<Pick<LeftLinks, 'id' | 'files'> & { record: string }>`
      select u.entity_id as id, l.entity_id as record, u.data -> ${FILES_KEY}::text as files
      from pipedrive_unmapped u
      join external_link l on l.project_id = u.project_id and l.entity_type = u.entity_type
        and l.source = ${PIPEDRIVE_SOURCE} and l.external_id = u.entity_id
      join ${sql.table(type)} r on r.id = l.entity_id::uuid
      where u.entity_type = ${type} and jsonb_typeof(u.data -> ${FILES_KEY}::text) = 'object'
        and ${left(type)}
      order by u.entity_id
    `.execute(trx)
    // У заметки id Pipedrive один: заметки там не сливаются.
    const records = rows.map((row) => row.record)
    const main = type === 'note' ? null : await pipedriveIds(trx, type, records)
    found.push(
      ...rows.map(({ id, record, files }) => ({
        projectId,
        type,
        id,
        mainId: String(main?.get(record) ?? id),
        files,
      })),
    )
  }
  return found
}

/**
 * Записи `from` — к живой копии в проекте `to`. Возвращает, сколько записей о файлах ушло; копии там уже
 * нет, проект вышел из зеркала или прежняя копия вернулась — 0.
 */
export async function moveLinks(
  db: Kysely<Database>,
  from: LeftLinks,
  to: string,
): Promise<number> {
  if (to === from.projectId) return 0
  const ids = Object.keys(from.files)
  const written = await withSyncProject(db, to, async (trx) => {
    const { rows: alive } = await sql`
      select 1 from external_link l
      join project p on p.id = l.project_id and p.pipedrive_mirror
      join ${sql.table(from.type)} r on r.id = l.entity_id::uuid and r.deleted_at is null
      where l.entity_type = ${from.type} and l.source = ${PIPEDRIVE_SOURCE}
        and l.external_id = ${from.mainId}
      for share of r
    `.execute(trx)
    if (alive.length === 0) return false
    const { rows: known } = await sql<{ id: string }>`
      select l.external_id as id from external_link l
      where l.entity_type = 'file' and l.source = ${PIPEDRIVE_SOURCE}
        and l.external_id = any(cast(${ids} as text[]))
      union
      select k from pipedrive_unmapped u,
        jsonb_object_keys(case when jsonb_typeof(u.data -> ${FILES_KEY}::text) = 'object'
          then u.data -> ${FILES_KEY}::text else '{}'::jsonb end) k
      where k = any(cast(${ids} as text[]))
    `.execute(trx)
    const there = new Set(known.map((row) => row.id))
    const missing = Object.entries(from.files).filter(([id]) => !there.has(id))
    if (missing.length === 0) return true
    await writeFileLinks(trx, from.type, from.mainId, Object.fromEntries(missing))
    return true
  })
  if (!written) return 0
  return withSyncProject(db, from.projectId, async (trx) => {
    // Прежняя копия могла вернуться между транзакциями: тогда её записи остаются у неё, а лишние у новой
    // копии уберёт следующий запуск.
    const { rows: still } = await sql`
      select 1 from external_link l
      join ${sql.table(from.type)} r on r.id = l.entity_id::uuid
      where l.entity_type = ${from.type} and l.source = ${PIPEDRIVE_SOURCE}
        and l.external_id = ${from.id} and ${left(from.type)}
      for share of r
    `.execute(trx)
    if (still.length === 0) return 0
    await sql`
      update pipedrive_unmapped set data = case
        when (data -> ${FILES_KEY}::text) - cast(${ids} as text[]) = '{}'::jsonb
          then data - ${FILES_KEY}::text
        else jsonb_set(data, array[${FILES_KEY}::text],
          (data -> ${FILES_KEY}::text) - cast(${ids} as text[]))
      end
      where entity_type = ${from.type} and entity_id = ${from.id}
        and jsonb_typeof(data -> ${FILES_KEY}::text) = 'object'
    `.execute(trx)
    return ids.length
  })
}
