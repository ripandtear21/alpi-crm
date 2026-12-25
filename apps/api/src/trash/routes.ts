import type { Database } from '@alpi/db'
import {
  can,
  notePreview,
  noteToPlainText,
  type Page,
  type Resource,
  textStart,
} from '@alpi/shared'
import { Hono } from 'hono'
import { type Kysely, sql } from 'kysely'
import { registrationColumns } from '../contacts/hidden.ts'
import { type Ctx, fail, type Outcome, ok, readLimit, refuse } from '../contacts/http.ts'
import { contactScopePredicate } from '../contacts/scope.ts'
import { dealColumns, dealInScope } from '../deals/scope.ts'
import type { FileRecordRef } from '../files/record.ts'
import {
  afterPosition,
  decodePageCursor,
  encodePageCursor,
  type PagePosition,
  timeKey,
} from '../filters/page.ts'
import { type PermissionsEnv, requirePermission } from '../middleware/permissions.ts'
import { noteStartOf } from '../notes/start.ts'
import { requestViewer } from '../roles/scope.ts'
import { taskReadPredicate } from '../tasks/scope.ts'
import { type AttachedType, attachedTask } from './attached.ts'
import { deleterKeyName } from './mark.ts'
import { TRASH_RETENTION_DAYS } from './purge.ts'

// Корзина (тикет crm-deals/12; spec.md MVP, раздел 5.5): `GET /v1/trash?type=deal|contact|
// organization` — удалённые записи, недавно удалённые сверху, с курсором; у каждой — дата
// окончательного удаления (через 30 дней после удаления, задача trash-purge). Право —
// «корзина: смотреть» и «смотреть» саму часть системы; охват — как у записи: сделки и контакты
// вне охвата чтения не показываются. Восстановить — POST /v1/<раздел>/:id/restore (право
// «корзина: изменять»), удалить окончательно — DELETE /v1/<раздел>/:id/permanent («корзина:
// удалять»): маршруты разделов.
//
// Заметки и файлы (`type=note|file`, тикет crm-history/02; в корзину их кладут откат и ключ API, а
// заметку и файл задачи — и человек, тикеты crm-deals/30 и crm-pipedrive-sync/46) видны тому, кто видит их запись: право «смотреть» её часть системы, запись в охвате чтения и не в
// корзине (вложения записи из корзины уходят и возвращаются вместе с ней). У каждого — ссылка на
// запись (`record`). Восстановить и удалить — маршруты записи: `/v1/<раздел>/:id/notes/:noteId/
// restore` и `…/permanent`, то же у files.
//
// Задачи (`type=task`, тикет crm-tasks/04) — по охвату чтения задач роли, название — тема; кто
// удалил — пользователь или ключ API. Восстановить и удалить — `/v1/tasks/:id/restore` и
// `…/permanent`.

export const TRASH_TYPES = ['deal', 'contact', 'organization', 'task', 'note', 'file'] as const
export type TrashType = (typeof TRASH_TYPES)[number]

type RecordTrashType = Exclude<TrashType, AttachedType>

const RESOURCE: Record<RecordTrashType, Resource> = {
  deal: 'deals',
  contact: 'contacts',
  organization: 'organizations',
  task: 'tasks',
}

/** Запись в корзине. */
export interface TrashItem {
  type: TrashType
  id: string
  /** Название сделки, имя контакта, название организации. */
  title: string
  deletedAt: string
  /**
   * Кто удалил: имя пользователя или название ключа API; null — неизвестно (удалена
   * синхронизацией с Pipedrive и т. п.).
   */
  deletedByName: string | null
  /** Когда запись удалится окончательно. */
  purgeAt: string
  /**
   * Заметка и файл (тикет crm-history/02): запись, к которой они относятся, — ссылка на экране
   * корзины и путь восстановления (`/v1/<раздел>/:id/notes/:noteId/restore`). У записей — null.
   */
  record: FileRecordRef | null
  /**
   * Контакт (тикет crm-deals/20): сколько его заявок сотрётся вместе с ним при окончательном
   * удалении — из тех, что пользователь видит. У остальных — null.
   */
  registrations: number | null
  /** Контакт: сотрутся и заявки, закрытые от пользователя (тикет crm-deals/30). У остальных — null. */
  registrationsHidden: boolean | null
}

/** Страница выдачи `/api/v1` (packages/shared, Page). */
export type TrashPage = Page<TrashItem>

type Result<T> = Outcome<T, 'INVALID_TRASH_QUERY' | 'PERMISSION_DENIED'>

const SORT = 'deletedAt:desc'
const DAY_MS = 24 * 60 * 60 * 1000

interface Row {
  id: string
  title: string
  deleted_at: string
  deleted_by: string | null
  /** Название ключа API, положившего запись в корзину; null — не ключ. */
  deleted_by_key_name: string | null
  /** Ссылки заметки и файла на запись; у записей их нет. */
  deal_id?: string | null
  contact_id?: string | null
  organization_id?: string | null
  /** Только у файла. */
  task_id?: string | null
  /** Заявки контакта; у остальных нет. */
  registrations?: number
  registrationsHidden?: boolean
}

/** Начало текста заметки — её название в корзине. */
const NOTE_TITLE_LENGTH = 120

/**
 * Название заметки в корзине: её текст без разметки (note.text — HTML, тикет
 * crm-pipedrive-look/45), пробелы и переносы — один пробел, первые NOTE_TITLE_LENGTH символов
 * (кодовых точек, как `left` в PostgreSQL: эмодзи не режется пополам). На вход — начало
 * заметки (noteStartOf): разбирать ради названия 100 000 символов незачем.
 */
function noteTrashTitle(html: string): string {
  const text = noteToPlainText(notePreview(html).text).replace(/\s+/g, ' ')
  return textStart(text, NOTE_TITLE_LENGTH).text
}

/** Заметки или файлы в корзине, чья запись видна автору запроса. */
async function attachedRows(
  c: Ctx,
  type: AttachedType,
  cursor: PagePosition | undefined,
  limit: number,
): Promise<Row[]> {
  const db = c.get('db') as Kysely<Database>
  const { permissions } = c.get('access')
  const viewer = await requestViewer(db, c.get('actor'), permissions.pipelines)
  const key = timeKey('a.deleted_at')
  // Столбцы ссылок, корзины и id у note и file одинаковые: запрос пишется один раз, а
  // различается только название (начало текста заметки или имя файла). Текст заметки — HTML:
  // название из него делает noteTrashTitle после запроса.
  const table = `${type} as a` as 'note as a'
  let query = db
    .selectFrom(table)
    .select(['a.id', 'a.deleted_by', 'a.deal_id', 'a.contact_id', 'a.organization_id'])
    .select(attachedTask(type))
    .select((type === 'note' ? noteStartOf('a.text') : sql<string>`a.name`).as('title'))
    .select(key.text.as('deleted_at'))
    .select(deleterKeyName('a.deleted_by_api_key_id').as('deleted_by_key_name'))
    .where('a.deleted_at', 'is not', null)
    .where((eb) =>
      eb.or([
        can(permissions, 'deals', 'view')
          ? eb.exists(
              eb
                .selectFrom('deal')
                .select('deal.id')
                .whereRef('deal.id', '=', 'a.deal_id')
                .where('deal.deleted_at', 'is', null)
                .where('deal.merged_into_id', 'is', null)
                .where(dealInScope(dealColumns(), permissions.scopes.deals.read, viewer)),
            )
          : sql<boolean>`false`,
        can(permissions, 'contacts', 'view')
          ? eb.exists(
              eb
                .selectFrom('contact')
                .select('contact.id')
                .whereRef('contact.id', '=', 'a.contact_id')
                .where('contact.deleted_at', 'is', null)
                .where((inner) =>
                  contactScopePredicate(inner, permissions.scopes.contacts.read, viewer),
                ),
            )
          : sql<boolean>`false`,
        can(permissions, 'organizations', 'view')
          ? eb.exists(
              eb
                .selectFrom('organization')
                .select('organization.id')
                .whereRef('organization.id', '=', 'a.organization_id')
                .where('organization.deleted_at', 'is', null),
            )
          : sql<boolean>`false`,
        type === 'file'
          ? eb.exists(
              eb
                .selectFrom('task')
                .select('task.id')
                .where(sql<boolean>`task.id = a.task_id`)
                .where('task.deleted_at', 'is', null)
                .where(taskReadPredicate({ permissions, viewer })),
            )
          : sql<boolean>`false`,
      ]),
    )
    .orderBy('a.deleted_at', 'desc')
    .orderBy('a.id', 'desc')
    .limit(limit + 1)
  if (cursor) query = query.where(afterPosition(key, 'desc', 'a.id', cursor))
  const rows = (await query.execute()) as Row[]
  return type === 'note' ? rows.map((row) => ({ ...row, title: noteTrashTitle(row.title) })) : rows
}

/** Запись, к которой относится заметка или файл. */
function recordOf(row: Row): FileRecordRef | null {
  if (row.deal_id) return { type: 'deal', id: row.deal_id }
  if (row.contact_id) return { type: 'contact', id: row.contact_id }
  if (row.organization_id) return { type: 'organization', id: row.organization_id }
  if (row.task_id) return { type: 'task', id: row.task_id }
  return null
}

async function trashRows(
  c: Ctx,
  type: TrashType,
  cursor: PagePosition | undefined,
  limit: number,
): Promise<Row[]> {
  const db = c.get('db') as Kysely<Database>
  const { permissions } = c.get('access')
  switch (type) {
    case 'deal': {
      const key = timeKey('deal.deleted_at')
      const viewer = await requestViewer(db, c.get('actor'), permissions.pipelines)
      let query = db
        .selectFrom('deal')
        .select(['deal.id', 'deal.title', 'deal.deleted_by'])
        .select(key.text.as('deleted_at'))
        .select(deleterKeyName('deal.deleted_by_api_key_id').as('deleted_by_key_name'))
        .where('deal.deleted_at', 'is not', null)
        // Слитая сделка скрыта и в корзине (тикет crm-intake/02).
        .where('deal.merged_into_id', 'is', null)
        .where(dealInScope(dealColumns(), permissions.scopes.deals.read, viewer))
        .orderBy('deal.deleted_at', 'desc')
        .orderBy('deal.id', 'desc')
        .limit(limit + 1)
      if (cursor) query = query.where(afterPosition(key, 'desc', 'deal.id', cursor))
      return (await query.execute()) as Row[]
    }
    case 'contact': {
      const key = timeKey('contact.deleted_at')
      const viewer = await requestViewer(db, c.get('actor'), permissions.pipelines)
      const counts = registrationColumns({ permissions, viewer }, sql.ref('contact.id'))
      let query = db
        .selectFrom('contact')
        .select(['contact.id', 'contact.deleted_by'])
        .select(sql<string>`concat_ws(' ', contact.first_name, contact.last_name)`.as('title'))
        .select(key.text.as('deleted_at'))
        .select(deleterKeyName('contact.deleted_by_api_key_id').as('deleted_by_key_name'))
        .select([
          counts.registrations.as('registrations'),
          counts.registrationsHidden.as('registrationsHidden'),
        ])
        .where('contact.deleted_at', 'is not', null)
        .where((eb) => contactScopePredicate(eb, permissions.scopes.contacts.read, viewer))
        .orderBy('contact.deleted_at', 'desc')
        .orderBy('contact.id', 'desc')
        .limit(limit + 1)
      if (cursor) query = query.where(afterPosition(key, 'desc', 'contact.id', cursor))
      return (await query.execute()) as Row[]
    }
    case 'organization': {
      const key = timeKey('organization.deleted_at')
      let query = db
        .selectFrom('organization')
        .select(['organization.id', 'organization.name as title', 'organization.deleted_by'])
        .select(key.text.as('deleted_at'))
        .select(deleterKeyName('organization.deleted_by_api_key_id').as('deleted_by_key_name'))
        .where('organization.deleted_at', 'is not', null)
        .orderBy('organization.deleted_at', 'desc')
        .orderBy('organization.id', 'desc')
        .limit(limit + 1)
      if (cursor) query = query.where(afterPosition(key, 'desc', 'organization.id', cursor))
      return (await query.execute()) as Row[]
    }
    case 'task': {
      const key = timeKey('task.deleted_at')
      const viewer = await requestViewer(db, c.get('actor'), permissions.pipelines)
      let query = db
        .selectFrom('task')
        .select(['task.id', 'task.subject as title', 'task.deleted_by'])
        .select(key.text.as('deleted_at'))
        .select(deleterKeyName('task.deleted_by_api_key_id').as('deleted_by_key_name'))
        .where('task.deleted_at', 'is not', null)
        .where(taskReadPredicate({ permissions, viewer }))
        .orderBy('task.deleted_at', 'desc')
        .orderBy('task.id', 'desc')
        .limit(limit + 1)
      if (cursor) query = query.where(afterPosition(key, 'desc', 'task.id', cursor))
      return (await query.execute()) as Row[]
    }
    case 'note':
    case 'file':
      return attachedRows(c, type, cursor, limit)
  }
}

async function listTrash(c: Ctx): Promise<Result<TrashPage>> {
  const type = TRASH_TYPES.find((value) => value === c.req.query('type'))
  if (!type) return refuse(400, 'INVALID_TRASH_QUERY', { path: 'type' })
  if (
    type !== 'note' &&
    type !== 'file' &&
    !can(c.get('access').permissions, RESOURCE[type], 'view')
  ) {
    return refuse(403, 'PERMISSION_DENIED')
  }
  const limit = readLimit(c.req.query('limit'))
  if (limit === undefined) return refuse(400, 'INVALID_TRASH_QUERY', { path: 'limit' })
  const rawCursor = c.req.query('cursor')
  const cursor =
    rawCursor === undefined ? undefined : decodePageCursor(rawCursor, SORT, 'timestamptz')
  if (rawCursor !== undefined && !cursor) {
    return refuse(400, 'INVALID_TRASH_QUERY', { path: 'cursor' })
  }
  const rows = await trashRows(c, type, cursor, limit)
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  const deleters = [...new Set(page.flatMap((row) => (row.deleted_by ? [row.deleted_by] : [])))]
  const names = new Map(
    deleters.length === 0
      ? []
      : (
          await c
            .get('db')
            .selectFrom('user')
            .select(['id', 'name'])
            .where('id', 'in', deleters)
            .execute()
        ).map((user) => [user.id, user.name]),
  )
  return ok({
    data: page.map((row) => ({
      type,
      id: row.id,
      title: row.title,
      deletedAt: row.deleted_at,
      deletedByName:
        row.deleted_by_key_name ??
        (row.deleted_by === null ? null : (names.get(row.deleted_by) ?? null)),
      purgeAt: new Date(
        new Date(row.deleted_at).getTime() + TRASH_RETENTION_DAYS * DAY_MS,
      ).toISOString(),
      record: recordOf(row),
      registrations: row.registrations ?? null,
      registrationsHidden: row.registrationsHidden ?? null,
    })),
    next_cursor:
      rows.length > limit && last
        ? encodePageCursor(SORT, { v: last.deleted_at, id: last.id })
        : null,
  })
}

/** Маршруты корзины: `/v1/trash`. */
export function trashRoutes() {
  return new Hono<PermissionsEnv>().get('/', requirePermission('trash', 'view'), async (c) => {
    const outcome = await listTrash(c)
    return outcome.ok ? c.json<TrashPage>(outcome.value) : fail(c, outcome)
  })
}
