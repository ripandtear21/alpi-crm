import { randomUUID } from 'node:crypto'
import { type Database, withProject } from '@alpi/db'
import { type Kysely, sql, type Transaction } from 'kysely'
import { z } from 'zod'
import { MAX_FILE_BYTES, readFileName } from '../files/files.ts'
import { detectContentType, SNIFF_BYTES } from '../files/sniff.ts'
import { PipedriveRedirect, type PipedriveSyncClient } from '../pipedrive-filters/client.ts'
import { type FileStorage, objectKey } from '../storage/storage.ts'
import { applySourceTimes, withSyncProject } from './context.ts'
import { isNotFound } from './entities.ts'
import { STANDARD_FIELDS_KEY } from './fields.ts'
import {
  authorMember,
  DAILY_TOKENS,
  failureCode,
  HISTORY_FAILURE_STREAK,
  isFatal,
  PIPEDRIVE_DOWN_CODE,
  PipedriveNotResponding,
  pipedriveAnswers,
  syncedUsers,
} from './history.ts'
import {
  HISTORY_MAX_ATTEMPTS,
  type HistoryFailure,
  historyState,
  readBackfillState,
  updateBackfillState,
} from './history-state.ts'
import { flushIssues, newIssues } from './issues.ts'
import { currentProject, findLinked, link, PIPEDRIVE_SOURCE } from './links.ts'
import { chooseProject, convertNote, liveRecord, noteImageFileIds } from './notes.ts'
import { optionalIdSchema, pdTime, pipedriveIdSchema, timeSchema } from './pd-schema.ts'
import { isPipedriveStop, mirrorProjects, readCursors } from './poll.ts'
import type { SyncedUser } from './users.ts'

// Файлы Pipedrive (тикет crm-pipedrive-sync/20; решение владельца 2026-12-04 по вопросу В3 —
// сами файлы фоном до перехода; В5 — доля бюджета; ADR 0008).
//
// - Файл Pipedrive (`GET /v1/files`, `/v1/files/{id}`) → строка `file` CRM: имя (только для
//   показа — readFileName загрузки CRM: без пути, без управляющих символов, не длиннее 255; не
//   годится — `pipedrive-<id>`), тип — по содержимому (detectContentType загрузки CRM, тип из
//   Pipedrive не читается; не из разрешённых — `application/octet-stream`: файл всё равно отдаётся
//   только вложением, files/files.ts), размер — прочитанные байты, автор — участник проекта
//   (authorMember, history.ts), `created_at` — из Pipedrive (applySourceTimes). Ссылка `file`
//   (id Pipedrive → id файла CRM) — в той же транзакции: повтор не скачивает файл заново.
// - Запись — к живой копии сделки (и сделки лида), иначе контакта, иначе организации, в
//   проекте зеркала, где эта копия есть (несколько — ALPI, chooseProject); первая ссылка решает,
//   как у заметок: её копии нет — отказ PENDING_LINK, повтор следующим запуском. Файл без них, но
//   с заметкой (`note_id`) — к записи заметки. Только задача или товар — не переносится
//   (`no_target`: в CRM файлы есть только у сделок, контактов и организаций).
// - Путь на диске — только ключ хранилища `<id проекта>/<id файла CRM>` (objectKey); имя из
//   Pipedrive в путь не попадает.
// - Скачивание — только `GET /v1/files/{id}/download` клиентом с токеном в заголовке (client.ts:
//   перенаправление — только на https-адрес Pipedrive, токен — только хосту API). Адреса из
//   данных (картинки заметок, ссылки Google Drive) не запрашиваются.
// - Предел — MAX_FILE_BYTES загрузки CRM: размер из списка, Content-Length или прочитанные байты
//   больше — не блокирующая проблема FILE_TOO_LARGE, файл остаётся записью-ссылкой. Тело идёт
//   потоком в хранилище; превышение обрывает поток, недописанный объект хранилище удаляет.
// - Запись-ссылка — файл, который не скачивается: Google Drive и другие внешние места хранения
//   (`remote_location` не `s3`), FILE_TOO_LARGE, пустой. Лежит в `pipedrive_unmapped` записи CRM
//   файла (раздел FILES_KEY: id файла Pipedrive → имя, причина, адрес внешнего файла), рядом с её
//   ссылкой: очистка корзины (тикет 28) её не стирает, пока запись жива.
// - Запись — withSyncProject: deal_touch не сдвигает «Час оновлення» сделки; событий и журнала
//   нет. Перед каждым файлом — список проектов зеркала заново, и в транзакции записи — флаг
//   зеркала проекта ещё раз: проект, вышедший из зеркала за время запуска, записей не получает.
// - Картинки заметок — раньше остальных файлов: заметки, чей исходный HTML ждёт перенос картинок
//   (`pipedrive_unmapped`, тикет 14), — файлы из адресов их `img` (noteImageFileIds), к записи
//   заметки в её проекте; затем заметка пересобирается (convertNote). Картинка-ссылка или
//   FILE_TOO_LARGE — исходный HTML остаётся.
// - Фоновая задача (jobs.ts, после истории сделок в той же задаче): картинки заметок → повтор
//   отказов → новые и изменённые файлы с прошлого запуска (`/v1/recents?items=file`) → проход
//   списка от новых к старым (`sort=update_time DESC`, по FILES_PAGE), место — в
//   `pipedrive_cursor.backfill_state` строки FILES_STATE_ENTITY. Предел — доля суток
//   (PIPEDRIVE_SYNC_BACKGROUND_SHARE) за вычетом расхода истории тех же суток.
// - Отказ по файлу (ответ Pipedrive, база, автор не сопоставлен) — в `failures` с кодом и числом
//   попыток, повтор следующим запуском, не больше HISTORY_MAX_ATTEMPTS. Обрыв запуска — только
//   остановка расхода, 401, 429, сеть, база (isFatal) и серия отказов «Pipedrive не отвечает»
//   (HISTORY_FAILURE_STREAK подряд и проверочное скачивание последнего удачного файла не прошло):
//   попытки серии не засчитываются.

/** Строка `pipedrive_cursor` с состоянием переноса файлов (её `{done, total}` читает status.ts). */
export const FILES_STATE_ENTITY = 'file'

/** Файлов на страницу списка `/v1/files` и `/v1/recents`. */
export const FILES_PAGE = 100

/** Раздел `pipedrive_unmapped.data` записи CRM с записями-ссылками её файлов. */
export const FILES_KEY = 'files'

/** Не блокирующая проблема: файл больше предела загрузки CRM, остался записью-ссылкой. */
export const FILE_TOO_LARGE = 'FILE_TOO_LARGE'

/** Тип, когда содержимое не из разрешённых загрузкой CRM: отдаётся только вложением. */
export const OCTET_STREAM = 'application/octet-stream'

/** Длиннее — адрес внешнего файла в запись-ссылку не пишется. */
const MAX_URL_LENGTH = 2000

/** Длина очереди повтора самое большее. */
const FILES_RETRY_LIMIT = 1000

/** Заметок, ждущих картинки, за одно чтение базы. */
const NOTES_BATCH = 200

/**
 * Запас окна `/v1/recents`: следующий запуск читает изменения с начала этого минус запас
 * (часы CRM и Pipedrive расходятся); повтор уже перенесённого не скачивает его заново.
 */
const RECENTS_MARGIN_MS = 5 * 60 * 1000

// ─── Файл Pipedrive ──────────────────────────────────────────────────────────────────────────

const fileSchema = z.object({
  id: pipedriveIdSchema,
  user_id: optionalIdSchema,
  deal_id: optionalIdSchema,
  person_id: optionalIdSchema,
  org_id: optionalIdSchema,
  lead_id: z.string().max(100).nullish(),
  note_id: optionalIdSchema,
  file_name: z.string().nullish(),
  name: z.string().nullish(),
  file_size: z.number().nonnegative().nullish(),
  remote_location: z.string().nullish(),
  url: z.string().nullish(),
  add_time: timeSchema,
  active_flag: z.boolean().nullish(),
})

/** Файл Pipedrive в виде CRM. */
export interface PdFile {
  pipedriveId: number
  authorPipedriveId: number | null
  dealPipedriveId: number | null
  leadPipedriveId: string | null
  personPipedriveId: number | null
  organizationPipedriveId: number | null
  notePipedriveId: number | null
  /** Имя для показа (readFileName), не путь. */
  name: string
  /** Размер по списку Pipedrive; null — не сообщён. */
  size: number | null
  /** Внешнее место хранения (`remote_location`, не `s3`): файл не скачивается. */
  remote: string | null
  /** Адрес внешнего файла (только https, только для записи-ссылки; не запрашивается). */
  url: string | null
  createdAt: Date | null
  deleted: boolean
}

/** Файл Pipedrive (`/v1/files`) в вид CRM; не той формы — null. */
export function toPdFile(raw: unknown): PdFile | null {
  const parsed = fileSchema.safeParse(raw)
  if (!parsed.success) return null
  const pd = parsed.data
  const location = pd.remote_location?.trim().toLowerCase() || null
  const remote = location !== null && location !== 's3' ? location.slice(0, 50) : null
  return {
    pipedriveId: pd.id,
    authorPipedriveId: pd.user_id,
    dealPipedriveId: pd.deal_id,
    leadPipedriveId: pd.lead_id?.trim() || null,
    personPipedriveId: pd.person_id,
    organizationPipedriveId: pd.org_id,
    notePipedriveId: pd.note_id,
    name: readFileName(pd.file_name ?? pd.name ?? undefined) ?? `pipedrive-${pd.id}`,
    size: pd.file_size ?? null,
    remote,
    url: remote === null ? null : httpsUrl(pd.url),
    createdAt: pdTime(pd.add_time),
    deleted: pd.active_flag === false,
  }
}

/** Адрес https не длиннее MAX_URL_LENGTH; иначе null. */
function httpsUrl(raw: string | null | undefined): string | null {
  if (!raw || raw.length > MAX_URL_LENGTH) return null
  try {
    return new URL(raw).protocol === 'https:' ? raw : null
  } catch {
    return null
  }
}

// ─── Куда пишется файл ───────────────────────────────────────────────────────────────────────

/** Вид записи Pipedrive, к которой привязан файл (и у чьей строки `pipedrive_unmapped` ссылка). */
type ParentType = 'deal' | 'lead' | 'contact' | 'organization' | 'note'

type TargetColumn = 'deal_id' | 'contact_id' | 'organization_id'

const COLUMN_TABLE = {
  deal_id: 'deal',
  contact_id: 'contact',
  organization_id: 'organization',
} as const satisfies Record<TargetColumn, string>

/** Запись CRM файла: проект, столбец и id записи, и запись Pipedrive для записи-ссылки. */
export interface FileTarget {
  projectId: string
  column: TargetColumn
  recordId: string
  parent: { type: ParentType; pdId: string }
}

/** Что нужно переносу файлов на весь запуск. */
export interface FilesContext {
  db: Kysely<Database>
  storage: FileStorage
  /** Проекты зеркала: задача обновляет перед каждым файлом. */
  projects: ReadonlySet<string>
  users: ReadonlyMap<number, SyncedUser>
  /** Участник проекта для автора: `<проект>:<id Pipedrive>` → `user.id` или null. */
  members: Map<string, string | null>
}

/**
 * Отказ по файлу без ошибки Pipedrive или базы: код — в `failures`. Поле — `reason`, не `code`:
 * `code` ошибки читается как SQLSTATE (sqlState, isFatal).
 */
export class FileRefused extends Error {
  override name = 'FileRefused'
  readonly reason: string
  constructor(reason: string) {
    super(`файл Pipedrive не записан: ${reason}`)
    this.reason = reason
  }
}

/** Живые копии записи Pipedrive вида `type` в проектах зеркала. */
async function liveCopies(
  ctx: FilesContext,
  type: Exclude<ParentType, 'note'>,
  pdId: number | string,
): Promise<{ projectId: string; recordId: string }[]> {
  const copies: { projectId: string; recordId: string }[] = []
  for (const projectId of [...ctx.projects].sort()) {
    const recordId = await withProject(ctx.db, projectId, (trx) => liveRecord(trx, type, pdId))
    if (recordId !== null) copies.push({ projectId, recordId })
  }
  return copies
}

/** Живая заметка Pipedrive `pdNoteId` в проектах зеркала: проект и её запись. */
async function noteTarget(ctx: FilesContext, pdNoteId: number): Promise<FileTarget | null> {
  for (const projectId of [...ctx.projects].sort()) {
    const { rows } = await withProject(ctx.db, projectId, (trx) =>
      sql<{ deal_id: string | null; contact_id: string | null; organization_id: string | null }>`
        select n.deal_id, n.contact_id, n.organization_id
        from external_link l
        join note n on n.id::text = l.entity_id and n.project_id = l.project_id
        where l.entity_type = 'note' and l.source = ${PIPEDRIVE_SOURCE}
          and l.external_id = ${String(pdNoteId)} and n.deleted_at is null
      `.execute(trx),
    )
    const target = rows[0] ? recordOfNote(projectId, rows[0], String(pdNoteId)) : null
    if (target) return target
  }
  return null
}

/** Запись заметки (сделка, контакт или организация) как запись файла. */
function recordOfNote(
  projectId: string,
  row: { deal_id: string | null; contact_id: string | null; organization_id: string | null },
  pdNoteId: string,
): FileTarget | null {
  const column = (['deal_id', 'contact_id', 'organization_id'] as const).find(
    (c) => row[c] !== null,
  )
  if (column === undefined) return null
  return {
    projectId,
    column,
    recordId: row[column] ?? '',
    parent: { type: 'note', pdId: pdNoteId },
  }
}

/**
 * Запись CRM файла `pd`: сделка, сделка лида, контакт, организация — первая ссылка, что есть у
 * файла, решает (её копии нет — PENDING_LINK); без них — запись заметки; ни к чему — null.
 */
export async function fileTarget(ctx: FilesContext, pd: PdFile): Promise<FileTarget | null> {
  const refs: [Exclude<ParentType, 'note'>, TargetColumn, number | string | null][] = [
    ['deal', 'deal_id', pd.dealPipedriveId],
    ['lead', 'deal_id', pd.leadPipedriveId],
    ['contact', 'contact_id', pd.personPipedriveId],
    ['organization', 'organization_id', pd.organizationPipedriveId],
  ]
  for (const [type, column, pdId] of refs) {
    if (pdId === null) continue
    const copies = await liveCopies(ctx, type, pdId)
    const projectId = await chooseProject(
      ctx.db,
      copies.map((c) => c.projectId),
    )
    const copy = copies.find((c) => c.projectId === projectId)
    if (!copy) throw new FileRefused('PENDING_LINK')
    return { ...copy, column, parent: { type, pdId: String(pdId) } }
  }
  if (pd.notePipedriveId !== null) return noteTarget(ctx, pd.notePipedriveId)
  return null
}

// ─── Запись ──────────────────────────────────────────────────────────────────────────────────

/** Проект транзакции всё ещё в зеркале Pipedrive. */
async function inMirror(trx: Transaction<Database>, projectId: string): Promise<boolean> {
  const row = await trx
    .selectFrom('project')
    .select('pipedrive_mirror')
    .where('id', '=', projectId)
    .executeTakeFirst()
  return row?.pipedrive_mirror === true
}

/**
 * Файл Pipedrive `pdFileId` уже перенесён в проект записи `target`: есть ссылка `file` (файл мог
 * уйти в корзину или быть удалён в CRM — заново не скачивается) или запись-ссылка у записи.
 */
async function alreadyDone(
  ctx: FilesContext,
  target: FileTarget,
  pdFileId: number,
): Promise<boolean> {
  return withProject(ctx.db, target.projectId, async (trx) => {
    if ((await findLinked(trx, 'file', pdFileId)) !== null) return true
    const row = await trx
      .selectFrom('pipedrive_unmapped')
      .select('id')
      .where('entity_type', '=', target.parent.type)
      .where('entity_id', '=', target.parent.pdId)
      .where(sql<boolean>`data -> ${FILES_KEY}::text ? ${String(pdFileId)}::text`)
      .executeTakeFirst()
    return row !== undefined
  })
}

/** Почему файл остался записью-ссылкой. */
export type LinkReason = 'remote' | 'too_large' | 'empty'

/**
 * Запись-ссылка файла `pd` у записи `target` (раздел FILES_KEY её строки `pipedrive_unmapped`;
 * другие файлы и разделы строки остаются). Проект вышел из зеркала — не пишется (false).
 * FILE_TOO_LARGE — не блокирующая проблема файла в проекте.
 */
async function writeLink(
  ctx: FilesContext,
  target: FileTarget,
  pd: PdFile,
  reason: LinkReason,
): Promise<boolean> {
  const entry = JSON.stringify({
    name: pd.name,
    reason,
    ...(pd.remote === null ? {} : { remote: pd.remote, url: pd.url }),
    ...(pd.size === null ? {} : { size: pd.size }),
  })
  const files = sql`jsonb_build_object(${String(pd.pipedriveId)}::text, ${entry}::jsonb)`
  const written = await withSyncProject(ctx.db, target.projectId, async (trx) => {
    if (!(await inMirror(trx, target.projectId))) return false
    await sql`
      insert into pipedrive_unmapped (project_id, entity_type, entity_id, data)
      values (${currentProject}, ${target.parent.type}, ${target.parent.pdId},
        jsonb_build_object(${FILES_KEY}::text, ${files}))
      on conflict (project_id, entity_type, entity_id) do update set
        data = pipedrive_unmapped.data || jsonb_build_object(${FILES_KEY}::text,
          coalesce(pipedrive_unmapped.data -> ${FILES_KEY}::text, '{}'::jsonb)
            || (excluded.data -> ${FILES_KEY}::text)),
        updated_at = now()
    `.execute(trx)
    return true
  })
  if (written && reason === 'too_large') {
    const issues = newIssues()
    issues.raise.push({
      entity: 'file',
      pipedriveId: pd.pipedriveId,
      projectId: target.projectId,
      code: FILE_TOO_LARGE,
      blocking: false,
    })
    await flushIssues(ctx.db, issues)
  }
  return written
}

class TooLarge extends Error {}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0))
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

/** Объект в хранилище: id файла CRM, ключ, тип по содержимому и размер. */
interface Stored {
  id: string
  key: string
  contentType: string
  size: number
}

/**
 * Скачивание файла `pd` в хранилище под ключом `<проект>/<новый id>`: больше MAX_FILE_BYTES (по
 * Content-Length или по прочитанному) — `too_large`, пустой — `empty`, объекта нет. 404/410 —
 * ошибка клиента (isNotFound).
 */
async function download(
  ctx: FilesContext,
  client: FilesClient,
  projectId: string,
  pd: PdFile,
): Promise<Stored | 'too_large' | 'empty'> {
  const answer = await client.download(`/v1/files/${pd.pipedriveId}/download`)
  if (answer.length !== null && answer.length > MAX_FILE_BYTES) {
    await answer.cancel()
    return 'too_large'
  }
  const id = randomUUID()
  const key = objectKey(projectId, id)
  let size = 0
  const head: Uint8Array[] = []
  let headBytes = 0
  async function* limited(): AsyncGenerator<Uint8Array> {
    for await (const chunk of answer.body) {
      size += chunk.byteLength
      if (size > MAX_FILE_BYTES) throw new TooLarge()
      if (headBytes < SNIFF_BYTES) {
        head.push(chunk)
        headBytes += chunk.byteLength
      }
      yield chunk
    }
  }
  try {
    await ctx.storage.put(key, limited())
  } catch (error) {
    if (error instanceof TooLarge) return 'too_large'
    throw error
  }
  if (size === 0) {
    await ctx.storage.delete(key)
    return 'empty'
  }
  const contentType =
    detectContentType(concat(head).subarray(0, SNIFF_BYTES), pd.name) ?? OCTET_STREAM
  return { id, key, contentType, size }
}

/**
 * Строка `file` и ссылка `file` для скачанного объекта — транзакция проекта записи с флагом
 * синхронизации. Перед записью — флаг зеркала проекта и живая запись (FOR SHARE: её не сольют и не
 * уберут в корзину до конца транзакции). Ссылка уже есть — `exists`.
 */
async function writeFile(
  ctx: FilesContext,
  target: FileTarget,
  pd: PdFile,
  stored: Stored,
  authorId: string,
): Promise<'downloaded' | 'exists' | 'no_target' | 'no_mirror'> {
  return withSyncProject(ctx.db, target.projectId, async (trx) => {
    if (!(await inMirror(trx, target.projectId))) return 'no_mirror'
    const alive = await trx
      .selectFrom(COLUMN_TABLE[target.column])
      .select('id')
      .where('id', '=', target.recordId)
      .where('deleted_at', 'is', null)
      .forShare()
      .executeTakeFirst()
    if (!alive) return 'no_target'
    if ((await findLinked(trx, 'file', pd.pipedriveId)) !== null) return 'exists'
    await trx
      .insertInto('file')
      .values({
        id: stored.id,
        project_id: target.projectId,
        deal_id: target.column === 'deal_id' ? target.recordId : null,
        contact_id: target.column === 'contact_id' ? target.recordId : null,
        organization_id: target.column === 'organization_id' ? target.recordId : null,
        name: pd.name,
        content_type: stored.contentType,
        size: stored.size,
        storage_key: stored.key,
        author_id: authorId,
      })
      .execute()
    await link(trx, 'file', stored.id, pd.pipedriveId)
    if (pd.createdAt !== null) {
      await applySourceTimes(trx, 'file', stored.id, { created_at: pd.createdAt })
    }
    return 'downloaded'
  })
}

/**
 * Исход переноса файла: `downloaded` — скачан и записан; `link` — запись-ссылка; `exists` — уже
 * перенесён; `no_target` — не к чему привязать; `deleted` — удалён в Pipedrive; `not_found` —
 * Pipedrive его больше не отдаёт; `no_mirror` — проект вышел из зеркала.
 */
export type FileOutcome =
  | 'downloaded'
  | 'link'
  | 'exists'
  | 'no_target'
  | 'deleted'
  | 'not_found'
  | 'no_mirror'

/**
 * Перенос файла `pd` к записи `target`: уже перенесён — ничего; внешний, больше предела или пустой
 * — запись-ссылка; иначе скачивание и запись. Автор не сопоставлен — FileRefused UNKNOWN_USER (до
 * скачивания: токены не тратятся).
 */
export async function transferFile(
  ctx: FilesContext,
  client: FilesClient,
  pd: PdFile,
  target: FileTarget,
): Promise<FileOutcome> {
  if (await alreadyDone(ctx, target, pd.pipedriveId)) return 'exists'
  const linkAs = async (reason: LinkReason): Promise<FileOutcome> =>
    (await writeLink(ctx, target, pd, reason)) ? 'link' : 'no_mirror'
  if (pd.remote !== null) return linkAs('remote')
  if (pd.size !== null && pd.size > MAX_FILE_BYTES) return linkAs('too_large')
  const authorId =
    pd.authorPipedriveId === null
      ? null
      : await authorMember(ctx, target.projectId, pd.authorPipedriveId)
  if (authorId === null) throw new FileRefused('UNKNOWN_USER')
  let stored: Awaited<ReturnType<typeof download>>
  try {
    stored = await download(ctx, client, target.projectId, pd)
  } catch (error) {
    if (isNotFound(error)) return 'not_found'
    throw error
  }
  if (stored === 'too_large') return linkAs('too_large')
  if (stored === 'empty') return linkAs('empty')
  let outcome: Awaited<ReturnType<typeof writeFile>>
  try {
    outcome = await writeFile(ctx, target, pd, stored, authorId)
  } catch (error) {
    await ctx.storage.delete(stored.key)
    throw error
  }
  if (outcome !== 'downloaded') await ctx.storage.delete(stored.key)
  return outcome
}

// ─── Состояние ───────────────────────────────────────────────────────────────────────────────

/** Итог последнего запуска (для страницы состояния). */
export interface FilesLastRun {
  at: string
  status: string
  files: Record<string, number>
  failed: number
  spent: number
}

/** `pipedrive_cursor.backfill_state` строки FILES_STATE_ENTITY. */
export interface FilesState {
  /** Начало страницы прохода в работе (`start` списка); null — проход не начинался. */
  start: number | null
  /** Проход дошёл до самого старого файла. */
  complete: boolean
  /** Сколько позиций списка проход прочитал (после конца прохода — все файлы Pipedrive). */
  listed: number
  /** С какого времени читать `/v1/recents` (ISO); null — ещё ни одного запуска. */
  since: string | null
  /** Файлы на повтор (id Pipedrive). */
  retry: number[]
  /** Отказы: id → код и попытки; HISTORY_MAX_ATTEMPTS и больше — не повторяются. */
  failures: Record<string, HistoryFailure>
  /** Файл в работе: оборванный запуском — в начало `retry`. */
  inFlight: number | null
  /** Сутки (UTC) и израсходованные за них токены задачи. */
  day: string | null
  spent: number
  /** Перенесено (скачано или записано ссылкой) в проектах зеркала и всего (status.ts). */
  done: number
  total: number
  lastRun: FilesLastRun | null
  /** Последний скачанный файл: его скачивание проверяет Pipedrive после серии отказов. */
  lastGoodFile: number | null
}

const failureSchema = z.object({ code: z.string(), attempts: z.number().int().positive() })

const stateSchema = z.object({
  start: z.number().int().nonnegative().nullable().catch(null),
  complete: z.boolean().catch(false),
  listed: z.number().int().nonnegative().catch(0),
  since: z.string().nullable().catch(null),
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
      files: z.record(z.string(), z.number()),
      failed: z.number(),
      spent: z.number(),
    })
    .nullable()
    .catch(null),
  lastGoodFile: z.number().int().positive().nullable().catch(null),
})

const EMPTY_STATE: FilesState = {
  start: null,
  complete: false,
  listed: 0,
  since: null,
  retry: [],
  failures: {},
  inFlight: null,
  day: null,
  spent: 0,
  done: 0,
  total: 0,
  lastRun: null,
  lastGoodFile: null,
}

function readState(raw: unknown): FilesState {
  if (raw === null || typeof raw !== 'object') return { ...EMPTY_STATE }
  return stateSchema.parse({ ...EMPTY_STATE, ...raw })
}

/** Состояние переноса файлов (чтение без блокировки). */
export async function filesState(db: Kysely<Database>): Promise<FilesState> {
  return readBackfillState(db, FILES_STATE_ENTITY, readState)
}

/** Меняет состояние одной транзакцией со строкой под блокировкой; null — без записи. */
export async function updateFilesState(
  db: Kysely<Database>,
  change: (state: FilesState) => FilesState | null,
): Promise<FilesState> {
  return updateBackfillState(db, FILES_STATE_ENTITY, readState, change)
}

/**
 * Перенесено в проектах зеркала: файлы со ссылкой `file` и записи-ссылки (FILES_KEY). Отказы и
 * непройденные файлы сюда не входят.
 */
async function transferred(db: Kysely<Database>, projects: ReadonlySet<string>): Promise<number> {
  let done = 0
  for (const projectId of projects) {
    const { rows } = await withProject(db, projectId, (trx) =>
      sql<{ files: string; links: string }>`
        select
          (select count(*) from external_link l
            join file f on f.id::text = l.entity_id and f.project_id = l.project_id
            where l.entity_type = 'file' and l.source = ${PIPEDRIVE_SOURCE}) as files,
          (select count(*) from pipedrive_unmapped u,
            jsonb_object_keys(case when jsonb_typeof(u.data -> ${FILES_KEY}::text) = 'object'
              then u.data -> ${FILES_KEY}::text else '{}'::jsonb end) k) as links
      `.execute(trx),
    )
    done += Number(rows[0]?.files ?? 0) + Number(rows[0]?.links ?? 0)
  }
  return done
}

// ─── Фоновая задача ──────────────────────────────────────────────────────────────────────────

/** Клиент задачи: чтение Pipedrive, скачивание и счёт расхода. */
export type FilesClient = Pick<
  PipedriveSyncClient,
  'get' | 'getAll' | 'getPage' | 'download' | 'budget'
>

export interface FilesJobOptions {
  /** Роль приложения. */
  db: Kysely<Database>
  /** Хранилище содержимого файлов (то же, что у маршрутов файлов). */
  storage: FileStorage
  /** Клиент Pipedrive с пределом токенов `maxTokens` (остаток доли на сегодня). */
  client(maxTokens: number): FilesClient
  /** Доля дневного бюджета на историю и файлы вместе, % (PIPEDRIVE_SYNC_BACKGROUND_SHARE). */
  share: number
  /** Дневной бюджет токенов; по умолчанию DAILY_TOKENS. */
  dailyTokens?: number
  now: () => Date
  log: (message: string) => void
}

export interface FilesResult {
  /**
   * `done` — пройдены картинки заметок, повтор, новые файлы и весь список; `budget` — доля суток
   * израсходована (или Pipedrive остановил расход); `no-mirror` — проектов в зеркале нет;
   * `no-load` — первичной загрузки не было.
   */
  status: 'done' | 'budget' | 'no-mirror' | 'no-load'
  /** Исходы по файлам (FileOutcome) и `bad` — запись списка не той формы. */
  files: Record<string, number>
  /** Файлы, которые не удалось перенести: id Pipedrive и код. */
  failed: { id: number; code: string }[]
  spent: number
}

const utcDay = (at: Date) => at.toISOString().slice(0, 10)

/** `since_timestamp` `/v1/recents` — «ГГГГ-ММ-ДД ЧЧ:ММ:СС» UTC. */
const recentsSince = (iso: string) => new Date(iso).toISOString().slice(0, 19).replace('T', ' ')

/** Код отказа по файлу: свой (FileRefused), перенаправление не на Pipedrive, общий с историей. */
function fileFailureCode(error: unknown): string {
  if (error instanceof FileRefused) return error.reason
  if (error instanceof PipedriveRedirect) return 'PD_REDIRECT'
  return failureCode(error)
}

/** Проектов в зеркале не осталось за время запуска. */
class MirrorGone extends Error {}

/** Файл серии отказов: отказ до запуска и начало страницы прохода (undefined — не из прохода). */
interface StreakFile {
  id: number
  before: HistoryFailure | undefined
  from: number | undefined
}

/**
 * Заметки проекта `projectId`, чей исходный HTML ждёт картинки (`pipedrive_unmapped`, тикет 14),
 * с живой копией: id заметки Pipedrive, её запись и id файлов картинок. Порциями по NOTES_BATCH.
 */
async function* pendingNotes(
  db: Kysely<Database>,
  projectId: string,
): AsyncGenerator<{ pdNoteId: string; target: FileTarget; fileIds: number[] }> {
  let after: string | null = null
  for (;;) {
    const { rows } = await withProject(db, projectId, (trx) =>
      sql<{
        id: string
        note: string
        deal_id: string | null
        contact_id: string | null
        organization_id: string | null
        content: string | null
      }>`
        select u.id, l.external_id as note, n.deal_id, n.contact_id, n.organization_id,
          u.data -> ${STANDARD_FIELDS_KEY}::text ->> 'content' as content
        from pipedrive_unmapped u
        join external_link l on l.project_id = u.project_id and l.entity_type = 'note'
          and l.source = ${PIPEDRIVE_SOURCE} and l.external_id = u.entity_id
        join note n on n.id::text = l.entity_id and n.project_id = l.project_id
        where u.entity_type = 'note' and n.deleted_at is null
          and u.data -> ${STANDARD_FIELDS_KEY}::text ? 'content'
          and (${after}::uuid is null or u.id > ${after}::uuid)
        order by u.id
        limit ${NOTES_BATCH}
      `.execute(trx),
    )
    for (const row of rows) {
      const target = recordOfNote(projectId, row, row.note)
      if (target === null || row.content === null) continue
      yield { pdNoteId: row.note, target, fileIds: noteImageFileIds(row.content) }
    }
    if (rows.length < NOTES_BATCH) return
    after = rows[rows.length - 1]?.id ?? null
  }
}

/**
 * Фоновый перенос файлов: картинки заметок, повтор отказов, новые файлы (`/v1/recents`), затем
 * проход списка от новых к старым, пока не израсходована доля суток (за вычетом истории). Только
 * проекты зеркала и после первичной загрузки.
 */
export async function runFiles(opts: FilesJobOptions): Promise<FilesResult> {
  const { db, log } = opts
  const result: FilesResult = { status: 'done', files: {}, failed: [], spent: 0 }
  const projects = await mirrorProjects(db)
  if (projects.size === 0) return { ...result, status: 'no-mirror' }
  if (!(await readCursors(db)).has('deal')) {
    log('Файлы Pipedrive пропущены: первичной загрузки не было (pipedrive-sync load)')
    return { ...result, status: 'no-load' }
  }
  const runAt = opts.now()
  const day = utcDay(runAt)
  // Оборванный прошлым запуском файл и не перенесённые им (меньше попыток предела) — в повтор.
  const start = await updateFilesState(db, (s) => {
    const again = Object.entries(s.failures)
      .filter(([, f]) => f.attempts < HISTORY_MAX_ATTEMPTS)
      .map(([id]) => Number(id))
    return {
      ...s,
      retry: [...new Set([...(s.inFlight === null ? [] : [s.inFlight]), ...s.retry, ...again])],
      inFlight: null,
      day,
      spent: s.day === day ? s.spent : 0,
    }
  })
  // shortcut: история не вычитает расход файлов тех же суток — она идёт первой в той же задаче
  // (jobs.ts); если задачи разнесут по разным очередям, считать общий расход в одном месте.
  const history = await historyState(db)
  const historySpent = history.day === day ? history.spent : 0
  const allowance =
    Math.floor(((opts.dailyTokens ?? DAILY_TOKENS) * opts.share) / 100) - historySpent - start.spent
  if (allowance <= 0) {
    log(`Файлы Pipedrive: доля суток (${opts.share} %) уже израсходована; продолжение завтра`)
    return { ...result, status: 'budget' }
  }
  const client = opts.client(allowance)
  const spent = () => client.budget().spent
  const finish = (s: FilesState, inFlight: number | null, retry = s.retry): FilesState => ({
    ...s,
    retry: retry.slice(0, FILES_RETRY_LIMIT),
    inFlight,
    spent: start.spent + spent(),
  })
  const ctx: FilesContext = {
    db,
    storage: opts.storage,
    projects,
    users: new Map(),
    members: new Map(),
  }
  /** Файлы, которые этот запуск уже брал: второй раз за запуск не берутся. */
  const tried = new Set<number>()
  const streak: StreakFile[] = []
  const count = (outcome: string) => {
    result.files[outcome] = (result.files[outcome] ?? 0) + 1
  }

  /**
   * Один файл `id`: `fn` переносит его. Отказ — в `failures` (и серия «Pipedrive не отвечает»);
   * ошибка, обрывающая запуск, — дальше. `from` — начало страницы прохода.
   */
  async function attempt(
    id: number,
    from: number | undefined,
    fn: () => Promise<FileOutcome>,
  ): Promise<void> {
    if (tried.has(id)) return
    tried.add(id)
    // Проект мог выйти из зеркала за время запуска (переход, тикет 22): список — заново.
    ctx.projects = await mirrorProjects(db)
    if (ctx.projects.size === 0) throw new MirrorGone()
    await updateFilesState(db, (s) =>
      finish(
        s,
        id,
        s.retry.filter((r) => r !== id),
      ),
    )
    let failure: string | null = null
    try {
      const outcome = await fn()
      count(outcome)
      const key = String(id)
      streak.length = 0
      await updateFilesState(db, (s) => {
        const { [key]: _done, ...failures } = s.failures
        return {
          ...finish(s, null),
          failures,
          lastGoodFile: outcome === 'downloaded' ? id : s.lastGoodFile,
        }
      })
      return
    } catch (error) {
      if (isFatal(error)) throw error
      failure = fileFailureCode(error)
    }
    const code = failure
    const key = String(id)
    let before: HistoryFailure | undefined
    result.failed.push({ id, code })
    await updateFilesState(db, (s) => {
      before = s.failures[key]
      return {
        ...finish(s, null),
        failures: { ...s.failures, [key]: { code, attempts: (before?.attempts ?? 0) + 1 } },
      }
    })
    if (!PIPEDRIVE_DOWN_CODE.test(code)) {
      streak.length = 0
      return
    }
    streak.push({ id, before, from })
    if (streak.length < HISTORY_FAILURE_STREAK) return
    // Серия — только подозрение: скачивание последнего удачного файла отвечает — виноваты сами
    // файлы серии, их попытки засчитаны.
    const { lastGoodFile } = await filesState(db)
    const answer = await pipedriveAnswers(async () => {
      if (lastGoodFile === null) await client.get('/users')
      else await (await client.download(`/v1/files/${lastGoodFile}/download`)).cancel()
    }).catch((error: unknown) => error)
    if (answer === true) {
      streak.length = 0
      return
    }
    const ids = new Set(streak.map((f) => f.id))
    const passFrom = streak.flatMap((f) => (f.from === undefined ? [] : [f.from]))
    await updateFilesState(db, (s) => {
      const failures = Object.fromEntries(
        Object.entries(s.failures).filter(([k]) => !ids.has(Number(k))),
      )
      for (const f of streak) if (f.before !== undefined) failures[String(f.id)] = f.before
      return {
        ...finish(s, null),
        failures,
        start: passFrom.length === 0 ? s.start : Math.min(...passFrom),
      }
    })
    result.failed = result.failed.filter((f) => !ids.has(f.id))
    if (answer !== false) throw answer
    throw new PipedriveNotResponding(
      `Pipedrive не отвечает: ${streak.length} файлов подряд без ответа (${code}) и проверочный запрос тоже — запуск остановлен, попытки этих файлов не засчитаны`,
    )
  }

  /** Файл по id: `GET /v1/files/{id}`, затем перенос к его записи (или к `target`). */
  async function byId(id: number, target: FileTarget | null): Promise<FileOutcome> {
    if (target !== null && (await alreadyDone(ctx, target, id))) return 'exists'
    let raw: unknown
    try {
      raw = await client.get(`/v1/files/${id}`)
    } catch (error) {
      if (isNotFound(error)) return 'not_found'
      throw error
    }
    const pd = toPdFile(raw)
    if (pd === null) throw new FileRefused('PD_PROTOCOL')
    return listed(pd, target)
  }

  /** Файл из списка: удалённый — пропуск; запись — `target` или по данным файла. */
  async function listed(pd: PdFile, target: FileTarget | null): Promise<FileOutcome> {
    if (pd.deleted) return 'deleted'
    const where = target ?? (await fileTarget(ctx, pd))
    if (where === null) return 'no_target'
    const outcome = await transferFile(ctx, client, pd, where)
    if (outcome === 'downloaded' && pd.notePipedriveId !== null) {
      await rebuildNote(pd.notePipedriveId)
    }
    return outcome
  }

  /** Заметка пересобирается с перенесёнными картинками; её отказ не обрывает запуск. */
  async function rebuildNote(pdNoteId: number): Promise<void> {
    try {
      ctx.projects = await mirrorProjects(db)
      await convertNote(db, pdNoteId, ctx.projects)
    } catch (error) {
      if (isFatal(error)) throw error
      count('note_failed')
    }
  }

  /** Записи списка (`/v1/files` или данные `/v1/recents`): по одной. */
  async function listedPage(items: readonly unknown[], from: number | undefined): Promise<void> {
    for (const raw of items) {
      const pd = toPdFile(raw)
      if (pd === null) {
        count('bad')
        continue
      }
      await attempt(pd.pipedriveId, from, () => listed(pd, null))
    }
  }

  try {
    ctx.users = await syncedUsers(db, client)

    // 1. Картинки заметок — раньше остальных: без них заметка неполная.
    for (const projectId of [...projects].sort()) {
      for await (const note of pendingNotes(db, projectId)) {
        const { failures } = await filesState(db)
        for (const fileId of note.fileIds) {
          if ((failures[String(fileId)]?.attempts ?? 0) >= HISTORY_MAX_ATTEMPTS) continue
          await attempt(fileId, undefined, () => byId(fileId, note.target))
        }
        await rebuildNote(Number(note.pdNoteId))
      }
    }

    // 2. Повтор: оборванные и не перенесённые прошлыми запусками.
    for (const id of start.retry) await attempt(id, undefined, () => byId(id, null))

    // 3. Новые и изменённые файлы с прошлого запуска; первый запуск — всё старое пройдёт проход.
    if (start.since !== null) {
      let from = 0
      for (;;) {
        const page = await client.getPage('/v1/recents', {
          since_timestamp: recentsSince(start.since),
          items: 'file',
          start: from,
          limit: FILES_PAGE,
        })
        const files = page.items.flatMap((item) => {
          const recent = item as { item?: unknown; data?: unknown } | null
          return recent?.item === 'file' ? [recent.data] : []
        })
        await listedPage(files, undefined)
        if (page.nextStart === null) break
        from = page.nextStart
      }
    }
    const since = new Date(runAt.getTime() - RECENTS_MARGIN_MS).toISOString()
    await updateFilesState(db, (s) => ({ ...finish(s, null), since }))

    // 4. Проход списка от новых к старым. Продолжение — со страницы в работе и одной раньше:
    // удалённые в Pipedrive файлы сдвигают список вверх, и не пройденные не теряются.
    const passed = await filesState(db)
    if (!passed.complete) {
      let from = Math.max(0, (passed.start ?? 0) - FILES_PAGE)
      for (;;) {
        await updateFilesState(db, (s) => ({ ...finish(s, null), start: from }))
        const page = await client.getPage('/v1/files', {
          start: from,
          limit: FILES_PAGE,
          sort: 'update_time DESC',
        })
        const end = from + page.items.length
        await updateFilesState(db, (s) => ({ ...s, listed: Math.max(s.listed, end) }))
        await listedPage(page.items, from)
        if (page.nextStart === null) {
          await updateFilesState(db, (s) => ({ ...finish(s, null), complete: true }))
          break
        }
        from = page.nextStart
      }
    }
  } catch (error) {
    if (error instanceof MirrorGone) {
      result.status = 'no-mirror'
    } else {
      // Файл в работе — в начало повтора. Попытка засчитывается только за неожиданную ошибку
      // (не остановка расхода, не 401/429, не сеть, не база): файл, на котором запуск
      // обрывается раз за разом, после HISTORY_MAX_ATTEMPTS остаётся в отказах.
      const stop = isPipedriveStop(error)
      const blamed = !isFatal(error)
      await updateFilesState(db, (s) => {
        const id = s.inFlight
        if (id === null) return finish(s, null)
        const key = String(id)
        const attempts = (s.failures[key]?.attempts ?? 0) + 1
        const failures = blamed
          ? { ...s.failures, [key]: { code: fileFailureCode(error), attempts } }
          : s.failures
        const again = (!blamed || attempts < HISTORY_MAX_ATTEMPTS) && !s.retry.includes(id)
        return { ...finish(s, null, again ? [id, ...s.retry] : s.retry), failures }
      })
      if (!stop) {
        await recordRun(db, opts, result, spent(), 'error').catch(() => undefined)
        throw error
      }
      result.status = 'budget'
      log(
        `Файлы Pipedrive: остановлено — ${error instanceof Error ? error.name : 'стоп'}; продолжение следующим запуском`,
      )
    }
  }
  result.spent = spent()
  await recordRun(db, opts, result, result.spent, result.status)
  log(
    `Файлы Pipedrive: ${result.status}; файлы ${JSON.stringify(result.files)}, отказов ${result.failed.length}, токенов ${result.spent}`,
  )
  return result
}

/** Итог запуска и ход переноса (по проектам зеркала на конец запуска) — в состояние. */
async function recordRun(
  db: Kysely<Database>,
  opts: FilesJobOptions,
  result: FilesResult,
  spent: number,
  status: string,
): Promise<void> {
  const done = await transferred(db, await mirrorProjects(db))
  const run: FilesLastRun = {
    at: opts.now().toISOString(),
    status,
    files: result.files,
    failed: result.failed.length,
    spent,
  }
  await updateFilesState(db, (s) => ({
    ...s,
    done,
    total: Math.max(s.listed, done + Object.keys(s.failures).length),
    lastRun: run,
  }))
}
