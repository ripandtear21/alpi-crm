import type { Database } from '@alpi/db'
import { MAX_NOTE_LENGTH, notePreview, type Page } from '@alpi/shared'
import { OpenAPIHono } from '@hono/zod-openapi'
import { type Selectable, sql } from 'kysely'
import { requestAuthor } from '../api-keys/actor.ts'
import { recordInRequest } from '../audit/record.ts'
import { authorOf, type FieldChange, recordChanges } from '../change-log/record.ts'
import {
  type Ctx,
  fail,
  type Outcome,
  ok,
  readBody,
  readLimit,
  refusalHook,
  refuse,
  typed,
  UUID,
} from '../contacts/http.ts'
import { emitAttachedEvent } from '../events/attached-events.ts'
import {
  afterPosition,
  decodePageCursor,
  encodePageCursor,
  isoMicros,
  timeKey,
} from '../filters/page.ts'
import { memberName } from '../members/active-member.ts'
import { type PermissionsEnv, requirePermission } from '../middleware/permissions.ts'
import {
  ENTITY_COLUMN,
  ENTITY_RESOURCE,
  type EntityErrorCode,
  type EntityRef,
  type EntityType,
  entityCan,
  entityFor,
  targetValues,
} from '../timeline/entity.ts'
import { restoreAttached, trashAttached } from '../trash/attached.ts'
import { editedBy } from './edited.ts'
import { noteTextFromInput, readNoteText } from './note-text.ts'
import { MAX_PINNED_NOTES, noteRoutes } from './openapi.ts'
import { noteStartOf } from './start.ts'

// Заметки к сделке, контакту или организации (тикет crm-deals/07): `/v1/{deals|contacts|
// organizations}/:id/notes`. Читает тот, кто видит запись; добавляет — кто может её менять.
// Свою заметку меняет и удаляет автор с правом «изменять» запись, любую — пользователь с правом
// «удалять» эту часть системы (.scratch/crm-mvp/spec.md, 13.0.5, пункт 26; тикет crm-deals/30).
// Всё — в охвате изменения записи. Автор при правке прежний, а кто и когда изменил текст последним
// — в `editedAt` и `editedByName` (note.edited_at, edited_by; миграция 0087). Прежнее «чужую заметку
// удалить можно, исправить нельзя» — отменено 2026-12-24, 13.0.5, тикет crm-deals/30.
//
// Ключ API (тикет crm-api/04): список, создание, PATCH и удаление (notes/openapi.ts). Автор
// заметки ключа — сам ключ (note.author_api_key_id), имя автора — название ключа. Менять и
// удалять ключ может только свою заметку, чужую — нет даже с правом «удалять» (решено без
// владельца — подтвердить; тикет crm-deals/30 это не меняет). PUT — только сессия (apps/web).
//
// История заметки (change_log, вид 'note'; тикет crm-history/12) — для отката правок и удалений
// заметки ключом (тикет crm-history/13) и для показа прежнего текста (тикет crm-deals/30):
// - правка — строка `text` «прежний текст → новый» (текст не изменился — строки нет);
//   текст — очищенный HTML заметки, как в note.text (тикет crm-pipedrive-look/45): откат пишет
//   его обратно в note.text (history/key-undo/parts.ts), простой текст потерял бы форматирование.
//   Её читает `GET .../notes/:noteId/history` (только сессия) — прежние тексты, новые сверху;
// - удаление человеком и ключом кладёт заметку в корзину (trash/attached.ts, кто положил —
//   note.deleted_by или deleted_by_api_key_id) и пишет `deletedAt` `null → время`; ответ — 204;
// - восстановление из корзины (по сессии) — `deletedAt` «время → null» у любой заметки: возврат
//   человеком того, что удалил ключ, — правка после операции, и откат её не трогает.
// Запрос ключа так становится операцией истории, а заметка — затронутой ею записью (триггер
// change_log_operation, миграция 0031); у сессии операции нет, строки истории пишутся без неё.
// Прежнее «правки по сессии не пишутся, удаление по сессии стирает сразу» — отменено 2026-12-24,
// 13.0.5, тикет crm-deals/30. Строки истории заметки стирает триггер базы вместе со строкой note
// (миграция 0034): текст не живёт дольше заметки. Строки `updatedAt` и `deleted`, записанные до
// тикета 12, остаются.
//
// Закреплённые заметки (тикет crm-pipedrive-look/02; миграция 0051): `PUT` и `DELETE
// .../notes/:noteId/pin`, `pinned: true` при создании, отбор `?pinned=`. Закрепить и открепить
// можно любую заметку записи, не только свою, — и пользователем, и ключом: право «изменять»
// запись (маршрут) и запись в охвате изменения. Повтор ничего не меняет и в журнал не пишется.
// Кто закрепил, не хранится: закрепление и открепление
// пишутся в журнал проекта (note.pinned, note.unpinned) с автором запроса. Это update заметки:
// триггер deal_touch (0040) его не видит, «Час оновлення» сделки не сдвигается. Событие —
// note.updated с полем pinnedAt (тикет crm-integrations-api/32; прежнее «событий нет» отменено
// 2026-12-24, 13.0.5).
// Не больше MAX_PINNED_NOTES живых закреплённых у записи (заметки в корзине не считаются) —
// 422 PIN_LIMIT_REACHED; счёт под рекомендательной блокировкой записи до конца транзакции.
//
// Заметки с форматированием (тикет crm-pipedrive-look/45; миграция 0057): note.text — HTML из
// белого списка (sanitizeNoteHtml, @alpi/shared). Каждая запись текста — POST, PATCH и PUT —
// проходит readText (readNoteText): одна очистка, длина и вложенность входа проверяются до неё,
// длина очищенного HTML — сразу после; картинки — только файлы-картинки проекта.
//
// Длинные заметки (тикет crm-deals/24): список читает из базы только начало текста (noteStartOf) и
// отдаёт его с `truncated: true`; весь текст — GET одной заметки, ответы записи и закрепления.

export type NotesErrorCode =
  | EntityErrorCode
  /** Тело запроса не той формы: `details.path` — какое поле. */
  | 'INVALID_NOTE'
  | 'NOTE_NOT_FOUND'
  /** У записи уже MAX_PINNED_NOTES закреплённых заметок (тикет crm-pipedrive-look/02). */
  | 'PIN_LIMIT_REACHED'

type Result<T> = Outcome<T, NotesErrorCode>

/** Заметка в ответах API. */
export interface NoteView {
  id: string
  text: string
  /** Автор-пользователь; null — автор ключ API. */
  authorId: string | null
  /** Автор — ключ API (тикет crm-api/04); иначе null. */
  authorApiKeyId: string | null
  /** Имя пользователя или название ключа. */
  authorName: string | null
  createdAt: string
  updatedAt: string
  /** Когда текст меняли последний раз; null — не меняли (тикет crm-deals/30). */
  editedAt: string | null
  /**
   * Кто изменил последним: имя пользователя или название ключа; null — он в этом проекте не состоит
   * (memberName).
   */
  editedByName: string | null
  /** Закреплена с этого момента; null — не закреплена (тикет crm-pipedrive-look/02). */
  pinnedAt: string | null
  /** В `text` только начало заметки (notePreview) — бывает только в списке. */
  truncated: boolean
}

type NoteRow = Pick<
  Selectable<Database['note']>,
  | 'id'
  | 'text'
  | 'author_id'
  | 'author_api_key_id'
  | 'created_at'
  | 'updated_at'
  | 'deleted_at'
  | 'pinned_at'
  | 'edited_at'
> & { author_name: string | null; editor_name: string | null; cursor_at: string }

/** Прежний текст заметки: каким он был до правки. */
export interface NoteVersion {
  /** Строка истории. */
  id: string
  /** Очищенный HTML целиком. */
  text: string
  /** Когда этот текст заменили и кто; null — заменила загрузка из Pipedrive. */
  changedAt: string
  changedByName: string | null
}

/** Сортировка заметок в курсоре (filters/page.ts): новые сверху. */
const NOTES_SORT = 'createdAt:desc'

/** Сортировка прежних текстов в курсоре: новые правки сверху. */
const VERSIONS_SORT = 'changedAt:desc'

const iso = (value: Date | string) => new Date(value).toISOString()

function view(row: NoteRow): NoteView {
  return {
    id: row.id,
    text: row.text,
    authorId: row.author_id,
    authorApiKeyId: row.author_api_key_id,
    authorName: row.author_name,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    editedAt: row.edited_at === null ? null : iso(row.edited_at),
    editedByName: row.editor_name,
    pinnedAt: row.pinned_at === null ? null : iso(row.pinned_at),
    truncated: false,
  }
}

/**
 * Заметки записи с именами автора и того, кто изменил последним (пользователь или ключ). Заметки
 * в корзине (тикет crm-history/02) не видны нигде, кроме восстановления и окончательного удаления (`trashed`).
 * `start` — вместо всего текста начало для notePreview.
 */
function selectNotes(c: Ctx, entity: EntityRef, { trashed = false, start = false } = {}) {
  return c
    .get('db')
    .selectFrom('note')
    .leftJoin('user', 'user.id', 'note.author_id')
    .leftJoin('api_key', 'api_key.id', 'note.author_api_key_id')
    .leftJoin('user as editor', 'editor.id', 'note.edited_by')
    .leftJoin('api_key as editor_key', 'editor_key.id', 'note.edited_by_api_key_id')
    .select([
      'note.id',
      'note.author_id',
      'note.author_api_key_id',
      'note.created_at',
      'note.updated_at',
      'note.deleted_at',
      'note.pinned_at',
      'note.edited_at',
    ])
    .select((start ? noteStartOf('note.text') : sql<string>`note.text`).as('text'))
    .select(sql<string | null>`coalesce("user".name, api_key.name)`.as('author_name'))
    .select(
      sql<string | null>`coalesce(${memberName('editor')}, editor_key.name)`.as('editor_name'),
    )
    .select(isoMicros('note.created_at').as('cursor_at'))
    .where(ENTITY_COLUMN[entity.type], '=', entity.id)
    .where('note.deleted_at', trashed ? 'is not' : 'is', null)
}

/** Автор запроса — автор заметки `note`: тот же пользователь или тот же ключ. */
function ownedBy(c: Ctx, note: NoteRow): boolean {
  const actor = c.get('actor')
  return actor.type === 'user'
    ? note.author_id === actor.userId
    : note.author_api_key_id === actor.apiKeyId
}

/** `pinned` тела создания: необязательный boolean (по умолчанию — не закреплять). */
async function readPinned(c: Ctx): Promise<Result<boolean>> {
  const pinned = (await readBody(c))?.pinned
  if (pinned === undefined) return ok(false)
  return typeof pinned === 'boolean' ? ok(pinned) : refuse(400, 'INVALID_NOTE', { path: 'pinned' })
}

/**
 * Можно ли закрепить у записи ещё одну заметку. Рекомендательная блокировка записи держится до
 * конца транзакции: параллельное закрепление у той же записи ждёт и считает уже с этой.
 */
async function pinAllowed(c: Ctx, entity: EntityRef): Promise<Result<null>> {
  const db = c.get('db')
  await sql`select pg_advisory_xact_lock(hashtextextended(${`note_pin:${entity.id}`}, 0))`.execute(
    db,
  )
  const { count } = await db
    .selectFrom('note')
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('project_id', '=', c.get('projectId'))
    .where(ENTITY_COLUMN[entity.type], '=', entity.id)
    .where('pinned_at', 'is not', null)
    .where('deleted_at', 'is', null)
    .executeTakeFirstOrThrow()
  return Number(count) < MAX_PINNED_NOTES ? ok(null) : refuse(422, 'PIN_LIMIT_REACHED')
}

/** Закрепление или открепление заметки `noteId` записи `entity` — в журнал проекта. */
function recordPin(c: Ctx, entity: EntityRef, noteId: string, pinned: boolean): Promise<void> {
  return recordInRequest(c, {
    action: pinned ? 'note.pinned' : 'note.unpinned',
    entity: { type: 'note', id: noteId },
    details: { recordType: entity.type, recordId: entity.id },
  })
}

/**
 * Текст заметки из тела запроса — очищенный HTML (тикет crm-pipedrive-look/45, readNoteText):
 * простой текст экранируется, HTML очищается по белому списку, картинки остаются только из
 * файлов-картинок проекта. Ввод длиннее MAX_NOTE_INPUT_LENGTH, глубже MAX_NOTE_DEPTH, пустой после
 * очистки или длиннее MAX_NOTE_LENGTH — 400 INVALID_NOTE с причиной (`details.reason`).
 */
async function readText(c: Ctx): Promise<Result<string>> {
  const body = await readBody(c)
  if (!body) return refuse(400, 'INVALID_NOTE', { path: '' })
  const read = await readNoteText(c.get('db'), c.get('projectId'), body.text)
  if ('html' in read) return ok(read.html)
  return refuse(400, 'INVALID_NOTE', {
    path: 'text',
    reason: read.problem,
    ...(read.problem === 'too_long' ? { max: MAX_NOTE_LENGTH } : {}),
  })
}

/** Заметки записи: новые сверху, курсорная выдача `/api/v1` (`?limit=`, `?cursor=`). */
async function listNotes(c: Ctx, type: EntityType): Promise<Result<Page<NoteView>>> {
  const limit = readLimit(c.req.query('limit'))
  if (limit === undefined) return refuse(400, 'INVALID_NOTE', { path: 'limit' })
  const rawCursor = c.req.query('cursor')
  const cursor =
    rawCursor === undefined ? undefined : decodePageCursor(rawCursor, NOTES_SORT, 'timestamptz')
  if (rawCursor !== undefined && !cursor) return refuse(400, 'INVALID_NOTE', { path: 'cursor' })
  const pinned = c.req.query('pinned')
  if (pinned !== undefined && pinned !== 'true' && pinned !== 'false') {
    return refuse(400, 'INVALID_NOTE', { path: 'pinned' })
  }
  const entity = await entityFor(c, type, c.req.param('id') ?? '', 'read')
  if (!entity.ok) return entity
  let query = selectNotes(c, entity.value, { start: true })
  if (pinned !== undefined) {
    query = query.where('note.pinned_at', pinned === 'true' ? 'is not' : 'is', null)
  }
  query = query
    .orderBy('note.created_at', 'desc')
    .orderBy('note.id', 'desc')
    .limit(limit + 1)
  if (cursor) {
    query = query.where(
      sql<boolean>`(note.created_at, note.id) < (${cursor.v}::timestamptz, ${cursor.id}::uuid)`,
    )
  }
  const rows = await query.execute()
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  return ok({
    data: page.map((row) => ({ ...view(row), ...notePreview(row.text) })),
    next_cursor:
      rows.length > limit && last
        ? encodePageCursor(NOTES_SORT, { v: last.cursor_at, id: last.id })
        : null,
  })
}

/** Одна заметка записи целиком — с теми же правами, что список. */
async function getNote(c: Ctx, type: EntityType): Promise<Result<NoteView>> {
  const entity = await entityFor(c, type, c.req.param('id') ?? '', 'read')
  if (!entity.ok) return entity
  const noteId = c.req.param('noteId') ?? ''
  const note = UUID.test(noteId)
    ? await selectNotes(c, entity.value).where('note.id', '=', noteId).executeTakeFirst()
    : undefined
  return note ? ok(view(note)) : refuse(404, 'NOTE_NOT_FOUND')
}

/**
 * Прежние тексты заметки, новые правки сверху, — с теми же правами, что сама заметка. Значение
 * истории проходит цепочку записи (noteTextFromInput): строки до миграции 0057 — простой текст.
 */
async function noteHistory(c: Ctx, type: EntityType): Promise<Result<Page<NoteVersion>>> {
  const limit = readLimit(c.req.query('limit'))
  if (limit === undefined) return refuse(400, 'INVALID_NOTE', { path: 'limit' })
  const rawCursor = c.req.query('cursor')
  const cursor =
    rawCursor === undefined ? undefined : decodePageCursor(rawCursor, VERSIONS_SORT, 'timestamptz')
  if (rawCursor !== undefined && !cursor) return refuse(400, 'INVALID_NOTE', { path: 'cursor' })
  const note = await getNote(c, type)
  if (!note.ok) return note
  const db = c.get('db')
  const key = timeKey('l.occurred_at')
  let query = db
    .selectFrom('change_log as l')
    .leftJoin('user', 'user.id', 'l.actor_id')
    .leftJoin('api_key', 'api_key.id', 'l.actor_api_key_id')
    .select(['l.id', 'l.before', 'l.occurred_at', key.text.as('cursor_at')])
    .select(sql<string | null>`coalesce("user".name, api_key.name)`.as('actor_name'))
    .where('l.entity_type', '=', 'note')
    .where('l.entity_id', '=', note.value.id)
    .where('l.field', '=', 'text')
    .orderBy('l.occurred_at', 'desc')
    .orderBy('l.id', 'desc')
    .limit(limit + 1)
  if (cursor) query = query.where(afterPosition(key, 'desc', 'l.id', cursor))
  const rows = await query.execute()
  const page = rows.slice(0, limit)
  const versions: NoteVersion[] = []
  for (const row of page) {
    versions.push({
      id: row.id,
      text: (await noteTextFromInput(db, c.get('projectId'), row.before)) ?? '',
      changedAt: iso(row.occurred_at),
      changedByName: row.actor_name,
    })
  }
  const last = page.at(-1)
  return ok({
    data: versions,
    next_cursor:
      rows.length > limit && last
        ? encodePageCursor(VERSIONS_SORT, { v: last.cursor_at, id: last.id })
        : null,
  })
}

async function createNote(c: Ctx, type: EntityType): Promise<Result<NoteView>> {
  const text = await readText(c)
  if (!text.ok) return text
  const pinned = await readPinned(c)
  if (!pinned.ok) return pinned
  const entity = await entityFor(c, type, c.req.param('id') ?? '', 'write')
  if (!entity.ok) return entity
  if (pinned.value) {
    const allowed = await pinAllowed(c, entity.value)
    if (!allowed.ok) return allowed
  }
  const actor = c.get('actor')
  const { id } = await c
    .get('db')
    .insertInto('note')
    .values({
      project_id: c.get('projectId'),
      ...targetValues(entity.value),
      text: text.value,
      pinned_at: pinned.value ? sql<Date>`now()` : null,
      ...(actor.type === 'user'
        ? { author_id: actor.userId }
        : { author_id: null, author_api_key_id: actor.apiKeyId }),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  if (pinned.value) await recordPin(c, entity.value, id, true)
  await emitAttachedEvent(authorOf(c), 'note.created', id, targetValues(entity.value))
  return ok(
    view(await selectNotes(c, entity.value).where('note.id', '=', id).executeTakeFirstOrThrow()),
  )
}

/** Пользователь с правом «удалять» меняет и удаляет и чужие заметки; ключ — только свои. */
const changesOthers = (c: Ctx, type: EntityType) =>
  c.get('actor').type === 'user' && entityCan(c, type, 'delete')

/**
 * Заметка записи, которую автор запроса может менять и удалять: любую — changesOthers, свою — и с
 * правом «изменять» запись. Строка блокируется до конца транзакции.
 */
async function ownNote(
  c: Ctx,
  type: EntityType,
): Promise<Result<{ entity: EntityRef; note: NoteRow }>> {
  // Строка записи (FOR SHARE) — до строки заметки (тикет crm-intake/12): слияние контактов и
  // сделок держит записи FOR UPDATE и потом переносит их заметки; порядок «заметка, потом
  // запись» сцепился бы с ним (40P01).
  const entity = await entityFor(c, type, c.req.param('id') ?? '', 'read', { lock: true })
  if (!entity.ok) return entity
  const noteId = c.req.param('noteId') ?? ''
  const note = UUID.test(noteId)
    ? await selectNotes(c, entity.value)
        .where('note.id', '=', noteId)
        .forUpdate('note')
        .executeTakeFirst()
    : undefined
  if (!note) return refuse(404, 'NOTE_NOT_FOUND')
  const allowed = changesOthers(c, type) || (ownedBy(c, note) && entityCan(c, type, 'edit'))
  if (!allowed) return refuse(403, 'PERMISSION_DENIED')
  const writable = await entityFor(c, type, entity.value.id, 'write')
  if (!writable.ok) return writable
  return ok({ entity: entity.value, note })
}

/** Изменение заметки `id` — в историю той же транзакцией, автор — автор запроса. */
async function recordNoteChange(c: Ctx, id: string, change: FieldChange): Promise<void> {
  await recordChanges(
    { db: c.get('db'), projectId: c.get('projectId'), ...requestAuthor(c.get('actor')) },
    { type: 'note', id },
    [change],
  )
}

async function updateNote(c: Ctx, type: EntityType): Promise<Result<NoteView>> {
  if (!entityCan(c, type, 'edit') && !changesOthers(c, type)) {
    return refuse(403, 'PERMISSION_DENIED')
  }
  const text = await readText(c)
  if (!text.ok) return text
  const found = await ownNote(c, type)
  if (!found.ok) return found
  const { entity, note } = found.value
  // Тот же текст — не правка: ни отметки, ни нового времени. Иначе правка из Pipedrive, сделанная до
  // такого сохранения, сочлась бы устаревшей и пропала (pipedrive-sync/notes.ts).
  if (note.text !== text.value) {
    await c
      .get('db')
      .updateTable('note')
      .set({
        text: text.value,
        updated_at: new Date(),
        ...editedBy(requestAuthor(c.get('actor'))),
      })
      .where('id', '=', note.id)
      .execute()
    await recordNoteChange(c, note.id, { field: 'text', before: note.text, after: text.value })
  }
  return ok(
    view(await selectNotes(c, entity).where('note.id', '=', note.id).executeTakeFirstOrThrow()),
  )
}

async function deleteNote(c: Ctx, type: EntityType): Promise<Result<null>> {
  const found = await ownNote(c, type)
  if (!found.ok) return found
  const { id } = found.value.note
  // Строка заблокирована в ownNote: заметка ещё жива.
  const deletedAt = await trashAttached(c.get('db'), 'note', id, requestAuthor(c.get('actor')))
  if (!deletedAt) return refuse(404, 'NOTE_NOT_FOUND')
  await recordNoteChange(c, id, { field: 'deletedAt', before: null, after: iso(deletedAt) })
  return ok(null)
}

/**
 * Заметка из корзины (тикет crm-history/02) обратно к записи: право «корзина: изменять» (маршрут)
 * и запись в охвате изменения; в историю — `deletedAt` «время → null» (тикет crm-history/12).
 * Заметки нет в корзине этой записи — 404.
 */
async function restoreNote(c: Ctx, type: EntityType): Promise<Result<NoteView>> {
  const found = await trashedNote(c, type)
  if (!found.ok) return found
  const { entity, id, deletedAt } = found.value
  await restoreAttached(c.get('db'), 'note', id, requestAuthor(c.get('actor')))
  await recordNoteChange(c, id, { field: 'deletedAt', before: iso(deletedAt), after: null })
  return ok(view(await selectNotes(c, entity).where('note.id', '=', id).executeTakeFirstOrThrow()))
}

/** Заметка из корзины — окончательно: право «корзина: удалять» и запись в охвате изменения. */
async function purgeNote(c: Ctx, type: EntityType): Promise<Result<null>> {
  const found = await trashedNote(c, type)
  if (!found.ok) return found
  await c.get('db').deleteFrom('note').where('id', '=', found.value.id).execute()
  return ok(null)
}

/**
 * Заметка `:noteId` в корзине записи `:id`, которую автор запроса может менять; строка записи
 * (FOR SHARE, entityFor) — до строки заметки (FOR UPDATE), как в ownNote.
 */
async function trashedNote(
  c: Ctx,
  type: EntityType,
): Promise<Result<{ entity: EntityRef; id: string; deletedAt: Date | string }>> {
  const entity = await entityFor(c, type, c.req.param('id') ?? '', 'write')
  if (!entity.ok) return entity
  const noteId = c.req.param('noteId') ?? ''
  const note = UUID.test(noteId)
    ? await selectNotes(c, entity.value, { trashed: true })
        .where('note.id', '=', noteId)
        .forUpdate('note')
        .executeTakeFirst()
    : undefined
  return note?.deleted_at
    ? ok({ entity: entity.value, id: note.id, deletedAt: note.deleted_at })
    : refuse(404, 'NOTE_NOT_FOUND')
}

/**
 * Закрепить (`pinned: true`) или открепить заметку `:noteId` записи `:id` — любую заметку записи,
 * с правом «изменять» запись (маршрут) и записью в охвате изменения.
 */
async function pinNote(c: Ctx, type: EntityType, pinned: boolean): Promise<Result<NoteView>> {
  // Строка записи — до строки заметки, как в ownNote (слияние держит записи и переносит заметки).
  const entity = await entityFor(c, type, c.req.param('id') ?? '', 'write')
  if (!entity.ok) return entity
  const noteId = c.req.param('noteId') ?? ''
  const note = UUID.test(noteId)
    ? await selectNotes(c, entity.value)
        .where('note.id', '=', noteId)
        .forUpdate('note')
        .executeTakeFirst()
    : undefined
  if (!note) return refuse(404, 'NOTE_NOT_FOUND')
  if ((note.pinned_at !== null) !== pinned) {
    if (pinned) {
      const allowed = await pinAllowed(c, entity.value)
      if (!allowed.ok) return allowed
    }
    await c
      .get('db')
      .updateTable('note')
      .set({ pinned_at: pinned ? sql<Date>`now()` : null })
      .where('id', '=', note.id)
      .execute()
    await recordPin(c, entity.value, note.id, pinned)
    const to = targetValues(entity.value)
    await emitAttachedEvent(authorOf(c), 'note.updated', note.id, to, ['pinnedAt'])
  }
  return ok(
    view(
      await selectNotes(c, entity.value).where('note.id', '=', note.id).executeTakeFirstOrThrow(),
    ),
  )
}

/** Маршруты заметок записи вида `type`; монтируются на путь раздела (`/v1/deals`…). */
export function notesRoutes(type: EntityType) {
  const resource = ENTITY_RESOURCE[type]
  const routes = noteRoutes(type)
  const hook = refusalHook('INVALID_NOTE')
  const respond = <T>(c: Ctx, outcome: Result<T>, status: 200 | 201 = 200) =>
    typed(outcome.ok ? c.json(outcome.value as object, status) : fail(c, outcome))
  const app = new OpenAPIHono<PermissionsEnv>()
  app.openapi(routes.list, async (c) => respond(c, await listNotes(c, type)), hook)
  app.openapi(routes.get, async (c) => respond(c, await getNote(c, type)), hook)
  app.openapi(routes.create, async (c) => respond(c, await createNote(c, type), 201), hook)
  app.openapi(routes.update, async (c) => respond(c, await updateNote(c, type)), hook)
  app.openapi(routes.pin, async (c) => respond(c, await pinNote(c, type, true)), hook)
  app.openapi(routes.unpin, async (c) => respond(c, await pinNote(c, type, false)), hook)
  // Своя заметка меняется и удаляется с правом «изменять» или «удалять», чужая — «удалять»: проверка
  // в ownNote.
  app.openapi(
    routes.remove,
    async (c) => {
      const outcome = await deleteNote(c, type)
      return typed(outcome.ok ? c.body(null, 204) : fail(c, outcome))
    },
    hook,
  )
  // Карточка записи apps/web — PUT с теми же правилами, что PATCH; ключу закрыт.
  // Корзина (тикет crm-history/02): только по сессии, как у сделок и контактов.
  return app
    .get('/:id/notes/:noteId/history', requirePermission(resource, 'view'), async (c) =>
      respond(c, await noteHistory(c, type)),
    )
    .put('/:id/notes/:noteId', requirePermission(resource, 'view'), async (c) =>
      respond(c, await updateNote(c, type)),
    )
    .post('/:id/notes/:noteId/restore', requirePermission('trash', 'edit'), async (c) =>
      respond(c, await restoreNote(c, type)),
    )
    .delete('/:id/notes/:noteId/permanent', requirePermission('trash', 'delete'), async (c) => {
      const outcome = await purgeNote(c, type)
      return outcome.ok ? c.body(null, 204) : fail(c, outcome)
    })
}
