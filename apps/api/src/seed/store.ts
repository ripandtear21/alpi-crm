import { randomUUID } from 'node:crypto'
import { applyProjectPreset, createProject, type Database, PROJECT_PRESETS } from '@alpi/db'
import { type FieldType, type FieldValue, normalizeFieldValue } from '@alpi/shared'
import { type Kysely, type SqlBool, sql, type Transaction } from 'kysely'
import { phoneRow } from '../contacts/phones.ts'
import type { FileStorage } from '../storage/storage.ts'
import { STARTER_TASK_TYPES } from '../task-types/starter.ts'
import { contactExtra } from './extra-fields.ts'
import { resetFilters } from './filters-store.ts'
import { resetLabels, writeLabels } from './labels-store.ts'
import { type NotesCounts, resetNotes, writeNotes } from './notes-store.ts'
import type { PlannedFieldValue, ProjectPlan } from './plan.ts'

// Запись тестовых данных служебной ролью (владелец таблиц) — напрямую в таблицы, а не через
// API: 5 000 сделок запросами по одной шли бы минуты, а функции API принимают контекст запроса
// Hono. Правила, которые держит база (этап своей воронки, действующая
// причина проигрыша), проверяются при вставке; правила охвата — тест
// apps/api/src/cli/seed.test.ts читает созданное через API под менеджером.
//
// Каждая созданная запись помечена внешней ссылкой external_link с системой `seed` и ключом из
// плана: по ней повторный запуск находит созданное и досоздаёт только недостающее, а --reset
// удаляет только помеченное.
//
// Пользовательские поля заводит стартовая настройка (applyProjectPreset, тикет crm-fields/08);
// значения полей у части сделок ALPI пишутся в `custom` при вставке сделки и уходят вместе со
// сделкой, поля — вместе с проектом.
//
// Данные приёма (тикет crm-intake/10) пишет intake-store.ts; источники, строки журнала и
// слияния помечены так же. --reset удаляет и их: всё, что пришло через источник seed (журнал,
// регистрации, история с автором-источником), сам источник, слияния записей seed.
//
// Задачи (тикет crm-tasks/12) пишет tasks-store.ts, помечены так же. --reset удаляет только
// помеченные; сделка, контакт и организация seed, к которым руками поставили задачу, остаются,
// как с заметкой: иначе каскад унёс бы ручную задачу (сделка) или её привязку (контакт).
//
// Фильтры (тикет crm-filters/10) пишет filters-store.ts, помечены так же. --reset удаляет
// помеченные фильтры, «Обране» и закреплённые и снимает помеченные сроки неактивности этапов,
// если их не меняли; стартовые фильтры проекта (builtin_key) и созданное людьми остаются.
//
// Метки сделок (тикет crm-pipedrive-look/43) пишет labels-store.ts той же транзакцией, что
// сделки; метки помечены так же, метка на сделке — нет (у строки нет своего id), она уходит с
// меткой или со сделкой. --reset удаляет метки seed (подробности — labels-store.ts).
//
// Владельцы контактов и организаций (тикет crm-pipedrive-look/38, owners-plan.ts) пишутся при
// вставке записи. Заметки сделок и файл картинки (notes-store.ts) — той же транзакцией после
// сделок, помечены так же; содержимое картинки — в хранилище файлов `storage`. --reset удаляет
// заметки и файлы seed до сделок и содержимое файлов — после транзакции проекта.

export const SEED_SOURCE = 'seed'

/** Строк за один INSERT: у PostgreSQL не больше 65 535 параметров на запрос. */
const CHUNK = 1000

type Db = Kysely<Database>
export type Trx = Transaction<Database>

/** Таблицы помеченных записей: тип сущности в external_link — имя таблицы. */
type SeedTable =
  | 'project'
  | 'team'
  | 'project_member'
  | 'product'
  | 'organization'
  | 'contact'
  | 'deal'
  | 'deal_participant'
  | 'deal_product'
  | 'intake_source'
  | 'inbound_request'
  | 'merge_record'
  // Данные эпика crm-history (тикет crm-history/08): массовые операции, тестовый ключ API,
  // операции его запросов и откаты, ручные правки (строка истории).
  | 'bulk_job'
  | 'api_key'
  | 'history_operation'
  | 'change_log'
  // Задачи эпика crm-tasks (тикет crm-tasks/12).
  | 'task'
  // Фильтры эпика crm-filters (тикет crm-filters/10): сохранённые фильтры, «Обране»,
  // закреплённые и сроки неактивности этапов (пометка этапа — срок, который поставил seed).
  | 'saved_filter'
  | 'filter_favorite'
  | 'filter_pin'
  | 'stage'
  // Метки сделок (тикет crm-pipedrive-look/43): справочник проекта.
  | 'deal_label'
  // Заметки сделок и файл картинки заметки (тикет crm-pipedrive-look/38).
  | 'note'
  | 'file'

/** Помеченные записи, которые --reset удаляет сам (остальное уходит с проектом). */
const RESET_TABLES = [
  'deal',
  'deal_participant',
  'deal_product',
  'contact',
  'organization',
  'product',
] as const

/**
 * Ключ плана → id для записей типа `table` в проекте. Ссылки на записи, которых уже нет (их
 * удалили руками), стираются: такие записи будут созданы заново.
 */
export async function seededIds(
  db: Trx,
  projectId: string,
  table: SeedTable,
): Promise<Map<string, string>> {
  await sql`
    delete from external_link l
    where l.project_id = ${projectId} and l.source = ${SEED_SOURCE} and l.entity_type = ${table}
      and not exists (select 1 from ${sql.table(table)} t where t.id::text = l.entity_id)
  `.execute(db)
  const rows = await db
    .selectFrom('external_link')
    .select(['external_id', 'entity_id'])
    .where('project_id', '=', projectId)
    .where('source', '=', SEED_SOURCE)
    .where('entity_type', '=', table)
    .execute()
  return new Map(rows.map((r) => [r.external_id, r.entity_id]))
}

export async function link(
  db: Trx,
  projectId: string,
  table: SeedTable,
  rows: { id: string; key: string }[],
) {
  if (rows.length === 0) return
  await db
    .insertInto('external_link')
    .values(
      rows.map((r) => ({
        project_id: projectId,
        entity_type: table,
        entity_id: r.id,
        source: SEED_SOURCE,
        external_id: r.key,
      })),
    )
    .execute()
}

/**
 * Досоздаёт записи `items`, которых ещё нет (по ключу). `insert` вставляет порцию с готовыми id
 * и возвращает id реально вставленных (сделка, нарушающая правило базы, пропускается).
 */
export async function ensure<T extends { key: string }>(
  db: Trx,
  projectId: string,
  table: SeedTable,
  items: readonly T[],
  insert: (rows: { id: string; item: T }[]) => Promise<string[]>,
): Promise<{ ids: Map<string, string>; created: number }> {
  const ids = await seededIds(db, projectId, table)
  const missing = items
    .filter((item) => !ids.has(item.key))
    .map((item) => ({ id: randomUUID(), item }))
  let created = 0
  for (let i = 0; i < missing.length; i += CHUNK) {
    const chunk = missing.slice(i, i + CHUNK)
    const inserted = new Set(await insert(chunk))
    const done = chunk.filter((r) => inserted.has(r.id))
    await link(
      db,
      projectId,
      table,
      done.map((r) => ({ id: r.id, key: r.item.key })),
    )
    for (const r of done) ids.set(r.item.key, r.id)
    created += done.length
  }
  return { ids, created }
}

/** Проект с кодом `code`, созданный seed; null — такого проекта нет. Чужой проект — ошибка. */
export async function findSeedProject(db: Db, code: string): Promise<string | null> {
  const row = await db
    .selectFrom('project as p')
    .leftJoin('external_link as l', (join) =>
      join
        .onRef('l.project_id', '=', 'p.id')
        .on('l.source', '=', SEED_SOURCE)
        .on('l.entity_type', '=', 'project'),
    )
    .select(['p.id', 'l.id as link_id'])
    .where('p.code', '=', code)
    .executeTakeFirst()
  if (!row) return null
  if (!row.link_id) {
    throw new Error(
      `проект с кодом «${code}» уже есть и создан не командой seed — seed его не трогает`,
    )
  }
  return row.id
}

export interface ProjectCounts {
  products: number
  organizations: number
  contacts: number
  deals: number
  /** Заметки сделок (notes-store.ts). */
  notes: NotesCounts
}

/**
 * Создаёт проект плана со стартовой настройкой, участниками, командами, товарами, организациями,
 * контактами, сделками и заметками — одной транзакцией. Уже созданное не дублируется.
 * `storage` — хранилище файлов для картинки заметки; null — заметка с картинкой не создаётся.
 */
export async function writeProject(
  serviceDb: Db,
  plan: ProjectPlan,
  userIds: Map<string, string>,
  adminKey: string,
  storage: FileStorage | null = null,
): Promise<ProjectCounts> {
  const userId = (key: string) => {
    const id = userIds.get(key)
    if (!id) throw new Error(`нет пользователя ${key}`)
    return id
  }
  const adminId = userId(adminKey)
  const counts = await serviceDb.transaction().execute(async (db) => {
    let projectId = await findSeedProject(db, plan.code)
    if (!projectId) {
      projectId = (await createProject(db, { code: plan.code, name: plan.name })).id
      await link(db, projectId, 'project', [{ id: projectId, key: plan.code }])
    }
    const pid = projectId
    await applyProjectPreset(db, pid, plan.preset)

    // Участники и команды. Тимлид команды — её участник (ключ базы проверяется в конце
    // транзакции), поэтому команда вставляется раньше участников.
    const roles = new Map(
      (
        await db
          .selectFrom('role')
          .select(['id', 'template_key'])
          .where('project_id', '=', pid)
          .where('template_key', 'is not', null)
          .execute()
      ).map((r) => [r.template_key, r.id]),
    )
    const roleId = (key: string) => {
      const id = roles.get(key)
      if (!id) throw new Error(`в проекте нет роли-шаблона ${key}`)
      return id
    }
    const teams = await ensure(db, pid, 'team', plan.teams, async (rows) => {
      const inserted = await db
        .insertInto('team')
        .values(
          rows.map(({ id, item }) => ({
            id,
            project_id: pid,
            name: item.name,
            lead_user_id: userId(item.leadKey),
            created_by: adminId,
          })),
        )
        .onConflict((oc) => oc.doNothing())
        .returning('id')
        .execute()
      if (inserted.length < rows.length) {
        throw new Error('команда с таким названием уже есть и создана не командой seed')
      }
      return inserted.map((r) => r.id)
    })
    const teamsOf = new Map<string, string[]>()
    for (const team of plan.teams) {
      const teamId = teams.ids.get(team.key)
      if (!teamId) continue
      for (const key of team.memberKeys) {
        const id = userId(key)
        teamsOf.set(id, [...(teamsOf.get(id) ?? []), teamId])
      }
    }
    const members = [
      { key: adminKey, userKey: adminKey, role: 'admin' },
      ...plan.members.map((m) => ({ key: m.userKey, ...m })),
    ]
    await ensure(db, pid, 'project_member', members, async (rows) => {
      const inserted = await db
        .insertInto('project_member')
        .values(
          rows.map(({ id, item }) => ({
            id,
            project_id: pid,
            user_id: userId(item.userKey),
            role_id: roleId(item.role),
            created_by: adminId,
          })),
        )
        // Участник, добавленный руками раньше, остаётся как есть и ссылкой seed не помечается.
        .onConflict((oc) => oc.doNothing())
        .returning(['id', 'user_id'])
        .execute()
      // Состав команд — вместе с участием: повторный seed не возвращает того, кого убрали руками.
      const joined = inserted.flatMap((r) =>
        (teamsOf.get(r.user_id) ?? []).map((teamId) => ({
          project_id: pid,
          team_id: teamId,
          user_id: r.user_id,
          created_by: adminId,
        })),
      )
      if (joined.length > 0) await db.insertInto('team_member').values(joined).execute()
      return inserted.map((r) => r.id)
    })

    const products = await ensure(db, pid, 'product', plan.products, async (rows) => {
      await db
        .insertInto('product')
        .values(
          rows.map(({ id, item }) => ({
            id,
            project_id: pid,
            name: item.name,
            created_by: adminId,
          })),
        )
        .execute()
      await db
        .insertInto('product_price')
        .values(
          rows.flatMap(({ id, item }) =>
            Object.entries(item.prices).map(([currency, price]) => ({
              project_id: pid,
              product_id: id,
              currency,
              price,
            })),
          ),
        )
        .execute()
      return rows.map((r) => r.id)
    })

    const organizations = await ensure(
      db,
      pid,
      'organization',
      plan.organizations,
      async (rows) => {
        await db
          .insertInto('organization')
          .values(
            rows.map(({ id, item }) => ({
              id,
              project_id: pid,
              name: item.name,
              address: item.address,
              website: item.website,
              owner_id: item.ownerKey ? userId(item.ownerKey) : null,
              created_by: adminId,
            })),
          )
          .execute()
        return rows.map((r) => r.id)
      },
    )
    const orgId = (key: string | null) => {
      if (key === null) return null
      const id = organizations.ids.get(key)
      if (!id) throw new Error(`нет организации ${key}`)
      return id
    }

    // Контакты: создатель — администратор (как при импорте), «свои» у менеджера — через сделки.
    const createdContacts = new Set<string>()
    const contacts = await ensure(db, pid, 'contact', plan.contacts, async (rows) => {
      for (const { item } of rows) createdContacts.add(item.key)
      await db
        .insertInto('contact')
        .values(
          rows.map(({ id, item }) => ({
            id,
            project_id: pid,
            first_name: item.firstName,
            last_name: item.lastName,
            ...contactExtra(item.key),
            language: item.language,
            organization_id: orgId(item.organizationKey),
            owner_id: item.ownerKey ? userId(item.ownerKey) : null,
            created_by: adminId,
          })),
        )
        .execute()
      await db
        .insertInto('contact_phone')
        .values(
          rows.map(({ id, item }) => ({
            project_id: pid,
            contact_id: id,
            ...phoneRow(item.phone),
            is_primary: true,
          })),
        )
        .execute()
      const emails = rows.flatMap(({ id, item }) =>
        item.email === null
          ? []
          : [{ project_id: pid, contact_id: id, email: item.email, is_primary: true }],
      )
      if (emails.length > 0) await db.insertInto('contact_email').values(emails).execute()
      return rows.map((r) => r.id)
    })
    const contactId = (key: string) => {
      const id = contacts.ids.get(key)
      if (!id) throw new Error(`нет контакта ${key}`)
      return id
    }
    // Отметка «возможный дубль» (тикет crm-intake/10) — только у созданных сейчас: снятую руками
    // отметку повторный запуск не возвращает.
    for (const item of plan.contacts) {
      if (item.duplicateOfKey === undefined || !createdContacts.has(item.key)) continue
      await db
        .updateTable('contact')
        .set({ possible_duplicate: true, possible_duplicate_of: contactId(item.duplicateOfKey) })
        .where('id', '=', contactId(item.key))
        .execute()
    }

    const pipelines = await db
      .selectFrom('pipeline')
      .select(['id', 'code'])
      .where('project_id', '=', pid)
      .execute()
    const stages = await db
      .selectFrom('stage')
      .select(['id', 'pipeline_id'])
      .where('project_id', '=', pid)
      .where('deleted_at', 'is', null)
      .orderBy('position')
      .execute()
    const stageIds = new Map(
      pipelines.map((p) => [p.code, stages.filter((s) => s.pipeline_id === p.id).map((s) => s.id)]),
    )
    const pipelineIds = new Map(pipelines.map((p) => [p.code, p.id]))
    const reasons = await db
      .selectFrom('lost_reason as r')
      .innerJoin('lost_reason_group as g', 'g.id', 'r.group_id')
      .select('r.id')
      .where('r.project_id', '=', pid)
      .where('r.archived_at', 'is', null)
      .where('g.archived_at', 'is', null)
      .orderBy('g.position')
      .orderBy('r.position')
      .execute()

    const customOf = await customResolver(db, pid, userId)

    /** Ключи сделок, созданных этим запуском: им метки плана ставятся (labels-store.ts). */
    const createdDeals = new Set<string>()
    const deals = await ensure(db, pid, 'deal', plan.deals, async (rows) => {
      const custom = new Map(rows.map(({ id, item }) => [id, customOf(item.custom)]))
      await db
        .insertInto('deal')
        .values(
          rows.map(({ id, item }) => {
            const stageId = stageIds.get(item.pipelineCode)?.[item.stageIndex]
            const pipelineId = pipelineIds.get(item.pipelineCode)
            if (!stageId || !pipelineId) {
              throw new Error(`нет этапа ${item.stageIndex} воронки ${item.pipelineCode}`)
            }
            const reasonId =
              item.lostReasonIndex === null ? null : reasons[item.lostReasonIndex]?.id
            if (reasonId === undefined) throw new Error(`нет причины ${item.lostReasonIndex}`)
            const ownerId = item.ownerKey === null ? null : userId(item.ownerKey)
            return {
              id,
              project_id: pid,
              title: item.title,
              pipeline_id: pipelineId,
              stage_id: stageId,
              status: item.status,
              lost_reason_id: reasonId,
              amount: item.amount,
              currency: item.currency,
              owner_id: ownerId,
              primary_contact_id: item.contactKey === null ? null : contactId(item.contactKey),
              organization_id: orgId(item.organizationKey),
              won_at: item.status === 'won' ? item.closedAt : null,
              lost_at: item.status === 'lost' ? item.closedAt : null,
              stage_changed_at: item.stageChangedAt,
              archived_at: item.archived ? item.stageChangedAt : null,
              created_at: item.createdAt,
              updated_at: item.stageChangedAt,
              created_by: ownerId ?? adminId,
              custom: JSON.stringify(custom.get(id)?.values ?? {}),
            }
          }),
        )
        .execute()
      for (const { item } of rows) createdDeals.add(item.key)
      // Первое значение поля ставит ему first_value_at, как запись значений через API
      // (apps/api/src/fields/values.ts, finishCustom): после него код поля не меняется.
      const filled = [...new Set(rows.flatMap((r) => custom.get(r.id)?.fieldIds ?? []))]
      if (filled.length > 0) {
        await db
          .updateTable('field_definition')
          .set({ first_value_at: sql`now()` })
          .where('id', 'in', filled)
          .where('first_value_at', 'is', null)
          .execute()
      }
      // Участники и строки товаров тоже помечены: --reset отличает их от добавленных руками.
      const participants = rows.flatMap(({ id, item }) =>
        item.participants.map((p, n) => ({
          key: `${item.key}/participant-${n + 1}`,
          values: {
            id: randomUUID(),
            project_id: pid,
            deal_id: id,
            contact_id: contactId(p.contactKey),
            role: p.role,
            created_by: adminId,
          },
        })),
      )
      if (participants.length > 0) {
        await db
          .insertInto('deal_participant')
          .values(participants.map((p) => p.values))
          .execute()
        await link(
          db,
          pid,
          'deal_participant',
          participants.map((p) => ({ id: p.values.id, key: p.key })),
        )
      }
      const lines = rows.flatMap(({ id, item }) =>
        item.lines.map((line, n) => {
          const productId = products.ids.get(line.productKey)
          if (!productId) throw new Error(`нет товара ${line.productKey}`)
          return {
            key: `${item.key}/line-${n + 1}`,
            values: {
              id: randomUUID(),
              project_id: pid,
              deal_id: id,
              product_id: productId,
              quantity: line.quantity,
              unit_price: line.unitPrice,
              discount: line.discount ?? 0,
              discount_type: line.discountType ?? 'percentage',
              tax: line.tax ?? 0,
              tax_method: line.taxMethod ?? 'none',
              comment: line.comment ?? null,
              created_by: adminId,
            },
          }
        }),
      )
      if (lines.length > 0) {
        await db
          .insertInto('deal_product')
          .values(lines.map((l) => l.values))
          .execute()
        await link(
          db,
          pid,
          'deal_product',
          lines.map((l) => ({ id: l.values.id, key: l.key })),
        )
      }
      return rows.map((r) => r.id)
    })

    // Метки сделок (тикет crm-pipedrive-look/43) — после сделок: ставятся сделкам плана.
    await writeLabels(db, pid, plan.labels, adminId, deals.ids, createdDeals)
    // Заметки сделок (тикет crm-pipedrive-look/38) — после сделок.
    const notes = await writeNotes(db, pid, plan.notes, userIds, deals.ids, storage)

    return {
      products: products.created,
      organizations: organizations.created,
      contacts: contacts.created,
      deals: deals.created,
      notes,
    }
  })
  await analyzeWritten(serviceDb)
  return counts
}

/** Таблицы, которые writeProject заполняет пачкой (их читает и пересчёт пар дублей). */
const ANALYZED_TABLES = [
  'team',
  'project_member',
  'team_member',
  'product',
  'product_price',
  'organization',
  'contact',
  'contact_phone',
  'contact_email',
  'deal',
  'deal_participant',
  'deal_product',
  'external_link',
] as const

/**
 * Статистика планировщика по строкам, которые seed только что записал (тикет crm-filters/27).
 * Снятая раньше статистика может говорить «таблица пуста» (reltuples = 0 при ненулевом
 * relpages): тогда полный пересчёт пар дублей в writeIntake идёт вложенными циклами минуты
 * вместо долей секунды (в CI — таймаут 360 с). ANALYZE после массовой загрузки советует PostgreSQL.
 */
async function analyzeWritten(serviceDb: Db): Promise<void> {
  await sql`analyze ${sql.join(ANALYZED_TABLES.map((table) => sql.table(table)))}`.execute(
    serviceDb,
  )
}

/**
 * Переводит значения полей сделки из плана в `custom`: вариант — в id по названию, пользователь —
 * в id; каждое значение проверяет packages/shared/src/fields/values.ts, как при записи через API.
 * Поле, которого в проекте нет (администратор удалил, переименовал код, отправил в архив), и
 * вариант, которого нет среди действующих, пропускаются: seed не спорит с правками руками.
 */
async function customResolver(db: Trx, pid: string, userId: (key: string) => string) {
  const fields = await db
    .selectFrom('field_definition')
    .select(['id', 'code', 'type'])
    .where('project_id', '=', pid)
    .where('entity', '=', 'deal')
    .where('archived_at', 'is', null)
    .where('purge_requested_at', 'is', null)
    .where('converting_to', 'is', null)
    .execute()
  const options = await db
    .selectFrom('field_option')
    .select(['id', 'field_id', 'name_uk', 'archived_at'])
    .where('project_id', '=', pid)
    .orderBy('position')
    .execute()
  const members = await db
    .selectFrom('project_member')
    .select(['user_id', 'disabled_at'])
    .where('project_id', '=', pid)
    .execute()
  const users = new Map(members.map((m) => [m.user_id, { disabled: m.disabled_at !== null }]))
  const byCode = new Map(fields.map((f) => [f.code, f]))

  return (planned: Record<string, PlannedFieldValue>) => {
    const values: Record<string, FieldValue> = {}
    const fieldIds: string[] = []
    for (const [code, value] of Object.entries(planned)) {
      const field = byCode.get(code)
      if (!field) continue
      const fieldOptions = options.filter((o) => o.field_id === field.id)
      let raw: unknown
      if (value.kind === 'option') {
        raw = fieldOptions.find((o) => o.name_uk === value.name && o.archived_at === null)?.id
        if (raw === undefined) continue
      } else if (value.kind === 'user') {
        raw = userId(value.userKey)
      } else {
        raw = value.value
      }
      const result = normalizeFieldValue(
        {
          type: field.type as FieldType,
          options: fieldOptions.map((o) => ({
            id: o.id,
            archivedAt: o.archived_at === null ? null : 'archived',
          })),
        },
        raw,
        { users },
      )
      if (!result.ok) {
        throw new Error(`значение поля ${code} не проходит проверку типа: ${result.problem}`)
      }
      if (result.value === null) continue
      values[code] = result.value
      fieldIds.push(field.id)
    }
    return { values, fieldIds }
  }
}

export interface ResetOutcome {
  /** Проекты, удалённые целиком: в них не осталось записей, созданных не командой. */
  deletedProjects: string[]
  /** Проекты, где удалены только записи seed: в них есть записи, созданные руками. */
  keptProjects: string[]
  deleted: Record<'products' | 'organizations' | 'contacts' | 'deals' | 'tasks' | 'filters', number>
  /** Записи seed, оставленные потому, что на них ссылаются записи, созданные руками. */
  kept: Record<'deal' | 'contact' | 'organization' | 'product', number>
}

/**
 * Удаляет помеченные записи seed. Запись seed, на которую ссылается запись, созданная руками
 * (сделка, контакт, строка товара, участник сделки, заметка, файл), остаётся: каскад не уносит
 * ручное. Проект seed удаляется целиком, только если в нём не осталось ничего созданного не
 * командой — иначе остаются проект, его настройка, участники и команды. Содержимое файлов seed
 * удаляется из `storage` после транзакции проекта; null — содержимое остаётся в хранилище.
 */
export async function resetProjects(
  serviceDb: Db,
  storage: FileStorage | null = null,
): Promise<ResetOutcome> {
  const projects = await serviceDb
    .selectFrom('external_link as l')
    .innerJoin('project as p', 'p.id', 'l.project_id')
    .select(['p.id', 'p.name', 'p.code'])
    .distinct()
    .where('l.source', '=', SEED_SOURCE)
    .execute()
  const outcome: ResetOutcome = {
    deletedProjects: [],
    keptProjects: [],
    deleted: { products: 0, organizations: 0, contacts: 0, deals: 0, tasks: 0, filters: 0 },
    kept: { deal: 0, contact: 0, organization: 0, product: 0 },
  }
  for (const project of projects) {
    const storageKeys = await serviceDb.transaction().execute(async (db) => {
      const pid = project.id
      /** Строка `column` таблицы `table` помечена ссылкой seed. */
      const marked = (
        table: SeedTable,
        column: string,
      ) => sql<SqlBool>`${sql.raw(column)}::text in (
        select l.entity_id from external_link l
        where l.project_id = ${pid} and l.source = ${SEED_SOURCE} and l.entity_type = ${table}
      )`
      /** Строк, на которые ссылаются записи, созданные не командой: заметки, файлы, чужие строки. */
      const notes = (column: string, alias: string) => sql`
        not exists (select 1 from note n where n.${sql.raw(column)} = ${sql.raw(alias)}.id)
        and not exists (select 1 from file f where f.${sql.raw(column)} = ${sql.raw(alias)}.id)`
      const ids = (rows: { id: string }[]) => rows.map((r) => r.id)

      // Всё, что пришло через источник seed (тикет crm-intake/10): журнал, события приёма,
      // регистрации и история с автором-источником. Регистрация человека, внесённая руками через
      // ключ источника seed, уходит вместе с источником; её контакт и сделка остаются.
      const seedSources = sql`(
        select l.entity_id::uuid from external_link l
        where l.project_id = ${pid} and l.source = ${SEED_SOURCE} and l.entity_type = 'intake_source'
      )`
      for (const table of [
        'inbound_request',
        'intake_event',
        'webinar_view',
        'registration',
      ] as const) {
        await sql`
          delete from ${sql.table(table)}
          where project_id = ${pid} and intake_source_id in ${seedSources}
        `.execute(db)
      }
      await sql`
        delete from change_log
        where project_id = ${pid} and actor_intake_source_id in ${seedSources}
      `.execute(db)

      // Задачи seed (тикет crm-tasks/12) — до сделок, контактов и организаций: оставшиеся после
      // этого задачи созданы руками или с файлом, добавленным руками, и держат свои сделки, контакты
      // и организации. Люди задачи уходят каскадом, история задачи — триггером task_history_purge
      // (0036_tasks).
      const tasks = await sql<{ id: string }>`
        delete from task t where t.project_id = ${pid} and ${marked('task', 't.id')}
          and not exists (select 1 from file f where f.task_id = t.id)
        returning t.id
      `.execute(db)

      // Фильтры seed (тикет crm-filters/10) — до ключей API: фильтр ключа держал бы ключ.
      const filters = await resetFilters(db, pid)

      // Операции seed (тикет crm-history/08) — до сделок: заметки тестового ключа держали бы
      // сделки seed, строки истории и операции — ключ.
      const keys = await deleteSeedHistory(db, pid)

      // Заметки и файлы seed (тикет crm-pipedrive-look/38) — до сделок: заметка и файл держат
      // сделку (notes ниже).
      const storageKeys = await resetNotes(db, pid)

      // Сделка seed остаётся, если к ней руками добавили заметку, файл, строку товара или
      // участника: иначе они ушли бы каскадом вместе со сделкой. Сделка, в которую слита другая
      // (тикет crm-intake/02), тоже остаётся: скрытая ссылается на неё без каскада
      // (deal_merged_into_fkey), удаление сорвало бы сброс проекта.
      const deleteDeals = () =>
        sql<{ id: string }>`
        delete from deal d
        where d.project_id = ${pid} and ${marked('deal', 'd.id')} and ${notes('deal_id', 'd')}
          and not exists (select 1 from task t where t.deal_id = d.id)
          and not exists (
            select 1 from deal h where h.project_id = d.project_id and h.merged_into_id = d.id
          )
          and not exists (
            select 1 from deal_product x where x.deal_id = d.id and not ${marked('deal_product', 'x.id')}
          )
          and not exists (
            select 1 from deal_participant x
            where x.deal_id = d.id and not ${marked('deal_participant', 'x.id')}
          )
        returning d.id
      `.execute(db)
      // Контакт, в который слит другой (тикет crm-intake/01), остаётся, как сделка выше:
      // скрытый ссылается на него без каскада (contact_merged_into_fkey).
      const deleteContacts = () =>
        sql<{ id: string }>`
        delete from contact c
        where c.project_id = ${pid} and ${marked('contact', 'c.id')} and ${notes('contact_id', 'c')}
          and not exists (
            select 1 from contact h where h.project_id = c.project_id and h.merged_into_id = c.id
          )
          and not exists (select 1 from deal d where d.primary_contact_id = c.id)
          and not exists (select 1 from deal_participant p where p.contact_id = c.id)
          and not exists (select 1 from task_contact x where x.contact_id = c.id)
        returning c.id
      `.execute(db)
      // Слияния seed (тикет crm-intake/10): скрытая запись seed держит оставшуюся. Проход удаляет
      // свободные записи, следующий — те, что держали только удалённые; до прохода без удалений.
      const deals = { rows: [] as { id: string }[] }
      const contacts = { rows: [] as { id: string }[] }
      for (;;) {
        const dealPass = await deleteDeals()
        const contactPass = await deleteContacts()
        deals.rows.push(...dealPass.rows)
        contacts.rows.push(...contactPass.rows)
        if (dealPass.rows.length + contactPass.rows.length === 0) break
      }
      // Метки seed (тикет crm-pipedrive-look/43) — после сделок: метки удалённых сделок ушли с
      // ними, и оставшиеся строки меток видно.
      await resetLabels(db, pid)
      // Источники seed; слияния, пары дублей и отметки «не дубль», чьих записей больше нет.
      // Метка, которую заявка источника поставила на ручную сделку (тикет crm-intake/18), остаётся:
      // её автор — тот, кто завёл источник, как при откате миграции 0093.
      await sql`
        update deal_label_link l
        set created_by = s.created_by, created_by_intake_source_id = null
        from intake_source s
        where l.project_id = ${pid} and s.id = l.created_by_intake_source_id
          and s.id in ${seedSources}
      `.execute(db)
      await sql`
        delete from intake_source s where s.project_id = ${pid} and ${marked('intake_source', 's.id')}
      `.execute(db)
      const gone = (column: string) => sql`(
        not exists (select 1 from contact c where c.id = ${sql.raw(column)})
        and not exists (select 1 from deal d where d.id = ${sql.raw(column)})
      )`
      await sql`
        delete from merge_record m
        where m.project_id = ${pid} and (${gone('m.survivor_id')} or ${gone('m.merged_id')})
      `.execute(db)
      for (const table of ['duplicate_pair', 'not_duplicate'] as const) {
        await sql`
          delete from ${sql.table(table)} p
          where p.project_id = ${pid} and (${gone('p.a_id')} or ${gone('p.b_id')})
        `.execute(db)
      }
      const organizations = await sql<{ id: string }>`
        delete from organization o
        where o.project_id = ${pid} and ${marked('organization', 'o.id')}
          and ${notes('organization_id', 'o')}
          and not exists (select 1 from deal d where d.organization_id = o.id)
          and not exists (select 1 from contact c where c.organization_id = o.id)
          and not exists (select 1 from task t where t.organization_id = o.id)
        returning o.id
      `.execute(db)
      const products = await sql<{ id: string }>`
        delete from product p
        where p.project_id = ${pid} and ${marked('product', 'p.id')}
          and not exists (select 1 from deal_product x where x.product_id = p.id)
        returning p.id
      `.execute(db)
      // История изменений, если записи seed меняли через API, уходит вместе с записями.
      const goneIds = [...ids(deals.rows), ...ids(contacts.rows), ...ids(organizations.rows)]
      if (goneIds.length > 0) {
        await db
          .deleteFrom('change_log')
          .where('project_id', '=', pid)
          .where('entity_id', 'in', goneIds)
          .execute()
      }
      await deleteSeedApiKeys(db, pid, keys)
      // Ссылки на удалённые записи (и на строки и участников, ушедших каскадом со сделками).
      for (const table of [
        ...RESET_TABLES,
        'intake_source',
        'inbound_request',
        'merge_record',
        'bulk_job',
        'api_key',
        'history_operation',
        'change_log',
        'task',
        'saved_filter',
        'filter_favorite',
        'filter_pin',
        'deal_label',
        'note',
        'file',
      ] as const) {
        await sql`
          delete from external_link l
          where l.project_id = ${pid} and l.source = ${SEED_SOURCE} and l.entity_type = ${table}
            and not exists (select 1 from ${sql.table(table)} t where t.id::text = l.entity_id)
        `.execute(db)
      }
      outcome.deleted.deals += deals.rows.length
      outcome.deleted.contacts += contacts.rows.length
      outcome.deleted.organizations += organizations.rows.length
      outcome.deleted.products += products.rows.length
      outcome.deleted.tasks += tasks.rows.length
      outcome.deleted.filters += filters
      for (const table of ['deal', 'contact', 'organization', 'product'] as const) {
        const { rows } = await sql<{ n: number }>`
          select count(*)::int as n from external_link l
          where l.project_id = ${pid} and l.source = ${SEED_SOURCE} and l.entity_type = ${table}
        `.execute(db)
        outcome.kept[table] += rows[0]?.n ?? 0
      }

      if (await hasHandMadeData(db, pid)) {
        outcome.keptProjects.push(project.name)
      } else {
        await db.deleteFrom('project').where('id', '=', pid).execute()
        outcome.deletedProjects.push(project.name)
      }
      return storageKeys
    })
    // Содержимое файлов seed — после транзакции: откат транзакции его бы не вернул.
    for (const key of storageKeys) await storage?.delete(key)
  }
  return outcome
}

/**
 * Операции seed (тикет crm-history/08) и всё, что от них зависит: строки истории и отчёты
 * откатов, созданное и затронутое, задачи массовых операций, заметки тестового ключа, ручные
 * правки seed и записи журнала о задачах и откатах. Операции seed — помеченные (запросы
 * тестового ключа, откат seed) и операции помеченных задач; к ним — откаты, которые отменяют
 * только операции seed (их мог запустить и человек: без операций они не нужны). Откат, который
 * задел и чужие операции, остаётся — вместе с ключом, на который он ссылается.
 * Возвращает id ключей seed — их удаляет deleteSeedApiKeys после сделок и контактов.
 */
async function deleteSeedHistory(db: Trx, pid: string): Promise<string[]> {
  const marked = (table: SeedTable) => sql`(
    select l.entity_id::uuid from external_link l
    where l.project_id = ${pid} and l.source = ${SEED_SOURCE} and l.entity_type = ${table}
  )`
  const base = await sql<{ id: string }>`
    select o.id from history_operation o
    where o.project_id = ${pid}
      and (o.id in ${marked('history_operation')} or o.bulk_job_id in ${marked('bulk_job')})
  `.execute(db)
  const baseIds = base.rows.map((r) => r.id)
  const keys = (
    await sql<{ id: string }>`select id from api_key where id in ${marked('api_key')}`.execute(db)
  ).rows.map((r) => r.id)
  const none = '00000000-0000-0000-0000-000000000000'
  const inList = (ids: string[]) => sql`(${sql.join([...ids, none])})`
  const undos = await sql<{ id: string }>`
    select u.id from history_operation u
    where u.project_id = ${pid} and u.kind = 'undo' and not (u.id = any(${[...baseIds, none]}::uuid[]))
      and (u.undo_of_id in ${inList(baseIds)} or u.undo_api_key_id in ${inList(keys)})
      and not exists (
        select 1 from history_operation t
        where t.undone_by = u.id and not (t.id = any(${[...baseIds, none]}::uuid[]))
      )
  `.execute(db)
  const ops = [...baseIds, ...undos.rows.map((r) => r.id)]
  // Ручные правки seed: строки истории без операции, помеченные ссылкой.
  await sql`delete from change_log where project_id = ${pid} and id in ${marked('change_log')}`.execute(
    db,
  )
  if (ops.length === 0) return keys
  const opsList = inList(ops)
  const jobs = await sql<{ id: string }>`
    select bulk_job_id as id from history_operation where id in ${opsList} and bulk_job_id is not null
    union select id from bulk_job where id in ${marked('bulk_job')}
  `.execute(db)
  // Заметки, созданные операциями seed (запросами тестового ключа): к ним не привязано ничего.
  await sql`
    delete from note where project_id = ${pid} and id in (
      select entity_id from history_operation_created
      where operation_id in ${opsList} and entity_type = 'note'
    )
  `.execute(db)
  await sql`delete from history_undo_item where undo_id in ${opsList}`.execute(db)
  await sql`delete from history_operation_created where operation_id in ${opsList}`.execute(db)
  await sql`delete from history_operation_record where operation_id in ${opsList}`.execute(db)
  await sql`delete from change_log where operation_id in ${opsList}`.execute(db)
  await sql`update history_operation set undone_by = null where undone_by in ${opsList}`.execute(db)
  await sql`
    delete from audit_log
    where project_id = ${pid} and entity_type = 'history_operation' and entity_id in (
      select id::text from history_operation where id in ${opsList}
    )
  `.execute(db)
  // Сначала откаты (ссылаются на откатываемые), затем остальные.
  await sql`delete from history_operation where id in ${opsList} and kind = 'undo'`.execute(db)
  await sql`delete from history_operation where id in ${opsList}`.execute(db)
  const jobIds = jobs.rows.map((r) => r.id)
  if (jobIds.length > 0) {
    await sql`
      delete from audit_log
      where project_id = ${pid} and entity_type = 'bulk_job' and entity_id in (
        select id::text from bulk_job where id in ${inList(jobIds)}
      )
    `.execute(db)
    // Задача, на которую осталась ссылка (операция, которую seed не удалил), остаётся.
    await sql`
      delete from bulk_job b where b.id in ${inList(jobIds)}
        and not exists (select 1 from history_operation o where o.bulk_job_id = b.id)
    `.execute(db)
  }
  return keys
}

/**
 * Тестовые ключи seed, на которые больше ничего не ссылается (операции, заметки, контакты,
 * строки истории, фильтры), — вместе с их записями в журнале. Ключ, которым руками что-то сделали,
 * остаётся.
 */
async function deleteSeedApiKeys(db: Trx, pid: string, keys: string[]): Promise<void> {
  if (keys.length === 0) return
  const free = await sql<{ id: string }>`
    select k.id from api_key k
    where k.project_id = ${pid} and k.id = any(${keys}::uuid[])
      and not exists (
        select 1 from history_operation o where o.api_key_id = k.id or o.undo_api_key_id = k.id
      )
      and not exists (select 1 from note n where n.author_api_key_id = k.id)
      and not exists (
        select 1 from file f where f.author_api_key_id = k.id or f.deleted_by_api_key_id = k.id
      )
      and not exists (select 1 from contact c where c.created_by_api_key_id = k.id)
      and not exists (select 1 from change_log c where c.actor_api_key_id = k.id)
      and not exists (
        select 1 from task t where t.api_key_id = k.id or t.deleted_by_api_key_id = k.id
      )
      -- Фильтры ключа после resetFilters — созданные ключом руками или фильтр seed с ручным
      -- «Обране» или закреплённым: удаление ключа унесло бы их каскадом (тикет crm-filters/10).
      and not exists (select 1 from saved_filter f where f.api_key_id = k.id)
  `.execute(db)
  const ids = free.rows.map((r) => r.id)
  if (ids.length === 0) return
  await sql`
    delete from audit_log
    where project_id = ${pid}
      and (actor_api_key_id = any(${ids}::uuid[]) or (entity_type = 'api_key' and entity_id = any(${ids}::text[])))
  `.execute(db)
  await sql`delete from api_key where id = any(${ids}::uuid[])`.execute(db)
}

/**
 * Есть ли в проекте записи, созданные не командой seed: сделки, контакты, организации, товары,
 * заметки, файлы, массовые операции, источники регистраций, задачи (после удаления задач seed —
 * только ручные), фильтры кроме стартовых, «Обране» и закреплённые (после удаления их seed —
 * только ручные), метки сделок (после удаления меток seed — ручные и метки seed на ручных
 * сделках), типы задач не из стартового набора; участники проекта, команды, строки товаров и участники
 * сделок без пометки seed; свои роли, воронки и пользовательские поля
 * не из стартовой настройки. Сам проект seed помечен ссылкой только тогда, когда его создал seed.
 */
async function hasHandMadeData(db: Trx, pid: string): Promise<boolean> {
  const projectLink = await db
    .selectFrom('external_link')
    .select('id')
    .where('project_id', '=', pid)
    .where('source', '=', SEED_SOURCE)
    .where('entity_type', '=', 'project')
    .executeTakeFirst()
  if (!projectLink) return true
  const presetCodes = Object.values(PROJECT_PRESETS).flatMap((p) => p.pipelines.map((x) => x.code))
  const presetFieldCodes = Object.values(PROJECT_PRESETS).flatMap((p) =>
    p.fields.map((x) => x.code),
  )
  const starterTypeNames = STARTER_TASK_TYPES.map((t) => t.name)
  const unmarked = (table: 'project_member' | 'team' | 'deal_product' | 'deal_participant') => sql`
    exists (select 1 from ${sql.table(table)} t where t.project_id = ${pid} and not exists (
      select 1 from external_link l
      where l.project_id = ${pid} and l.source = ${SEED_SOURCE} and l.entity_type = ${table}
        and l.entity_id = t.id::text
    ))`
  const { found } = await sql<{ found: boolean }>`
    select (
      exists (select 1 from deal where project_id = ${pid})
      or exists (select 1 from contact where project_id = ${pid})
      or exists (select 1 from organization where project_id = ${pid})
      or exists (select 1 from product where project_id = ${pid})
      or exists (select 1 from note where project_id = ${pid})
      or exists (select 1 from file where project_id = ${pid})
      or exists (select 1 from bulk_job where project_id = ${pid})
      or exists (select 1 from intake_source where project_id = ${pid})
      or exists (select 1 from task where project_id = ${pid})
      or exists (select 1 from saved_filter where project_id = ${pid} and builtin_key is null)
      or exists (select 1 from filter_favorite where project_id = ${pid})
      or exists (select 1 from filter_pin where project_id = ${pid})
      or exists (select 1 from deal_label where project_id = ${pid})
      or exists (
        select 1 from task_type
        where project_id = ${pid} and not (name = any(${starterTypeNames}::text[]))
      )
      or exists (select 1 from role where project_id = ${pid} and template_key is null)
      or exists (
        select 1 from pipeline where project_id = ${pid} and not (code = any(${presetCodes}::text[]))
      )
      or exists (
        select 1 from field_definition
        where project_id = ${pid} and not (code = any(${presetFieldCodes}::text[]))
      )
      or ${unmarked('project_member')}
      or ${unmarked('team')}
      or ${unmarked('deal_product')}
      or ${unmarked('deal_participant')}
    ) as found
  `
    .execute(db)
    .then((r) => r.rows[0] ?? { found: true })
  return found
}
