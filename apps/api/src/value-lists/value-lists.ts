import type { Database } from '@alpi/db'
import {
  type FieldNames,
  fieldCodeFromName,
  fieldCodeWithSuffix,
  type ListValue,
  type Resource,
  type ValueListKey,
  type ValueListsErrorCode,
} from '@alpi/shared'
import { OpenAPIHono } from '@hono/zod-openapi'
import { type Kysely, sql } from 'kysely'
import { audit } from '../audit/record.ts'
import {
  authorOf,
  createdByKey,
  diffFields,
  type RequestAuthor,
  recordChanges,
} from '../change-log/record.ts'
import { type Ctx, fail, type Refusal, refusalHook, refuse, typed, UUID } from '../contacts/http.ts'
import { readNames, unknownKey } from '../fields/common.ts'
import { type PermissionsEnv, requireStandalone } from '../middleware/permissions.ts'
import { isoOrNull, readBody, readIds } from '../pipelines/directory.ts'
import { listValueRoutes } from './openapi.ts'

// Справочники проекта «код — название» (тикет crm-tasks/19): результаты задач `/v1/task-results` и
// языки контакта `/v1/contact-languages`. Правила одни на оба: VALUE_LISTS.
//
// - Читает тот, кто видит записи, где значение стоит (задачи, контакты), — сессией и ключом API;
//   меняет — право «доступ к настройкам проекта». Ключу открыты создание и правка, как у вариантов
//   списков (тикет crm-integrations-api/31); порядок и удаление — только сессии, ключу 403
//   API_KEY_NOT_ALLOWED.
// - Записи, фильтры и API хранят код. Он создаётся один раз из названия; переименование его не меняет.
// - Удаляется только значение, которое ни разу не записали в запись (first_used_at, триггер миграции
//   0088): иначе 409 VALUE_IN_USE — его убирают в архив. Архивное остаётся у записей и в отборе, но
//   новой записи не ставится (checkListValue).
// - Названия могут повторяться: проверок «такое уже есть» нет (spec.md, 13.0.5).

/** Таблицы справочников — одинаковые: ValueListTable (@alpi/db). */
export type ListTable = 'task_result' | 'contact_language'

/** Справочник → таблица (она же вид записи в истории и журнале) и записи, где стоит его значение. */
export const VALUE_LISTS: Record<ValueListKey, { table: ListTable; resource: Resource }> = {
  taskResults: { table: 'task_result', resource: 'tasks' },
  contactLanguages: { table: 'contact_language', resource: 'contacts' },
}

export interface ListValueRow {
  id: string
  code: string
  name_uk: string
  name_ru: string | null
  position: number
  archived_at: Date | string | null
  first_used_at: Date | string | null
}

export const LIST_VALUE_COLUMNS = [
  'id',
  'code',
  'name_uk',
  'name_ru',
  'position',
  'archived_at',
  'first_used_at',
] as const

const summary = (row: ListValueRow): ListValue => ({
  id: row.id,
  code: row.code,
  nameUk: row.name_uk,
  nameRu: row.name_ru,
  position: row.position,
  archivedAt: isoOrNull(row.archived_at),
  used: row.first_used_at !== null,
})

/** Строки справочника; столбцы у таблиц одинаковые, поэтому тип запроса — по task_result. */
export const selectListValues = (db: Kysely<Database>, table: ListTable) =>
  db.selectFrom(table as 'task_result').select(LIST_VALUE_COLUMNS)

/** Значения справочника проекта по порядку; архивные — только с `archived`. */
export async function listValues(
  db: Kysely<Database>,
  projectId: string,
  list: ValueListKey,
  { archived = false }: { archived?: boolean } = {},
): Promise<ListValue[]> {
  const rows = await selectListValues(db, VALUE_LISTS[list].table)
    .where('project_id', '=', projectId)
    .$if(!archived, (qb) => qb.where('archived_at', 'is', null))
    .orderBy('position')
    .orderBy('created_at')
    .orderBy('id')
    .execute()
  return rows.map(summary)
}

/** Названия значений по коду, вместе с архивными: ячейки выгрузки. */
export async function listValueNames(
  db: Kysely<Database>,
  projectId: string,
  list: ValueListKey,
): Promise<ReadonlyMap<string, FieldNames>> {
  const values = await listValues(db, projectId, list, { archived: true })
  return new Map(values.map((value) => [value.code, value]))
}

/**
 * Можно ли записать код `code` вместо `current`: 'unknown' — такого нет в справочнике проекта,
 * 'archived' — есть, но в архиве; прежнее значение записи и «не указано» — всегда можно. Строка
 * справочника держится до конца транзакции: удаление подождёт и увидит, что значение использовано.
 */
export async function checkListValue(
  db: Kysely<Database>,
  projectId: string,
  list: ValueListKey,
  code: string | null | undefined,
  current: string | null = null,
): Promise<'unknown' | 'archived' | null> {
  if (code === undefined || code === null || code === current) return null
  const row = await db
    .selectFrom(VALUE_LISTS[list].table as 'task_result')
    .select('archived_at')
    .where('project_id', '=', projectId)
    .where('code', '=', code)
    .forKeyShare()
    .executeTakeFirst()
  if (!row) return 'unknown'
  return row.archived_at === null ? null : 'archived'
}

/**
 * Код значения, которое прислали кодом или названием (регистр не важен), из неархивных; нет такого —
 * null. Справочник отсюда не пополняется: так язык контакта ставит приём заявок (intake/process.ts).
 */
export async function findListValue(
  db: Kysely<Database>,
  projectId: string,
  list: ValueListKey,
  sent: string,
): Promise<string | null> {
  const key = sent.toLowerCase()
  const values = await listValues(db, projectId, list)
  const found =
    values.find((value) => value.code === key) ??
    values.find((value) => [value.nameUk, value.nameRu].some((name) => name?.toLowerCase() === key))
  // Строка держится до записи в контакт; пока ждали — могли убрать в архив или удалить.
  return found && (await checkListValue(db, projectId, list, found.code)) === null
    ? found.code
    : null
}

/** Поле значения в истории → столбец; по ним же отмена возвращает прежнее (history/key-undo). */
export const LIST_VALUE_FIELDS = {
  nameUk: 'name_uk',
  nameRu: 'name_ru',
  archivedAt: 'archived_at',
} as const

/** Поля значения в истории. */
export const listValueHistory = (row: ListValueRow) =>
  ({
    nameUk: row.name_uk,
    nameRu: row.name_ru,
    archivedAt: isoOrNull(row.archived_at),
  }) satisfies Record<keyof typeof LIST_VALUE_FIELDS, unknown>

/** Что меняется у значения: столбцы. */
export type ListValueChange = {
  name_uk?: string
  name_ru?: string | null
  archived_at?: Date | string | null
}

type Verb = 'created' | 'updated' | 'deleted' | 'reordered'

/** Запись журнала действий о справочнике `table`; `row` — о каком значении. */
function note(
  author: RequestAuthor,
  table: ListTable,
  verb: Verb,
  details: Record<string, unknown>,
  row?: ListValueRow,
) {
  return audit.record(author.db, author.projectId, {
    action: `${table}.${verb}` as const,
    actorId: author.actorId,
    actorApiKeyId: author.actorApiKeyId ?? null,
    ip: author.ip ?? null,
    ...(row ? { entity: { type: table, id: row.id } } : {}),
    details,
  })
}

/**
 * Меняет заблокированное значение `row`, с журналом и историей. Записи не меняются: они хранят код.
 * Всё уже как в `set` — ничего не пишет.
 */
export async function changeListValue(
  author: RequestAuthor,
  table: ListTable,
  row: ListValueRow,
  set: ListValueChange,
): Promise<ListValueRow> {
  const changed = Object.fromEntries(
    Object.entries(set).filter(([column, value]) => value !== row[column as keyof ListValueChange]),
  ) as ListValueChange
  if (Object.keys(changed).length === 0) return row
  const next = await author.db
    .updateTable(table as 'task_result')
    .set({ ...changed, updated_at: sql`now()` })
    .where('id', '=', row.id)
    .returning(LIST_VALUE_COLUMNS)
    .executeTakeFirstOrThrow()
  const changes = diffFields(listValueHistory(row), listValueHistory(next))
  // В журнале архив — «да» или «нет», как в теле запроса.
  const valuesOf = (side: 'before' | 'after') =>
    Object.fromEntries(
      changes.map((change) =>
        change.field === 'archivedAt'
          ? ['archived', change[side] !== null]
          : [change.field, change[side]],
      ),
    )
  await note(
    author,
    table,
    'updated',
    { name: next.name_uk, code: row.code, before: valuesOf('before'), after: valuesOf('after') },
    next,
  )
  await recordChanges(author, { type: table, id: row.id }, changes)
  return next
}

type ListRefusal = Refusal<ValueListsErrorCode>

const invalid = (path: string): ListRefusal =>
  refuse(400, 'INVALID_INPUT', path === '' ? undefined : { path })

const notFound = (): ListRefusal => refuse(404, 'NOT_FOUND')

/** Значение текущего проекта по id, заблокированное до конца транзакции; нет — undefined. */
async function lockValue(c: Ctx, table: ListTable, id: string): Promise<ListValueRow | undefined> {
  if (!UUID.test(id)) return undefined
  return selectListValues(c.get('db'), table)
    .where('id', '=', id)
    .where('project_id', '=', c.get('projectId'))
    .forUpdate()
    .executeTakeFirst()
}

async function createValue(c: Ctx, table: ListTable) {
  const body = await readBody(c)
  if (!body) return fail(c, invalid(''))
  const extra = unknownKey(body, ['nameUk', 'nameRu'])
  if (extra !== undefined) return fail(c, invalid(extra))
  const names = readNames(body, false)
  if (typeof names === 'string') return fail(c, invalid(names))
  const nameUk = names.nameUk ?? ''
  const author = authorOf(c)
  const { db, projectId } = author
  // До конца транзакции: следующее создание ждёт и видит уже занятый код и место.
  await sql`select pg_advisory_xact_lock(hashtextextended(${`${table}:${projectId}`}, 0))`.execute(
    db,
  )
  const present = await db
    .selectFrom(table as 'task_result')
    .select(['code', 'position'])
    .where('project_id', '=', projectId)
    .execute()
  const taken = new Set(present.map((row) => row.code))
  const base = fieldCodeFromName(nameUk)
  let code = base
  for (let n = 2; taken.has(code); n += 1) code = fieldCodeWithSuffix(base, n)
  const row = await db
    .insertInto(table as 'task_result')
    .values({
      project_id: projectId,
      code,
      name_uk: nameUk,
      name_ru: names.nameRu ?? null,
      position: Math.max(0, ...present.map((value) => value.position)) + 1,
    })
    .returning(LIST_VALUE_COLUMNS)
    .executeTakeFirstOrThrow()
  await note(
    author,
    table,
    'created',
    { name: nameUk, code, after: { nameUk, nameRu: row.name_ru } },
    row,
  )
  await recordChanges(author, { type: table, id: row.id }, createdByKey(author))
  return c.json<ListValue>(summary(row), 201)
}

/** Переименование, архив и возврат: код и записи не меняются. */
async function updateValue(c: Ctx, table: ListTable) {
  const body = await readBody(c)
  if (!body) return fail(c, invalid(''))
  const extra = unknownKey(body, ['nameUk', 'nameRu', 'archived'])
  if (extra !== undefined) return fail(c, invalid(extra))
  const names = readNames(body, true)
  if (typeof names === 'string') return fail(c, invalid(names))
  const { archived } = body
  if (archived !== undefined && typeof archived !== 'boolean') return fail(c, invalid('archived'))
  const row = await lockValue(c, table, c.req.param('id') ?? '')
  if (!row) return fail(c, notFound())
  const next = await changeListValue(authorOf(c), table, row, {
    ...(names.nameUk === undefined ? {} : { name_uk: names.nameUk }),
    ...(names.nameRu === undefined ? {} : { name_ru: names.nameRu }),
    // Повторная архивация не сдвигает отметку.
    ...(archived === undefined || archived === (row.archived_at !== null)
      ? {}
      : { archived_at: archived ? new Date() : null }),
  })
  return c.json<ListValue>(summary(next))
}

/** Новый порядок всех значений, вместе с архивными: ровно те же id, иначе 400. */
async function reorderValues(c: Ctx, list: ValueListKey) {
  const { table } = VALUE_LISTS[list]
  const ids = readIds(await readBody(c))
  if (!ids) return fail(c, invalid('ids'))
  const author = authorOf(c)
  const { db, projectId } = author
  const current = await db
    .selectFrom(table as 'task_result')
    .select('id')
    .where('project_id', '=', projectId)
    .orderBy('id')
    .forUpdate()
    .execute()
  const known = new Set(current.map((row) => row.id))
  if (ids.length !== known.size || !ids.every((id) => known.has(id))) {
    return fail(c, refuse(400, 'INVALID_ORDER'))
  }
  await sql`
    update ${sql.table(table)} as t
    set position = o.ord, updated_at = now()
    from unnest(${ids}::uuid[]) with ordinality as o (id, ord)
    where t.id = o.id and t.project_id = ${projectId}
  `.execute(db)
  await note(author, table, 'reordered', { after: { ids } })
  return c.json<ListValue[]>(await listValues(db, projectId, list, { archived: true }))
}

async function deleteValue(c: Ctx, table: ListTable) {
  // FOR UPDATE ждёт запись, которая прямо сейчас ставит это значение (checkListValue), и читает
  // отметку уже после неё.
  const row = await lockValue(c, table, c.req.param('id') ?? '')
  if (!row) return fail(c, notFound())
  if (row.first_used_at !== null) return fail(c, refuse(409, 'VALUE_IN_USE'))
  const author = authorOf(c)
  await author.db
    .deleteFrom(table as 'task_result')
    .where('id', '=', row.id)
    .execute()
  await note(
    author,
    table,
    'deleted',
    { name: row.name_uk, code: row.code, before: { nameUk: row.name_uk, nameRu: row.name_ru } },
    row,
  )
  return c.body(null, 204)
}

/** Маршруты справочника `list`. */
export function valueListRoutes(list: ValueListKey) {
  const { table, resource } = VALUE_LISTS[list]
  const routes = listValueRoutes(list, resource)
  const settings = requireStandalone('project_settings')
  const app = new OpenAPIHono<PermissionsEnv>({ defaultHook: refusalHook('INVALID_INPUT') })
  app.openapi(routes.list, async (c) => {
    const { archived } = c.req.valid('query')
    return c.json<ListValue[], 200>(
      await listValues(c.get('db'), c.get('projectId'), list, { archived: archived === 'true' }),
      200,
    )
  })
  app.openapi(routes.create, async (c) => typed(await createValue(c, table)))
  // /order — до /:id: иначе «order» читался бы как id значения.
  app.put('/order', settings, (c) => reorderValues(c, list))
  app.openapi(routes.update, async (c) => typed(await updateValue(c, table)))
  return app.delete('/:id', settings, (c) => deleteValue(c, table))
}
