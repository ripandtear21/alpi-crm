import type { Database } from '@alpi/db'
import {
  type AddedCurrency,
  type CurrenciesErrorCode,
  type CurrencyAddOutcome,
  isCurrencyCode,
  type ProjectAuditAction,
  type ProjectCurrency,
} from '@alpi/shared'
import { OpenAPIHono } from '@hono/zod-openapi'
import { type Kysely, sql } from 'kysely'
import { audit } from '../audit/record.ts'
import { authorOf } from '../change-log/record.ts'
import { type Ctx, fail, type Refusal, refusalHook, refuse } from '../contacts/http.ts'
import { unknownKey } from '../fields/common.ts'
import { type PermissionsEnv, requireStandalone } from '../middleware/permissions.ts'
import { isoOrNull, readBody } from '../pipelines/directory.ts'
import { listCurrenciesRoute } from './openapi.ts'

// Валюты проекта `/v1/currencies` (тикет crm-build/38; .scratch/crm-mvp/spec.md, 13.0.5, пункт 34).
// Проверки сумм по этому списку — store.ts.
//
// - Читает любой участник проекта и любой ключ API: валюта стоит у каждой суммы, и без списка её не
//   выбрать. Меняет — право «доступ к настройкам проекта», и только сессией: ключу 403
//   API_KEY_NOT_ALLOWED.
// - Записи и фильтры хранят код ISO 4217, он не меняется. Меняются порядок, валюта по умолчанию и архив.
// - Удаляется только валюта, которую ни разу не записали (first_used_at, триггеры миграции 0096): иначе
//   409 CURRENCY_IN_USE — её убирают в архив. Валюту по умолчанию не убрать и не удалить, пока не
//   назначат другую: 409 CURRENCY_DEFAULT.
// - Добавляется любой код из трёх букв (тикет crm-build/40): есть ли он в ISO 4217, решает человек.
//   Добавить архивную — вернуть её из архива; добавить действующую — ничего не изменить. Есть ли у НБУ
//   курс, ответу дописывает rate-check.ts, уже после фиксации.
// - Изменения — в журнале действий. В истории записей их нет: её читает отмена изменений ключа API, а
//   ключ список не меняет.

const COLUMNS = ['code', 'position', 'is_default', 'archived_at', 'first_used_at'] as const

interface CurrencyRow {
  code: string
  position: number
  is_default: boolean
  archived_at: Date | string | null
  first_used_at: Date | string | null
}

const summary = (row: CurrencyRow): ProjectCurrency => ({
  code: row.code,
  position: row.position,
  isDefault: row.is_default,
  archivedAt: isoOrNull(row.archived_at),
  used: row.first_used_at !== null,
})

/** Валюты проекта по порядку; архивные — только с `archived`. */
async function listCurrencies(
  db: Kysely<Database>,
  projectId: string,
  { archived }: { archived: boolean },
): Promise<ProjectCurrency[]> {
  const rows = await db
    .selectFrom('project_currency')
    .select(COLUMNS)
    .where('project_id', '=', projectId)
    .$if(!archived, (qb) => qb.where('archived_at', 'is', null))
    .orderBy('position')
    .orderBy('code')
    .execute()
  return rows.map(summary)
}

const invalid = (path: string): Refusal<CurrenciesErrorCode> =>
  refuse(400, 'INVALID_INPUT', path === '' ? undefined : { path })

/**
 * До конца транзакции другие правки списка проекта ждут: валюта по умолчанию одна, и две правки
 * сразу её не раздвоят.
 */
async function lockList(db: Kysely<Database>, projectId: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`project_currency:${projectId}`}, 0))`.execute(
    db,
  )
}

/**
 * Весь список проекта для правки (lockList). Строка меняемой валюты `code` берётся под FOR UPDATE:
 * он ждёт запись, которая прямо сейчас ставит эту валюту (checkCurrency), и читает отметку уже
 * после неё.
 *
 * Остальные строки не блокируются (тикет crm-build/43). Сделка берёт валюты по одной, в своём
 * порядке: сначала валюту суммы, потом список для денег своих полей. Правка, взявшая весь список по
 * коду, держала бы EUR и ждала UAH, а сделка с UAH ждала бы EUR — взаимная блокировка (40P01).
 */
async function lockCurrencies(
  db: Kysely<Database>,
  projectId: string,
  code?: string,
): Promise<CurrencyRow[]> {
  await lockList(db, projectId)
  const list = db
    .selectFrom('project_currency')
    .select(COLUMNS)
    .where('project_id', '=', projectId)
    .orderBy('code')
  if (code !== undefined) await list.where('code', '=', code).forUpdate().execute()
  return list.execute()
}

function note(
  c: Ctx,
  action: Extract<ProjectAuditAction, `currency.${string}`>,
  details: Record<string, unknown>,
  code?: string,
) {
  const author = authorOf(c)
  return audit.record(author.db, author.projectId, {
    action,
    actorId: author.actorId,
    actorApiKeyId: author.actorApiKeyId ?? null,
    ip: author.ip ?? null,
    ...(code === undefined ? {} : { entity: { type: 'currency', id: code } }),
    details,
  })
}

/**
 * Новая валюта — в конец списка. Два одинаковых добавления сразу: второе ждёт на блокировке списка и
 * получает уже добавленную (`exists`).
 */
async function addCurrency(c: Ctx) {
  const body = await readBody(c)
  if (!body) return fail(c, invalid(''))
  const extra = unknownKey(body, ['code'])
  if (extra !== undefined) return fail(c, invalid(extra))
  const { code } = body
  if (!isCurrencyCode(code)) return fail(c, invalid('code'))
  const db = c.get('db')
  const projectId = c.get('projectId')
  const answer = (row: CurrencyRow, outcome: CurrencyAddOutcome) =>
    c.json<Omit<AddedCurrency, 'rate'>>(
      { currency: summary(row), outcome },
      outcome === 'added' ? 201 : 200,
    )

  await lockList(db, projectId)
  // Сначала вставка, а не чтение: эту блокировку берут только правки списка. Запись, переехавшая из
  // другого проекта, вставляет свои валюты без неё (keepMovedCurrencies, store.ts) — в любой миг.
  const added = await db
    .insertInto('project_currency')
    .values({
      project_id: projectId,
      code,
      position: sql<number>`(
        select coalesce(max(position), 0) + 1 from project_currency where project_id = ${projectId}
      )`,
    })
    .onConflict((oc) => oc.columns(['project_id', 'code']).doNothing())
    .returning(COLUMNS)
    .executeTakeFirst()
  if (added) {
    await note(c, 'currency.created', { name: code }, code)
    return answer(added, 'added')
  }
  const own = await db
    .selectFrom('project_currency')
    .select(COLUMNS)
    .where('project_id', '=', projectId)
    .where('code', '=', code)
    .executeTakeFirstOrThrow()
  if (own.archived_at === null) return answer(own, 'exists')
  const restored = await db
    .updateTable('project_currency')
    .set({ archived_at: null, updated_at: sql`now()` })
    .where('project_id', '=', projectId)
    .where('code', '=', code)
    .returning(COLUMNS)
    .executeTakeFirstOrThrow()
  const change = { before: { archived: true }, after: { archived: false } }
  await note(c, 'currency.updated', { name: code, ...change }, code)
  return answer(restored, 'restored')
}

/** Архив, возврат и «по умолчанию»: код и записи не меняются. */
async function updateCurrency(c: Ctx) {
  const body = await readBody(c)
  if (!body) return fail(c, invalid(''))
  const extra = unknownKey(body, ['archived', 'isDefault'])
  if (extra !== undefined) return fail(c, invalid(extra))
  const { archived, isDefault } = body
  if (archived !== undefined && typeof archived !== 'boolean') return fail(c, invalid('archived'))
  // Снять отметку нельзя, только назначить другую: иначе валюты по умолчанию не осталось бы.
  if (isDefault !== undefined && isDefault !== true) return fail(c, invalid('isDefault'))
  const db = c.get('db')
  const projectId = c.get('projectId')
  const code = c.req.param('code')
  const rows = await lockCurrencies(db, projectId, code)
  const row = rows.find((item) => item.code === code)
  if (!row) return fail(c, refuse(404, 'NOT_FOUND'))
  const wasArchived = row.archived_at !== null
  const nowArchived = archived ?? wasArchived
  if (nowArchived && isDefault) return fail(c, refuse(409, 'CURRENCY_ARCHIVED'))
  if (nowArchived && row.is_default) return fail(c, refuse(409, 'CURRENCY_DEFAULT'))
  const becomesDefault = isDefault === true && !row.is_default
  if (nowArchived === wasArchived && !becomesDefault) return c.json<ProjectCurrency>(summary(row))

  const previous = rows.find((item) => item.is_default)
  // Прежняя — раньше новой: двух валют по умолчанию база не примет и на миг.
  if (becomesDefault && previous) {
    await db
      .updateTable('project_currency')
      .set({ is_default: false, updated_at: sql`now()` })
      .where('project_id', '=', projectId)
      .where('code', '=', previous.code)
      .execute()
  }
  const next = await db
    .updateTable('project_currency')
    .set({
      updated_at: sql`now()`,
      ...(becomesDefault ? { is_default: true } : {}),
      // Повторная архивация не сдвигает отметку.
      ...(nowArchived === wasArchived ? {} : { archived_at: nowArchived ? new Date() : null }),
    })
    .where('project_id', '=', projectId)
    .where('code', '=', row.code)
    .returning(COLUMNS)
    .executeTakeFirstOrThrow()
  const change = (archived: boolean, isDefault: string | null) => ({
    ...(nowArchived === wasArchived ? {} : { archived }),
    ...(becomesDefault ? { default: isDefault } : {}),
  })
  const before = change(wasArchived, previous?.code ?? null)
  const after = change(nowArchived, row.code)
  await note(c, 'currency.updated', { name: row.code, before, after }, row.code)
  return c.json<ProjectCurrency>(summary(next))
}

/** Новый порядок всех валют, вместе с архивными: ровно те же коды, иначе 400. */
async function reorderCurrencies(c: Ctx) {
  const codes = (await readBody(c))?.codes
  if (!Array.isArray(codes) || !codes.every(isCurrencyCode)) return fail(c, invalid('codes'))
  const db = c.get('db')
  const projectId = c.get('projectId')
  const known = new Set((await lockCurrencies(db, projectId)).map((row) => row.code))
  if (codes.length !== known.size || new Set(codes).size !== codes.length) {
    return fail(c, refuse(400, 'INVALID_ORDER'))
  }
  if (!codes.every((code) => known.has(code))) return fail(c, refuse(400, 'INVALID_ORDER'))
  await sql`
    update project_currency as t
    set position = o.ord, updated_at = now()
    from unnest(${codes}::text[]) with ordinality as o (code, ord)
    where t.code = o.code and t.project_id = ${projectId}
  `.execute(db)
  await note(c, 'currency.reordered', { after: { codes } })
  return c.json<ProjectCurrency[]>(await listCurrencies(db, projectId, { archived: true }))
}

async function deleteCurrency(c: Ctx) {
  const db = c.get('db')
  const projectId = c.get('projectId')
  const code = c.req.param('code')
  const row = (await lockCurrencies(db, projectId, code)).find((item) => item.code === code)
  if (!row) return fail(c, refuse(404, 'NOT_FOUND'))
  if (row.is_default) return fail(c, refuse(409, 'CURRENCY_DEFAULT'))
  if (row.first_used_at !== null) return fail(c, refuse(409, 'CURRENCY_IN_USE'))
  await db
    .deleteFrom('project_currency')
    .where('project_id', '=', projectId)
    .where('code', '=', row.code)
    .execute()
  await note(c, 'currency.deleted', { name: row.code }, row.code)
  return c.body(null, 204)
}

export function currenciesRoutes() {
  const settings = requireStandalone('project_settings')
  const app = new OpenAPIHono<PermissionsEnv>({ defaultHook: refusalHook('INVALID_INPUT') })
  app.openapi(listCurrenciesRoute, async (c) => {
    const { archived } = c.req.valid('query')
    return c.json<ProjectCurrency[], 200>(
      await listCurrencies(c.get('db'), c.get('projectId'), { archived: archived === 'true' }),
      200,
    )
  })
  // /order — до /:code: иначе «order» читался бы как код валюты.
  app.put('/order', settings, reorderCurrencies)
  app.put('/:code', settings, updateCurrency)
  app.delete('/:code', settings, deleteCurrency)
  return app.post('/', settings, addCurrency)
}
