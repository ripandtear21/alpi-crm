import { createHash, randomUUID } from 'node:crypto'
import { afterRollback, type Database } from '@alpi/db'
import { isRecognizedFileType, needsFileWarning, OCTET_STREAM, type Page } from '@alpi/shared'
import { OpenAPIHono } from '@hono/zod-openapi'
import type { Context } from 'hono'
import { type Selectable, sql } from 'kysely'
import { requestAuthor } from '../api-keys/actor.ts'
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
  requiredText,
  typed,
  UUID,
} from '../contacts/http.ts'
import { emitAttachedEvent } from '../events/attached-events.ts'
import { decodePageCursor, encodePageCursor, isoMicros } from '../filters/page.ts'
import { problem } from '../http/problem.ts'
import { memberName } from '../members/active-member.ts'
import { type PermissionsEnv, requirePermission } from '../middleware/permissions.ts'
import { type FileStorage, objectKey } from '../storage/storage.ts'
import { restoreAttached, trashAttached } from '../trash/attached.ts'
import { trashedBySomeone } from '../trash/mark.ts'
import { deleteContentAfterCommit, rememberRemoved } from './content.ts'
import { readExternalUrl } from './external-url.ts'
import { fileRoutes, MAX_FILE_BYTES, MAX_FILE_NAME_LENGTH } from './openapi.ts'
import {
  FILE_RECORD_COLUMN,
  FILE_RECORD_PATH,
  FILE_RECORD_TYPES,
  type FileRecordErrorCode,
  type FileRecordRef,
  type FileRecordType,
  fileRecordCan,
  fileRecordFor,
  fileTargetValues,
} from './record.ts'
import { contentTypeSniffer } from './sniff.ts'

// Файлы к сделке, контакту или организации (тикет crm-deals/07) и к задаче (тикет
// crm-pipedrive-sync/46; files/record.ts): `/v1/{deals|contacts|organizations|tasks}/:id/files`.
// Права — как у заметок (notes/notes.ts): смотреть — кто видит запись; загружать — кто может её
// менять; удалять — автор файла или тот, у кого есть право «удалять» эту часть системы (решено без
// владельца — подтвердить).
//
// Ключ API (тикет crm-integrations-api/30; files/openapi.ts): те же действия с теми же правами.
// Автор файла ключа — сам ключ (file.author_api_key_id, миграция 0086), имя автора — название
// ключа. Пользователь стирает файл сразу, а ключ убирает его в корзину: отмена изменений ключа
// возвращает такой файл. Файл задачи в корзину убирает и пользователь (тикет
// crm-pipedrive-sync/46). Удаление и возврат пишутся в историю (change_log, вид 'file'); вернуть
// файл ключ может, стереть окончательно — нет.
//
// Загрузка — тело запроса целиком и есть файл (не multipart/form-data): POST
// `/:id/files?name=<исходное имя>`, `fetch(url, { method: 'POST', body: file })`. Так тело идёт
// потоком прямо в хранилище, без разбора формы и без новой зависимости.
// - Предел — 25 МБ: Content-Length больше — 413 сразу; без него — 413, как только пришёл лишний
//   байт: недописанный объект хранилище удаляет, на диск целиком такой файл не попадает.
// - Вид — любой (тикет crm-deals/26); тип — по содержимому (files/sniff.ts), Content-Type запроса
//   не важен. Неопознанное и опасное — application/octet-stream.
// - Имя файла — только для показа и Content-Disposition; ключ объекта — id проекта и id файла.
// Скачивание — всегда вложением, с nosniff и запретом исполнять содержимое (CSP sandbox): страницей
// на адресе CRM файл не открывается. Другого маршрута с содержимым файлов нет.
//
// Файл-ссылка (тикет crm-deals/23): POST `/:id/files/link` с `{ name, url }` — название и адрес https
// файла на другом сайте (Google Drive). Содержимого у CRM нет: сервер по адресу не ходит, скачивание
// такого файла — 409 FILE_IS_LINK, а удаление, корзина и окончательное стирание хранилище не трогают.

export type FilesErrorCode =
  | FileRecordErrorCode
  /** Нет имени файла (`?name=`) или адреса ссылки, или они не годятся: `details.path`. */
  | 'INVALID_FILE'
  | 'FILE_EMPTY'
  | 'FILE_NOT_FOUND'
  /** Файл — ссылка на другой сайт: содержимого в CRM нет, скачать его нельзя. */
  | 'FILE_IS_LINK'
  /** 413: больше MAX_FILE_BYTES; `details.maxBytes`. */
  | 'FILE_TOO_LARGE'

type Result<T> = Outcome<T, FilesErrorCode>

/** Файл в ответах API. */
export interface FileView {
  id: string
  name: string
  /** Внешняя ссылка: содержимое на другом сайте, через CRM не скачивается. */
  external: boolean
  /** Адрес https внешней ссылки; у файла CRM — null. */
  url: string | null
  /** Тип и размер содержимого; у внешней ссылки — null. */
  contentType: string | null
  size: number | null
  /** На экране у файла предупреждение о виде (needsFileWarning). */
  warning: boolean
  /** Автор-пользователь; null — автор ключ API. */
  authorId: string | null
  /** Автор — ключ API; иначе null. */
  authorApiKeyId: string | null
  /** Имя пользователя или название ключа; null — автор в этом проекте не состоит (memberName). */
  authorName: string | null
  createdAt: string
}

type FileRow = Selectable<Database['file']> & { author_name: string | null; cursor_at: string }

/** Сортировка файлов в курсоре (filters/page.ts): новые сверху. */
const FILES_SORT = 'createdAt:desc'

const iso = (value: Date | string) => new Date(value).toISOString()

function view(row: FileRow): FileView {
  return {
    id: row.id,
    name: row.name,
    external: row.external_url !== null,
    url: row.external_url,
    contentType: row.content_type,
    size: row.size === null ? null : Number(row.size),
    warning:
      row.content_type !== null &&
      needsFileWarning({ name: row.name, contentType: row.content_type }),
    authorId: row.author_id,
    authorApiKeyId: row.author_api_key_id,
    authorName: row.author_name,
    createdAt: iso(row.created_at),
  }
}

/**
 * Файлы записи с именем автора (пользователя или ключа). Файлы в корзине (тикет crm-history/02) не
 * видны и не скачиваются; `trashed` — только они: для восстановления и окончательного удаления.
 */
function selectFiles(c: Ctx, entity: FileRecordRef, { trashed = false } = {}) {
  return c
    .get('db')
    .selectFrom('file')
    .leftJoin('user', 'user.id', 'file.author_id')
    .leftJoin('api_key', 'api_key.id', 'file.author_api_key_id')
    .selectAll('file')
    .select(sql<string | null>`coalesce(${memberName('user')}, api_key.name)`.as('author_name'))
    .select(isoMicros('file.created_at').as('cursor_at'))
    .where(FILE_RECORD_COLUMN[entity.type], '=', entity.id)
    .where('file.deleted_at', trashed ? 'is not' : 'is', null)
}

/** Загрузка файла: POST `/v1/<раздел>/<id>/files` — у неё свой предел тела, не общий JSON. */
const UPLOAD_PATH = new RegExp(
  `^/v1/(${FILE_RECORD_TYPES.map((type) => FILE_RECORD_PATH[type]).join('|')})/[^/]+/files/?$`,
)

export function isFileUpload(method: string, path: string): boolean {
  return method === 'POST' && UPLOAD_PATH.test(path)
}

/**
 * Исходное имя без пути: последняя часть после / и \, без управляющих символов. Пустое, «.»,
 * «..» или длиннее 255 — undefined.
 */
export function readFileName(raw: string | undefined): string | undefined {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: управляющие символы и убираются
  const name = (raw?.split(/[/\\]/).pop() ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (name === '' || name === '.' || name === '..' || name.length > MAX_FILE_NAME_LENGTH) {
    return undefined
  }
  return name
}

/** Content-Disposition вложения: имя ASCII для старых клиентов и точное — в filename* (RFC 6266). */
export function attachmentDisposition(name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]|["\\%]/g, '_')
  const exact = encodeURIComponent(name).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  )
  return `attachment; filename="${fallback}"; filename*=UTF-8''${exact}`
}

/** Автор запроса — в столбцы автора файла. */
function authorValues(c: Ctx) {
  const actor = c.get('actor')
  return actor.type === 'user'
    ? { author_id: actor.userId }
    : { author_id: null, author_api_key_id: actor.apiKeyId }
}

/** Автор запроса — автор файла `file`: тот же пользователь или тот же ключ. */
function ownedBy(c: Ctx, file: FileRow): boolean {
  const actor = c.get('actor')
  return actor.type === 'user'
    ? file.author_id === actor.userId
    : file.author_api_key_id === actor.apiKeyId
}

/** Корзина файла `id` — в историю той же транзакцией, автор — автор запроса. */
async function recordTrash(c: Ctx, id: string, before: Date | string | null, after: Date | null) {
  const change: FieldChange = {
    field: 'deletedAt',
    before: before && iso(before),
    after: after && iso(after),
  }
  await recordChanges(
    { db: c.get('db'), projectId: c.get('projectId'), ...requestAuthor(c.get('actor')) },
    { type: 'file', id },
    [change],
  )
}

class TooLarge extends Error {}

/** SHA-256 тела загрузки — по запросу: им сравнивает повтор `Idempotency-Key` (http/idempotency.ts). */
const uploadHashes = new WeakMap<Context, string>()

/** SHA-256 тела удавшейся загрузки `c`. */
export const uploadHash = (c: Context): string | undefined => uploadHashes.get(c)

/** SHA-256 тела повторной загрузки; больше MAX_FILE_BYTES — null: такой файл первым не был. */
export async function hashUploadBody(c: Context): Promise<string | null> {
  const hash = createHash('sha256')
  const { body } = c.req.raw
  if (!body) return hash.digest('hex')
  try {
    const chunks = limitedBody(body, MAX_FILE_BYTES, { bytes: 0 }, (chunk) => hash.update(chunk))
    for await (const _ of chunks);
  } catch (error) {
    if (error instanceof TooLarge) return null
    throw error
  }
  return hash.digest('hex')
}

/**
 * Тело запроса по кускам; больше `max` байт — TooLarge. `counter.bytes` — сколько прочитано;
 * `onChunk` видит каждый кусок.
 */
async function* limitedBody(
  body: ReadableStream<Uint8Array>,
  max: number,
  counter: { bytes: number },
  onChunk: (chunk: Uint8Array) => void,
): AsyncGenerator<Uint8Array, void, undefined> {
  const reader = body.getReader()
  let finished = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        finished = true
        return
      }
      counter.bytes += value.byteLength
      if (counter.bytes > max) throw new TooLarge()
      onChunk(value)
      yield value
    }
  } finally {
    // Остаток тела не нужен (отказ по размеру или ошибка хранилища): поток закрывается.
    if (!finished) await reader.cancel().catch(() => undefined)
  }
}

const tooLarge = (c: Ctx) =>
  problem(c, 413, 'FILE_TOO_LARGE' satisfies FilesErrorCode, {
    details: { maxBytes: MAX_FILE_BYTES },
  })

async function uploadFile(c: Ctx, type: FileRecordType, storage: FileStorage): Promise<Response> {
  const name = readFileName(c.req.query('name'))
  if (!name) return fail(c, refuse(400, 'INVALID_FILE', { path: 'name' }))
  const declared = c.req.header('content-length')
  if (declared !== undefined && Number(declared) > MAX_FILE_BYTES) return tooLarge(c)
  // Вход — без блокировки строки сделки или контакта: поток тела (до 25 МБ) идёт долго, и
  // FOR SHARE на всё это время держал бы правку, этапы, корзину и слияние записи (FOR UPDATE).
  const entity = await fileRecordFor(c, type, c.req.param('id') ?? '', 'write', { lock: false })
  if (!entity.ok) return fail(c, entity)
  const body = c.req.raw.body
  if (!body) return fail(c, refuse(422, 'FILE_EMPTY'))

  const counter = { bytes: 0 }
  const sniffer = contentTypeSniffer(name)
  const hash = createHash('sha256')
  const seen = (chunk: Uint8Array) => {
    sniffer.push(chunk)
    hash.update(chunk)
  }
  const id = randomUUID()
  const projectId = c.get('projectId')
  const key = objectKey(projectId, id)
  try {
    await storage.put(key, limitedBody(body, MAX_FILE_BYTES, counter, seen))
  } catch (error) {
    if (error instanceof TooLarge) return tooLarge(c)
    throw error
  }
  // Запрос откатится (ошибка записи строки, участие отключили за время потока) — объект лишний.
  afterRollback(c.get('db'), () => storage.delete(key))
  if (counter.bytes === 0) {
    await storage.delete(key)
    return fail(c, refuse(422, 'FILE_EMPTY'))
  }
  // Повторная проверка с блокировкой FOR SHARE до конца транзакции — прямо перед записью строки:
  // за время потока запись могли слить (тикеты crm-intake/01 и 02), убрать в корзину или вывести
  // из охвата. Слияние, начатое раньше, держит запись FOR UPDATE — проверка ждёт его и получает
  // 404, файл не остаётся у скрытой сделки или скрытого контакта.
  const current = await fileRecordFor(c, type, entity.value.id, 'write')
  if (!current.ok) {
    await storage.delete(key)
    return fail(c, current)
  }
  await c
    .get('db')
    .insertInto('file')
    .values({
      id,
      project_id: projectId,
      ...fileTargetValues(entity.value),
      name,
      content_type: sniffer.type(),
      size: counter.bytes,
      storage_key: key,
      ...authorValues(c),
    })
    .execute()
  await emitAttachedEvent(authorOf(c), 'file.created', id, fileTargetValues(entity.value))
  const row = await selectFiles(c, entity.value).where('file.id', '=', id).executeTakeFirstOrThrow()
  uploadHashes.set(c, hash.digest('hex'))
  return c.json<FileView>(view(row), 201)
}

/** Файл-ссылка: название и адрес; содержимое остаётся на другом сайте. */
async function addLink(c: Ctx, type: FileRecordType): Promise<Result<FileView>> {
  const body = await readBody(c)
  const name = requiredText(body?.name, MAX_FILE_NAME_LENGTH)
  if (!name) return refuse(400, 'INVALID_FILE', { path: 'name' })
  const url = readExternalUrl(body?.url)
  if (!url) return refuse(400, 'INVALID_FILE', { path: 'url' })
  const entity = await fileRecordFor(c, type, c.req.param('id') ?? '', 'write')
  if (!entity.ok) return entity
  const id = randomUUID()
  await c
    .get('db')
    .insertInto('file')
    .values({
      id,
      project_id: c.get('projectId'),
      ...fileTargetValues(entity.value),
      name,
      external_url: url,
      ...authorValues(c),
    })
    .execute()
  await emitAttachedEvent(authorOf(c), 'file.created', id, fileTargetValues(entity.value))
  const row = await selectFiles(c, entity.value).where('file.id', '=', id).executeTakeFirstOrThrow()
  return ok(view(row))
}

/** Файлы записи: новые сверху, курсорная выдача `/api/v1` (`?limit=`, `?cursor=`). */
async function listFiles(c: Ctx, type: FileRecordType): Promise<Result<Page<FileView>>> {
  const limit = readLimit(c.req.query('limit'))
  if (limit === undefined) return refuse(400, 'INVALID_FILE', { path: 'limit' })
  const rawCursor = c.req.query('cursor')
  const cursor =
    rawCursor === undefined ? undefined : decodePageCursor(rawCursor, FILES_SORT, 'timestamptz')
  if (rawCursor !== undefined && !cursor) return refuse(400, 'INVALID_FILE', { path: 'cursor' })
  const entity = await fileRecordFor(c, type, c.req.param('id') ?? '', 'read')
  if (!entity.ok) return entity
  let query = selectFiles(c, entity.value)
    .orderBy('file.created_at', 'desc')
    .orderBy('file.id', 'desc')
    .limit(limit + 1)
  if (cursor) {
    query = query.where(
      sql<boolean>`(file.created_at, file.id) < (${cursor.v}::timestamptz, ${cursor.id}::uuid)`,
    )
  }
  const rows = await query.execute()
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  return ok({
    data: page.map(view),
    next_cursor:
      rows.length > limit && last
        ? encodePageCursor(FILES_SORT, { v: last.cursor_at, id: last.id })
        : null,
  })
}

/** Файл видимой записи. */
async function findFile(
  c: Ctx,
  type: FileRecordType,
): Promise<Result<{ entity: FileRecordRef; file: FileRow }>> {
  const entity = await fileRecordFor(c, type, c.req.param('id') ?? '', 'read')
  if (!entity.ok) return entity
  const fileId = c.req.param('fileId') ?? ''
  if (!UUID.test(fileId)) return refuse(404, 'FILE_NOT_FOUND')
  const file = await selectFiles(c, entity.value).where('file.id', '=', fileId).executeTakeFirst()
  return file ? ok({ entity: entity.value, file }) : refuse(404, 'FILE_NOT_FOUND')
}

async function downloadFile(
  c: Ctx,
  type: FileRecordType,
  storage: FileStorage,
): Promise<Response> {
  const found = await findFile(c, type)
  if (!found.ok) return fail(c, found)
  const { file } = found.value
  if (file.storage_key === null) return fail(c, refuse(409, 'FILE_IS_LINK'))
  const stored = file.content_type ?? OCTET_STREAM
  const content = await storage.stream(file.storage_key)
  return c.body(content, 200, {
    // Второй рубеж: других видов загрузка и перенос не пишут, но если вид в базе окажется
    // посторонним, в заголовок он не попадёт.
    'Content-Type': isRecognizedFileType(stored) ? stored : OCTET_STREAM,
    'Content-Length': String(file.size),
    'Content-Disposition': attachmentDisposition(file.name),
    'X-Content-Type-Options': 'nosniff',
    // Если браузер всё же откроет ответ как страницу — без скриптов и без запросов наружу.
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'private, no-store',
  })
}

async function deleteFile(
  c: Ctx,
  type: FileRecordType,
  storage: FileStorage,
): Promise<Result<null>> {
  // Без блокировки строки: одновременное второе удаление не найдёт строку, а удаление объекта
  // повторять можно.
  const found = await findFile(c, type)
  if (!found.ok) return found
  const { entity, file } = found.value
  if (!fileRecordCan(c, type, ownedBy(c, file) ? 'edit' : 'delete')) {
    return refuse(403, 'PERMISSION_DENIED')
  }
  const writable = await fileRecordFor(c, type, entity.id, 'write')
  if (!writable.ok) return writable
  const actor = c.get('actor')
  if (actor.type === 'api_key' || type === 'task') {
    const deletedAt = await trashAttached(c.get('db'), 'file', file.id, requestAuthor(actor))
    if (!deletedAt) return refuse(404, 'FILE_NOT_FOUND')
    await recordTrash(c, file.id, null, deletedAt)
    return ok(null)
  }
  const { numDeletedRows } = await c
    .get('db')
    .deleteFrom('file')
    .where('id', '=', file.id)
    .executeTakeFirst()
  deleteContentAfterCommit(c.get('db'), storage, file)
  // Одновременное второе удаление строки уже не нашло — второго события нет.
  if (numDeletedRows > 0n) {
    await rememberRemoved(c.get('db'), [file.id])
    await emitAttachedEvent(authorOf(c), 'file.trashed', file.id, file)
  }
  return ok(null)
}

/**
 * Файл из корзины (тикет crm-history/02) обратно к записи: право «корзина: изменять» (маршрут) и
 * запись в охвате изменения; в историю — `deletedAt` «время → null». Файла нет в корзине этой
 * записи — 404.
 */
async function restoreFile(c: Ctx, type: FileRecordType): Promise<Result<FileView>> {
  const found = await trashedFile(c, type)
  if (!found.ok) return found
  const { entity, file } = found.value
  await restoreAttached(c.get('db'), 'file', file.id, requestAuthor(c.get('actor')))
  await recordTrash(c, file.id, file.deleted_at, null)
  return ok(
    view(await selectFiles(c, entity).where('file.id', '=', file.id).executeTakeFirstOrThrow()),
  )
}

/**
 * Файл из корзины — окончательно, вместе с объектом в хранилище: право «корзина: удалять» и
 * запись в охвате изменения.
 */
async function purgeFile(
  c: Ctx,
  type: FileRecordType,
  storage: FileStorage,
): Promise<Result<null>> {
  const found = await trashedFile(c, type)
  if (!found.ok) return found
  const { file } = found.value
  await c.get('db').deleteFrom('file').where('id', '=', file.id).execute()
  if (trashedBySomeone(file)) await rememberRemoved(c.get('db'), [file.id])
  deleteContentAfterCommit(c.get('db'), storage, file)
  return ok(null)
}

/**
 * Файл `:fileId` в корзине записи `:id`, которую автор запроса может менять; строка записи
 * (FOR SHARE, entityFor) — до строки файла (FOR UPDATE: право UPDATE на столбцы корзины).
 */
async function trashedFile(
  c: Ctx,
  type: FileRecordType,
): Promise<Result<{ entity: FileRecordRef; file: FileRow }>> {
  const entity = await fileRecordFor(c, type, c.req.param('id') ?? '', 'write')
  if (!entity.ok) return entity
  const fileId = c.req.param('fileId') ?? ''
  const file = UUID.test(fileId)
    ? await selectFiles(c, entity.value, { trashed: true })
        .where('file.id', '=', fileId)
        .forUpdate('file')
        .executeTakeFirst()
    : undefined
  return file ? ok({ entity: entity.value, file }) : refuse(404, 'FILE_NOT_FOUND')
}

/** Маршруты файлов записи вида `type`; монтируются на путь раздела (`/v1/deals`…). */
export function filesRoutes(type: FileRecordType, storage: FileStorage) {
  const routes = fileRoutes(type)
  const hook = refusalHook('INVALID_FILE')
  const respond = <T>(c: Ctx, outcome: Result<T>, status: 200 | 201 = 200) =>
    typed(outcome.ok ? c.json(outcome.value as object, status) : fail(c, outcome))
  const app = new OpenAPIHono<PermissionsEnv>()
  app.openapi(routes.list, async (c) => respond(c, await listFiles(c, type)), hook)
  app.openapi(routes.upload, async (c) => typed(await uploadFile(c, type, storage)), hook)
  app.openapi(routes.link, async (c) => respond(c, await addLink(c, type), 201), hook)
  app.openapi(routes.download, async (c) => typed(await downloadFile(c, type, storage)), hook)
  // Свой файл удаляется с правом «изменять», чужой — с правом «удалять»: проверка в deleteFile.
  app.openapi(
    routes.remove,
    async (c) => {
      const outcome = await deleteFile(c, type, storage)
      return typed(outcome.ok ? c.body(null, 204) : fail(c, outcome))
    },
    hook,
  )
  app.openapi(routes.restore, async (c) => respond(c, await restoreFile(c, type)), hook)
  // Окончательно (тикет crm-history/02) — только по сессии: ключу стирать данные нельзя.
  return app.delete(
    '/:id/files/:fileId/permanent',
    requirePermission('trash', 'delete'),
    async (c) => {
      const outcome = await purgeFile(c, type, storage)
      return outcome.ok ? c.body(null, 204) : fail(c, outcome)
    },
  )
}
