import { type Database, withProject } from '@alpi/db'
import {
  isCleanNoteEmpty,
  MAX_NOTE_INPUT_LENGTH,
  MAX_NOTE_LENGTH,
  type NoteImageRecord,
  noteImageRefs,
  noteImageSrc,
  parseNoteImageSrc,
  readNoteInput,
  sanitizeNoteInput,
} from '@alpi/shared'
import { type Kysely, sql, type Transaction } from 'kysely'
import { z } from 'zod'
import { recordChanges } from '../change-log/record.ts'
import { pipedriveIds } from '../contacts/contacts.ts'
import { NOT_EDITED } from '../notes/edited.ts'
import { findNoteImages } from '../notes/images.ts'
import { MAX_PINNED_NOTES } from '../notes/openapi.ts'
import type { PipedriveClient, Query } from '../pipedrive-filters/client.ts'
import { OUT_OF_TRASH } from '../trash/mark.ts'
import { readCarried, sameContent, writeCarried } from './carried.ts'
import { chooseProject, homeProject, type PartyHomes } from './contacts.ts'
import { applySourceTimes, withSyncProject } from './context.ts'
import { STANDARD_FIELDS_KEY, writeUnmappedSection } from './fields.ts'
import { flushIssues, newIssues, PENDING_LINK, type PendingIssues, withIssues } from './issues.ts'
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
import {
  atHome,
  currentProject,
  deletedByUser,
  inTrash,
  latestCopy,
  projectIds,
  trashRow,
} from './trash-links.ts'
import { ensureOwner, type SyncedUser } from './users.ts'

// Заметки из Pipedrive (тикет crm-pipedrive-sync/14; spec.md, «Запись»; ADR 0001, 0008).
//
// - Текст — HTML Pipedrive через те же функции, что запись заметки в API (noteTextFromInput,
//   apps/api/src/notes/note-text.ts): разбор входа readNoteInput (предел вложенности), проверка
//   картинок по файлам-картинкам проекта findNoteImages, общая очистка sanitizeNoteInput
//   (`crm-pipedrive-look/45`, packages/shared/src/notes), затем предел длины MAX_NOTE_LENGTH и
//   пустота. Без предела длины входа MAX_NOTE_INPUT_LENGTH: заметка Pipedrive с большой
//   картинкой `data:` после очистки помещается, и её не блокирует длина того, что очистка
//   вырежет. Своей очистки HTML здесь нет. Что очистка вырезала, никуда не пишется. Таблицы остаются;
//   заметке, записанной до них, та же версия их возвращает (lostTable, crm-pipedrive-sync/36).
// - Картинка — файл Pipedrive (id файла из адреса — classifyImageUrl пробного прогона, тикет 05):
//   до очистки адрес в `src` тега `img` меняется на путь файла CRM по ссылке `file` (тикет 20),
//   и очистка его оставляет. Файл ещё не перенесён — адрес остаётся адресом Pipedrive, очистка
//   удаляет картинку, а исходный HTML ложится в `pipedrive_unmapped` (STANDARD_FIELDS_KEY,
//   `content`; не длиннее MAX_NOTE_INPUT_LENGTH, иначе — проблема NOTE_SOURCE_TOO_LONG); после
//   переноса файла тикет 20 пересобирает заметку (convertNote). Другие адреса картинок не
//   трогаются: их удаляет очистка.
// - Заметка CRM привязана ровно к одной записи: к сделке, если она есть (как в карточке
//   Pipedrive), иначе к сделке лида (ссылка `lead`, тикет 17), иначе к контакту, а если живой
//   копии контакта нет ни в одном проекте — к организации (как задачи, тикет 13). Проект — где у
//   этой записи живая копия (копия в корзине — не связь, PENDING_LINK); таких несколько (копии
//   контакта в ALPI и «Франче») — ALPI (тикет 13, подтверждено владельцем 2026-12-04: копию в оба
//   проекта не делаем). Проекта нет — PENDING_LINK (проблема аккаунта), заметка не пишется,
//   прежняя версия остаётся. Заметка сделки не уходит в проект её контакта, пока сделки нет.
// - Автор — участник проекта заметки (ensureOwner: проект определён данными заметки, участие
//   заводить можно). Автора нельзя сопоставить — UNKNOWN_USER, заметка не пишется.
// - Изменение применяется, только если `update_time` Pipedrive новее `updated_at` копии. Та же
//   версия только доделывает перенос: заметка ушла к другой записи (её сделку слили) — копия
//   переходит; ушла в другой проект (сделку перенесли) — там новая копия, прежняя — в корзину;
//   вернулась в проект, где её копия той же версии в корзине, — копия возвращается. Смена сделки
//   или контакта — UPDATE копии (права 0026, 0027: id, закрепление и история правок остаются).
//   Смена организации или автора — у роли приложения нет права их менять: прежняя копия
//   удаляется и вставляется новая (новый id; закрепление переносится в новую копию той же
//   записью, а прежние тексты — moveTextHistory: историю удалённой строки стирает триггер
//   note_history_purge).
// - Живая копия новее этой версии (заметку правили в CRM или пришла опоздавшая версия) решает сама:
//   сделка переехала в другой проект — туда едет текст этой копии со временем и автором правки и
//   закреплением (crmVersion; тикет 41). Куда — по записи самой копии, а не по опоздавшей версии. Сделка
//   вернулась, а копию в новом проекте не меняли — прежняя выходит из корзины целой, с картинками,
//   которые загрузили в CRM (carried.ts). Кто исправил, видно, только если он участник нового проекта
//   (notes/notes.ts).
//   Прежнее «версия старше копии в другом проекте ничего не пишет» отменено 2026-12-24, 13.0.5, тикет
//   crm-pipedrive-sync/41. Прежние тексты (журнал) остаются у копии в корзине.
// - Правка и удаление человеком (тикет crm-deals/30): правка в CRM ставит `updated_at` временем
//   правки, поэтому прежняя версия Pipedrive её не перезаписывает, и convertNote такой текст не
//   трогает. Более новая версия Pipedrive ложится поверх, а текст человека остаётся в истории
//   заметки (change_log, `text`, без автора). Удалённая человеком заметка не возвращается той же
//   версией и после очистки корзины: её версию хранит external_link.removed_version (0087).
// - Удаление (`active_flag = false`; списком удалённые не приходят — их находит ночная сверка,
//   тикет 16, trashLinked): копии в корзину, `updated_at` — время удаления, более старая живая
//   версия копию не вернёт. Заметки в Pipedrive не объединяются — шагов объединения нет.
// - Запись — withSyncProject: триггер deal_touch не сдвигает «Час оновлення» сделки; без событий
//   CRM, без журнала. Проблемы — в транзакции записи (issues.ts), без текста заметки: только
//   id и код.
// - Закрепление (тикет 25; столбец note.pinned_at, `crm-pipedrive-look/02`): заметка закреплена,
//   если в Pipedrive стоит флаг закрепления той записи, к которой она привязана в CRM
//   (`pinned_to_deal_flag`, у заметки лида — `pinned_to_lead_flag`, `pinned_to_person_flag`,
//   `pinned_to_organization_flag`); флаги других записей не читаются. Время закрепления —
//   `update_time` версии, которая закрепила (точного времени Pipedrive не отдаёт); пока заметка
//   закреплена, новые версии и новая копия (смена организации или автора) время не меняют. В другой
//   проект едет закрепление живой копии — и той же версии: закрепили и открепили её в CRM (тикет 41).
//   Не больше MAX_PINNED_NOTES живых закреплённых у записи — первые по времени закрепления
//   (balancePins); остальные не закреплены и ждут с не блокирующей проблемой NOTE_PIN_LIMIT,
//   а освободилось место (открепили, удалили, увели к другой записи) — его занимает самая ранняя
//   из ждущих. Заметки CRM без ссылки Pipedrive, закреплённые в CRM, место занимают, но не
//   вытесняются. Закрепление — update заметки: «Час оновлення» сделки не сдвигается.

/** Сущность Pipedrive в проблемах, ссылках и `pipedrive_unmapped`. */
const ENTITY = 'note'

/**
 * Текст после очистки не годится для заметки CRM (длиннее MAX_NOTE_LENGTH, теги глубже предела,
 * пустой без картинок, ждущих перенос): заметка не пишется, прежняя версия остаётся.
 */
export const NOTE_TEXT_INVALID = 'NOTE_TEXT_INVALID'

/**
 * Картинки заметки ждут перенос файла, но исходный HTML длиннее MAX_NOTE_INPUT_LENGTH и в
 * `pipedrive_unmapped` не сохранён: convertNote их не вернёт. Не блокирующая — заметка записана
 * без этих картинок.
 */
export const NOTE_SOURCE_TOO_LONG = 'NOTE_SOURCE_TOO_LONG'

/**
 * Заметка закреплена в Pipedrive, но у её записи уже MAX_PINNED_NOTES закреплённых раньше: в
 * CRM не закреплена, пока не освободится место (balancePins). Не блокирующая.
 */
export const NOTE_PIN_LIMIT = 'NOTE_PIN_LIMIT'

/** Проблемы заметки в проекте: закрываются записью заметки или её удалением. */
const NOTE_ISSUE_CODES = [NOTE_TEXT_INVALID, NOTE_SOURCE_TOO_LONG, NOTE_PIN_LIMIT] as const

/**
 * Текст заметки, у которой после очистки ничего не осталось, кроме картинок, ещё не перенесённых
 * из Pipedrive: пустую заметку база не примет. convertNote заменит его, когда файлы перенесут.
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
  pinned_to_deal_flag: z.boolean().nullish(),
  pinned_to_lead_flag: z.boolean().nullish(),
  pinned_to_person_flag: z.boolean().nullish(),
  pinned_to_organization_flag: z.boolean().nullish(),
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
  /** Флаги закрепления Pipedrive: на сделке, лиде, персоне (контакт), организации. */
  pinnedTo: { deal: boolean; lead: boolean; contact: boolean; organization: boolean }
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
    pinnedTo: {
      deal: pd.pinned_to_deal_flag === true,
      lead: pd.pinned_to_lead_flag === true,
      contact: pd.pinned_to_person_flag === true,
      organization: pd.pinned_to_organization_flag === true,
    },
    createdAt,
    updatedAt,
  }
}

export const NOTES_PATH = '/v1/notes'

/** Заметки Pipedrive: `GET /v1/notes` по страницам; `query` — например `updated_since` опроса. */
export async function fetchNotes(
  client: Pick<PipedriveClient, 'getAll'>,
  query?: Query,
): Promise<unknown[]> {
  return client.getAll(NOTES_PATH, query)
}

/** Пользователи, которые нужны записи заметок. */
export interface NoteSyncContext {
  db: Kysely<Database>
  /** Пользователи Pipedrive после `upsertUser` (users.ts): id Pipedrive → учётная запись. */
  users: ReadonlyMap<number, SyncedUser>
  /** Сделки воронок, которые не переносят (LoadContext.skippedDeals): их заметки — тоже. */
  skippedDeals?: ReadonlySet<number>
  /** Проекты синхронизации (зеркала): корзина и перенос копий — только в них; не задано — все. */
  projects?: ReadonlySet<string>
  /** Проекты контакта и организации по их сделкам (PartyHomes); не задано — по живым копиям. */
  homes?: PartyHomes | undefined
}

/**
 * Что стало с заметкой в проекте: `created`, `updated`; `unchanged` — версия не новее;
 * `trashed` — в корзине (удалена в Pipedrive или ушла в другой проект); `skipped` — удалена в
 * Pipedrive и копии нет, заметка ни к чему не привязана или воронку её сделки не переносят;
 * `blocked` — проблема, заметка не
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

/** Вид записи, к которой привязана заметка. */
type TargetKind = 'deal' | 'contact' | 'organization'

/** Столбец заметки для записи вида `kind`. */
const TARGET_COLUMN = {
  deal: 'deal_id',
  contact: 'contact_id',
  organization: 'organization_id',
} as const satisfies Record<TargetKind, string>

/** Запись CRM, к которой привязана заметка: вид и id записи. */
interface Target {
  kind: TargetKind
  id: string
}

/**
 * Копия заметки проекта транзакции по ссылке (запись могла уйти из базы очисткой корзины). Её
 * запись читает и перенос файлов (files.ts, тикет 20).
 */
export async function noteRow(trx: Transaction<Database>, pipedriveId: number, lock = false) {
  const id = await findLinked(trx, 'note', pipedriveId)
  if (id === null) return null
  const row = await trx
    .selectFrom('note')
    .select([
      'id',
      'updated_at',
      'deleted_at',
      'deleted_by',
      'deleted_by_api_key_id',
      'deal_id',
      'contact_id',
      'organization_id',
      'author_id',
      'text',
      'pinned_at',
      'edited_at',
      'edited_by',
      sql<boolean>`exists (
        select 1 from deal d where d.id = note.deal_id and d.deleted_at is null
      )`.as('deal_live'),
      // Закреплена в Pipedrive, а места у записи ещё нет (balancePins).
      sql<boolean>`exists (
        select 1 from pipedrive_issue i
        where i.entity = ${ENTITY} and i.pipedrive_id = ${String(pipedriveId)}
          and i.code = ${NOTE_PIN_LIMIT} and i.resolved_at is null
      )`.as('pin_waits'),
    ])
    .where('id', '=', id)
    .$if(lock, (qb) => qb.forUpdate())
    .executeTakeFirst()
  return row ?? null
}

type NoteRow = NonNullable<Awaited<ReturnType<typeof noteRow>>>

/**
 * Заметка, которую убрал в корзину человек или ключ и которой в базе уже нет (0087,
 * note_removed_version), — в виде копии в корзине для deletedByUser; такой нет — null.
 */
async function removedNote(trx: Transaction<Database>, pipedriveId: number) {
  const link = await trx
    .selectFrom('external_link')
    .select('removed_version')
    .where('entity_type', '=', 'note')
    .where('source', '=', PIPEDRIVE_SOURCE)
    .where('external_id', '=', String(pipedriveId))
    .executeTakeFirst()
  const version = link?.removed_version ?? null
  // Кто удалил, отметка не хранит: deletedByUser важно только, что не синхронизация.
  return version === null
    ? null
    : { updated_at: version, deleted_at: version, deleted_by: '', deleted_by_api_key_id: null }
}

/**
 * Прежние тексты заметки `fromId` — новой её строке `toId`, с тем же временем и авторами правок.
 * Зовётся до удаления прежней строки: вместе с ней триггер стирает и её историю (0034).
 */
async function moveTextHistory(
  trx: Transaction<Database>,
  fromId: string,
  toId: string,
): Promise<void> {
  const texts = trx
    .selectFrom('change_log')
    .select([
      'project_id',
      'occurred_at',
      'actor_id',
      'actor_api_key_id',
      'entity_type',
      sql<string>`${toId}::uuid`.as('entity_id'),
      'field',
      'before',
      'after',
    ])
    .where('entity_type', '=', 'note')
    .where('entity_id', '=', fromId)
    .where('field', '=', 'text')
  await trx
    .insertInto('change_log')
    .columns([
      'project_id',
      'occurred_at',
      'actor_id',
      'actor_api_key_id',
      'entity_type',
      'entity_id',
      'field',
      'before',
      'after',
    ])
    .expression(texts)
    .execute()
}

/** Живая (не в корзине) запись проекта транзакции по ссылке Pipedrive; нет — null. */
export async function liveRecord(
  trx: Transaction<Database>,
  linkType: 'deal' | 'lead' | 'contact' | 'organization' | 'task',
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

/** Живая запись вида `kind` заметки в проекте транзакции (сделка — и сделка лида); нет — null. */
async function recordIn(
  trx: Transaction<Database>,
  pd: PdNote,
  kind: TargetKind,
): Promise<string | null> {
  if (kind === 'deal') {
    if (pd.dealPipedriveId !== null) return liveRecord(trx, 'deal', pd.dealPipedriveId)
    return pd.leadPipedriveId === null ? null : liveRecord(trx, 'lead', pd.leadPipedriveId)
  }
  if (kind === 'contact') {
    return pd.personPipedriveId === null ? null : liveRecord(trx, 'contact', pd.personPipedriveId)
  }
  return pd.organizationPipedriveId === null
    ? null
    : liveRecord(trx, 'organization', pd.organizationPipedriveId)
}

/** Копия привязана к записи `target`. */
const attachedTo = (row: NoteRow, target: Target) => row[TARGET_COLUMN[target.kind]] === target.id

/** Запись заметки: её столбец в `note` и id. */
interface NoteRecord {
  column: (typeof TARGET_COLUMN)[TargetKind]
  id: string
}

/** Запись, к которой привязана копия; ни к чему — null. */
function recordOf(row: NoteRow): NoteRecord | null {
  for (const column of Object.values(TARGET_COLUMN)) {
    const id = row[column]
    if (id !== null) return { column, id }
  }
  return null
}

/**
 * Закреплена ли заметка в Pipedrive на записи вида `kind`, к которой она привязана в CRM: у
 * сделки — флаг сделки, у сделки лида — флаг лида. Флаги других записей не читаются.
 */
function pinWanted(pd: PdNote, kind: TargetKind): boolean {
  if (kind === 'deal') return pd.dealPipedriveId !== null ? pd.pinnedTo.deal : pd.pinnedTo.lead
  return pd.pinnedTo[kind]
}

/** Закрепление копии `row`, с которым она едет в другой проект; ждущая места ждёт его и там. */
const pinOf = (row: NoteRow) => row.pinned_at ?? (row.pin_waits ? row.updated_at : null)

/**
 * Не больше MAX_PINNED_NOTES живых закреплённых заметок у записи `record` в проекте транзакции.
 * Кандидаты — закреплённые и ждущие (открыта NOTE_PIN_LIMIT; кроме заметки `ownId`, чьё
 * закрепление вызывающий только что записал сам). Заметки CRM без ссылки Pipedrive остаются
 * закреплены и занимают место; из заметок Pipedrive первые по времени закрепления (ждущая —
 * временем своей версии Pipedrive, `updated_at`) закреплены на оставшиеся места, их
 * NOTE_PIN_LIMIT закрывается; остальные откреплены и ждут с NOTE_PIN_LIMIT. Счёт — под той же
 * рекомендательной блокировкой записи, что закрепление в API (apps/api/src/notes/notes.ts,
 * pinAllowed).
 */
async function balancePins(
  trx: Transaction<Database>,
  projectId: string,
  record: NoteRecord,
  ownId: string | null,
  issues: PendingIssues,
): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`note_pin:${record.id}`}, 0))`.execute(
    trx,
  )
  const { rows } = await sql<{
    id: string
    pinned_at: Date | null
    updated_at: Date
    pipedrive_id: string | null
    waiting: boolean
  }>`
    select * from (
      select n.id, n.pinned_at, n.updated_at, l.external_id as pipedrive_id,
        n.id is distinct from ${ownId}::uuid and exists (
          select 1 from pipedrive_issue i
          where i.project_id = n.project_id and i.entity = ${ENTITY}
            and i.pipedrive_id = l.external_id and i.code = ${NOTE_PIN_LIMIT}
            and i.resolved_at is null
        ) as waiting
      from note n
      left join external_link l on l.project_id = n.project_id and l.entity_type = ${ENTITY}
        and l.source = ${PIPEDRIVE_SOURCE} and l.entity_id = n.id::text
        -- Повтор условия готовыми значениями: приведение uuid к text под row-level security не
        -- уходит в индекс, и без этой строки читались бы все ссылки на заметки проекта.
        and l.entity_id = any(array(
          select own.id::text from note own
          where own.project_id = ${projectId} and ${sql.ref(`own.${record.column}`)} = ${record.id}
        ))
      where n.project_id = ${projectId} and ${sql.ref(`n.${record.column}`)} = ${record.id}
        and n.deleted_at is null
    ) candidate
    where pinned_at is not null or waiting
    order by coalesce(pinned_at, updated_at), id
  `.execute(trx)
  // Заметки CRM без ссылки Pipedrive (закреплены в CRM) занимают место, но не вытесняются:
  // проблему им не поставить, и место к ним уже не вернулось бы.
  let used = rows.filter((row) => row.pipedrive_id === null).length
  for (const row of rows) {
    if (row.pipedrive_id === null) continue
    const key = noteKey(projectId, Number(row.pipedrive_id), NOTE_PIN_LIMIT)
    const pinned = used < MAX_PINNED_NOTES
    if (pinned) used += 1
    if (pinned !== (row.pinned_at !== null)) {
      await trx
        .updateTable('note')
        .set({ pinned_at: pinned ? row.updated_at : null })
        .where('id', '=', row.id)
        .execute()
    }
    if (!pinned) issues.raise.push({ ...key, blocking: false })
    else if (row.waiting) issues.resolve.push(key)
  }
}

/** Раздел API файла CRM по столбцу его записи (путь картинки заметки). */
const FILE_RECORD: Record<(typeof TARGET_COLUMN)[TargetKind], NoteImageRecord> = {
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
      and l.external_id = any(${pdFileIds.map(String)}::text[])
      -- Файл-ссылка картинкой не станет: содержимого в CRM нет.
      and f.external_url is null
  `.execute(trx)
  const sources = new Map<number, string>()
  for (const row of rows) {
    const column = (['deal_id', 'contact_id', 'organization_id'] as const).find(
      (c) => row[c] !== null,
    )
    if (column === undefined) continue
    const recordId = row[column] ?? ''
    sources.set(
      Number(row.external_id),
      noteImageSrc({ record: FILE_RECORD[column], recordId, fileId: row.id }),
    )
  }
  return sources
}

/** Начало тега `img` (имя тега — до пробела, `/` или конца куска). */
const IMG_START = /^<img(?=[\s/]|$)/i

/** Абсолютный адрес (http, https) в атрибуте `src`. Без вложенных повторов — время линейно. */
const SRC_URL = /(\bsrc\s*=\s*["']?)(https?:\/\/[^\s"'<>]+)/gi

/**
 * Куски HTML, в которых может стоять `src` тега `img`: HTML режется по `>` (один проход), и у
 * каждого куска берётся хвост от последнего `<`; хвост, который начинается с `<img`, — атрибуты
 * тега. Не разбор HTML: значение атрибута с `>` или `<` режет тег неверно, и тогда адрес не
 * заменяется — картинку удалит очистка (ошибка в безопасную сторону). Что картинка и годится ли
 * файл, решает очистка с проверкой по базе. `fn` получает атрибуты тега и возвращает их новыми.
 */
function mapImgTags(html: string, fn: (attributes: string) => string): string {
  return html
    .split('>')
    .map((chunk) => {
      const start = chunk.lastIndexOf('<')
      if (start === -1 || !IMG_START.test(chunk.slice(start, start + 5))) return chunk
      return chunk.slice(0, start) + fn(chunk.slice(start))
    })
    .join('>')
}

/**
 * id файлов Pipedrive из адресов `src` тегов `img` HTML заметки (те же, что заменяет
 * withCrmImages): какие файлы перенести, чтобы картинки встали (тикет 20, files.ts). Сами адреса
 * никуда не запрашиваются.
 */
export function noteImageFileIds(content: string): number[] {
  const fileIds = new Set<number>()
  mapImgTags(content, (tag) => {
    for (const match of tag.matchAll(SRC_URL)) {
      const fileId = classifyImageUrl(match[2] ?? '').fileId
      if (fileId !== null) fileIds.add(fileId)
    }
    return tag
  })
  return [...fileIds]
}

/**
 * HTML заметки Pipedrive, где адреса файлов Pipedrive в `src` тегов `img` заменены путями файлов
 * CRM; `pending` — какой-то файл ещё не перенесён (его адрес остался, очистка удалит картинку).
 */
async function withCrmImages(
  trx: Transaction<Database>,
  content: string,
): Promise<{ html: string; pending: boolean }> {
  const sources = await crmFileSources(trx, noteImageFileIds(content))
  let pending = false
  const html = mapImgTags(content, (tag) =>
    tag.replace(SRC_URL, (whole, prefix: string, url: string) => {
      const fileId = classifyImageUrl(url).fileId
      if (fileId === null) return whole
      const src = sources.get(fileId)
      if (src === undefined) {
        pending = true
        return whole
      }
      return `${prefix}${src}`
    }),
  )
  return { html, pending }
}

/**
 * Текст заметки CRM из HTML Pipedrive `content` в проекте транзакции `projectId`: картинки —
 * файлы CRM (withCrmImages), затем функции записи заметки API — разбор readNoteInput, проверка
 * картинок findNoteImages, одна очистка sanitizeNoteInput, предел MAX_NOTE_LENGTH и пустота.
 * `text` null — текст не годится (NOTE_TEXT_INVALID). `pending` — есть картинки, ждущие
 * перенос; без них пусто — PENDING_IMAGES_TEXT.
 */
async function noteText(
  trx: Transaction<Database>,
  projectId: string,
  content: string,
): Promise<{ text: string | null; pending: boolean }> {
  const { html, pending } = await withCrmImages(trx, content)
  const read = readNoteInput(html)
  if (read === null) return { text: null, pending }
  const keepImage = await findNoteImages(trx, projectId, read.imageRefs)
  const clean = sanitizeNoteInput(read, { keepImage })
  if (clean === null || clean.length > MAX_NOTE_LENGTH) return { text: null, pending }
  if (isCleanNoteEmpty(clean)) return { text: pending ? PENDING_IMAGES_TEXT : null, pending }
  return { text: clean, pending }
}

/**
 * Есть ли у заметки таблица, которой нет в тексте её копии `row`: до crm-deals/24 очистка таблицы
 * вырезала.
 */
async function lostTable(
  trx: Transaction<Database>,
  projectId: string,
  pd: PdNote,
  row: NoteRow,
): Promise<boolean> {
  if (!/<table/i.test(pd.content) || row.text.includes('<table')) return false
  return (await noteText(trx, projectId, pd.content)).text?.includes('<table') ?? false
}

/**
 * Исходный HTML заметки в разделе STANDARD_FIELDS_KEY её строки `pipedrive_unmapped`, пока
 * картинки ждут перенос (`pending`), иначе раздел снимается. Другие разделы строки остаются:
 * записи-ссылки файлов заметки (раздел `files`, перенос файлов — тикет 20); строка удаляется, только
 * когда пуста. Не длиннее MAX_NOTE_INPUT_LENGTH: длиннее — не сохраняется, возвращает false
 * (NOTE_SOURCE_TOO_LONG). В транзакции записи копии, рядом с её ссылкой (очистка корзины стирает
 * строки без живой ссылки, тикет 28). `editedAt` — HTML не версии Pipedrive, а этой правки CRM,
 * приехавшей из другого проекта: по отметке convertNote отличает его от HTML до правки.
 */
async function writeSourceHtml(
  trx: Transaction<Database>,
  pipedriveId: number,
  content: string,
  pending: boolean,
  editedAt: Date | string | null = null,
): Promise<boolean> {
  const pdId = String(pipedriveId)
  const kept = content.length <= MAX_NOTE_INPUT_LENGTH
  if (pending && kept) {
    await writeUnmappedSection(trx, ENTITY, pdId, STANDARD_FIELDS_KEY, {
      content,
      ...(editedAt === null ? {} : { edited_at: isoTime(editedAt) }),
    })
    return true
  }
  await writeUnmappedSection(trx, ENTITY, pdId, STANDARD_FIELDS_KEY, {})
  await trx
    .deleteFrom('pipedrive_unmapped')
    .where('entity_type', '=', ENTITY)
    .where('entity_id', '=', pdId)
    .where(sql<boolean>`data = '{}'::jsonb`)
    .execute()
  return !pending
}

/** Время правки как в `pipedrive_unmapped`; не правили — null. */
const isoTime = (value: Date | string | null) =>
  value === null ? null : new Date(value).toISOString()

/**
 * Исходный HTML текущего текста копии `row`, ждущий перенос картинок, в проекте транзакции; нет — null,
 * `stale` — он от текста, который с тех пор исправили в CRM.
 */
async function pendingSourceHtml(
  trx: Transaction<Database>,
  pipedriveId: number,
  row: NoteRow,
): Promise<{ content: string; stale: boolean } | null> {
  const section = sql`data -> ${STANDARD_FIELDS_KEY}::text`
  const found = await trx
    .selectFrom('pipedrive_unmapped')
    .select([
      sql<string | null>`${section} ->> 'content'`.as('content'),
      sql<string | null>`${section} ->> 'edited_at'`.as('edited_at'),
    ])
    .where('entity_type', '=', ENTITY)
    .where('entity_id', '=', String(pipedriveId))
    .executeTakeFirst()
  if (typeof found?.content !== 'string') return null
  return { content: found.content, stale: found.edited_at !== isoTime(row.edited_at) }
}

/** Путь файла CRM в атрибуте `src`. */
const SRC_PATH = /(\bsrc\s*=\s*["']?)(\/v1\/[^\s"'<>]+)/gi

/**
 * Текст заметки CRM, где картинки — снова адреса файлов Pipedrive (обратно к withCrmImages): в другом
 * проекте у тех же файлов свои пути. Картинка, которую загрузили в CRM, остаётся путём своего проекта, и
 * там её вырежет очистка.
 */
async function withPipedriveImages(trx: Transaction<Database>, text: string): Promise<string> {
  const files = noteImageRefs(text).map((ref) => ref.fileId)
  if (files.length === 0) return text
  const links = await trx
    .selectFrom('external_link')
    .select(['entity_id', 'external_id'])
    .where('entity_type', '=', 'file')
    .where('source', '=', PIPEDRIVE_SOURCE)
    .where('entity_id', 'in', files)
    .execute()
  const numbers = new Map(links.map((link) => [link.entity_id, link.external_id]))
  return mapImgTags(text, (tag) =>
    tag.replace(SRC_PATH, (whole, prefix: string, path: string) => {
      const number = numbers.get(parseNoteImageSrc(path)?.fileId ?? '')
      return number === undefined
        ? whole
        : `${prefix}https://app.pipedrive.com/v1/files/${number}/download`
    }),
  )
}

/** Состояние копии CRM, которое едет с заметкой, кроме текста. */
interface CarriedNote {
  /** Проект копии. */
  projectId: string
  /** Копии с тем же содержимым: эта и те, от которых она приехала нетронутой (carried.ts). */
  copies: string[]
  /** Кто и когда исправил текст. Ключ API есть только в своём проекте: его правка едет без отметки. */
  edited: Pick<NoteRow, 'edited_at' | 'edited_by'>
  pinnedAt: NoteRow['pinned_at']
}

/**
 * Живая копия `row` проекта транзакции (`projectId`) как версия заметки: её текст, время и запись, к
 * которой она привязана. null — запись не из Pipedrive: ехать за ней некуда.
 */
async function crmVersion(
  trx: Transaction<Database>,
  projectId: string,
  pd: PdNote,
  row: NoteRow,
): Promise<{ pd: PdNote; carried: CarriedNote } | null> {
  const number = async (entity: TargetKind, id: string | null) =>
    id === null ? null : ((await pipedriveIds(trx, entity, [id])).get(id) ?? null)
  const deal = await number('deal', row.deal_id)
  const lead =
    deal === null &&
    row.deal_id !== null &&
    pd.leadPipedriveId !== null &&
    (await findLinked(trx, 'lead', pd.leadPipedriveId)) === row.deal_id
      ? pd.leadPipedriveId
      : null
  const source = await pendingSourceHtml(trx, pd.pipedriveId, row)
  const version: PdNote = {
    ...pd,
    dealPipedriveId: deal,
    leadPipedriveId: lead,
    personPipedriveId: await number('contact', row.contact_id),
    organizationPipedriveId: await number('organization', row.organization_id),
    content:
      source === null || source.stale ? await withPipedriveImages(trx, row.text) : source.content,
    updatedAt: new Date(row.updated_at),
  }
  if (!attached(version)) return null
  const { edited_by } = row
  return {
    pd: version,
    carried: {
      projectId,
      copies: sameContent(row, await readCarried(trx, 'note', pd.pipedriveId)),
      edited: { edited_by, edited_at: edited_by === null ? null : row.edited_at },
      pinnedAt: pinOf(row),
    },
  }
}

/** Есть ли открытые проблемы заметки (NOTE_ISSUE_CODES) в проекте транзакции. */
async function hasNoteIssues(trx: Transaction<Database>, pipedriveId: number): Promise<boolean> {
  const row = await trx
    .selectFrom('pipedrive_issue')
    .select('id')
    .where('entity', '=', ENTITY)
    .where('pipedrive_id', '=', String(pipedriveId))
    .where('code', 'in', [...NOTE_ISSUE_CODES])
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
  const moved = await trashRow(trx, 'note', row.id)
  if (updatedAt !== null && isNewer(updatedAt, row.updated_at)) {
    await applySourceTimes(trx, 'note', row.id, { updated_at: updatedAt })
  }
  return moved ? 'trashed' : 'unchanged'
}

/**
 * Заметка уходит из проекта `projectId` — своя транзакция. Её проблемы там закрываются после
 * транзакции (и когда копии нет), если копия не новее версии `updatedAt`.
 */
async function retireIn(
  db: Kysely<Database>,
  projectId: string,
  pipedriveId: number,
  updatedAt: Date | null,
): Promise<Omit<NoteWrite, 'projectId'>> {
  const issues = newIssues()
  const retired = await withSyncProject(db, projectId, async (trx) => {
    const row = await noteRow(trx, pipedriveId, true)
    const outcome = row ? await retireCopy(trx, row, updatedAt) : 'skipped'
    // Закреплённая ушла в корзину — её место у записи может занять ждущая.
    const record = row && outcome === 'trashed' ? recordOf(row) : null
    if (record) await balancePins(trx, projectId, record, null, issues)
    const newer = row !== null && updatedAt !== null && isNewer(row.updated_at, updatedAt)
    return { id: row?.id ?? null, outcome, newer }
  })
  if (!retired.newer) {
    // Только проблемы не новее этой версии (тикет 16): проблему более новой версии, которую не
    // записали, повтор этой не закрывает. Проблемы закреплённых (balancePins) — без версии.
    const keys = NOTE_ISSUE_CODES.map((code) => noteKey(projectId, pipedriveId, code))
    await flushIssues(db, { raise: [], resolve: keys, version: updatedAt })
  }
  await flushIssues(db, issues)
  return { id: retired.id, outcome: retired.outcome }
}

/**
 * Итог записи в проекте заметки. `current` — там живая копия этой версии или новее: копии в
 * других проектах можно класть в корзину (перенос), в том числе повтором той же версии.
 */
type ProjectWrite = Omit<NoteWrite, 'projectId'> & { current: boolean }

/**
 * Заметка `pd` в проекте `projectId` (транзакция `withSyncProject`), привязка — к записи вида
 * `kind`. `moving` — живая копия этой же версии в другом проекте: копия этого проекта в
 * корзине той же версии — не удаление, а заметка, которую увёл перенос сделки, и она
 * возвращается. Проверки — до первой записи: заблокированная заметка ничего не меняет (участие
 * автора тоже не заводится). `carried` — `pd` не из Pipedrive, а копия другого проекта (crmVersion).
 */
async function writeNote(
  trx: Transaction<Database>,
  ctx: NoteSyncContext,
  projectId: string,
  pd: PdNote,
  kind: TargetKind,
  moving: NoteRow | null,
  issues: PendingIssues,
  carried: CarriedNote | null,
): Promise<ProjectWrite> {
  const row = await noteRow(trx, pd.pipedriveId, true)
  const blocked = { id: row?.id ?? null, outcome: 'blocked', current: false } as const
  const recordId = await recordIn(trx, pd, kind)
  if (recordId === null) {
    // Связь пропала между проходом по проектам и записью.
    issues.raise.push({ ...noteKey(null, pd.pipedriveId, PENDING_LINK), blocking: true })
    return blocked
  }
  const target: Target = { kind, id: recordId }
  if (row && !isNewer(pd.updatedAt, row.updated_at)) {
    const live = row.deleted_at === null
    // Та же версия доделывает перенос: живая копия — к другой записи, копия в корзине — обратно
    // из корзины (moving). Более старая версия ничего не трогает.
    const finish = live
      ? !attachedTo(row, target) || (await lostTable(trx, projectId, pd, row))
      : moving !== null
    if (!sameTime(pd.updatedAt, row.updated_at) || !finish) {
      return { id: row.id, outcome: 'unchanged', current: live }
    }
  }

  // Сделку и контакт заметки роль приложения меняет сама (0026, 0027), организацию — нет.
  const movable =
    row !== null &&
    (row.organization_id === null ? kind !== 'organization' : attachedTo(row, target))
  const record =
    kind === 'organization'
      ? {}
      : {
          deal_id: kind === 'deal' ? recordId : null,
          contact_id: kind === 'contact' ? recordId : null,
        }
  const textKey = noteKey(projectId, pd.pipedriveId, NOTE_TEXT_INVALID)
  if (row && movable && carried?.copies.includes(row.id)) {
    // Копию другого проекта с тех пор не меняли: прежняя возвращается целой, со своими картинками и
    // отметкой правки; из другой берётся только закрепление.
    const back = { ...record, pinned_at: carried.pinnedAt, ...OUT_OF_TRASH }
    await trx.updateTable('note').set(back).where('id', '=', row.id).execute()
    await writeCarried(trx, 'note', pd.pipedriveId, {
      version: pd.updatedAt.toISOString(),
      copies: carried.copies,
    })
    issues.resolve.push(textKey)
    await settlePins(trx, projectId, pd, target, row, row.id, issues)
    return { id: row.id, outcome: 'updated', current: true }
  }

  const { text, pending } = await noteText(trx, projectId, pd.content)
  if (text === null) {
    issues.raise.push({ ...textKey, blocking: true })
    return blocked
  }
  const author = await ensureOwner(trx, projectId, pd.authorPipedriveId, ctx.users, issues)
  if (author.blocked || author.ownerId === null) return blocked

  // Закрепление — флаг записи заметки в CRM; закреплённая и дальше хранит прежнее время, и в
  // новой копии тоже (смена организации или автора).
  let pinnedAt = pinWanted(pd, kind) ? (row?.pinned_at ?? pd.updatedAt) : null
  if (carried !== null) pinnedAt = carried.pinnedAt
  else if (
    moving !== null &&
    moving[TARGET_COLUMN[kind]] !== null &&
    (row === null || inTrash(row))
  ) {
    pinnedAt = pinOf(moving)
  }

  // Автора роль приложения не меняет: тогда прежняя копия проекта уступает место новой.
  const inPlace = movable && row !== null && row.author_id === author.ownerId
  let id: string
  let outcome: NoteOutcome
  if (row && inPlace) {
    id = row.id
    outcome = 'updated'
    await trx
      .updateTable('note')
      .set({
        text,
        ...NOT_EDITED,
        pinned_at: pinnedAt,
        ...record,
        ...OUT_OF_TRASH,
      })
      .where('id', '=', id)
      .execute()
  } else {
    const inserted = await trx
      .insertInto('note')
      .values({
        project_id: projectId,
        deal_id: kind === 'deal' ? recordId : null,
        contact_id: kind === 'contact' ? recordId : null,
        organization_id: kind === 'organization' ? recordId : null,
        text,
        author_id: author.ownerId,
        pinned_at: pinnedAt,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    id = inserted.id
    outcome = row ? 'updated' : 'created'
    await relink(trx, 'note', id, pd.pipedriveId)
    if (row) {
      await moveTextHistory(trx, row.id, id)
      await trx.deleteFrom('note').where('id', '=', row.id).execute()
    }
  }
  if (carried !== null) {
    // Отметка правки — обновлением: вставлять её роль приложения не может (0087).
    await trx.updateTable('note').set(carried.edited).where('id', '=', id).execute()
  }
  if (row && row.edited_at !== null && row.text !== text) {
    // Поверх правки в CRM легла новая версия: текст человека остаётся в истории.
    await recordChanges({ db: trx, projectId, actorId: null }, { type: 'note', id }, [
      { field: 'text', before: row.text, after: text },
    ])
  }
  const sourceKey = noteKey(projectId, pd.pipedriveId, NOTE_SOURCE_TOO_LONG)
  const editedAt = carried?.edited.edited_at ?? null
  // Раньше исходного HTML: тот удаляет строку без разделов. У новой заметки из Pipedrive раздела нет.
  if (carried || row) {
    const mark = carried && { version: pd.updatedAt.toISOString(), copies: carried.copies }
    await writeCarried(trx, 'note', pd.pipedriveId, mark)
  }
  if (await writeSourceHtml(trx, pd.pipedriveId, pd.content, pending, editedAt)) {
    issues.resolve.push(sourceKey)
  } else {
    issues.raise.push({ ...sourceKey, blocking: false })
  }
  await applySourceTimes(trx, 'note', id, { created_at: pd.createdAt, updated_at: pd.updatedAt })
  issues.resolve.push(textKey)
  await settlePins(trx, projectId, pd, target, row, id, issues)
  return { id, outcome, current: true }
}

/**
 * Предел закреплённых после записи заметки `id` — у её записи `target` и у прежней (`row` — копия до
 * записи), откуда она ушла (место освободилось). По порядку id: две записи блокируются всегда в одном
 * порядке.
 */
async function settlePins(
  trx: Transaction<Database>,
  projectId: string,
  pd: PdNote,
  target: Target,
  row: NoteRow | null,
  id: string,
  issues: PendingIssues,
): Promise<void> {
  issues.resolve.push(noteKey(projectId, pd.pipedriveId, NOTE_PIN_LIMIT))
  const records: NoteRecord[] = [{ column: TARGET_COLUMN[target.kind], id: target.id }]
  const previous = row ? recordOf(row) : null
  if (previous && previous.id !== target.id) records.push(previous)
  records.sort((a, b) => a.id.localeCompare(b.id))
  for (const record of records) await balancePins(trx, projectId, record, id, issues)
}

/**
 * К записи какого вида привязать заметку: сделка (и лид); иначе контакт, если его живая копия
 * есть хоть в одном проекте (`contactSomewhere`) или организации у заметки нет; иначе
 * организация. Заметку ни к чему не привязанную отсекает attached.
 */
function targetKind(pd: PdNote, contactSomewhere: boolean): TargetKind {
  if (pd.dealPipedriveId !== null || pd.leadPipedriveId !== null) return 'deal'
  if (pd.personPipedriveId !== null && (contactSomewhere || pd.organizationPipedriveId === null)) {
    return 'contact'
  }
  return 'organization'
}

/** Заметка в Pipedrive привязана хоть к чему-то: сделке, лиду, персоне или организации. */
const attached = (pd: PdNote) =>
  [pd.dealPipedriveId, pd.leadPipedriveId, pd.personPipedriveId, pd.organizationPipedriveId].some(
    (id) => id !== null,
  )

/**
 * Пишет заметку Pipedrive `raw` (запись `GET /v1/notes`) в проект её записи — своя транзакция
 * `withSyncProject` вместе с проблемами. Удалённая (`active_flag = false`) — в корзину во всех
 * проектах с копией. Ушла в другой проект — там пишется, в остальных, когда в новом живая копия
 * этой версии, — в корзину. Проекты — `ctx.projects` (зеркала; не задано — все): копия вне
 * зеркала не трогается. Сделки, контакты и организации пишутся раньше заметок (spec.md,
 * порядок зависимостей).
 */
export async function upsertNote(ctx: NoteSyncContext, raw: unknown): Promise<NoteWrite[]> {
  const pd = toNote(raw)
  if (pd.deleted) return deleteNote(ctx.db, pd.pipedriveId, pd.updatedAt, ctx.projects)
  if (!attached(pd)) return [{ projectId: null, id: null, outcome: 'skipped' }]
  return placeNote(ctx, pd, null)
}

/** upsertNote живой заметки `pd`; `carried` — это не версия Pipedrive, а копия CRM (crmVersion). */
async function placeNote(
  ctx: NoteSyncContext,
  pd: PdNote,
  carried: CarriedNote | null,
): Promise<NoteWrite[]> {
  // Один проход по проектам: копии заметки, её живые записи и открытые проблемы.
  const seen: {
    projectId: string
    row: NoteRow | null
    removed: Awaited<ReturnType<typeof removedNote>>
    records: Record<TargetKind, string | null>
    contactLinked: boolean
    issues: boolean
  }[] = []
  for (const projectId of await projectIds(ctx.db, ctx.projects)) {
    const state = await withProject(ctx.db, projectId, async (trx) => ({
      projectId,
      row: await noteRow(trx, pd.pipedriveId),
      removed: await removedNote(trx, pd.pipedriveId),
      records: {
        deal: await recordIn(trx, pd, 'deal'),
        contact: await recordIn(trx, pd, 'contact'),
        organization: await recordIn(trx, pd, 'organization'),
      },
      contactLinked:
        pd.personPipedriveId !== null &&
        (await findLinked(trx, 'contact', pd.personPipedriveId)) !== null,
      issues: await hasNoteIssues(trx, pd.pipedriveId),
    }))
    seen.push(state)
  }
  const pendingKey = noteKey(null, pd.pipedriveId, PENDING_LINK)
  const latest = carried === null ? latestCopy(seen, pd.updatedAt) : null
  if (latest) {
    const { projectId, row } = latest
    if (atHome(seen, latest)) {
      const version = new Date(row.updated_at)
      await flushIssues(ctx.db, { raise: [], resolve: [pendingKey], version })
      return [{ projectId, id: row.id, outcome: 'unchanged' }]
    }
    const version = await withProject(ctx.db, projectId, (trx) =>
      crmVersion(trx, projectId, pd, row),
    )
    if (version === null) return [{ projectId, id: row.id, outcome: 'unchanged' }]
    return placeNote(ctx, version.pd, version.carried)
  }
  const kind = targetKind(
    pd,
    seen.some((s) => s.records.contact !== null),
  )
  const copies = seen.filter((s) => s.records[kind] !== null).map((s) => s.projectId)
  const party = kind === 'contact' ? pd.personPipedriveId : pd.organizationPipedriveId
  const projectId =
    kind === 'deal'
      ? await chooseProject(ctx.db, copies)
      : await homeProject(ctx.db, copies, ctx.homes, [kind, party ?? 0], currentProject(seen))
  if (projectId === null) {
    if (ctx.skippedDeals?.has(pd.dealPipedriveId ?? 0)) {
      await flushIssues(ctx.db, { raise: [], resolve: [pendingKey] })
      return [{ projectId: null, id: null, outcome: 'skipped' }]
    }
    await flushIssues(ctx.db, { raise: [{ ...pendingKey, blocking: true }], resolve: [] })
    return [{ projectId: null, id: null, outcome: 'blocked' }]
  }
  const others = seen.filter((s) => s.projectId !== projectId)
  // Копия новее этой версии, которой в CRM больше нет (она в корзине), — версия устаревшая: не
  // пишется.
  const ownState = seen.find((s) => s.projectId === projectId)
  const own = ownState?.row ?? null
  if (others.some((s) => s.row !== null && isNewer(s.row.updated_at, pd.updatedAt))) {
    return [{ projectId, id: own?.id ?? null, outcome: 'unchanged' }]
  }
  const retireOthers = async () => {
    const retired: NoteWrite[] = []
    for (const other of others) {
      if (other.row === null && !other.issues) continue
      // Время удалённой человеком копии не поднимается до правки: иначе правка считалась бы удалённой.
      if (carried !== null && inTrash(other.row)) continue
      const done = await retireIn(ctx.db, other.projectId, pd.pipedriveId, pd.updatedAt)
      if (done.id !== null) retired.push({ projectId: other.projectId, ...done })
    }
    return retired
  }
  if (
    deletedByUser(
      own ?? ownState?.removed ?? null,
      // Сама уезжающая копия: перенос оборвался, а новую копию успели удалить.
      others.flatMap((s) => (s.projectId === carried?.projectId ? [] : [s.row ?? s.removed])),
      pd.updatedAt,
    )
  ) {
    return [{ projectId, id: own?.id ?? null, outcome: 'unchanged' }, ...(await retireOthers())]
  }
  // Живая копия этой же версии в другом проекте: заметку туда увёл перенос, а не удаление.
  const moving =
    others.find((s) => s.row?.deleted_at === null && sameTime(s.row.updated_at, pd.updatedAt))
      ?.row ?? null

  // Запись заметки нашлась — связь есть (writeNote поднимет проблему снова, если она пропала). На
  // организации вместо контакта, которого в CRM ещё не было, заметка ждёт его: досвязывание
  // перенесёт её. Контакт в корзине — удалён, ждать нечего.
  const issues = newIssues(pd.updatedAt)
  const waitsContact =
    kind === 'organization' && pd.personPipedriveId !== null && !seen.some((s) => s.contactLinked)
  if (waitsContact) issues.raise.push({ ...pendingKey, blocking: false })
  else issues.resolve.push(pendingKey)
  const { current, ...write } = await withSyncProject(ctx.db, projectId, (trx) =>
    withIssues(trx, issues, () =>
      writeNote(trx, ctx, projectId, pd, kind, moving, issues, carried),
    ),
  )
  if (!current) return [{ projectId, ...write }]

  // В проекте заметки живая копия этой версии — копии в других проектах в корзину, и при повторе
  // той же версии (прерванный перенос доделывается). Проблемы других проектов закрывает и повтор
  // без записи, но только не новее этой версии (тикет 16): сбой закрытия после коммита (долг
  // тикета 14) доделывает следующий проход той же версии — ночная сверка, — а проблему более
  // новой версии повтор не закрывает.
  return [{ projectId, ...write }, ...(await retireOthers())]
}

/**
 * Заметка удалена в Pipedrive: во всех проектах копии — в корзину (retireIn), проблемы заметки
 * закрываются и там, где копии нет. Итог — по проектам с копией; копии нигде нет — `skipped`.
 * `projects` — только эти проекты (опрос и сверка — проекты зеркала).
 */
async function deleteNote(
  db: Kysely<Database>,
  pipedriveId: number,
  updatedAt: Date | null,
  projects?: ReadonlySet<string>,
): Promise<NoteWrite[]> {
  await flushIssues(db, { raise: [], resolve: [noteKey(null, pipedriveId, PENDING_LINK)] })
  const writes: NoteWrite[] = []
  for (const projectId of await projectIds(db, projects)) {
    const retired = await retireIn(db, projectId, pipedriveId, updatedAt)
    if (retired.id !== null) writes.push({ projectId, ...retired })
  }
  return writes.length > 0 ? writes : [{ projectId: null, id: null, outcome: 'skipped' }]
}

/**
 * Удаление заметки в Pipedrive без её записи (тикет 16: ночная сверка по набору id — удалённые
 * заметки списком не приходят): копии во всех проектах — в корзину, ссылка остаётся, проблемы
 * заметки закрываются. `updatedAt` — время удаления, если известно: копия новее его не
 * трогается. Возвращает проекты, где копия ушла в корзину. `projects` — только эти проекты
 * (опрос и сверка — проекты зеркала).
 */
export async function trashLinked(
  db: Kysely<Database>,
  pipedriveId: number,
  updatedAt: Date | null = null,
  projects?: ReadonlySet<string>,
): Promise<string[]> {
  const writes = await deleteNote(db, pipedriveId, updatedAt, projects)
  return writes.flatMap((w) => (w.outcome === 'trashed' && w.projectId ? [w.projectId] : []))
}

/**
 * Пересобирает заметку Pipedrive `pipedriveId`, чей исходный HTML ждёт перенос картинок в
 * `pipedrive_unmapped` (тикет 20 — после переноса файла): в каждом проекте с живой копией текст
 * строится заново из исходного HTML с текущими ссылками `file`; все картинки на месте — строка
 * `pipedrive_unmapped` снимается. Время копии (`updated_at` Pipedrive) не меняется. Своя
 * транзакция `withSyncProject` на проект. `projects` — только эти проекты (перенос файлов —
 * проекты зеркала); не задано — все.
 */
export async function convertNote(
  db: Kysely<Database>,
  pipedriveId: number,
  projects?: ReadonlySet<string>,
): Promise<NoteWrite[]> {
  const writes: NoteWrite[] = []
  for (const projectId of await projectIds(db, projects)) {
    const write = await withSyncProject(db, projectId, async (trx) => {
      const row = await noteRow(trx, pipedriveId, true)
      if (row === null || row.deleted_at !== null) return null
      const source = await pendingSourceHtml(trx, pipedriveId, row)
      if (source === null) return { id: row.id, outcome: 'unchanged' as const }
      const { content } = source
      if (source.stale) {
        // Текст уже исправили в CRM: картинки прежней версии в него не возвращаются.
        await writeSourceHtml(trx, pipedriveId, content, false)
        return { id: row.id, outcome: 'unchanged' as const }
      }
      const { text, pending } = await noteText(trx, projectId, content)
      // Исходный HTML уже проходил запись (иначе его бы здесь не было): текст не годится, только
      // если изменились пределы — прежний текст остаётся.
      if (text === null) return { id: row.id, outcome: 'unchanged' as const }
      if (text !== row.text) {
        await trx.updateTable('note').set({ text }).where('id', '=', row.id).execute()
      }
      await writeSourceHtml(trx, pipedriveId, content, pending, row.edited_at)
      return {
        id: row.id,
        outcome: text === row.text ? ('unchanged' as const) : ('updated' as const),
      }
    })
    if (write) writes.push({ projectId, ...write })
  }
  return writes
}
