import { randomUUID } from 'node:crypto'
import {
  createDb,
  createProject,
  type Database,
  ensureAppLoginRole,
  migrateToLatest,
  withProject,
} from '@alpi/db'
import { startTestDatabase, type TestDatabase } from '@alpi/db/testing'
import {
  type ConditionEntity,
  type FilterCondition,
  type FilterGroup,
  type FilterOperator,
  fullPermissions,
  type Scope,
} from '@alpi/shared'
import { expressionBuilder, type Kysely, type RawBuilder, type SqlBool, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contactScopePredicate } from '../contacts/scope.ts'
import { dealColumns, dealInScope } from '../deals/scope.ts'
import { apiKeyViewer, type Viewer } from '../roles/scope.ts'
import { taskReadPredicate } from '../tasks/scope.ts'
import { zonesOf } from '../time-zone/zones.ts'
import { compileDealFilter, compileFilter, type FilterViewer } from './compile.ts'

// Условия по связанной записи (тикет crm-build/24) переписаны ради плана запроса и обязаны
// давать ровно ту же выдачу, что прежние. Прежние условия записаны здесь дословно; на одних
// данных — корзина, слитые записи, чужие и ничьи сделки, другой проект — сравниваются списки id.

type Via = 'contact' | 'deal' | 'organization' | 'task'

const TABLE: Record<ConditionEntity, string> = {
  deals: 'deal',
  contacts: 'contact',
  organizations: 'organization',
  tasks: 'task',
}

/** Прежние строки связанной записи (до доработки crm-build/24): дальше — `and …`. */
const LEGACY_ROWS: Record<ConditionEntity, Partial<Record<Via, RawBuilder<unknown>>>> = {
  deals: {
    contact: sql`from contact
      where contact.project_id = deal.project_id and contact.id = deal.primary_contact_id
        and contact.deleted_at is null`,
    organization: sql`from organization
      where organization.project_id = deal.project_id and organization.id = deal.organization_id
        and organization.deleted_at is null`,
  },
  contacts: {
    organization: sql`from organization
      where organization.project_id = contact.project_id
        and organization.id = contact.organization_id and organization.deleted_at is null`,
    deal: sql`from deal
      where deal.project_id = contact.project_id and deal.primary_contact_id = contact.id
        and deal.deleted_at is null and deal.merged_into_id is null`,
    task: sql`from task_contact tc
      join task on task.project_id = tc.project_id and task.id = tc.task_id
      where tc.project_id = contact.project_id and tc.contact_id = contact.id
        and task.deleted_at is null`,
  },
  organizations: {
    contact: sql`from contact
      where contact.project_id = organization.project_id
        and contact.organization_id = organization.id and contact.deleted_at is null`,
    deal: sql`from deal
      where deal.project_id = organization.project_id and deal.organization_id = organization.id
        and deal.deleted_at is null and deal.merged_into_id is null`,
    task: sql`from task
      where task.project_id = organization.project_id and task.organization_id = organization.id
        and task.deleted_at is null`,
  },
  tasks: {
    deal: sql`from deal
      where deal.project_id = task.project_id and deal.id = task.deal_id
        and deal.deleted_at is null and deal.merged_into_id is null`,
    contact: sql`from task_contact tc
      join contact on contact.project_id = tc.project_id and contact.id = tc.contact_id
      where tc.project_id = task.project_id and tc.task_id = task.id
        and contact.deleted_at is null`,
    organization: sql`from organization
      where organization.project_id = task.project_id and organization.id = task.organization_id
        and organization.deleted_at is null`,
  },
}

const LIST: Record<Via, ConditionEntity> = {
  contact: 'contacts',
  deal: 'deals',
  organization: 'organizations',
  task: 'tasks',
}

/** Прежнее условие: `exists (строки связанной записи and охват and условие по её полю)`. */
function legacy(
  entity: ConditionEntity,
  via: Via,
  condition: FilterCondition,
  viewer: FilterViewer,
): RawBuilder<SqlBool> {
  const role = viewer.tasks
  if (!role) throw new Error('нужны права роли')
  const { contacts, deals } = role.permissions.scopes
  const scope = {
    contact: contactScopePredicate(
      expressionBuilder<Database, 'contact'>(),
      contacts.read,
      role.viewer,
    ),
    deal: dealInScope(dealColumns(), deals.read, role.viewer),
    organization: sql<SqlBool>`true`,
    task: taskReadPredicate(role),
  }[via]
  const exists = (op: FilterOperator) => sql<SqlBool>`exists (select 1 ${LEGACY_ROWS[entity][via]}
    and (${scope} and ${compileFilter(LIST[via], { and: [{ ...condition, op, field: condition.field.slice(via.length + 1) }] }, viewer)}))`
  // «Порожньо»: у организации и в списках контактов и организаций — нет ни одного значения.
  const none = via === 'organization' || entity === 'contacts' || entity === 'organizations'
  return condition.op === 'empty' && none
    ? sql<SqlBool>`(not ${exists('not_empty')})`
    : exists(condition.op)
}

/**
 * Условия списка всеми формами, которыми их строит сервер: у сделок страница берёт контакт
 * соединением таблиц, а счётчик, итог и массовое действие — набором (compileDealFilter).
 */
const formsOf = (entity: ConditionEntity, filter: FilterGroup, viewer: FilterViewer) =>
  entity === 'deals'
    ? [true, false].map((firstRows) => compileDealFilter(filter, viewer, false, { firstRows }))
    : [compileFilter(entity, filter, viewer)]

const USERS = { me: 'user-me', mate: 'user-mate', other: 'user-other', lonely: 'user-lonely' }

const CONDITIONS: Record<Via, FilterCondition[]> = {
  contact: [
    { field: 'contact.name', op: 'contains', value: 'Ковал' },
    { field: 'contact.name', op: 'not_contains', value: 'Ковал' },
    { field: 'contact.language', op: 'empty' },
    { field: 'contact.language', op: 'not_empty' },
    { field: 'contact.owner', op: 'neq', value: USERS.mate },
  ],
  deal: [
    { field: 'deal.title', op: 'contains', value: 'вебінар' },
    { field: 'deal.title', op: 'not_contains', value: 'вебінар' },
    { field: 'deal.organization', op: 'empty' },
    { field: 'deal.organization', op: 'not_empty' },
    { field: 'deal.status', op: 'neq', value: 'won' },
  ],
  organization: [
    { field: 'organization.name', op: 'contains', value: 'ТОВ' },
    { field: 'organization.name', op: 'not_contains', value: 'ТОВ' },
    { field: 'organization.website', op: 'empty' },
    { field: 'organization.website', op: 'not_empty' },
  ],
  task: [
    { field: 'task.subject', op: 'contains', value: '1' },
    { field: 'task.subject', op: 'not_contains', value: '1' },
    { field: 'task.result', op: 'empty' },
    { field: 'task.result', op: 'not_empty' },
    { field: 'task.done', op: 'eq', value: false },
  ],
}

const ORGANIZATIONS = 41
const CONTACTS = 240
const DEALS = 360
const TASKS = 420

describe('условия по связанной записи: выдача равна прежней', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>
  const projects: string[] = []
  const keyId = randomUUID()

  beforeAll(async () => {
    testDb = await startTestDatabase()
    owner = createDb(testDb.connectionString)
    await migrateToLatest(owner)
    await ensureAppLoginRole(owner, { user: 'alpi_test_related', password: 'related-test' })
    const url = new URL(testDb.connectionString)
    url.username = 'alpi_test_related'
    url.password = 'related-test'
    app = createDb(url.href)
    for (const code of ['related-a', 'related-b']) {
      const { id } = await createProject(owner, { code, name: code })
      projects.push(id)
      await fill(id)
    }
    await sql`analyze`.execute(owner)
  })

  afterAll(async () => {
    await app?.destroy()
    await owner?.destroy()
    await testDb?.stop()
  })

  /**
   * Записи проекта. Остатки от деления — взаимно простые, поэтому свойства сочетаются все со
   * всеми. Внешние ключи и триггеры на вставке выключены: проверяется чтение.
   */
  async function fill(projectId: string) {
    const ids = (n: number) => Array.from({ length: n }, () => randomUUID())
    const [organizations, contacts, deals, tasks] = [ORGANIZATIONS, CONTACTS, DEALS, TASKS].map(ids)
    const at = <T>(list: T[] | undefined, i: number) => (list as T[])[i % (list as T[]).length] as T
    const people = [USERS.me, USERS.mate, USERS.other]
    const trashed = '2026-12-01T10:00:00Z'
    const [pipeline, stage, type] = ids(3) as [string, string, string]
    await owner.transaction().execute(async (trx) => {
      await sql`set local session_replication_role = replica`.execute(trx)
      await trx
        .insertInto('organization')
        .values(
          (organizations as string[]).map((id, i) => ({
            id,
            project_id: projectId,
            name: `${i % 2 ? 'ТОВ' : 'ФОП'} ${i}`,
            website: i % 3 ? null : `https://org${i}.example.com`,
            deleted_at: i % 5 === 0 ? trashed : null,
          })),
        )
        .execute()
      await trx
        .insertInto('contact')
        .values(
          (contacts as string[]).map((id, i) => ({
            id,
            project_id: projectId,
            first_name: at(['Олена', 'Іван'], i),
            last_name: at(['Коваленко', 'Бойко', null], i),
            language: at(['uk', null, 'ru', null, null], i),
            owner_id: at([USERS.mate, USERS.me, null, USERS.mate], i),
            organization_id: i % 4 === 0 ? null : at(organizations, i * 5),
            created_by: at([...people, null], i),
            created_by_api_key_id: i % 4 === 3 ? keyId : null,
            deleted_at: i % 5 === 0 ? trashed : null,
            merged_into_id: i % 11 === 0 ? at(contacts, i + 1) : null,
            merged_at: i % 11 === 0 ? trashed : null,
          })),
        )
        .execute()
      await trx
        .insertInto('deal')
        .values(
          (deals as string[]).map((id, i) => ({
            id,
            project_id: projectId,
            title: i % 3 ? `Угода ${i}` : `Заявка на вебінар ${i}`,
            pipeline_id: pipeline,
            stage_id: stage,
            // Открытая — одна на контакт, прочие — выигранные.
            status: i % 2 || i >= CONTACTS ? 'won' : 'open',
            won_at: i % 2 || i >= CONTACTS ? trashed : null,
            amount: '0',
            owner_id: at([...people, USERS.other, null], i),
            primary_contact_id: at(contacts, i * 7),
            organization_id: i % 4 === 0 ? null : at(organizations, i * 3),
            deleted_at: i % 7 === 0 ? trashed : null,
            merged_into_id: i % 11 === 0 ? at(deals, i + 1) : null,
            merged_at: i % 11 === 0 ? trashed : null,
          })),
        )
        .execute()
      await trx
        .insertInto('deal_participant')
        .values(
          (deals as string[])
            .filter((_, i) => i % 3 === 0)
            .map((id, i) => ({
              project_id: projectId,
              deal_id: id,
              contact_id: at(contacts, i * 13 + 1),
            })),
        )
        .execute()
      await trx
        .insertInto('task')
        .values(
          (tasks as string[]).map((id, i) => ({
            id,
            project_id: projectId,
            type_id: type,
            subject: `Задача ${i}`,
            start_date: '2026-12-10',
            end_date: '2026-12-10',
            owner_id: at(people, i),
            created_by: USERS.me,
            deal_id: i % 5 === 0 ? null : at(deals, i * 11),
            organization_id: i % 4 === 0 ? null : at(organizations, i),
            done_at: i % 13 === 0 ? trashed : null,
            done_by: i % 13 === 0 ? USERS.me : null,
            result: i % 26 === 0 ? 'completed' : null,
            deleted_at: i % 9 === 0 ? trashed : null,
          })),
        )
        .execute()
      // У задачи от нуля до трёх людей.
      await trx
        .insertInto('task_contact')
        .values(
          (tasks as string[]).flatMap((id, i) =>
            Array.from({ length: i % 4 }, (_, k) => ({
              project_id: projectId,
              task_id: id,
              contact_id: at(contacts, i * 17 + k * 31),
            })),
          ),
        )
        .execute()
      // Товары — у каждой второй сделки, один из двух.
      const products = ids(2)
      await trx
        .insertInto('product')
        .values(products.map((id, i) => ({ id, project_id: projectId, name: `Курс ${i + 1}` })))
        .execute()
      await trx
        .insertInto('deal_product')
        .values(
          (deals as string[])
            .filter((_, i) => i % 2 === 0)
            .map((id, i) => ({
              project_id: projectId,
              deal_id: id,
              product_id: at(products, i),
              quantity: 1 + (i % 5),
              unit_price: 100,
            })),
        )
        .execute()
    })
  }

  const VIEWERS: Record<string, Viewer> = {
    'менеджер с командой': { userId: USERS.me, teamUserIds: [USERS.mate], pipelines: 'all' },
    'участник без записей': { userId: USERS.lonely, teamUserIds: [], pipelines: 'all' },
    'ключ API': apiKeyViewer(keyId, 'all'),
  }
  const filterViewer = (viewer: Viewer, scope: Scope): FilterViewer => {
    const permissions = structuredClone(fullPermissions())
    for (const resource of ['deals', 'contacts', 'tasks'] as const) {
      permissions.scopes[resource] = { read: scope, write: scope }
    }
    return {
      actorId: viewer.userId,
      zones: zonesOf('Europe/Kyiv', null),
      tasks: { permissions, viewer },
    }
  }

  /** id записей списка, для которых верно `where`; корзина и слитые входят. */
  const idsOf = (projectId: string, entity: ConditionEntity, where: RawBuilder<SqlBool>) =>
    withProject(app, projectId, async (trx) => {
      const table = sql.table(TABLE[entity])
      const { rows } = await sql<{ id: string }>`
        select id from ${table} where ${where} order by id
      `.execute(trx)
      return rows.map((row) => row.id)
    })

  const PAIRS = (Object.keys(LEGACY_ROWS) as ConditionEntity[]).flatMap((entity) =>
    (Object.keys(LEGACY_ROWS[entity]) as Via[]).map((via) => ({ entity, via })),
  )

  for (const { entity, via } of PAIRS) {
    it(`${entity}: условие по ${via}`, async () => {
      let partial = 0
      for (const [name, person] of Object.entries(VIEWERS)) {
        for (const scope of ['own', 'team', 'all'] as const) {
          const viewer = filterViewer(person, scope)
          for (const condition of CONDITIONS[via]) {
            for (const projectId of projects) {
              const what = `${name}, ${scope}: ${condition.field} ${condition.op}`
              const before = await idsOf(projectId, entity, legacy(entity, via, condition, viewer))
              for (const form of formsOf(entity, { and: [condition] }, viewer)) {
                expect(await idsOf(projectId, entity, form), what).toEqual(before)
              }
              const rows = {
                deals: DEALS,
                contacts: CONTACTS,
                organizations: ORGANIZATIONS,
                tasks: TASKS,
              }
              if (before.length > 0 && before.length < rows[entity]) partial += 1
            }
          }
        }
      }
      // Проверка не пустая: и части записей находит хотя бы четверть условий, а не все и не ноль.
      expect(partial).toBeGreaterThan((CONDITIONS[via].length * 3 * 3 * 2) / 4)
    })
  }

  it.each([
    ['contacts', sql`deal.primary_contact_id = contact.id`, CONTACTS],
    ['organizations', sql`deal.organization_id = organization.id`, ORGANIZATIONS],
  ] as const)('%s: условие по товарам их сделок', async (entity, link, total) => {
    const conditions: [FilterCondition, RawBuilder<SqlBool>, 'есть' | 'нет'][] = [
      [{ field: 'product.name', op: 'contains', value: '1' }, sql`pr.name = 'Курс 1'`, 'есть'],
      [{ field: 'product.quantity', op: 'gt', value: 3 }, sql`dp.quantity > 3`, 'есть'],
      [{ field: 'product', op: 'not_empty' }, sql`true`, 'есть'],
      [{ field: 'product', op: 'empty' }, sql`true`, 'нет'],
    ]
    let partial = 0
    for (const [name, person] of Object.entries(VIEWERS)) {
      for (const scope of ['own', 'team', 'all'] as const) {
        const viewer = filterViewer(person, scope)
        for (const [condition, own, answer] of conditions) {
          for (const projectId of projects) {
            const rows = sql<SqlBool>`exists (select 1 from deal
              join deal_product dp on dp.project_id = deal.project_id and dp.deal_id = deal.id
              join product pr on pr.project_id = dp.project_id and pr.id = dp.product_id
              where ${link} and deal.deleted_at is null and deal.merged_into_id is null
                and ${dealInScope(dealColumns(), scope, person)} and ${own})`
            const before = await idsOf(
              projectId,
              entity,
              answer === 'есть' ? rows : sql<SqlBool>`(not ${rows})`,
            )
            const now = await idsOf(
              projectId,
              entity,
              compileFilter(entity, { and: [condition] }, viewer),
            )
            expect(now, `${name}, ${scope}: ${condition.field} ${condition.op}`).toEqual(before)
            if (before.length > 0 && before.length < total) partial += 1
          }
        }
      }
    }
    expect(partial).toBeGreaterThan((conditions.length * 3 * 3 * 2) / 4)
  })

  it('«или» — объединение выдач условий, «и» — пересечение, у каждой пары условий', async () => {
    const own: Record<ConditionEntity, FilterCondition> = {
      deals: { field: 'title', op: 'contains', value: '1' },
      contacts: { field: 'name', op: 'contains', value: 'Олена' },
      organizations: { field: 'name', op: 'contains', value: '1' },
      tasks: { field: 'subject', op: 'contains', value: '1' },
    }
    const projectId = projects[0] as string
    for (const scope of ['own', 'team'] as const) {
      const viewer = filterViewer(VIEWERS['менеджер с командой'] as Viewer, scope)
      for (const entity of Object.keys(LEGACY_ROWS) as ConditionEntity[]) {
        const conditions = [
          own[entity],
          ...(Object.keys(LEGACY_ROWS[entity]) as Via[]).flatMap((via) =>
            CONDITIONS[via].slice(0, 3),
          ),
        ]
        /** Выдача условий — одна у всех форм. */
        const ask = async (filter: FilterGroup) => {
          const [ids, ...others] = await Promise.all(
            formsOf(entity, filter, viewer).map((form) => idsOf(projectId, entity, form)),
          )
          for (const other of others) expect(other, JSON.stringify(filter)).toEqual(ids)
          return ids as string[]
        }
        const single: string[][] = []
        for (const c of conditions) single.push(await ask({ and: [c] }))
        for (let i = 0; i < conditions.length; i++) {
          for (let j = i + 1; j < conditions.length; j++) {
            const pair = [conditions[i], conditions[j]] as FilterCondition[]
            const [a, b] = [single[i], single[j]] as [string[], string[]]
            const what = `${entity}: ${pair.map((c) => `${c.field} ${c.op}`).join(' / ')}`
            expect(await ask({ or: pair }), what).toEqual([...new Set([...a, ...b])].sort())
            expect(await ask({ and: pair }), what).toEqual(a.filter((id) => b.includes(id)))
          }
        }
      }
    }
  })
})
