import { randomUUID } from 'node:crypto'
import { afterRollback, type Database, withProject } from '@alpi/db'
import { type Kysely, sql, type Transaction } from 'kysely'
import { z } from 'zod'
import { pipedriveIds } from '../contacts/contacts.ts'
import { readExternalUrl } from '../files/external-url.ts'
import { readFileName } from '../files/files.ts'
import { MAX_FILE_BYTES } from '../files/openapi.ts'
import { contentTypeSniffer } from '../files/sniff.ts'
import { PipedriveRedirect, type PipedriveSyncClient } from '../pipedrive-filters/client.ts'
import { type FileStorage, objectKey } from '../storage/storage.ts'
import { OUT_OF_TRASH } from '../trash/mark.ts'
import { chooseProject } from './contacts.ts'
import { applySourceTimes, withSyncProject } from './context.ts'
import { isNotFound } from './entities.ts'
import { FILES_KEY, STANDARD_FIELDS_KEY } from './fields.ts'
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
  failureSchema,
  HISTORY_MAX_ATTEMPTS,
  HISTORY_RETRY_LIMIT,
  type HistoryFailure,
  historyState,
  readBackfillState,
  type StreakEntry,
  undoStreak,
  updateBackfillState,
  utcDay,
} from './history-state.ts'
import { flushIssues, newIssues } from './issues.ts'
import { type LeftLinks, leftLinks, moveLinks } from './left-links.ts'
import {
  currentProject,
  findLinked,
  PIPEDRIVE_SOURCE,
  type PipedriveIssueKey,
  raiseIssue,
  relink,
  resolveIssue,
} from './links.ts'
import { convertNote, liveRecord, noteImageFileIds, noteRow } from './notes.ts'
import { optionalIdSchema, pdTime, pipedriveIdSchema, timeSchema } from './pd-schema.ts'
import { isPipedriveStop, mirrorProjects, readCursors } from './poll.ts'
import { trashedBySync, trashRow } from './trash-links.ts'
import type { SyncedUser } from './users.ts'

// Файлы Pipedrive (тикет crm-pipedrive-sync/20; решение владельца 2026-12-04 по вопросу В3 —
// сами файлы фоном до перехода; В5 — доля бюджета; ADR 0008).
//
// - Файл Pipedrive (`GET /v1/files`, `/v1/files/{id}`) → строка `file` CRM: имя (только для
//   показа — readFileName загрузки CRM: без пути, без управляющих символов, не длиннее 255; не
//   годится — `pipedrive-<id>`), тип — по содержимому, тем же правилом, что у загрузки CRM
//   (contentTypeSniffer; тип из Pipedrive не читается, файл отдаётся только вложением,
//   files/files.ts), размер — прочитанные байты, автор — участник проекта
//   (authorMember, history.ts), `created_at` — из Pipedrive (applySourceTimes). Ссылка `file`
//   (id Pipedrive → id файла CRM) — в той же транзакции: повтор не скачивает файл заново.
// - Запись — к живой копии сделки (и сделки лида), иначе контакта, иначе организации, в
//   проекте зеркала, где эта копия есть (несколько — ALPI, chooseProject); первая ссылка решает,
//   как у заметок: её копии нет — отказ PENDING_LINK, повтор следующим запуском. Файл без них, но
//   с заметкой (`note_id`) — к записи заметки. Только задача (`activity_id`) — к самой задаче (тикет
//   46), её копии нет — тот же отказ. Только товар — не переносится (`no_target`).
// - Прежний код и файлы одной задачи помечал `no_target`. Каждый помеченный запрашивается по id ещё один
//   раз (runFiles); проверенные этим кодом помнит `checked`. Прежний код этого поля не знает и теряет
//   его, а отметки понимает: после возврата на него и обратно неперенесённые файлы спросят снова.
// - Путь на диске — только ключ хранилища `<id проекта>/<id файла CRM>` (objectKey); имя из
//   Pipedrive в путь не попадает.
// - Скачивание — только `GET /v1/files/{id}/download` клиентом с токеном в заголовке (client.ts:
//   перенаправление — только на https-хост из DOWNLOAD_HOSTS, токен — только хосту API). Адреса
//   из данных (картинки заметок, ссылки Google Drive) не запрашиваются. Перенаправление на другой
//   хост — общий отказ: запуск останавливается без попыток, блокирующая проблема FILES_REDIRECT
//   называет хост.
// - Предел — MAX_FILE_BYTES загрузки CRM: размер из списка, Content-Length или прочитанные байты
//   больше — не блокирующая проблема FILE_TOO_LARGE, файл остаётся записью-ссылкой. Тело идёт
//   потоком в хранилище; превышение обрывает поток, недописанный объект хранилище удаляет.
// - Google Drive и другие внешние места хранения (`remote_location` не `s3`) не скачиваются: файл —
//   строка-ссылка `file.external_url` (crm-deals/23) среди файлов записи, адрес — externalLink. Прежняя
//   загрузка клала их записью-ссылкой (`remote`): фоновая задача переносит её в строку и убирает
//   (тикет crm-pipedrive-sync/36).
// - Запись-ссылка — файл, которого среди файлов записи нет: FILE_TOO_LARGE, пустой, внешний без
//   адреса, который можно открыть (`no_url`). Лежит в `pipedrive_unmapped` записи CRM файла (раздел
//   FILES_KEY: id файла Pipedrive → имя, причина, адрес), рядом с её ссылкой: очистка корзины (тикет
//   28) её не стирает, пока запись жива.
// - Запись — withSyncProject: deal_touch не сдвигает «Час оновлення» сделки; событий и журнала
//   нет. Перед каждым файлом — список проектов зеркала заново, и в транзакции записи — флаг
//   зеркала проекта ещё раз: проект, вышедший из зеркала за время запуска, записей не получает.
// - Картинки заметок — раньше остальных файлов: заметки, чей исходный HTML ждёт перенос картинок
//   (`pipedrive_unmapped`, тикет 14), — файлы из адресов их `img` (noteImageFileIds), к записи
//   заметки в её проекте (заметка в двух проектах — в оба); затем заметка пересобирается
//   (convertNote) один раз. Принимается только файл этой заметки (`note_id`) или файл той же
//   записи Pipedrive, что и заметка (belongsToNote): id чужого файла в `<img>` не переносит его ни
//   в другой проект, ни к другой записи того же проекта. Чужая картинка запоминается парой
//   `<проект>:<id>` (`foreignImages`) и в этом проекте больше не запрашивается; в другом проекте
//   той же заметки она решается заново. Картинка-ссылка или FILE_TOO_LARGE — исходный HTML
//   остаётся; картинка, которой в Pipedrive больше нет, не запрашивается снова.
// - Фоновая задача (jobs.ts, после истории сделок в той же задаче): картинки заметок → повтор
//   отказов → новые и изменённые файлы с прошлого запуска (`/v1/recents?items=file`) → проход
//   списка от новых к старым (`sort=update_time DESC`, по FILES_PAGE, страницы с перекрытием в
//   полстраницы, продолжение — на страницу раньше), место — в
//   `pipedrive_cursor.backfill_state` строки FILES_STATE_ENTITY. Предел — доля суток
//   (PIPEDRIVE_SYNC_BACKGROUND_SHARE) за вычетом расхода истории тех же суток.
// - Файлы сделки и задачи, которая переехала в другой проект, переезжают за ней (moveFile; тикеты 41 и
//   46): каждый запуск начинается с них, до счёта доли — Pipedrive не спрашивается. Содержимое
//   копируется внутри хранилища под новый ключ, прежняя копия файла уходит в корзину. Файлы,
//   загруженные в CRM (без ссылки `file`), остаются у прежней копии. Автор файла остаётся; имя
//   показывается, только если он участник нового проекта (memberName). Записи-ссылки сделки, её задач и
//   заметок переезжают тогда же (left-links.ts, тикет 45).
// - Файл, который удалили в CRM, — и картинка заметки — не переезжает и заново не скачивается ни в одном
//   проекте (REMOVED): удалённый ключом лежит в корзине с автором, а у стёртого строки нет, и удаление
//   помнит ссылка (removed_version, files/content.ts). Удалённые до этой отметки помнит только свой проект.
// - Отказ по файлу (ответ Pipedrive, база, автор не сопоставлен) — в `failures` с кодом и числом
//   попыток, повтор следующим запуском, не больше HISTORY_MAX_ATTEMPTS. Обрыв запуска — только
//   остановка расхода, 401, 429, сеть, база (isFatal) и серия отказов «Pipedrive не отвечает»
//   (HISTORY_FAILURE_STREAK подряд и проверочное скачивание последнего удачного файла не прошло):
//   попытки серии не засчитываются (undoStreak, общий с историей, history-state.ts).

/** Строка `pipedrive_cursor` с состоянием переноса файлов (её `{done, total}` читает status.ts). */
export const FILES_STATE_ENTITY = 'file'

/** Файлов на страницу списка `/v1/files` и `/v1/recents`. */
export const FILES_PAGE = 100

/** Не блокирующая проблема: файл больше предела загрузки CRM, остался записью-ссылкой. */
export const FILE_TOO_LARGE = 'FILE_TOO_LARGE'

/**
 * Блокирующая проблема аккаунта: скачивание перенаправлено на хост не из DOWNLOAD_HOSTS
 * (client.ts). `pipedrive_id` проблемы — имя этого хоста (без пути и подписи адреса): его
 * дописывают в DOWNLOAD_HOSTS, если это хранилище Pipedrive. Закрывается первым удачным
 * скачиванием.
 */
export const FILES_REDIRECT = 'FILES_REDIRECT'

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
  activity_id: optionalIdSchema,
  file_name: z.string().nullish(),
  name: z.string().nullish(),
  file_size: z.number().nonnegative().nullish(),
  remote_location: z.string().nullish(),
  remote_id: z.string().nullish().catch(null),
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
  /** Задача (`activity_id`). */
  activityPipedriveId: number | null
  /** Имя для показа (readFileName), не путь. */
  name: string
  /** Размер по списку Pipedrive; null — не сообщён. */
  size: number | null
  /** Внешнее место хранения (`remote_location`, не `s3`): файл не скачивается. */
  remote: string | null
  /** Адрес внешнего файла для строки-ссылки (externalLink; не запрашивается); нет — null. */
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
    activityPipedriveId: pd.activity_id,
    name: readFileName(pd.file_name ?? pd.name ?? undefined) ?? `pipedrive-${pd.id}`,
    size: pd.file_size ?? null,
    remote,
    url: remote === null ? null : externalLink(remote, pd.url, pd.remote_id),
    createdAt: pdTime(pd.add_time),
    deleted: pd.active_flag === false,
  }
}

/**
 * Адрес, по которому менеджер откроет внешний файл: `url` по правилу файлов-ссылок CRM
 * (readExternalUrl). В примерах API у файла Google `url` — скачивание через сам Pipedrive
 * (`…pipedrive.com/v1/files/123/download`), без токена оно не открывается: тогда адрес — по
 * `remote_id`. Другого адреса нет — null.
 */
function externalLink(
  remote: string,
  url: string | null | undefined,
  remoteId: string | null | undefined,
): string | null {
  const href = readExternalUrl(url)
  if (href !== undefined && !/(^|\.)pipedrive\.com$/.test(new URL(href).hostname)) return href
  return remote.startsWith('google') && /^[\w-]{1,200}$/.test(remoteId ?? '')
    ? `https://drive.google.com/open?id=${remoteId}`
    : null
}

// ─── Куда пишется файл ───────────────────────────────────────────────────────────────────────

/** Вид записи Pipedrive, к которой привязан файл (и у чьей строки `pipedrive_unmapped` ссылка). */
type ParentType = 'deal' | 'lead' | 'contact' | 'organization' | 'note' | 'task'

type TargetColumn = 'deal_id' | 'contact_id' | 'organization_id' | 'task_id'

const COLUMN_TABLE = {
  deal_id: 'deal',
  contact_id: 'contact',
  organization_id: 'organization',
  task_id: 'task',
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

/**
 * Живая копия записи Pipedrive вида `type`, к которой идут её файлы: в проекте зеркала; таких несколько —
 * chooseProject; нет ни одной — null.
 */
async function liveCopy(
  ctx: FilesContext,
  type: Exclude<ParentType, 'note'>,
  pdId: number | string,
): Promise<{ projectId: string; recordId: string } | null> {
  const copies = new Map<string, string>()
  for (const projectId of [...ctx.projects].sort()) {
    const recordId = await withProject(ctx.db, projectId, (trx) => liveRecord(trx, type, pdId))
    if (recordId !== null) copies.set(projectId, recordId)
  }
  const projectId = await chooseProject(ctx.db, [...copies.keys()])
  const recordId = copies.get(projectId ?? '')
  return projectId === null || recordId === undefined ? null : { projectId, recordId }
}

/** Столбцы записи заметки (`note`): к чему она привязана. */
type NoteRecordColumns = Record<Exclude<TargetColumn, 'task_id'>, string | null>

/** Живая заметка Pipedrive `pdNoteId` в проектах зеркала: проект и её запись. */
async function noteTarget(ctx: FilesContext, pdNoteId: number): Promise<FileTarget | null> {
  for (const projectId of [...ctx.projects].sort()) {
    const row = await withProject(ctx.db, projectId, (trx) => noteRow(trx, pdNoteId))
    const target =
      row !== null && row.deleted_at === null
        ? recordOfNote(projectId, row, String(pdNoteId))
        : null
    if (target) return target
  }
  return null
}

/** Запись заметки (сделка, контакт или организация) как запись файла. */
function recordOfNote(
  projectId: string,
  row: NoteRecordColumns,
  pdNoteId: string,
): FileTarget | null {
  for (const column of ['deal_id', 'contact_id', 'organization_id'] as const) {
    const recordId = row[column]
    if (recordId !== null) {
      return { projectId, column, recordId, parent: { type: 'note', pdId: pdNoteId } }
    }
  }
  return null
}

/**
 * Своя запись файла `pd` (не заметка и не задача): сделка, сделка лида, контакт, организация — первая
 * ссылка, что есть у файла; нет ни одной — null.
 */
function ownRecord(pd: PdFile): {
  type: Exclude<ParentType, 'note' | 'task'>
  column: TargetColumn
  pdId: number | string
} | null {
  const refs = [
    { type: 'deal', column: 'deal_id', pdId: pd.dealPipedriveId },
    { type: 'lead', column: 'deal_id', pdId: pd.leadPipedriveId },
    { type: 'contact', column: 'contact_id', pdId: pd.personPipedriveId },
    { type: 'organization', column: 'organization_id', pdId: pd.organizationPipedriveId },
  ] as const
  for (const ref of refs) if (ref.pdId !== null) return { ...ref, pdId: ref.pdId }
  return null
}

/**
 * Запись CRM файла `pd`: сделка, сделка лида, контакт, организация — первая ссылка, что есть у
 * файла, решает (её копии нет — PENDING_LINK); без них — запись заметки, без неё — задача (её копии
 * нет — тоже PENDING_LINK); ни к чему (только товар) — null.
 */
export async function fileTarget(ctx: FilesContext, pd: PdFile): Promise<FileTarget | null> {
  const own = ownRecord(pd)
  if (own !== null) {
    const copy = await liveCopy(ctx, own.type, own.pdId)
    if (copy === null) throw new FileRefused('PENDING_LINK')
    return { ...copy, column: own.column, parent: { type: own.type, pdId: String(own.pdId) } }
  }
  const ofNote = pd.notePipedriveId === null ? null : await noteTarget(ctx, pd.notePipedriveId)
  if (ofNote !== null || pd.activityPipedriveId === null) return ofNote
  const task = await liveCopy(ctx, 'task', pd.activityPipedriveId)
  if (task === null) throw new FileRefused('PENDING_LINK')
  const parent = { type: 'task', pdId: String(pd.activityPipedriveId) } as const
  return { ...task, column: 'task_id', parent }
}

/**
 * Картинка заметки `pdNoteId` — действительно файл этой заметки: файл прикреплён к самой заметке
 * (`note_id`), или его своя запись Pipedrive (сделка, лид, контакт, организация) — та же, что у
 * заметки. Сравнение — через копию в проекте заметки `target`: копия записи файла в этом проекте и
 * есть запись заметки (у записи Pipedrive в проекте одна копия; заметка в двух проектах проверяется
 * в каждом по своей копии). Иначе id в `<img>` указывает на чужой файл — другого проекта или другой
 * записи того же проекта, которую видят не все, кто видит заметку: к записи заметки он не
 * переносится.
 */
async function belongsToNote(
  ctx: FilesContext,
  pd: PdFile,
  target: FileTarget,
  pdNoteId: number,
): Promise<boolean> {
  if (pd.notePipedriveId === pdNoteId) return true
  const own = ownRecord(pd)
  if (own === null) return false
  const copy = await withProject(ctx.db, target.projectId, (trx) =>
    liveRecord(trx, own.type, own.pdId),
  )
  return copy === target.recordId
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
 * Файл Pipedrive `pdFileId` уже перенесён в проект `projectId`: есть ссылка `file` (файл мог уйти
 * в корзину или быть удалён в CRM — заново не скачивается) или запись-ссылка у любой записи
 * проекта (файл сделки, он же картинка заметки, — одна запись-ссылка, не две). Прежняя
 * запись-ссылка `remote` — ещё не перенесённый: её место — строка файла.
 */
async function alreadyDone(
  ctx: FilesContext,
  projectId: string,
  pdFileId: number,
): Promise<boolean> {
  return withProject(ctx.db, projectId, async (trx) => {
    if ((await findLinked(trx, 'file', pdFileId)) !== null) return true
    const row = await trx
      .selectFrom('pipedrive_unmapped')
      .select('id')
      .where(
        sql<boolean>`data -> ${FILES_KEY}::text -> ${String(pdFileId)}::text ->> 'reason' <> ${REMOTE}`,
      )
      .executeTakeFirst()
    return row !== undefined
  })
}

/** Файл ссылки `l` (строка `f`, если она есть) удалил человек или ключ API, а не синхронизация. */
const REMOVED = sql<boolean>`(num_nonnulls(f.deleted_by, f.deleted_by_api_key_id) > 0
  or (f.id is null and l.removed_version is not null))`

/** Ссылки файлов Pipedrive `pdFileIds` в проекте транзакции и что стало с их строками. */
async function fileLinks(trx: Transaction<Database>, pdFileIds: readonly number[]) {
  const { rows } = await sql<{
    pipedrive_id: string
    id: string
    /** Строки нет: её стёрла очистка корзины или человек. */
    erased: boolean
    trashed: boolean
    removed: boolean
  }>`
    select l.external_id as pipedrive_id, l.entity_id as id, f.id is null as erased,
      f.deleted_at is not null as trashed, ${REMOVED} as removed
    from external_link l left join file f on f.id = l.entity_id::uuid
    where l.entity_type = 'file' and l.source = ${PIPEDRIVE_SOURCE}
      and l.external_id = any(cast(${pdFileIds.map(String)} as text[]))
  `.execute(trx)
  return rows
}

/** Из файлов `pdFileIds` — те, что удалили в CRM в любом из проектов зеркала. Один запрос на проект. */
async function removedInCrm(
  ctx: FilesContext,
  pdFileIds: readonly number[],
): Promise<ReadonlySet<number>> {
  const removed = new Set<number>()
  if (pdFileIds.length === 0) return removed
  for (const projectId of ctx.projects) {
    const links = await withProject(ctx.db, projectId, (trx) => fileLinks(trx, pdFileIds))
    for (const link of links) if (link.removed) removed.add(Number(link.pipedrive_id))
  }
  return removed
}

/** Почему файл остался записью-ссылкой; `no_url` — внешний, а открыть его негде. */
export type LinkReason = 'no_url' | 'too_large' | 'empty'

/** Причина «внешний файл» прежней загрузки: такие записи-ссылки задача переносит в строки файлов. */
const REMOTE = 'remote'

/** Файлы с прежними записями-ссылками `remote` в проекте транзакции. */
async function remoteLinks(trx: Transaction<Database>): Promise<number[]> {
  const { rows } = await sql<{ id: string }>`
    select distinct f.key as id
    from pipedrive_unmapped u, jsonb_each(u.data -> ${FILES_KEY}::text) f
    where jsonb_typeof(u.data -> ${FILES_KEY}::text) = 'object' and f.value ->> 'reason' = ${REMOTE}
  `.execute(trx)
  return rows.map((row) => Number(row.id)).sort((a, b) => b - a)
}

/**
 * Убирает прежнюю запись-ссылку `remote` файла: он перенесён. `updated_at` строки — время значений
 * полей (writeUnmappedSection, fields.ts), раздел файлов его не сдвигает.
 */
async function dropRemoteLink(trx: Transaction<Database>, pdFileId: number): Promise<void> {
  const id = sql`${String(pdFileId)}::text`
  await sql`
    update pipedrive_unmapped set data = case
      when (data -> ${FILES_KEY}::text) - ${id} = '{}'::jsonb then data - ${FILES_KEY}::text
      else data #- array[${FILES_KEY}::text, ${id}]
    end
    where data -> ${FILES_KEY}::text -> ${id} ->> 'reason' = ${REMOTE}
  `.execute(trx)
}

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
    ...(pd.remote === null ? {} : { remote: pd.remote }),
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
            || (excluded.data -> ${FILES_KEY}::text))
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
  const sniffer = contentTypeSniffer(pd.name)
  async function* limited(): AsyncGenerator<Uint8Array> {
    for await (const chunk of answer.body) {
      size += chunk.byteLength
      if (size > MAX_FILE_BYTES) throw new TooLarge()
      sniffer.push(chunk)
      yield chunk
    }
  }
  try {
    await ctx.storage.put(key, limited())
  } catch (error) {
    if (error instanceof TooLarge) return 'too_large'
    // Хранилище отказало до чтения тела (или посреди него) — ответ скачивания закрывается.
    await answer.cancel()
    throw error
  }
  if (size === 0) {
    await ctx.storage.delete(key)
    return 'empty'
  }
  return { id, key, contentType: sniffer.type(), size }
}

/**
 * Строка `file` и ссылка `file` для объекта `content` в хранилище или внешнего адреса — транзакция проекта
 * записи с флагом синхронизации. Перед записью — флаг зеркала проекта и живая запись (FOR SHARE: её не
 * сольют и не уберут в корзину до конца транзакции). Файл уже есть или его удалили в CRM — `exists`; ссылка
 * на строку, которую стёрла очистка корзины после синхронизации, записи не мешает.
 */
async function writeFile(
  ctx: FilesContext,
  target: Pick<FileTarget, 'projectId' | 'column' | 'recordId'>,
  pd: Pick<PdFile, 'pipedriveId' | 'name' | 'createdAt'>,
  content: Stored | { externalUrl: string },
  authorId: string,
): Promise<'written' | 'exists' | 'no_target' | 'no_mirror'> {
  const stored = 'key' in content ? content : null
  const id = stored?.id ?? randomUUID()
  return withSyncProject(ctx.db, target.projectId, async (trx) => {
    // Не в catch вокруг: оборвалась сама фиксация — строка могла записаться, и объект ей нужен.
    if (stored) afterRollback(trx, () => ctx.storage.delete(stored.key))
    if (!(await inMirror(trx, target.projectId))) return 'no_mirror'
    const alive = await trx
      .selectFrom(COLUMN_TABLE[target.column])
      .select('id')
      .where('id', '=', target.recordId)
      .where('deleted_at', 'is', null)
      .forShare()
      .executeTakeFirst()
    if (!alive) return 'no_target'
    const [linked] = await fileLinks(trx, [pd.pipedriveId])
    if (linked && (!linked.erased || linked.removed)) return 'exists'
    await trx
      .insertInto('file')
      .values({
        id,
        project_id: target.projectId,
        deal_id: target.column === 'deal_id' ? target.recordId : null,
        contact_id: target.column === 'contact_id' ? target.recordId : null,
        organization_id: target.column === 'organization_id' ? target.recordId : null,
        task_id: target.column === 'task_id' ? target.recordId : null,
        name: pd.name,
        content_type: stored?.contentType ?? null,
        size: stored?.size ?? null,
        storage_key: stored?.key ?? null,
        external_url: 'externalUrl' in content ? content.externalUrl : null,
        author_id: authorId,
      })
      .execute()
    await relink(trx, 'file', id, pd.pipedriveId)
    if (pd.createdAt !== null) {
      await applySourceTimes(trx, 'file', id, { created_at: pd.createdAt })
    }
    return 'written'
  })
}

/**
 * Исход переноса файла: `downloaded` — скачан и записан; `link` — строка-ссылка или запись-ссылка; `exists` — уже
 * перенесён; `no_target` — не к чему привязать; `deleted` — удалён в Pipedrive; `not_found` —
 * Pipedrive его больше не отдаёт; `no_mirror` — проект вышел из зеркала; `not_note_file` —
 * картинка заметки указывает на чужой файл (belongsToNote), не переносится.
 */
export type FileOutcome =
  | 'downloaded'
  | 'link'
  | 'exists'
  | 'no_target'
  | 'deleted'
  | 'not_found'
  | 'no_mirror'
  | 'not_note_file'

/** Исходы без переноса, после которых файл не повторяется (FilesState.settled). */
type SettledOutcome = Extract<FileOutcome, 'deleted' | 'not_found' | 'no_target'>

const isSettled = (outcome: FileOutcome): outcome is SettledOutcome =>
  outcome === 'deleted' || outcome === 'not_found' || outcome === 'no_target'

/**
 * Перенос файла `pd` к записи `target`: внешний — строка-ссылка, больше предела или пустой —
 * запись-ссылка; иначе скачивание и запись. Уже перенесён ли файл (alreadyDone), проверяет вызывающий — до запроса
 * Pipedrive; транзакция записи проверяет ссылку ещё раз. Автор не сопоставлен — FileRefused
 * UNKNOWN_USER (до скачивания: токены не тратятся).
 */
export async function transferFile(
  ctx: FilesContext,
  client: FilesClient,
  pd: PdFile,
  target: FileTarget,
): Promise<FileOutcome> {
  const linkAs = async (reason: LinkReason): Promise<FileOutcome> =>
    (await writeLink(ctx, target, pd, reason)) ? 'link' : 'no_mirror'
  if (pd.remote !== null && pd.url === null) return linkAs('no_url')
  if (pd.remote === null && pd.size !== null && pd.size > MAX_FILE_BYTES) return linkAs('too_large')
  const authorId =
    pd.authorPipedriveId === null
      ? null
      : await authorMember(ctx, target.projectId, pd.authorPipedriveId)
  if (authorId === null) throw new FileRefused('UNKNOWN_USER')
  // Запись ушла в корзину за время скачивания: файл ждёт её, как файл без копии записи, — отказ
  // PENDING_LINK и повтор; восстановленная из корзины запись файл получит.
  const waiting = () => new FileRefused('PENDING_LINK')
  if (pd.url !== null) {
    const outcome = await writeFile(ctx, target, pd, { externalUrl: pd.url }, authorId)
    if (outcome === 'no_target') throw waiting()
    return outcome === 'written' ? 'link' : outcome
  }
  let stored: Awaited<ReturnType<typeof download>>
  try {
    stored = await download(ctx, client, target.projectId, pd)
  } catch (error) {
    if (isNotFound(error)) return 'not_found'
    throw error
  }
  if (stored === 'too_large') return linkAs('too_large')
  if (stored === 'empty') return linkAs('empty')
  const outcome = await writeFile(ctx, target, pd, stored, authorId)
  if (outcome === 'written') return 'downloaded'
  await ctx.storage.delete(stored.key)
  if (outcome === 'no_target') throw waiting()
  return outcome
}

// ─── Переезд за сделкой и задачей ────────────────────────────────────────────────────────────

/** Записи, которые Pipedrive переносит в другой проект вместе с файлами, и столбец их файлов. */
const MOVING = { deal: 'deal_id', task: 'task_id' } as const

type MovingType = keyof typeof MOVING

/** Файл Pipedrive у копии сделки или задачи, которую убрала в корзину синхронизация. */
export interface LeftFile {
  projectId: string
  id: string
  pipedriveId: number
  /** Прежняя копия записи: вид, id в CRM и в Pipedrive. */
  record: { type: MovingType; id: string; pipedriveId: number }
  name: string
  authorId: string
  createdAt: Date
  content: Omit<Stored, 'id'> | { externalUrl: string }
}

/** Живые файлы Pipedrive у копий сделок и задач, которые убрала синхронизация, — в проекте транзакции. */
export async function leftFiles(
  trx: Transaction<Database>,
  projectId: string,
): Promise<LeftFile[]> {
  return [
    ...(await leftFilesOf(trx, projectId, 'deal')),
    ...(await leftFilesOf(trx, projectId, 'task')),
  ]
}

async function leftFilesOf(
  trx: Transaction<Database>,
  projectId: string,
  type: MovingType,
): Promise<LeftFile[]> {
  // Столбцы запроса у сделки и задачи одинаковые: тип запроса — по сделке.
  const table = `${type as 'deal'} as r` as const
  const rows = await trx
    .selectFrom('file as f')
    .innerJoin(table, 'r.id', `f.${MOVING[type] as 'deal_id'}` as const)
    .select([
      'f.id as id',
      'r.id as recordId',
      'f.name as name',
      'f.content_type as contentType',
      'f.size as size',
      'f.storage_key as key',
      'f.external_url as externalUrl',
      'f.author_id as authorId',
      'f.created_at as createdAt',
    ])
    .where('f.deleted_at', 'is', null)
    .where(trashedBySync(type, 'r'))
    .execute()
  if (rows.length === 0) return []
  const records = await pipedriveIds(trx, type, [...new Set(rows.map((row) => row.recordId))])
  const links = await trx
    .selectFrom('external_link')
    .select(['external_id', 'entity_id'])
    .where('entity_type', '=', 'file')
    .where('source', '=', PIPEDRIVE_SOURCE)
    .where(
      'entity_id',
      'in',
      rows.map((row) => row.id),
    )
    .execute()
  const files = new Map(links.map((l) => [l.entity_id, Number(l.external_id)]))
  return rows.flatMap((row) => {
    const { id, recordId, name, authorId, key, contentType, externalUrl } = row
    const pipedriveId = files.get(id)
    const recordPipedriveId = records.get(recordId)
    const content =
      externalUrl !== null
        ? { externalUrl }
        : key !== null && contentType !== null
          ? { key, contentType, size: Number(row.size) }
          : null
    if (!pipedriveId || !recordPipedriveId || authorId === null || content === null) return []
    const createdAt = new Date(row.createdAt)
    const record = { type, id: recordId, pipedriveId: recordPipedriveId }
    return [{ projectId, id, pipedriveId, record, name, authorId, createdAt, content }]
  })
}

/** Содержимое файла — под новый ключ проекта; его нет в хранилище — отказ одного файла. */
async function copyContent(
  { storage }: FilesContext,
  { projectId }: { projectId: string },
  { key: from, contentType, size }: Omit<Stored, 'id'>,
): Promise<Stored> {
  const body = await storage.stream(from).catch(() => null)
  if (body === null) throw new FileRefused('NO_CONTENT')
  const id = randomUUID()
  const key = objectKey(projectId, id)
  await storage.put(key, body)
  return { id, key, contentType, size }
}

/**
 * Файл `left` — к живой копии его записи в другом проекте; запись нигде не живёт или уже вернулась в этот
 * проект — null. Там файл уже есть (переезд оборвался или запись вернулась) — из корзины синхронизации он
 * выходит, а удалённый в CRM остаётся удалённым. Прежняя копия уходит в корзину последней: обрыв
 * посередине повторит следующий запуск.
 */
export async function moveFile(ctx: FilesContext, left: LeftFile): Promise<'moved' | null> {
  const { record } = left
  const copy = await liveCopy(ctx, record.type, record.pipedriveId)
  if (copy === null || copy.projectId === left.projectId) return null
  const removed = (await removedInCrm(ctx, [left.pipedriveId])).size > 0
  const there =
    removed ||
    (await withSyncProject(ctx.db, copy.projectId, async (trx) => {
      const [linked] = await fileLinks(trx, [left.pipedriveId])
      if (!linked || linked.erased) return false
      if (linked.trashed) {
        await trx.updateTable('file').set(OUT_OF_TRASH).where('id', '=', linked.id).execute()
      }
      return true
    }))
  if (!there) {
    const target = { ...copy, column: MOVING[record.type] }
    const content =
      'key' in left.content ? await copyContent(ctx, copy, left.content) : left.content
    const outcome = await writeFile(ctx, target, left, content, left.authorId)
    if (outcome !== 'written' && 'key' in content) await ctx.storage.delete(content.key)
    if (outcome === 'no_target' || outcome === 'no_mirror') return null
  }
  return withSyncProject(ctx.db, left.projectId, async (trx) => {
    // Запись могла вернуться, пока файл копировался: тогда здесь он снова на месте. Блокировка держит её
    // в корзине до конца транзакции.
    const gone = await trx
      .selectFrom(record.type)
      .select('id')
      .where('id', '=', record.id)
      .where(trashedBySync(record.type, record.type))
      .forShare()
      .executeTakeFirst()
    if (!gone) return null
    await trashRow(trx, 'file', left.id)
    return 'moved'
  })
}

/** Записи-ссылки прежней копии — к живой копии в другом проекте; сколько переехало. */
async function moveLeftLinks(ctx: FilesContext, left: LeftLinks): Promise<number> {
  const id = Number(left.mainId)
  const copy = await (left.type === 'note' ? noteTarget(ctx, id) : liveCopy(ctx, left.type, id))
  return copy === null ? 0 : moveLinks(ctx.db, left, copy.projectId)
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
  /**
   * Файлы, пройденные без переноса и без отказа (id → исход): удалены в Pipedrive (`deleted`),
   * Pipedrive их больше не отдаёт (`not_found`), не к чему привязать — только товар (`no_target`;
   * запись, ушедшая в корзину за время скачивания, — отказ PENDING_LINK, не сюда). Входят в `done`;
   * картинки заметок `deleted` и `not_found` больше не запрашиваются. Перенос файла позже
   * (восстановлен в Pipedrive) снимает его отсюда.
   */
  settled: Record<string, SettledOutcome>
  /**
   * Файлы `no_target`, которые проверил код, знающий про файлы задач (тикет 46). Остальные `no_target`
   * поставил прежний код: их запрашивают снова.
   */
  checked: string[]
  /**
   * Картинки заметок, чужие для заметки (`not_note_file`): пары `<проект>:<id файла>`. В этом
   * проекте не запрашиваются снова; отказы скачивания (`failures`) — отдельно, по id файла.
   */
  foreignImages: string[]
  /**
   * Обработано в проектах зеркала и всего (status.ts): `done` — перенесённые (скачанные и
   * записи-ссылки) и `settled` без перенесённых (файл, перенесённый и потом удалённый в
   * Pipedrive, считается один раз); `total` — не меньше прочитанного списка и `done` с отказами.
   */
  done: number
  total: number
  lastRun: FilesLastRun | null
  /** Последний скачанный файл: его скачивание проверяет Pipedrive после серии отказов. */
  lastGoodFile: number | null
  /** Хост открытой проблемы FILES_REDIRECT (закрывается удачным скачиванием); нет — null. */
  redirectHost: string | null
}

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
  settled: z.record(z.string(), z.enum(['deleted', 'not_found', 'no_target'])).catch({}),
  checked: z.array(z.string()).catch([]),
  foreignImages: z.array(z.string()).catch([]),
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
  redirectHost: z.string().nullable().catch(null),
})

/** Разбор сохранённого состояния: поле не того вида или его нет — значение по умолчанию (`.catch`). */
function readState(raw: unknown): FilesState {
  return stateSchema.parse(raw !== null && typeof raw === 'object' ? raw : {})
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
 * Перенесено в проектах зеркала: файлы со ссылкой `file` и записи-ссылки (FILES_KEY) — `moved`;
 * из id Pipedrive `ids` — те, что среди перенесённых (`among`). Отказы и непройденные файлы сюда
 * не входят, прежние копии переехавших файлов (в корзине без автора) — тоже.
 */
async function transferred(
  db: Kysely<Database>,
  projects: ReadonlySet<string>,
  ids: readonly string[],
): Promise<{ moved: number; among: Set<string> }> {
  let moved = 0
  const among = new Set<string>()
  const wanted = sql`cast(${ids} as text[])`
  for (const projectId of projects) {
    const { rows } = await withProject(db, projectId, (trx) =>
      sql<{ moved: string; ids: string[] | null }>`
        with files as (
          select l.external_id as id from external_link l
            join file f on f.id::text = l.entity_id and f.project_id = l.project_id
            where l.entity_type = 'file' and l.source = ${PIPEDRIVE_SOURCE}
              and (f.deleted_at is null or num_nonnulls(f.deleted_by, f.deleted_by_api_key_id) > 0)
          union
          select k from pipedrive_unmapped u,
            jsonb_object_keys(case when jsonb_typeof(u.data -> ${FILES_KEY}::text) = 'object'
              then u.data -> ${FILES_KEY}::text else '{}'::jsonb end) k
        )
        select count(*) as moved, array_agg(id) filter (where id = any(${wanted})) as ids
        from files
      `.execute(trx),
    )
    moved += Number(rows[0]?.moved ?? 0)
    for (const id of rows[0]?.ids ?? []) among.add(id)
  }
  return { moved, among }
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
  /** Файлов на страницу списков; по умолчанию FILES_PAGE (тесты — меньше). */
  pageSize?: number
  now: () => Date
  log: (message: string) => void
}

export interface FilesResult {
  /**
   * `done` — пройдены картинки заметок, повтор, новые файлы и весь список; `budget` — доля суток
   * израсходована (или Pipedrive остановил расход); `redirect` — скачивание перенаправлено на хост
   * не из DOWNLOAD_HOSTS: перенос остановлен, открыта проблема FILES_REDIRECT; `no-mirror` —
   * проектов в зеркале нет; `no-load` — первичной загрузки не было.
   */
  status: 'done' | 'budget' | 'redirect' | 'no-mirror' | 'no-load'
  /**
   * Исходы по файлам (FileOutcome), `moved` — переехал за сделкой или задачей в другой проект,
   * `link_moved` — переехала запись-ссылка, `bad` — запись списка не той формы и без id.
   */
  files: Record<string, number>
  /** Файлы, которые не удалось перенести: id Pipedrive и код. */
  failed: { id: number; code: string }[]
  spent: number
}

/** `since_timestamp` `/v1/recents` — «ГГГГ-ММ-ДД ЧЧ:ММ:СС» UTC. */
const recentsSince = (iso: string) => new Date(iso).toISOString().slice(0, 19).replace('T', ' ')

/** Код отказа по файлу: свой (FileRefused) или общий с историей (failureCode). */
function fileFailureCode(error: unknown): string {
  return error instanceof FileRefused ? error.reason : failureCode(error)
}

/** Проектов в зеркале не осталось за время запуска. */
class MirrorGone extends Error {}

/** Хост перенаправления как `pipedrive_id` проблемы: буквы, цифры и `_:.-`, до 200 символов. */
function redirectHostKey(error: PipedriveRedirect): string {
  return (error.host ?? '').replace(/[^0-9A-Za-z_:.-]/g, '_').slice(0, 200) || 'unknown'
}

/** Проблема аккаунта FILES_REDIRECT хоста `host`. */
const redirectIssue = (host: string): PipedriveIssueKey => ({
  entity: 'file',
  pipedriveId: host,
  projectId: null,
  code: FILES_REDIRECT,
})

/** Заметка, чей исходный HTML ждёт картинки: id заметки Pipedrive, её запись, id файлов картинок. */
interface PendingNote {
  pdNoteId: number
  target: FileTarget
  fileIds: number[]
}

/**
 * Заметки проекта `projectId`, чей исходный HTML ждёт картинки (`pipedrive_unmapped`, тикет 14),
 * с живой копией. Порциями по NOTES_BATCH.
 */
async function* pendingNotes(db: Kysely<Database>, projectId: string): AsyncGenerator<PendingNote> {
  let after: string | null = null
  for (;;) {
    const { rows } = await withProject(db, projectId, (trx) =>
      sql<NoteRecordColumns & { id: string; note: string; content: string | null }>`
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
      yield { pdNoteId: Number(row.note), target, fileIds: noteImageFileIds(row.content) }
    }
    if (rows.length < NOTES_BATCH) return
    after = rows[rows.length - 1]?.id ?? null
  }
}

/**
 * Фоновый перенос файлов: файлы переехавших сделок и задач (без Pipedrive и вне доли), картинки заметок,
 * повтор отказов, файлы с прежним исходом `no_target`, новые файлы (`/v1/recents`), затем проход списка
 * от новых к старым, пока не израсходована доля суток (за вычетом истории). Только проекты зеркала и
 * после первичной загрузки.
 */
export async function runFiles(opts: FilesJobOptions): Promise<FilesResult> {
  const { db, log } = opts
  const pageSize = opts.pageSize ?? FILES_PAGE
  // Перекрытие страниц прохода: удалённые в Pipedrive за время запуска файлы сдвигают список
  // вверх, и файлы на стыке страниц читаются второй раз, а не пропускаются (второй раз их не берёт
  // `tried`). Меньше страницы — проход идёт вперёд.
  const overlap = Math.floor(pageSize / 2)
  const result: FilesResult = { status: 'done', files: {}, failed: [], spent: 0 }
  const projects = await mirrorProjects(db)
  if (projects.size === 0) return { ...result, status: 'no-mirror' }
  if (!(await readCursors(db)).has('deal')) {
    log('Файлы Pipedrive пропущены: первичной загрузки не было (pipedrive-sync load)')
    return { ...result, status: 'no-load' }
  }
  const ctx: FilesContext = {
    db,
    storage: opts.storage,
    projects,
    users: new Map(),
    members: new Map(),
  }
  const count = (outcome: string, files = 1) => {
    if (files > 0) result.files[outcome] = (result.files[outcome] ?? 0) + files
  }
  for (const projectId of [...projects].sort()) {
    for (const left of await withProject(db, projectId, (trx) => leftFiles(trx, projectId))) {
      try {
        // Проект мог выйти из зеркала за время запуска.
        ctx.projects = await mirrorProjects(db)
        if (!ctx.projects.has(projectId)) break
        if ((await moveFile(ctx, left)) !== null) count('moved')
      } catch (error) {
        if (isFatal(error)) throw error
        result.failed.push({ id: left.pipedriveId, code: fileFailureCode(error) })
      }
    }
    for (const left of await withProject(db, projectId, (trx) => leftLinks(trx, projectId))) {
      try {
        ctx.projects = await mirrorProjects(db)
        if (!ctx.projects.has(projectId)) break
        count('link_moved', await moveLeftLinks(ctx, left))
      } catch (error) {
        if (isFatal(error)) throw error
        const code = fileFailureCode(error)
        result.failed.push(...Object.keys(left.files).map((id) => ({ id: Number(id), code })))
      }
    }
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
    retry: retry.slice(0, HISTORY_RETRY_LIMIT),
    inFlight,
    spent: start.spent + spent(),
  })
  /**
   * Что этот запуск уже брал: картинка заметки — пара `<проект>:<id>` (заметка может быть в двух
   * проектах зеркала), остальное — id файла. Второй раз за запуск не берётся.
   */
  const tried = new Set<string>()
  const streak: StreakEntry<number>[] = []

  /**
   * Один файл `id`: `fn` переносит его; исход — или null, если файл уже брали или отказ. Отказ —
   * в `failures` (и серия «Pipedrive не отвечает»); ошибка, обрывающая запуск (и перенаправление
   * не на разрешённый хост), — дальше. `from` — начало страницы прохода.
   */
  async function attempt(
    id: number,
    from: number | undefined,
    fn: () => Promise<FileOutcome>,
    triedKey = String(id),
  ): Promise<FileOutcome | null> {
    if (tried.has(triedKey)) return null
    tried.add(triedKey)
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
    const key = String(id)
    let code: string
    try {
      const outcome = await fn()
      count(outcome)
      streak.length = 0
      const closed: { host: string | null } = { host: null }
      await updateFilesState(db, (s) => {
        // Чужая картинка заметки — только в этом проекте (`triedKey`); отказы и исходы самого
        // файла не трогаются.
        if (outcome === 'not_note_file') {
          return { ...finish(s, null), foreignImages: [...new Set([...s.foreignImages, triedKey])] }
        }
        // Проект вышел из зеркала посреди переноса: о файле ничего нового не узнали, отметки прежние, и
        // следующий запуск спросит его снова (тикет 45).
        if (outcome === 'no_mirror') return finish(s, null, [...s.retry, id])
        const { [key]: _done, ...failures } = s.failures
        const { [key]: _was, ...settled } = s.settled
        if (isSettled(outcome)) settled[key] = outcome
        const checked = s.checked.filter((id) => id !== key)
        if (outcome === 'no_target') checked.push(key)
        const downloaded = outcome === 'downloaded'
        if (downloaded) closed.host = s.redirectHost
        return {
          ...finish(s, null),
          failures,
          settled,
          checked,
          lastGoodFile: downloaded ? id : s.lastGoodFile,
          redirectHost: downloaded ? null : s.redirectHost,
        }
      })
      // Скачивание снова идёт: хост дописан в DOWNLOAD_HOSTS — проблема перенаправления закрыта.
      if (closed.host !== null) await resolveIssue(db, redirectIssue(closed.host))
      return outcome
    } catch (error) {
      if (isFatal(error) || error instanceof PipedriveRedirect) throw error
      code = fileFailureCode(error)
    }
    let before: HistoryFailure | undefined
    result.failed.push({ id, code })
    await updateFilesState(db, (s) => {
      before = s.failures[key]
      const attempts = (before?.attempts ?? 0) + 1
      const { [key]: _was, ...settled } = s.settled
      return { ...finish(s, null), settled, failures: { ...s.failures, [key]: { code, attempts } } }
    })
    if (!PIPEDRIVE_DOWN_CODE.test(code)) {
      streak.length = 0
      return null
    }
    streak.push({ id, before, place: from })
    if (streak.length < HISTORY_FAILURE_STREAK) return null
    // Серия — только подозрение: скачивание последнего удачного файла отвечает — виноваты сами
    // файлы серии, их попытки засчитаны.
    const { lastGoodFile } = await filesState(db)
    const answer = await pipedriveAnswers(async () => {
      if (lastGoodFile === null) await client.get('/users')
      else await (await client.download(`/v1/files/${lastGoodFile}/download`)).cancel()
    }).catch((error: unknown) => error)
    if (answer === true) {
      streak.length = 0
      return null
    }
    // Pipedrive не отвечает: попытки серии не засчитаны, файлы серии из повтора — снова в его
    // начало, место прохода — к странице первого файла серии из прохода (undoStreak).
    await updateFilesState(db, (s) => {
      const undone = undoStreak(s, streak)
      return {
        ...finish(s, null, undone.retry),
        failures: undone.failures,
        start: undone.first?.place ?? s.start,
      }
    })
    const ids = new Set(streak.map((f) => f.id))
    result.failed = result.failed.filter((f) => !ids.has(f.id))
    if (answer !== false) throw answer
    throw new PipedriveNotResponding(
      `Pipedrive не отвечает: ${streak.length} файлов подряд без ответа (${code}) и проверочный запрос тоже — запуск остановлен, попытки этих файлов не засчитаны`,
    )
  }

  /** Файл по id (`GET /v1/files/{id}`); Pipedrive его не отдаёт — null. */
  async function fetchFile(id: number): Promise<PdFile | null> {
    let raw: unknown
    try {
      raw = await client.get(`/v1/files/${id}`)
    } catch (error) {
      if (isNotFound(error)) return null
      throw error
    }
    const pd = toPdFile(raw)
    if (pd === null) throw new FileRefused('PD_BAD_RECORD')
    return pd
  }

  /** Повтор: файл по id — к своей записи. */
  async function byId(id: number): Promise<FileOutcome> {
    const pd = await fetchFile(id)
    return pd === null ? 'not_found' : listed(pd, await removedInCrm(ctx, [id]))
  }

  /**
   * Файл с прежней записью-ссылкой `remote` в проекте `projectId`: строкой-ссылкой к своей записи
   * (автора прежняя запись не хранит — файл читается заново), затем запись убирается.
   */
  async function fromRemoteLink(id: number, projectId: string): Promise<FileOutcome> {
    const outcome = await byId(id)
    if (outcome === 'link' || outcome === 'exists') {
      await withSyncProject(db, projectId, (trx) => dropRemoteLink(trx, id))
    }
    return outcome
  }

  /**
   * Картинка заметки `note`: файл этой заметки или той же записи Pipedrive (belongsToNote) — к
   * записи заметки в её проекте; чужой — `not_note_file` до скачивания. Уже перенесён в проект
   * заметки или удалён в CRM — без запроса Pipedrive.
   */
  async function noteImage(id: number, note: PendingNote): Promise<FileOutcome> {
    if (await alreadyDone(ctx, note.target.projectId, id)) return 'exists'
    if ((await removedInCrm(ctx, [id])).has(id)) return 'exists'
    const pd = await fetchFile(id)
    if (pd === null) return 'not_found'
    if (pd.deleted) return 'deleted'
    if (!(await belongsToNote(ctx, pd, note.target, note.pdNoteId))) return 'not_note_file'
    return transferFile(ctx, client, pd, note.target)
  }

  /** Файл из списка или по id: удалённый — пропуск, и в CRM (`removed`); иначе к своей записи. */
  async function listed(pd: PdFile, removed: ReadonlySet<number>): Promise<FileOutcome> {
    if (pd.deleted) return 'deleted'
    const where = await fileTarget(ctx, pd)
    if (where === null) return 'no_target'
    if (await alreadyDone(ctx, where.projectId, pd.pipedriveId)) return 'exists'
    if (removed.has(pd.pipedriveId)) return 'exists'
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

  /**
   * Записи списка (`/v1/files` или данные `/v1/recents`): по одной. Запись не той формы с id —
   * отказ PD_BAD_RECORD (повтор читает файл по id); без id — только в итоге (`bad`).
   */
  async function listedPage(items: readonly unknown[], from: number | undefined): Promise<void> {
    // Удалённые в CRM — одним чтением на страницу, а не на каждый файл первой загрузки.
    const ids = items.flatMap((raw) => toPdFile(raw)?.pipedriveId ?? [])
    const removed = await removedInCrm(ctx, ids)
    for (const raw of items) {
      const pd = toPdFile(raw)
      if (pd !== null) {
        await attempt(pd.pipedriveId, from, () => listed(pd, removed))
        continue
      }
      const id = pipedriveIdSchema.safeParse((raw as { id?: unknown } | null)?.id)
      if (!id.success) {
        count('bad')
        continue
      }
      await attempt(id.data, from, async () => {
        throw new FileRefused('PD_BAD_RECORD')
      })
    }
  }

  try {
    ctx.users = await syncedUsers(db, client)

    // 1. Картинки заметок — раньше остальных: без них заметка неполная. Заметка пересобирается
    // один раз, после всех своих картинок.
    for (const projectId of [...projects].sort()) {
      for await (const note of pendingNotes(db, projectId)) {
        const { failures, settled, foreignImages } = await filesState(db)
        let ready = false
        for (const fileId of note.fileIds) {
          const key = String(fileId)
          const here = `${projectId}:${fileId}`
          if ((failures[key]?.attempts ?? 0) >= HISTORY_MAX_ATTEMPTS) continue
          // Pipedrive картинку больше не отдаёт — не запрашивается; исходный HTML остаётся.
          if (settled[key] === 'deleted' || settled[key] === 'not_found') continue
          // Чужая для заметки этого проекта — не запрашивается; в другом проекте — решается там.
          if (foreignImages.includes(here)) continue
          const outcome = await attempt(fileId, undefined, () => noteImage(fileId, note), here)
          if (outcome === 'downloaded' || outcome === 'exists') ready = true
        }
        if (ready) await rebuildNote(note.pdNoteId)
      }
    }

    // 2. Повтор: оборванные и не перенесённые прошлыми запусками.
    for (const id of start.retry) await attempt(id, undefined, () => byId(id))

    // Внешние файлы, которые прежняя загрузка оставила записями-ссылками.
    for (const projectId of [...projects].sort()) {
      const { failures, settled } = await filesState(db)
      for (const id of await withProject(db, projectId, remoteLinks)) {
        const key = String(id)
        if ((failures[key]?.attempts ?? 0) >= HISTORY_MAX_ATTEMPTS || key in settled) continue
        await attempt(id, undefined, () => fromRemoteLink(id, projectId))
      }
    }

    // Файлы, которые прежний код пропустил как `no_target` (тикет 46): по id, один раз. Не уместились в
    // долю суток — остальные помечены и ждут следующего запуска.
    const skipped = await filesState(db)
    const checked = new Set(skipped.checked)
    for (const [key, outcome] of Object.entries(skipped.settled)) {
      const id = Number(key)
      if (outcome === 'no_target' && !checked.has(key)) await attempt(id, undefined, () => byId(id))
    }

    // 3. Новые и изменённые файлы с прошлого запуска; первый запуск — всё старое пройдёт проход.
    if (start.since !== null) {
      let from = 0
      for (;;) {
        const page = await client.getPage('/v1/recents', {
          since_timestamp: recentsSince(start.since),
          items: 'file',
          start: from,
          limit: pageSize,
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

    // 4. Проход списка от новых к старым. Продолжение — со страницы в работе и одной раньше, и
    // каждая следующая страница — с перекрытием (`overlap`): удалённые в Pipedrive файлы сдвигают
    // список вверх, и не пройденные не теряются.
    const passed = await filesState(db)
    if (!passed.complete) {
      let from = Math.max(0, (passed.start ?? 0) - pageSize)
      for (;;) {
        await updateFilesState(db, (s) => ({ ...finish(s, null), start: from }))
        const page = await client.getPage('/v1/files', {
          start: from,
          limit: pageSize,
          sort: 'update_time DESC',
        })
        const end = from + page.items.length
        await updateFilesState(db, (s) => ({ ...s, listed: Math.max(s.listed, end) }))
        await listedPage(page.items, from)
        if (page.nextStart === null) {
          await updateFilesState(db, (s) => ({ ...finish(s, null), complete: true }))
          break
        }
        from = Math.max(from + 1, page.nextStart - overlap)
      }
    }
  } catch (error) {
    if (error instanceof MirrorGone) {
      result.status = 'no-mirror'
    } else {
      // Файл в работе — в начало повтора. Попытка засчитывается только за неожиданную ошибку
      // (не остановка расхода, не 401/429, не сеть, не база, не перенаправление на чужой хост —
      // в них файл ни при чём): файл, на котором запуск обрывается раз за разом, после
      // HISTORY_MAX_ATTEMPTS остаётся в отказах.
      const redirect = error instanceof PipedriveRedirect ? error : null
      const host = redirect === null ? null : redirectHostKey(redirect)
      const stop = isPipedriveStop(error)
      const blamed = !isFatal(error) && redirect === null
      await updateFilesState(db, (s) => {
        const marked = host === null ? s : { ...s, redirectHost: host }
        const id = s.inFlight
        if (id === null) return finish(marked, null)
        const key = String(id)
        const attempts = (s.failures[key]?.attempts ?? 0) + 1
        const failures = blamed
          ? { ...s.failures, [key]: { code: fileFailureCode(error), attempts } }
          : s.failures
        const again = (!blamed || attempts < HISTORY_MAX_ATTEMPTS) && !s.retry.includes(id)
        return { ...finish(marked, null, again ? [id, ...s.retry] : s.retry), failures }
      })
      if (host !== null) {
        // Общий отказ, не одного файла: каждый следующий файл перенаправился бы туда же. Запуск
        // остановлен без попыток; хост — в блокирующей проблеме: его проверяют и дописывают в
        // DOWNLOAD_HOSTS (client.ts), если это хранилище Pipedrive.
        await raiseIssue(db, { ...redirectIssue(host), blocking: true })
        result.status = 'redirect'
        log(
          `Файлы Pipedrive: остановлено — скачивание перенаправлено на хост вне DOWNLOAD_HOSTS (${host}); проблема ${FILES_REDIRECT}`,
        )
      } else if (!stop) {
        await recordRun(db, opts, result, spent(), 'error').catch(() => undefined)
        throw error
      } else {
        result.status = 'budget'
        log(
          `Файлы Pipedrive: остановлено — ${error instanceof Error ? error.name : 'стоп'}; продолжение следующим запуском`,
        )
      }
    }
  }
  result.spent = spent()
  await recordRun(db, opts, result, result.spent, result.status)
  log(
    `Файлы Pipedrive: ${result.status}; файлы ${JSON.stringify(result.files)}, отказов ${result.failed.length}, токенов ${result.spent}`,
  )
  return result
}

/**
 * Итог запуска и ход переноса (по проектам зеркала на конец запуска) — в состояние. `done` —
 * перенесённые (transferred) и пройденные без переноса (`settled`, кроме перенесённых), без
 * отказов; `total` — не
 * меньше прочитанного списка и `done` с отказами: законченный проход без отказов даёт
 * `done = total`.
 */
async function recordRun(
  db: Kysely<Database>,
  opts: FilesJobOptions,
  result: FilesResult,
  spent: number,
  status: string,
): Promise<void> {
  const settled = Object.keys((await filesState(db)).settled)
  const { moved, among } = await transferred(db, await mirrorProjects(db), settled)
  const run: FilesLastRun = {
    at: opts.now().toISOString(),
    status,
    files: result.files,
    failed: result.failed.length,
    spent,
  }
  await updateFilesState(db, (s) => {
    // Перенесённый и потом удалённый в Pipedrive файл — уже в `moved`: второй раз не считается.
    const done = moved + Object.keys(s.settled).filter((id) => !among.has(id)).length
    return {
      ...s,
      done,
      total: Math.max(s.listed, done + Object.keys(s.failures).length),
      lastRun: run,
    }
  })
}
