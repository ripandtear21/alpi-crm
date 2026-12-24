import { createHash } from 'node:crypto'
import type { Database } from '@alpi/db'
import {
  IDEMPOTENCY_KEY_HEADER,
  IDEMPOTENCY_KEY_MAX_LENGTH,
  IDEMPOTENCY_RETENTION_HOURS,
  IDEMPOTENT_REPLAYED_HEADER,
  parseRolePermissions,
} from '@alpi/shared'
import type { Context } from 'hono'
import { createMiddleware } from 'hono/factory'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { type Kysely, sql } from 'kysely'
import { loadFieldGroupRefs } from '../fields/access.ts'
import { hashUploadBody, isFileUpload, uploadHash } from '../files/files.ts'
import { type PermissionsEnv, requestAccess } from '../middleware/permissions.ts'
import type { MemberAccess } from '../roles/access.ts'
import { grantsBeyondOwn } from '../roles/guard.ts'
import { sqlState } from '../roles/roles.ts'
import { problem } from './problem.ts'

// Заголовок `Idempotency-Key` (тикет crm-api/02; .scratch/crm-api/spec.md, «Общие правила»):
// повтор запроса с тем же значением не создаёт второй сделки, а возвращает сохранённый ответ.
//
// - Необязателен; действует на `POST` и `PATCH` маршрутов `/api/v1`, 1–255 символов (иначе 400
//   INVALID_IDEMPOTENCY_KEY).
// - Область значения — автор запроса (пользователь или ключ API) в проекте: таблица
//   idempotency_record уникальна по (проект, автор, значение) и под row-level security.
//   Значение другого автора или другого проекта — независимый запрос.
// - Отпечаток запроса — SHA-256 метода, пути со строкой запроса и тела как есть (байт в байт).
//   То же значение с другим отпечатком — 422 IDEMPOTENCY_KEY_REUSED.
// - Загрузка файла (тикет crm-integrations-api/30): тело — поток до 25 МБ, в память оно не
//   читается, и вместо тела в отпечатке его SHA-256. Он известен только после загрузки: строка
//   вставляется с временным отпечатком, а настоящий получает вместе с ответом. До конца транзакции
//   строку никто, кроме неё самой, не видит. Повтор читает тело потоком и сравнивает хэш. Отказ 4xx
//   загрузки не сохраняется — тело могло быть не прочитано до конца, — и её можно повторить.
// - Повтор в течение 24 часов — сохранённые код и тело ответа с заголовком
//   `Idempotent-Replayed: true`; обработчик не вызывается, ничего не меняется. Старше 24 часов
//   запись не действует (и её удаляет ночная задача, jobs/idempotency-purge.ts).
// - Права (тикет crm-integrations-api/23). Со строкой ответа 2xx хранятся права автора на начало
//   первого запроса (author_access): признак администратора или права роли — действия, охваты
//   чтения и изменения, отдельные права, доступ к группам полей. Повтор отдаёт ответ, только
//   если у автора сейчас есть всё это (keepsAccess); роль другая, а прав не меньше — отдаёт.
//   Меньше — 403 PERMISSION_DENIED без Idempotent-Replayed и без данных ответа; обработчик не
//   вызывается, строка остаётся, и с возвращёнными правами повтор снова отдаёт ответ. Записи 2xx
//   без прав (до миграции 0063) или с правами не по каталогу — всегда 403: чем располагал автор,
//   не известно, а выполнить запрос второй раз нельзя.
//   Ответы 4xx повторяются без проверки: полей записей в них нет, самое большее — id мешающей
//   записи.
//   Другой запрос с тем же значением — 422 до проверки прав: в ответе только код, а значение
//   занял сам автор; 403 здесь читался бы как отказ новому запросу.
//   Не проверяется: запись ушла из охвата автора без смены прав роли (сделку передали, автора
//   перевели в другую команду, поле перенесли в скрытую группу).
// - Строка вставляется до обработчика той же транзакцией проекта, что изменение, и получает
//   ответ после него. Второй одинаковый запрос, пришедший, пока первый идёт, ждёт на вставке
//   (уникальный индекс) конца первой транзакции и получает её ответ; дольше WAIT_FOR_FIRST —
//   409 IDEMPOTENCY_IN_PROGRESS. Ошибка обработчика откатывает транзакцию вместе со строкой.
// - Сохраняются ответы 2xx и 4xx (у загрузки файла — только 2xx); ответ 5xx не сохраняется: такой
//   запрос можно повторить.
// - Секрет, который показывается один раз (секрет адреса событий, ключа API), в
//   idempotency_record не попадает: маршрут вызывает omitFromIdempotentReplay, и тело сохраняется
//   без названных полей. Повтор отдаёт тот же код и тело без них: второй адрес или ключ не
//   создаётся, клиент получает id и при потере секрета выпускает новый (смена секрета, перевыпуск).

const METHODS = new Set(['POST', 'PATCH'])

/** Сколько второй одинаковый запрос ждёт первого (lock_timeout PostgreSQL). */
const WAIT_FOR_FIRST = '10s'

/** SQLSTATE lock_not_available: lock_timeout истёк. */
const LOCK_NOT_AVAILABLE = '55P03'

/** Статусы, у ответа с которыми не бывает тела. */
const NULL_BODY_STATUSES = new Set([204, 205, 304])

/** Права автора в `author_access`: у администратора — только признак, у него все права. */
type SavedAccess = { isAdmin: true } | { isAdmin: false; permissions: unknown }

interface Scope {
  project_id: string
  author_type: 'user' | 'api_key'
  author_id: string
  key: string
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/** Поля тела ответа, которые маршрут запретил сохранять для повтора, — по запросу. */
const notReplayed = new WeakMap<Context, readonly string[]>()

/**
 * Ответ на этот запрос несёт секрет, который показывается один раз: поля `fields` верхнего
 * уровня тела JSON не сохраняются в idempotency_record, и повтор с тем же `Idempotency-Key`
 * отдаёт ответ без них. Вызывается обработчиком маршрута до ответа.
 */
export function omitFromIdempotentReplay(c: Context, fields: readonly string[]): void {
  notReplayed.set(c, fields)
}

/**
 * Тело для повтора без полей `fields`. Тело — не объект JSON: не сохраняется вовсе (null) —
 * убрать из него секрет нельзя.
 */
function withoutFields(body: string, fields: readonly string[]): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  return JSON.stringify(
    Object.fromEntries(Object.entries(parsed).filter(([name]) => !fields.includes(name))),
  )
}

/** Права автора для записи; роль не называется: её права меняют, не меняя саму роль. */
function describeAccess({ isAdmin, permissions }: MemberAccess): string {
  const saved: SavedAccess = isAdmin ? { isAdmin } : { isAdmin, permissions }
  return JSON.stringify(saved)
}

/**
 * Есть ли у автора сейчас все права, сохранённые с первым запросом. Сравнение — то же, что у
 * выдачи ролей (roles/guard.ts). Сохранённых прав нет или они не по каталогу — нет.
 */
async function keepsAccess(c: Context<PermissionsEnv>, saved: unknown): Promise<boolean> {
  const access = await requestAccess(c)
  const before = saved as Partial<SavedAccess> | null
  if (!access || typeof before?.isAdmin !== 'boolean') return false
  if (before.isAdmin) return access.isAdmin
  const parsed = parseRolePermissions((before as { permissions?: unknown }).permissions)
  if (!parsed.ok) return false
  if (access.isAdmin) return true
  // Группа без записи у обеих ролей доступна по действиям с её сущностью — их сравнение ниже
  // уже учитывает; читать из базы нужно только группы, о которых есть запись.
  const groups = await loadFieldGroupRefs(c.var.db, [
    ...new Set([
      ...Object.keys(parsed.permissions.fieldGroups),
      ...Object.keys(access.permissions.fieldGroups),
    ]),
  ])
  return !grantsBeyondOwn(access.permissions, null, parsed.permissions, groups)
}

/**
 * Вставляет строку запроса без ответа; ждёт, если такую же вставляет параллельная транзакция.
 * id строки — вставлена (запрос новый), null — уже есть, 'timeout' — первый не закончился.
 */
async function claim(
  db: Kysely<Database>,
  scope: Scope,
  fingerprint: string,
): Promise<string | null | 'timeout'> {
  await sql`savepoint idempotency_claim`.execute(db)
  try {
    const { rows } = await sql<{ previous: string }>`
      select current_setting('lock_timeout') as previous
    `.execute(db)
    await sql`select set_config('lock_timeout', ${WAIT_FOR_FIRST}, true)`.execute(db)
    const inserted = await db
      .insertInto('idempotency_record')
      .values({ ...scope, fingerprint })
      .onConflict((oc) => oc.columns(['project_id', 'author_type', 'author_id', 'key']).doNothing())
      .returning('id')
      .executeTakeFirst()
    await sql`select set_config('lock_timeout', ${rows[0]?.previous ?? '0'}, true)`.execute(db)
    await sql`release savepoint idempotency_claim`.execute(db)
    return inserted?.id ?? null
  } catch (error) {
    await sql`rollback to savepoint idempotency_claim`.execute(db)
    if (sqlState(error) === LOCK_NOT_AVAILABLE) return 'timeout'
    throw error
  }
}

/**
 * Промежуточный слой маршрутов `/api/v1`: ставится после projectContext (нужны транзакция
 * проекта и автор запроса).
 */
export function idempotency() {
  return createMiddleware<PermissionsEnv>(async (c, next) => {
    const key = c.req.header(IDEMPOTENCY_KEY_HEADER)
    if (key === undefined || !METHODS.has(c.req.method)) return next()
    if (key.length < 1 || key.length > IDEMPOTENCY_KEY_MAX_LENGTH) {
      return problem(c, 400, 'INVALID_IDEMPOTENCY_KEY')
    }

    const db = c.var.db
    const actor = c.var.actor
    const scope: Scope = {
      project_id: c.var.projectId,
      ...(actor.type === 'user'
        ? { author_type: 'user', author_id: actor.userId }
        : { author_type: 'api_key', author_id: actor.apiKeyId }),
      key,
    }
    const url = new URL(c.req.url)
    const fingerprintOf = (body: string) =>
      sha256(`${c.req.method}\n${url.pathname}${url.search}\n${body}`)
    const upload = isFileUpload(c.req.method, c.req.path)
    // Тело читается здесь и остаётся в кэше запроса Hono: обработчик прочитает его снова. Поток
    // файла читает только обработчик: у загрузки отпечаток пока временный.
    const fingerprint = fingerprintOf(upload ? '' : await c.req.text())
    // Запись старше 24 часов не действует: значение можно использовать заново.
    await db
      .deleteFrom('idempotency_record')
      .where('project_id', '=', scope.project_id)
      .where('author_type', '=', scope.author_type)
      .where('author_id', '=', scope.author_id)
      .where('key', '=', scope.key)
      .where(
        'created_at',
        '<',
        sql<Date>`now() - make_interval(hours => ${IDEMPOTENCY_RETENTION_HOURS})`,
      )
      .execute()

    const claimed = await claim(db, scope, fingerprint)
    if (claimed === 'timeout') return problem(c, 409, 'IDEMPOTENCY_IN_PROGRESS')
    if (claimed === null) {
      const saved = await db
        .selectFrom('idempotency_record')
        .where('project_id', '=', scope.project_id)
        .where('author_type', '=', scope.author_type)
        .where('author_id', '=', scope.author_id)
        .where('key', '=', scope.key)
        .select([
          'fingerprint',
          'response_status',
          'response_content_type',
          'response_body',
          'author_access',
        ])
        .executeTakeFirst()
      const repeated = upload ? fingerprintOf((await hashUploadBody(c)) ?? '') : fingerprint
      if (saved && saved.fingerprint !== repeated) {
        return problem(c, 422, 'IDEMPOTENCY_KEY_REUSED')
      }
      if (!saved || saved.response_status === null) {
        return problem(c, 409, 'IDEMPOTENCY_IN_PROGRESS')
      }
      // Роль читается здесь, после ожидания первого запроса: за это время права могли забрать.
      if (saved.response_status < 400 && !(await keepsAccess(c, saved.author_access))) {
        return problem(c, 403, 'PERMISSION_DENIED')
      }
      const status = saved.response_status as ContentfulStatusCode
      const headers: Record<string, string> = { [IDEMPOTENT_REPLAYED_HEADER]: 'true' }
      if (saved.response_content_type) headers['Content-Type'] = saved.response_content_type
      return NULL_BODY_STATUSES.has(status)
        ? c.body(null, status as 204, headers)
        : c.body(saved.response_body ?? '', status, headers)
    }

    // Права на начало запроса. Роль остаётся в контексте, и requirePermission маршрута её не
    // перечитывает: маршрут с проверкой прав новых запросов к базе не получает.
    const access = await requestAccess(c)
    await next()
    // Ошибка обработчика: projectContext откатит транзакцию вместе со строкой.
    if (c.error) return
    const res = c.res
    const uploaded = uploadHash(c)
    if (res.status < 200 || res.status >= 500 || (upload && uploaded === undefined)) {
      await db.deleteFrom('idempotency_record').where('id', '=', claimed).execute()
      return
    }
    const body = await res.clone().text()
    const omitted = notReplayed.get(c)
    await db
      .updateTable('idempotency_record')
      .set({
        response_status: res.status,
        response_content_type: res.headers.get('content-type'),
        response_body: omitted ? withoutFields(body, omitted) : body,
        author_access: access && res.status < 400 ? describeAccess(access) : null,
        ...(uploaded === undefined ? {} : { fingerprint: fingerprintOf(uploaded) }),
      })
      .where('id', '=', claimed)
      .execute()
  })
}
