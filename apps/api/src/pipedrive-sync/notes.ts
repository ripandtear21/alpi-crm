import { type Database, withProject } from '@alpi/db'
import { type NoteImageRecord, noteImageSrc } from '@alpi/shared'
import { type Kysely, sql, type Transaction } from 'kysely'
import { z } from 'zod'
import { noteTextFromInput } from '../notes/note-text.ts'
import type { PipedriveClient, Query } from '../pipedrive-filters/client.ts'
import { DEFAULT_PROJECT_CODE } from './contacts.ts'
import { applySourceTimes, withSyncProject } from './context.ts'
import { STANDARD_FIELDS_KEY, writeUnmappedSection } from './fields.ts'
import { flushIssues, newIssues, PENDING_LINK, type PendingIssues } from './issues.ts'
import { findLinked, PIPEDRIVE_SOURCE, relink } from './links.ts'
import {
  isNewer,
  optionalIdSchema,
  parse,
  pdTimes,
  pipedriveIdSchema,
  sameTime,
  timeSchema,
} from './pd-schema.ts'
import { classifyImageUrl } from './probe.ts'
import { projectIds } from './trash-links.ts'
import { ensureOwner, type SyncedUser } from './users.ts'

// Заметки из Pipedrive (тикет crm-pipedrive-sync/14; spec.md, «Запись»; ADR 0001, 0008).
//
// - Текст — HTML Pipedrive через ту же цепочку, что запись заметки в API (noteTextFromInput,
//   apps/api/src/notes/note-text.ts): пределы длины и вложенности, общая очистка
//   (`crm-pipedrive-look/45`, packages/shared/src/notes) и проверка картинок по файлам проекта
//   (findNoteImages). Своей очистки HTML здесь нет. Что очистка вырезала, никуда не пишется.
// - Картинка — файл Pipedrive (id файла из адреса — classifyImageUrl пробного прогона, тикет 05):
//   до очистки адрес в `src` меняется на путь файла CRM по ссылке `file` (тикет 20), и очистка
//   его оставляет. Файл ещё не перенесён — адрес остаётся адресом Pipedrive, очистка удаляет
//   картинку, а исходный HTML ложится в `pipedrive_unmapped` (STANDARD_FIELDS_KEY, `content`);
//   после переноса файла тикет 20 пересобирает заметку (convertNote). Любые другие адреса
//   картинок не трогаются: их удаляет очистка.
// - Заметка CRM привязана ровно к одной записи: к сделке, если она есть (как в карточке
//   Pipedrive), иначе к сделке лида (ссылка `lead`, тикет 17), иначе к контакту, иначе к
//   организации. Проект — проект этой записи: только там, где у неё живая копия (копия в корзине
//   — не связь, PENDING_LINK). Заметка контакта с организацией — только в проекте, где живы обе:
//   текст заметки не попадает в проект, где одной из её записей нет. Таких проектов несколько
//   (копии контакта в ALPI и «Франче») — в ALPI, как у задач (тикет 13, подтверждено владельцем
//   2026-12-04: копию в оба проекта не делаем). Проекта нет — PENDING_LINK (проблема аккаунта),
//   заметка не пишется, прежняя версия остаётся.
// - Автор — участник проекта заметки (ensureOwner: проект определён данными заметки, участие
//   заводить можно). Автора нельзя сопоставить — UNKNOWN_USER, заметка не пишется.
// - Изменение применяется, только если `update_time` Pipedrive новее `updated_at` копии. Та же
//   версия только доделывает перенос: заметка ушла в другую запись или проект (её сделку
//   перенесли, слили), копия на прежнем месте — в корзину (другой проект) или заменяется (тот же
//   проект: у роли приложения нет права менять запись заметки). Версия старше копии в другом
//   проекте ничего не пишет.
// - Удаление (`active_flag = false`; списком удалённые не приходят — их находит ночная сверка,
//   тикет 16, trashLinked): копии в корзину, `updated_at` — время удаления, более старая живая
//   версия копию не вернёт. Заметки в Pipedrive не объединяются — шагов объединения нет.
// - Запись — withSyncProject: триггер deal_touch не сдвигает «Час оновлення» сделки; без событий
//   CRM, без журнала. Проблемы — после транзакции записи (issues.ts), без текста заметки: только
//   id и код.

/** Сущность Pipedrive в проблемах, ссылках и `pipedrive_unmapped`. */
const ENTITY = 'note'

/**
 * Текст после очистки не годится для заметки CRM (пустой, длиннее предела, теги глубже предела),
 * картинок, которые ждут перенос, нет: заметка не пишется, прежняя версия остаётся.
 */
export const NOTE_TEXT_INVALID = 'NOTE_TEXT_INVALID'

/**
 * Текст заметки, у которой после очистки остались только картинки, ещё не перенесённые из
 * Pipedrive: пустую заметку база не примет. convertNote заменит его, когда файлы перенесут.
 */
export const PENDING_IMAGES_TEXT = 'Зображення з Pipedrive ще переноситься'

// Заметка Pipedrive v1 (`GET /v1/notes`): только нужные поля (схемы id и времени — pd-schema.ts).
const noteSchema = z.object({
  id: pipedriveIdSchema,
  user_id: pipedriveIdSchema,
  deal_id: optionalIdSchema,
  person_id: optionalIdSchema,
  org_id: optionalIdSchema,
  lead_id: z.string().nullish(),
  content: z.string().nullish(),
  add_time: timeSchema,
  update_time: timeSchema,
  active_flag: z.boolean().nullish(),
})

/** Заметка Pipedrive в виде CRM. */
export interface PdNote {
  pipedriveId: number
  authorPipedriveId: number
  dealPipedriveId: number | null
  /** id лида Pipedrive (uuid); лид — сделка CRM по ссылке `lead` (тикет 17). */
  leadPipedriveId: string | null
  personPipedriveId: number | null
  organizationPipedriveId: number | null
  /** HTML Pipedrive как есть, до очистки. */
  content: string
  /** Удалена в Pipedrive (`active_flag = false`). */
  deleted: boolean
  createdAt: Date
  updatedAt: Date
}

/** Заметка Pipedrive v1 в вид CRM. */
export function toNote(raw: unknown): PdNote {
  const pd = parse(noteSchema, ENTITY, raw)
  const { createdAt, updatedAt } = pdTimes(ENTITY, pd.id, pd.add_time, pd.update_time)
  return {
    pipedriveId: pd.id,
    authorPipedriveId: pd.user_id,
    dealPipedriveId: pd.deal_id,
    leadPipedriveId: pd.lead_id?.trim() || null,
    personPipedriveId: pd.person_id,
    organizationPipedriveId: pd.org_id,
    content: pd.content ?? '',
    deleted: pd.active_flag === false,
    createdAt,
    updatedAt,
  }
}

/** Заметки Pipedrive: `GET /v1/notes` по страницам; `query` — например `updated_since` опроса. */
export async function fetchNotes(
  client: Pick<PipedriveClient, 'getAll'>,
  query?: Query,
): Promise<unknown[]> {
  return client.getAll('/v1/notes', query)
}

/** Пользователи, которые нужны записи заметок. */
export interface NoteSyncContext {
  db: Kysely<Database>
  /** Пользователи Pipedrive после `upsertUser` (users.ts): id Pipedrive → учётная запись. */
  users: ReadonlyMap<number, SyncedUser>
}

/**
 * Что стало с заметкой в проекте: `created`, `updated`; `unchanged` — версия не новее;
 * `trashed` — в корзине (удалена в Pipedrive или ушла в другой проект); `skipped` — удалена в
 * Pipedrive и копии нет, или заметка ни к чему не привязана; `blocked` — проблема, заметка не
 * тронута.
 */
export type NoteOutcome = 'created' | 'updated' | 'unchanged' | 'trashed' | 'skipped' | 'blocked'

export interface NoteWrite {
  /** Проект; null — проект не определён (PENDING_LINK). */
  projectId: string | null
  /** id заметки CRM; null — заметки нет. */
  id: string | null
  outcome: NoteOutcome
}

const noteKey = (projectId: string | null, pipedriveId: number, code: string) => ({
  entity: ENTITY,
  pipedriveId,
  projectId,
  code,
})

/** Запись CRM, к которой привязана заметка: столбец заметки и id записи. */
interface Target {
  column: 'deal_id' | 'contact_id' | 'organization_id'
  id: string
}

/** Копия заметки проекта транзакции по ссылке (запись могла уйти из базы очисткой корзины). */
async function noteRow(trx: Transaction<Database>, pipedriveId: number, lock = false) {
  const id = await findLinked(trx, 'note', pipedriveId)
  if (id === null) return null
  const row = await trx
    .selectFrom('note')
    .select([
      'id',
      'updated_at',
      'deleted_at',
      'deal_id',
      'contact_id',
      'organization_id',
      'author_id',
      'text',
    ])
    .where('id', '=', id)
    .$if(lock, (qb) => qb.forUpdate())
    .executeTakeFirst()
  return row ?? null
}

type NoteRow = NonNullable<Awaited<ReturnType<typeof noteRow>>>

/** Живая (не в корзине) запись проекта транзакции по ссылке Pipedrive; нет — null. */
async function liveRecord(
  trx: Transaction<Database>,
  linkType: 'deal' | 'lead' | 'contact' | 'organization',
  pipedriveId: number | string,
): Promise<string | null> {
  const id = await findLinked(trx, linkType, pipedriveId)
  if (id === null) return null
  const table = linkType === 'lead' ? 'deal' : linkType
  const row = await trx
    .selectFrom(table)
    .select('id')
    .where('id', '=', id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  return row?.id ?? null
}

/**
 * Запись заметки в проекте транзакции: сделка, иначе сделка лида, иначе контакт (и только если
 * организация заметки, если она есть, тоже жива в проекте), иначе организация. null — записи
 * в проекте нет; `none` — заметка в Pipedrive ни к чему не привязана.
 */
async function targetIn(trx: Transaction<Database>, pd: PdNote): Promise<Target | null | 'none'> {
  const found = (column: Target['column'], id: string | null) =>
    id === null ? null : { column, id }
  if (pd.dealPipedriveId !== null) {
    return found('deal_id', await liveRecord(trx, 'deal', pd.dealPipedriveId))
  }
  if (pd.leadPipedriveId !== null) {
    return found('deal_id', await liveRecord(trx, 'lead', pd.leadPipedriveId))
  }
  const organizationId =
    pd.organizationPipedriveId === null
      ? null
      : await liveRecord(trx, 'organization', pd.organizationPipedriveId)
  if (pd.personPipedriveId !== null) {
    if (pd.organizationPipedriveId !== null && organizationId === null) return null
    return found('contact_id', await liveRecord(trx, 'contact', pd.personPipedriveId))
  }
  if (pd.organizationPipedriveId !== null) return found('organization_id', organizationId)
  return 'none'
}

/** Копия привязана к записи `target`. */
const attachedTo = (row: NoteRow, target: Target) => row[target.column] === target.id

/** Раздел API файла CRM по столбцу его записи (путь картинки заметки). */
const FILE_RECORD: Record<Target['column'], NoteImageRecord> = {
  deal_id: 'deals',
  contact_id: 'contacts',
  organization_id: 'organizations',
}

/**
 * Пути файлов CRM (`/v1/{deals|contacts|organizations}/<запись>/files/<файл>`) для id файлов
 * Pipedrive `pdFileIds` — по ссылкам `file` в проекте транзакции (тикет 20). Нет ссылки или
 * файла — id в ответе нет. Файл ли это проекта и картинка ли он, решает очистка
 * (findNoteImages), а не этот поиск.
 */
async function crmFileSources(
  trx: Transaction<Database>,
  pdFileIds: readonly number[],
): Promise<Map<number, string>> {
  if (pdFileIds.length === 0) return new Map()
  const { rows } = await sql<{
    external_id: string
    id: string
    deal_id: string | null
    contact_id: string | null
    organization_id: string | null
  }>`
    select l.external_id, f.id, f.deal_id, f.contact_id, f.organization_id
    from external_link l
    join file f on f.id::text = l.entity_id and f.project_id = l.project_id
    where l.entity_type = 'file'
      and l.source = ${PIPEDRIVE_SOURCE}
      and l.external_id in (${sql.join(pdFileIds.map(String))})
  `.execute(trx)
  const sources = new Map<number, string>()
  for (const row of rows) {
    const column = (['deal_id', 'contact_id', 'organization_id'] as const).find(
      (c) => row[c] !== null,
    )
    if (column === undefined) continue
    const src = noteImageSrc({
      record: FILE_RECORD[column],
      recordId: row[column] ?? '',
      fileId: row.id,
    })
    sources.set(Number(row.external_id), src)
  }
  return sources
}

/**
 * Адрес в атрибуте `src` (абсолютный, http или https) — только адрес, без разбора HTML: что из
 * этого картинка, решает очистка. Без вложенных повторов — время линейно.
 */
const SRC_URL = /(\bsrc\s*=\s*["']?)(https?:\/\/[^\s"'<>]+)/gi

/**
 * HTML заметки Pipedrive, где адреса файлов Pipedrive в `src` заменены путями файлов CRM;
 * `pending` — какой-то файл ещё не перенесён (его адрес остался, очистка удалит картинку).
 */
async function withCrmImages(
  trx: Transaction<Database>,
  content: string,
): Promise<{ html: string; pending: boolean }> {
  const fileIds = new Set<number>()
  for (const match of content.matchAll(SRC_URL)) {
    const fileId = classifyImageUrl(match[2] ?? '').fileId
    if (fileId !== null) fileIds.add(fileId)
  }
  const sources = await crmFileSources(trx, [...fileIds])
  let pending = false
  const html = content.replace(SRC_URL, (whole, prefix: string, url: string) => {
    const fileId = classifyImageUrl(url).fileId
    if (fileId === null) return whole
    const src = sources.get(fileId)
    if (src === undefined) {
      pending = true
      return whole
    }
    return `${prefix}${src}`
  })
  return { html, pending }
}

/**
 * Текст заметки CRM из HTML Pipedrive `content` в проекте транзакции `projectId`: картинки —
 * файлы CRM (withCrmImages), затем цепочка записи заметки API (noteTextFromInput). `text` null —
 * текст не годится (NOTE_TEXT_INVALID). `pending` — есть картинки, ждущие перенос: исходный HTML
 * — в `pipedrive_unmapped`; пустой без них текст — PENDING_IMAGES_TEXT.
 */
async function noteText(
  trx: Transaction<Database>,
  projectId: string,
  content: string,
): Promise<{ text: string | null; pending: boolean }> {
  const { html, pending } = await withCrmImages(trx, content)
  const text = await noteTextFromInput(trx, projectId, html)
  if (text !== null || !pending) return { text, pending }
  return { text: await noteTextFromInput(trx, projectId, PENDING_IMAGES_TEXT), pending }
}

/**
 * Исходный HTML заметки в `pipedrive_unmapped` (`pending`) или его нет. Строка заметки без
 * исходного HTML снимается целиком: других разделов у заметки нет. В транзакции записи копии,
 * рядом с её ссылкой (очистка корзины стирает строки без живой ссылки, тикет 28).
 */
async function writeSourceHtml(
  trx: Transaction<Database>,
  pipedriveId: number,
  content: string,
  pending: boolean,
) {
  const pdId = String(pipedriveId)
  await writeUnmappedSection(trx, ENTITY, pdId, STANDARD_FIELDS_KEY, pending ? { content } : {})
  if (pending) return
  await trx
    .deleteFrom('pipedrive_unmapped')
    .where('entity_type', '=', ENTITY)
    .where('entity_id', '=', pdId)
    .where(sql<boolean>`data = '{}'::jsonb`)
    .execute()
}

/** Исходный HTML заметки, ждущий перенос картинок, в проекте транзакции; нет — null. */
async function pendingSourceHtml(
  trx: Transaction<Database>,
  pipedriveId: number,
): Promise<string | null> {
  const row = await trx
    .selectFrom('pipedrive_unmapped')
    .select(sql<unknown>`data -> ${STANDARD_FIELDS_KEY}::text ->> 'content'`.as('content'))
    .where('entity_type', '=', ENTITY)
    .where('entity_id', '=', String(pipedriveId))
    .executeTakeFirst()
  return typeof row?.content === 'string' ? row.content : null
}

/** Закрывает открытые проблемы заметки в проекте транзакции. */
async function resolveNoteIssues(trx: Transaction<Database>, pipedriveId: number) {
  await trx
    .updateTable('pipedrive_issue')
    .set({ resolved_at: sql`now()` })
    .where('entity', '=', ENTITY)
    .where('pipedrive_id', '=', String(pipedriveId))
    .where('code', '=', NOTE_TEXT_INVALID)
    .where('resolved_at', 'is', null)
    .execute()
}

/** Есть ли открытые проблемы заметки в проекте транзакции. */
async function hasNoteIssues(trx: Transaction<Database>, pipedriveId: number): Promise<boolean> {
  const row = await trx
    .selectFrom('pipedrive_issue')
    .select('id')
    .where('entity', '=', ENTITY)
    .where('pipedrive_id', '=', String(pipedriveId))
    .where('code', '=', NOTE_TEXT_INVALID)
    .where('resolved_at', 'is', null)
    .executeTakeFirst()
  return row !== undefined
}

/**
 * Копия уходит из проекта транзакции (удалена в Pipedrive или перенесена в другой проект). Копия
 * новее версии `updatedAt` — не трогается. Иначе — в корзину (без автора: удалила синхронизация),
 * её `updated_at` = `updatedAt`: более старая живая версия её не вернёт. `updatedAt` null
 * (удаление без версии, тикет 16) — время не меняется.
 */
async function retireCopy(
  trx: Transaction<Database>,
  row: NoteRow,
  updatedAt: Date | null,
): Promise<NoteOutcome> {
  if (updatedAt !== null && isNewer(row.updated_at, updatedAt)) return 'unchanged'
  const moved = await trx
    .updateTable('note')
    .set({ deleted_at: sql`now()`, deleted_by: null })
    .where('id', '=', row.id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  if (updatedAt !== null && isNewer(updatedAt, row.updated_at)) {
    await applySourceTimes(trx, 'note', row.id, { updated_at: updatedAt })
  }
  return Number(moved.numUpdatedRows) > 0 ? 'trashed' : 'unchanged'
}

/**
 * Заметка уходит из проекта `projectId` — своя транзакция. С `resolve` её проблемы там
 * закрываются (и когда копии нет), если копия не новее версии `updatedAt`.
 */
async function retireIn(
  db: Kysely<Database>,
  projectId: string,
  pipedriveId: number,
  updatedAt: Date | null,
  resolve: boolean,
): Promise<Omit<NoteWrite, 'projectId'>> {
  return withSyncProject(db, projectId, async (trx) => {
    const row = await noteRow(trx, pipedriveId, true)
    const outcome = row ? await retireCopy(trx, row, updatedAt) : 'skipped'
    const newer = row !== null && updatedAt !== null && isNewer(row.updated_at, updatedAt)
    if (resolve && !newer) await resolveNoteIssues(trx, pipedriveId)
    return { id: row?.id ?? null, outcome }
  })
}

/**
 * Итог записи в проекте заметки. `current` — там живая копия этой версии или новее: копии в
 * других проектах можно класть в корзину (перенос), в том числе повтором той же версии.
 */
type ProjectWrite = Omit<NoteWrite, 'projectId'> & { current: boolean }

/**
 * Заметка `pd` в проекте `projectId` (транзакция `withSyncProject`). Проверки — до первой записи:
 * заблокированная заметка ничего не меняет (участие автора тоже не заводится).
 */
async function writeNote(
  trx: Transaction<Database>,
  ctx: NoteSyncContext,
  projectId: string,
  pd: PdNote,
  issues: PendingIssues,
): Promise<ProjectWrite> {
  const row = await noteRow(trx, pd.pipedriveId, true)
  const target = await targetIn(trx, pd)
  const blocked = { id: row?.id ?? null, outcome: 'blocked', current: false } as const
  if (target === null || target === 'none') {
    // Связь пропала между проходом по проектам и записью.
    issues.raise.push({ ...noteKey(null, pd.pipedriveId, PENDING_LINK), blocking: true })
    return blocked
  }
  if (row && !isNewer(pd.updatedAt, row.updated_at)) {
    const live = row.deleted_at === null
    // Та же версия доделывает перенос к другой записи; более старая ничего не трогает.
    if (!live || !sameTime(pd.updatedAt, row.updated_at) || attachedTo(row, target)) {
      return { id: row.id, outcome: 'unchanged', current: live }
    }
  }

  const { text, pending } = await noteText(trx, projectId, pd.content)
  const textKey = noteKey(projectId, pd.pipedriveId, NOTE_TEXT_INVALID)
  if (text === null) {
    issues.raise.push({ ...textKey, blocking: true })
    return blocked
  }
  const author = await ensureOwner(trx, projectId, pd.authorPipedriveId, ctx.users, issues)
  if (author.blocked || author.ownerId === null) return blocked

  let id: string
  let outcome: NoteOutcome
  if (row && attachedTo(row, target) && row.author_id === author.ownerId) {
    id = row.id
    outcome = 'updated'
    await trx
      .updateTable('note')
      .set({ text, deleted_at: null, deleted_by: null, deleted_by_api_key_id: null })
      .where('id', '=', id)
      .execute()
  } else {
    // Запись или автор заметки сменились: у роли приложения нет права их менять — прежняя копия
    // этого проекта уступает место новой (ссылка переводится на неё).
    if (row) await trx.deleteFrom('note').where('id', '=', row.id).execute()
    const inserted = await trx
      .insertInto('note')
      .values({
        project_id: projectId,
        deal_id: target.column === 'deal_id' ? target.id : null,
        contact_id: target.column === 'contact_id' ? target.id : null,
        organization_id: target.column === 'organization_id' ? target.id : null,
        text,
        author_id: author.ownerId,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    id = inserted.id
    outcome = row ? 'updated' : 'created'
    await relink(trx, 'note', id, pd.pipedriveId)
  }
  await writeSourceHtml(trx, pd.pipedriveId, pd.content, pending)
  await applySourceTimes(trx, 'note', id, { created_at: pd.createdAt, updated_at: pd.updatedAt })
  issues.resolve.push(textKey)
  return { id, outcome, current: true }
}

/** Проект заметки из проектов, где жива её запись: ALPI, если он среди них, иначе первый. */
async function chooseProject(db: Kysely<Database>, candidates: string[]): Promise<string | null> {
  if (candidates.length <= 1) return candidates[0] ?? null
  const alpi = await db
    .selectFrom('project')
    .select('id')
    .where('code', '=', DEFAULT_PROJECT_CODE)
    .executeTakeFirst()
  return alpi && candidates.includes(alpi.id) ? alpi.id : (candidates[0] ?? null)
}

/**
 * Пишет заметку Pipedrive `raw` (запись `GET /v1/notes`) в проект её записи — своя транзакция
 * `withSyncProject`, затем проблемы. Удалённая (`active_flag = false`) — в корзину во всех
 * проектах с копией. Ушла в другой проект — там пишется, в остальных, когда в новом живая копия
 * этой версии, — в корзину. Сделки, контакты и организации пишутся раньше заметок (spec.md,
 * порядок зависимостей).
 */
export async function upsertNote(ctx: NoteSyncContext, raw: unknown): Promise<NoteWrite[]> {
  const pd = toNote(raw)
  if (pd.deleted) return deleteNote(ctx.db, pd.pipedriveId, pd.updatedAt)

  // Один проход по проектам: копии заметки, её запись и открытые проблемы.
  const seen: { projectId: string; row: NoteRow | null; target: boolean; issues: boolean }[] = []
  let attached = true
  for (const projectId of await projectIds(ctx.db)) {
    const state = await withProject(ctx.db, projectId, async (trx) => {
      const target = await targetIn(trx, pd)
      if (target === 'none') attached = false
      return {
        projectId,
        row: await noteRow(trx, pd.pipedriveId),
        target: target !== null && target !== 'none',
        issues: await hasNoteIssues(trx, pd.pipedriveId),
      }
    })
    seen.push(state)
  }
  if (!attached) return [{ projectId: null, id: null, outcome: 'skipped' }]

  const projectId = await chooseProject(
    ctx.db,
    seen.filter((s) => s.target).map((s) => s.projectId),
  )
  if (projectId === null) {
    await flushIssues(ctx.db, {
      raise: [{ ...noteKey(null, pd.pipedriveId, PENDING_LINK), blocking: true }],
      resolve: [],
    })
    return [{ projectId: null, id: null, outcome: 'blocked' }]
  }
  const others = seen.filter((s) => s.projectId !== projectId)
  // Копия в другом проекте новее этой версии — версия устаревшая: не пишется, иначе живых копий
  // было бы две.
  if (others.some((s) => s.row !== null && isNewer(s.row.updated_at, pd.updatedAt))) {
    const own = seen.find((s) => s.projectId === projectId)?.row ?? null
    return [{ projectId, id: own?.id ?? null, outcome: 'unchanged' }]
  }

  // Запись заметки нашлась — связь есть (writeNote поднимет проблему снова, если она пропала).
  const issues = newIssues()
  issues.resolve.push(noteKey(null, pd.pipedriveId, PENDING_LINK))
  const { current, ...write } = await withSyncProject(ctx.db, projectId, (trx) =>
    writeNote(trx, ctx, projectId, pd, issues),
  )
  await flushIssues(ctx.db, issues)
  const writes: NoteWrite[] = [{ projectId, ...write }]
  if (!current) return writes

  // В проекте заметки живая копия этой версии — копии в других проектах в корзину, и при повторе
  // той же версии (прерванный перенос доделывается). Проблемы других проектов закрывает только
  // состоявшаяся запись: повтор без записи не закрывает проблемы более новой версии.
  const written = write.outcome === 'created' || write.outcome === 'updated'
  for (const other of others) {
    if (other.row === null && !(written && other.issues)) continue
    const retired = await retireIn(ctx.db, other.projectId, pd.pipedriveId, pd.updatedAt, written)
    if (retired.id !== null) writes.push({ projectId: other.projectId, ...retired })
  }
  return writes
}

/**
 * Заметка удалена в Pipedrive: во всех проектах копии — в корзину (retireIn), проблемы заметки
 * закрываются и там, где копии нет. Итог — по проектам с копией; копии нигде нет — `skipped`.
 */
async function deleteNote(
  db: Kysely<Database>,
  pipedriveId: number,
  updatedAt: Date | null,
): Promise<NoteWrite[]> {
  await flushIssues(db, { raise: [], resolve: [noteKey(null, pipedriveId, PENDING_LINK)] })
  const writes: NoteWrite[] = []
  for (const projectId of await projectIds(db)) {
    const retired = await retireIn(db, projectId, pipedriveId, updatedAt, true)
    if (retired.id !== null) writes.push({ projectId, ...retired })
  }
  return writes.length > 0 ? writes : [{ projectId: null, id: null, outcome: 'skipped' }]
}

/**
 * Удаление заметки в Pipedrive без её записи (тикет 16: ночная сверка по набору id — удалённые
 * заметки списком не приходят): копии во всех проектах — в корзину, ссылка остаётся, проблемы
 * заметки закрываются. `updatedAt` — время удаления, если известно: копия новее его не
 * трогается. Возвращает проекты, где копия ушла в корзину.
 */
export async function trashLinked(
  db: Kysely<Database>,
  pipedriveId: number,
  updatedAt: Date | null = null,
): Promise<string[]> {
  const writes = await deleteNote(db, pipedriveId, updatedAt)
  return writes.flatMap((w) => (w.outcome === 'trashed' && w.projectId ? [w.projectId] : []))
}

/**
 * Пересобирает заметку Pipedrive `pipedriveId`, чей исходный HTML ждёт перенос картинок в
 * `pipedrive_unmapped` (тикет 20 — после переноса файла): в каждом проекте с живой копией текст
 * строится заново из исходного HTML с текущими ссылками `file`; все картинки на месте — строка
 * `pipedrive_unmapped` снимается. Время копии (`updated_at` Pipedrive) не меняется. Своя
 * транзакция `withSyncProject` на проект.
 */
export async function convertNote(db: Kysely<Database>, pipedriveId: number): Promise<NoteWrite[]> {
  const writes: NoteWrite[] = []
  for (const projectId of await projectIds(db)) {
    const write = await withSyncProject(db, projectId, async (trx) => {
      const row = await noteRow(trx, pipedriveId, true)
      if (row === null || row.deleted_at !== null) return null
      const content = await pendingSourceHtml(trx, pipedriveId)
      if (content === null) return { id: row.id, outcome: 'unchanged' as const }
      const { text, pending } = await noteText(trx, projectId, content)
      // Исходный HTML уже проходил запись (иначе его бы здесь не было): текст не годится, только
      // если изменились пределы — прежний текст остаётся.
      if (text === null) return { id: row.id, outcome: 'unchanged' as const }
      if (text !== row.text) {
        await trx.updateTable('note').set({ text }).where('id', '=', row.id).execute()
      }
      await writeSourceHtml(trx, pipedriveId, content, pending)
      return {
        id: row.id,
        outcome: text === row.text ? ('unchanged' as const) : ('updated' as const),
      }
    })
    if (write) writes.push({ projectId, ...write })
  }
  return writes
}
