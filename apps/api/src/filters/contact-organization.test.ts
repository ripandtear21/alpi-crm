import { withProject } from '@alpi/db'
import {
  type FieldDefinitionSummary,
  type FieldGroupSummary,
  type FilterEntity,
  type FilterGroup,
  parseFilter,
  ROLE_TEMPLATES,
  type RolePermissions,
  type RoleSummary,
  type RoleTemplateKey,
  type SavedFilterResponse,
} from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TaskScopeRole } from '../tasks/scope.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { zonesOf } from '../time-zone/zones.ts'
import { compileFilter } from './compile.ts'

// Условия по связанным записям в фильтрах контактов и организаций (тикет crm-filters/22): сделки,
// задачи, товары сделок, организация контакта и люди организации — на настоящем PostgreSQL,
// построитель — ролью приложения в контексте проекта (row-level security); список, сохранённый
// фильтр и охват — через API. Имена и названия — вымышленные.

const KYIV = 'Europe/Kyiv'
const NOW = '2026-12-09T10:00:00Z'

interface SeedDeal {
  /** Воронка; нет — воронка проекта A. */
  pipeline?: string
  stage?: string
  owner?: string | null
  contact: string
  organization?: string | null
  amount?: number
  status?: 'open' | 'won'
  title?: string
  deleted?: boolean
  custom?: Record<string, unknown>
  projectId?: string
}

interface SeedTask {
  type?: string
  owner?: string
  contacts?: string[]
  organization?: string | null
  doneAt?: string
  deleted?: boolean
  projectId?: string
}

/** Сущность фильтра и таблица её строки в запросе. */
const TABLE = { contacts: 'contact', organizations: 'organization' } as const

describe('условия по связанным записям контактов и организаций (crm-filters/22)', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let manager: SignedInUser
  let projectA: string
  let projectB: string
  let callBack: string
  let meeting: string
  let pipeline: string
  let newLead: string
  let offer: string
  let start: string
  let other: string
  let counter = 0

  const q = (value: unknown) => encodeURIComponent(JSON.stringify(value))

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return (text === '' ? null : JSON.parse(text)) as T
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_filter_contact_org')
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Зв’язки А')).id
    projectB = (await h.createProject(admin, 'Зв’язки Б')).id
    manager = await h.signIn()
    await h.addMember(projectA, manager.id, 'manager')
    callBack = await typeOf(projectA, 'Передзвонити')
    meeting = await typeOf(projectA, 'Встреча ✅')
    pipeline = await pipelineOf(projectA, 'co1')
    newLead = await stageOf(projectA, pipeline, 'Новий лід', 1)
    offer = await stageOf(projectA, pipeline, 'Пропозиція', 2)
    start = await productOf(projectA, 'START')
    other = await productOf(projectA, 'PRO')
  })

  afterAll(async () => {
    await h?.stop()
  })

  async function typeOf(projectId: string, name: string): Promise<string> {
    const row = await h.owner
      .selectFrom('task_type')
      .select('id')
      .where('project_id', '=', projectId)
      .where('name', '=', name)
      .executeTakeFirstOrThrow()
    return row.id
  }

  async function pipelineOf(projectId: string, code: string): Promise<string> {
    const row = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectId, code, name: `Воронка ${code}`, position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  async function stageOf(projectId: string, pipelineId: string, name: string, position: number) {
    const row = await h.owner
      .insertInto('stage')
      .values({ project_id: projectId, pipeline_id: pipelineId, name, position })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  async function productOf(projectId: string, name: string): Promise<string> {
    const row = await h.owner
      .insertInto('product')
      .values({ project_id: projectId, name })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  /** Контакт; `createdBy` — автор (контакт «свой» для него при охвате контактов «свои»). */
  async function contact(
    seed: {
      language?: 'uk' | 'ru' | null
      organization?: string | null
      createdBy?: string | null
      projectId?: string
    } = {},
  ): Promise<string> {
    counter += 1
    const row = await h.owner
      .insertInto('contact')
      .values({
        project_id: seed.projectId ?? projectA,
        first_name: `Клієнт${counter}`,
        language: seed.language ?? null,
        organization_id: seed.organization ?? null,
        created_by: seed.createdBy ?? null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  async function organization(name: string, projectId = projectA): Promise<string> {
    const row = await h.owner
      .insertInto('organization')
      .values({ project_id: projectId, name })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  async function deal(seed: SeedDeal): Promise<string> {
    counter += 1
    const won = seed.status === 'won'
    const row = await h.owner
      .insertInto('deal')
      .values({
        project_id: seed.projectId ?? projectA,
        title: seed.title ?? `Угода ${counter}`,
        pipeline_id: seed.pipeline ?? pipeline,
        stage_id: seed.stage ?? newLead,
        amount: seed.amount ?? 0,
        currency: 'EUR',
        owner_id: seed.owner === undefined ? admin.id : seed.owner,
        primary_contact_id: seed.contact,
        organization_id: seed.organization ?? null,
        status: seed.status ?? 'open',
        won_at: won ? '2026-12-01T10:00:00Z' : null,
        custom: JSON.stringify(seed.custom ?? {}),
        deleted_at: seed.deleted ? '2026-12-02T10:00:00Z' : null,
        deleted_by: seed.deleted ? admin.id : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  /** Источник заявок проекта (нужен регистрации); один на проект. */
  const sources: Record<string, string> = {}
  async function sourceOf(projectId: string, pipelineId: string): Promise<string> {
    const known = sources[projectId]
    if (known) return known
    counter += 1
    const row = await h.owner
      .insertInto('intake_source')
      .values({
        project_id: projectId,
        name: `Вебінари ${counter}`,
        pipeline_id: pipelineId,
        key_hash: String(counter).padStart(64, 'e'),
        key_prefix: 'alpi_src_c34',
        created_by: admin.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    sources[projectId] = row.id
    return row.id
  }

  /** Регистрация сделки `dealId` с контактом `contactId` (тикет crm-filters/34). */
  async function registration(
    dealId: string,
    contactId: string,
    seed: { utmSource?: string; form?: string; pageUrl?: string },
    project: { id: string; pipeline: string } = { id: projectA, pipeline },
  ) {
    counter += 1
    await h.owner
      .insertInto('registration')
      .values({
        project_id: project.id,
        intake_source_id: await sourceOf(project.id, project.pipeline),
        event_id: `podiya-co-${counter}`,
        contact_id: contactId,
        deal_id: dealId,
        form: seed.form ?? null,
        page_url: seed.pageUrl ?? null,
        utm_source: seed.utmSource ?? null,
        registered_at: '2026-12-01T10:00:00Z',
      })
      .execute()
  }

  async function participant(dealId: string, contactId: string) {
    await h.owner
      .insertInto('deal_participant')
      .values({ project_id: projectA, deal_id: dealId, contact_id: contactId })
      .execute()
  }

  async function line(dealId: string, productId: string, projectId = projectA) {
    await h.owner
      .insertInto('deal_product')
      .values({
        project_id: projectId,
        deal_id: dealId,
        product_id: productId,
        quantity: 1,
        unit_price: 100,
      })
      .execute()
  }

  async function task(seed: SeedTask = {}): Promise<string> {
    counter += 1
    const projectId = seed.projectId ?? projectA
    const owner = seed.owner ?? admin.id
    const row = await h.owner
      .insertInto('task')
      .values({
        project_id: projectId,
        type_id: seed.type ?? callBack,
        subject: `Задача ${counter}`,
        start_date: '2026-12-10',
        end_date: '2026-12-10',
        owner_id: owner,
        organization_id: seed.organization ?? null,
        busy: 'busy',
        created_by: owner,
        done_at: seed.doneAt ?? null,
        done_by: seed.doneAt ? owner : null,
        deleted_at: seed.deleted ? '2026-12-02T10:00:00Z' : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    for (const contactId of seed.contacts ?? []) {
      await h.owner
        .insertInto('task_contact')
        .values({ project_id: projectId, task_id: row.id, contact_id: contactId })
        .execute()
    }
    return row.id
  }

  function role(key: RoleTemplateKey, userId: string, change?: (p: RolePermissions) => void) {
    const template = ROLE_TEMPLATES.find((t) => t.key === key)
    if (!template) throw new Error(`нет шаблона роли ${key}`)
    const permissions = structuredClone(template.permissions)
    change?.(permissions)
    return {
      permissions,
      viewer: { userId, teamUserIds: [], pipelines: 'all' },
    } satisfies TaskScopeRole
  }

  /**
   * id записей `entity` среди `among`, подходящих под `filter`: parseFilter и построитель ролью
   * приложения в контексте проекта; кто смотрит — администратор, если не сказано иное.
   */
  async function matching(
    entity: Extract<FilterEntity, 'contacts' | 'organizations'>,
    among: readonly string[],
    filter: FilterGroup,
    who: { actorId: string; tasks: TaskScopeRole } = {
      actorId: admin.id,
      tasks: role('admin', admin.id),
    },
    projectId = projectA,
  ): Promise<string[]> {
    const parsed = parseFilter(entity, filter)
    expect(parsed.ok, JSON.stringify(parsed)).toBe(true)
    if (!parsed.ok) return []
    const table = TABLE[entity]
    const where = compileFilter(entity, parsed.filter, {
      actorId: who.actorId,
      zones: zonesOf(KYIV, null),
      now: new Date(NOW),
      tasks: who.tasks,
    })
    const rows = await withProject(h.appDb, projectId, (trx) =>
      trx
        .selectFrom(table)
        .select(`${table}.id as id`)
        .where(`${table}.id`, 'in', [...among])
        .where(where)
        .execute(),
    )
    return rows.map((row) => row.id).sort()
  }

  const sorted = (...ids: string[]) => [...ids].sort()
  const one = (field: string, op: string, value?: unknown) =>
    ({
      and: [value === undefined ? { field, op } : { field, op, value }],
    }) as FilterGroup

  describe('фильтр контактов', () => {
    it('«Угода: етап = …» — сделки, где контакт основной; участник сделки не считается', async () => {
      const atLead = await contact()
      const atOffer = await contact()
      const onlyParticipant = await contact()
      const without = await contact()
      const leadDeal = await deal({ contact: atLead, stage: newLead })
      await deal({ contact: atOffer, stage: offer })
      await participant(leadDeal, onlyParticipant)
      const all = [atLead, atOffer, onlyParticipant, without]
      expect(await matching('contacts', all, one('deal.stage', 'eq', newLead))).toEqual([atLead])
      // «Не …» — есть сделка на другом этапе; контакт без сделок не подходит.
      expect(await matching('contacts', all, one('deal.stage', 'neq', newLead))).toEqual([atOffer])
      // «Порожньо» по связи — ни у одной сделки нет значения, и сделок нет.
      expect(await matching('contacts', all, one('deal.lostReason', 'empty'))).toEqual(
        sorted(...all),
      )
    })

    it('«Угода: причина програшу» — свободная причина как «другая»: «порожньо» её не находит (тикет crm-pipedrive-look/23)', async () => {
      const group = await h.owner
        .insertInto('lost_reason_group')
        .values({ project_id: projectA, name: 'Клієнт' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const { id: reason } = await h.owner
        .insertInto('lost_reason')
        .values({ project_id: projectA, group_id: group.id, name: 'Дорого' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const withOpen = await contact()
      const withReason = await contact()
      const withText = await contact()
      await deal({ contact: withOpen })
      const lose = async (
        dealId: string,
        set: { lost_reason_id?: string; lost_reason_text?: string },
      ) =>
        h.owner
          .updateTable('deal')
          .set({ status: 'lost', lost_at: '2026-12-01T10:00:00Z', ...set })
          .where('id', '=', dealId)
          .execute()
      await lose(await deal({ contact: withReason }), { lost_reason_id: reason })
      await lose(await deal({ contact: withText }), { lost_reason_text: 'Інша' })
      const all = [withOpen, withReason, withText]
      expect(await matching('contacts', all, one('deal.lostReason', 'empty'))).toEqual([withOpen])
      expect(await matching('contacts', all, one('deal.lostReason', 'eq', reason))).toEqual([
        withReason,
      ])
    })

    it('«Задача: тип = Передзвонити»; две строки «Задача: …» могут подойти разным задачам', async () => {
      const both = await contact()
      const onlyMeeting = await contact()
      const deletedCall = await contact()
      const without = await contact()
      await task({ type: callBack, contacts: [both] })
      await task({ type: meeting, contacts: [both, onlyMeeting], doneAt: '2026-12-05T10:00:00Z' })
      await task({ type: callBack, contacts: [deletedCall], deleted: true })
      const all = [both, onlyMeeting, deletedCall, without]
      expect(await matching('contacts', all, one('task.type', 'eq', callBack))).toEqual([both])
      // «Тип = Передзвонити» и «виконана» — разные задачи одного контакта.
      expect(
        await matching('contacts', all, {
          and: [
            { field: 'task.type', op: 'eq', value: callBack },
            { field: 'task.done', op: 'eq', value: true },
          ],
        }),
      ).toEqual([both])
      expect(await matching('contacts', all, one('task.done', 'eq', true))).toEqual(
        sorted(both, onlyMeeting),
      )
    })

    it('«Організація: назва містить …» — организация контакта', async () => {
      const alpha = await organization('Альфа Груп')
      const beta = await organization('Бета')
      const atAlpha = await contact({ organization: alpha })
      const atBeta = await contact({ organization: beta })
      const without = await contact()
      const all = [atAlpha, atBeta, without]
      expect(
        await matching('contacts', all, one('organization.name', 'contains', 'альфа')),
      ).toEqual([atAlpha])
      expect(await matching('contacts', all, one('organization.address', 'empty'))).toEqual(
        sorted(...all),
      )
    })

    it('«Товар = START» — строки товаров сделок контакта; удалённая сделка не считается', async () => {
      const withStart = await contact()
      const withOther = await contact()
      const deletedStart = await contact()
      const without = await contact()
      await line(await deal({ contact: withStart }), start)
      await line(await deal({ contact: withOther }), other)
      await line(await deal({ contact: deletedStart, deleted: true }), start)
      await deal({ contact: without })
      const all = [withStart, withOther, deletedStart, without]
      expect(await matching('contacts', all, one('product', 'eq', start))).toEqual([withStart])
      expect(await matching('contacts', all, one('product', 'empty'))).toEqual(
        sorted(deletedStart, without),
      )
      expect(await matching('contacts', all, one('product.name', 'starts_with', 'st'))).toEqual([
        withStart,
      ])
    })
  })

  describe('фильтр организаций', () => {
    it('«Контакт: мова = uk», «Угода: статус = Виграно», «Задача: виконана = так»', async () => {
      const ukOrg = await organization('Мовна')
      const wonOrg = await organization('Виграшна')
      const doneOrg = await organization('Виконавча')
      const emptyOrg = await organization('Порожня')
      await contact({ organization: ukOrg, language: 'uk' })
      await contact({ organization: wonOrg, language: 'ru' })
      await deal({ contact: await contact(), organization: wonOrg, status: 'won' })
      await deal({ contact: await contact(), organization: ukOrg })
      await task({ organization: doneOrg, doneAt: '2026-12-05T10:00:00Z' })
      await task({ organization: ukOrg })
      const all = [ukOrg, wonOrg, doneOrg, emptyOrg]
      expect(await matching('organizations', all, one('contact.language', 'eq', 'uk'))).toEqual([
        ukOrg,
      ])
      expect(await matching('organizations', all, one('deal.status', 'eq', 'won'))).toEqual([
        wonOrg,
      ])
      expect(await matching('organizations', all, one('task.done', 'eq', true))).toEqual([doneOrg])
      // Организация без сделок — только под «Угода — порожньо».
      expect(await matching('organizations', all, one('deal.status', 'neq', 'won'))).toEqual([
        ukOrg,
      ])
      expect(await matching('organizations', all, one('deal.wonAt', 'not_empty'))).toEqual([wonOrg])
      expect(await matching('organizations', all, one('deal.wonAt', 'empty'))).toEqual(
        sorted(ukOrg, doneOrg, emptyOrg),
      )
    })

    it('список организаций через API применяет условие по сделкам', async () => {
      const won = await organization('Список Виграш')
      const open = await organization('Список Відкрита')
      await deal({ contact: await contact(), organization: won, status: 'won' })
      await deal({ contact: await contact(), organization: open })
      const filter = {
        and: [
          { field: 'name', op: 'starts_with', value: 'Список' },
          { field: 'deal.status', op: 'eq', value: 'won' },
        ],
      }
      const page = await json<{ data: { id: string }[] }>(
        await admin.api('GET', `/v1/organizations/list?filter=${q(filter)}`, {
          project: projectA,
        }),
      )
      expect(page.data.map((row) => row.id)).toEqual([won])
    })
  })

  describe('удалённые и слитые записи не считаются', () => {
    it('у организации — удалённый и слитый человек, удалённая задача', async () => {
      const withDeleted = await organization('Удалена людина')
      const withMerged = await organization('Злита людина')
      const withDeletedTask = await organization('Удалена задача')
      const alive = await organization('Жива людина')
      const deleted = await contact({ organization: withDeleted, language: 'uk' })
      await h.owner
        .updateTable('contact')
        .set({ deleted_at: '2026-12-02T10:00:00Z' })
        .where('id', '=', deleted)
        .execute()
      const merged = await contact({ organization: withMerged, language: 'uk' })
      await h.owner
        .updateTable('contact')
        .set({ merged_into_id: await contact(), merged_at: '2026-12-02T10:00:00Z' })
        .where('id', '=', merged)
        .execute()
      await contact({ organization: alive, language: 'uk' })
      await task({
        organization: withDeletedTask,
        doneAt: '2026-12-05T10:00:00Z',
        deleted: true,
      })
      const all = [withDeleted, withMerged, withDeletedTask, alive]
      expect(await matching('organizations', all, one('contact.language', 'eq', 'uk'))).toEqual([
        alive,
      ])
      expect(await matching('organizations', all, one('task.done', 'eq', true))).toEqual([])
    })

    it('у контакта — слитая сделка', async () => {
      const onMerged = await contact()
      const onLive = await contact()
      const mergedDeal = await deal({ contact: onMerged, stage: offer })
      await h.owner
        .updateTable('deal')
        .set({
          merged_into_id: await deal({ contact: await contact(), stage: newLead }),
          merged_at: '2026-12-02T10:00:00Z',
        })
        .where('id', '=', mergedDeal)
        .execute()
      await deal({ contact: onLive, stage: offer })
      expect(
        await matching('contacts', [onMerged, onLive], one('deal.stage', 'eq', offer)),
      ).toEqual([onLive])
    })
  })

  describe('охват сделок и задач смотрящего', () => {
    it('менеджер с охватом сделок «свои» и «Угода: сума більше 1000» получает контакты своих сделок; чужая сделка — по-прежнему 404; удалённая сделка контакт не добавляет', async () => {
      // Роль: сделки — свои, контакты — все (чтобы видеть и контакты чужих сделок).
      const created = await json<RoleSummary>(
        await admin.api('POST', '/roles', {
          project: projectA,
          body: {
            name: 'Свої угоди, усі контакти',
            permissions: {
              actions: { deals: ['view'], contacts: ['view'], organizations: ['view'] },
              scopes: {
                deals: { read: 'own', write: 'own' },
                contacts: { read: 'all', write: 'all' },
              },
              standalone: [],
              fieldGroups: {},
            },
          },
        }),
        201,
      )
      const scoped = await h.signIn()
      await h.owner
        .insertInto('project_member')
        .values({ project_id: projectA, user_id: scoped.id, role_id: created.id })
        .execute()
      const mine = await contact()
      const foreign = await contact()
      const small = await contact()
      const deleted = await contact()
      await deal({ contact: mine, owner: scoped.id, amount: 5000 })
      const foreignDeal = await deal({ contact: foreign, owner: admin.id, amount: 5000 })
      await deal({ contact: small, owner: scoped.id, amount: 500 })
      await deal({ contact: deleted, owner: scoped.id, amount: 5000, deleted: true })
      const filter = { and: [{ field: 'deal.amount', op: 'gt', value: 1000 }] }
      const listed = async (user: SignedInUser) => {
        const page = await json<{ data: { id: string }[] }>(
          await user.api('GET', `/v1/contacts/list?filter=${q(filter)}&limit=100`, {
            project: projectA,
          }),
        )
        const ids = new Set(page.data.map((row) => row.id))
        return [mine, foreign, small, deleted].filter((id) => ids.has(id)).sort()
      }
      expect(await listed(scoped)).toEqual([mine])
      // Администратор (охват сделок «все») находит и контакт чужой сделки.
      expect(await listed(admin)).toEqual(sorted(mine, foreign))
      // Фильтр не открывает саму сделку.
      expect(
        (await scoped.api('GET', `/v1/deals/${foreignDeal}`, { project: projectA })).status,
      ).toBe(404)
    })

    it('задача вне охвата задач не отвечает ни одним оператором, и «порожньо» её не отличает', async () => {
      const viewer = {
        actorId: manager.id,
        tasks: role('manager', manager.id, (p) => {
          p.scopes.tasks.read = 'own'
          p.scopes.contacts.read = 'all'
        }),
      }
      const onForeign = await contact()
      const onOwn = await contact()
      await task({
        type: callBack,
        owner: admin.id,
        contacts: [onForeign],
        doneAt: '2026-12-05T10:00:00Z',
      })
      await task({ type: callBack, owner: manager.id, contacts: [onOwn] })
      const all = [onForeign, onOwn]
      expect(await matching('contacts', all, one('task.type', 'eq', callBack), viewer)).toEqual([
        onOwn,
      ])
      expect(await matching('contacts', all, one('task.type', 'neq', meeting), viewer)).toEqual([
        onOwn,
      ])
      // Чужая выполненная задача — как её нет: контакт с ней — «без выполненных задач».
      expect(await matching('contacts', all, one('task.doneAt', 'empty'), viewer)).toEqual(
        sorted(onForeign, onOwn),
      )
      // Администратор (охват задач «все») её видит.
      expect(await matching('contacts', all, one('task.doneAt', 'empty'))).toEqual([onOwn])
    })

    it('товар сделки вне охвата сделок «свои» не считается', async () => {
      const viewer = {
        actorId: manager.id,
        tasks: role('manager', manager.id, (p) => {
          p.scopes.deals.read = 'own'
          p.scopes.contacts.read = 'all'
        }),
      }
      const onForeign = await contact()
      const onOwn = await contact()
      await line(await deal({ contact: onForeign, owner: admin.id }), start)
      await line(await deal({ contact: onOwn, owner: manager.id }), start)
      const all = [onForeign, onOwn]
      expect(await matching('contacts', all, one('product', 'eq', start), viewer)).toEqual([onOwn])
      expect(await matching('contacts', all, one('product.name', 'eq', 'START'), viewer)).toEqual([
        onOwn,
      ])
      // Чужая сделка — как её нет: «без товарів».
      expect(await matching('contacts', all, one('product', 'empty'), viewer)).toEqual([onForeign])
      expect(await matching('contacts', all, one('product', 'eq', start))).toEqual(
        sorted(onForeign, onOwn),
      )
    })

    it('без права смотреть сделки условия deal.* и product ничего не находят', async () => {
      const withDeal = await contact()
      await line(await deal({ contact: withDeal, amount: 5000 }), start)
      const viewer = {
        actorId: admin.id,
        tasks: role('admin', admin.id, (p) => {
          p.actions.deals = []
        }),
      }
      expect(
        await matching('contacts', [withDeal], one('deal.amount', 'gt', 1000), viewer),
      ).toEqual([])
      expect(await matching('contacts', [withDeal], one('product', 'eq', start), viewer)).toEqual(
        [],
      )
    })
  })

  describe('скрытое от роли пользовательское поле сделки', () => {
    it('в фильтре контактов не применяется и считается в unavailableConditions; прямой запрос — 422', async () => {
      const secretGroup = await json<FieldGroupSummary>(
        await admin.api('POST', '/v1/field-groups', {
          project: projectA,
          body: { entity: 'deal', nameUk: 'Таємні угоди' },
        }),
        201,
      )
      const secret = await json<FieldDefinitionSummary>(
        await admin.api('POST', '/v1/fields', {
          project: projectA,
          body: {
            groupId: secretGroup.id,
            nameUk: 'Таємне поле угоди',
            code: 'deal_secret',
            type: 'text',
          },
        }),
        201,
      )
      const created = await json<RoleSummary>(
        await admin.api('POST', '/roles', {
          project: projectA,
          body: {
            name: 'Без таємних полів угод',
            permissions: {
              actions: { deals: ['view'], contacts: ['view'] },
              scopes: {
                deals: { read: 'all', write: 'all' },
                contacts: { read: 'all', write: 'all' },
              },
              standalone: [],
              fieldGroups: { [secretGroup.id]: 'hidden' },
            },
          },
        }),
        201,
      )
      const limited = await h.signIn()
      await h.owner
        .insertInto('project_member')
        .values({ project_id: projectA, user_id: limited.id, role_id: created.id })
        .execute()
      const marked = await contact()
      const plain = await contact()
      await deal({ contact: marked, custom: { deal_secret: 'таємниця' } })
      await deal({ contact: plain })
      const conditions = {
        and: [
          { field: 'deal.custom.deal_secret', op: 'not_empty' },
          { field: 'deal.amount', op: 'gte', value: 0 },
        ],
      }
      // Администратор видит поле: условие применяется.
      const adminPage = await json<{ data: { id: string }[] }>(
        await admin.api('GET', `/v1/contacts/list?filter=${q(conditions)}&limit=100`, {
          project: projectA,
        }),
      )
      const adminIds = adminPage.data.map((row) => row.id)
      expect(adminIds).toContain(marked)
      expect(adminIds).not.toContain(plain)
      const saved = await json<SavedFilterResponse>(
        await admin.api('POST', '/v1/filters', {
          project: projectA,
          body: {
            type: 'contacts',
            name: 'З таємним полем угоди',
            visibility: 'project',
            conditions,
          },
        }),
        201,
      )
      const opened = (
        await json<SavedFilterResponse[]>(
          await limited.api('GET', '/v1/filters?type=contacts', { project: projectA }),
        )
      ).find((f) => f.id === saved.id)
      expect(opened?.unavailableConditions).toBe(1)
      expect(JSON.stringify(opened)).not.toContain(secret.id)
      // Редактор берёт поля сделки из GET /v1/fields?entity=deal (тикет crm-filters/34): скрытого
      // поля там нет, поэтому редактор его не предлагает.
      const offered = await json<FieldDefinitionSummary[]>(
        await limited.api('GET', '/v1/fields?entity=deal', { project: projectA }),
      )
      expect(offered.map((field) => field.id)).not.toContain(secret.id)
      const all = await json<FieldDefinitionSummary[]>(
        await admin.api('GET', '/v1/fields?entity=deal', { project: projectA }),
      )
      expect(all.map((field) => field.id)).toContain(secret.id)
      const page = await json<{ data: { id: string }[]; unavailableConditions?: number }>(
        await limited.api('GET', `/v1/contacts/list?filter_id=${saved.id}&limit=100`, {
          project: projectA,
        }),
      )
      expect(page.unavailableConditions).toBe(1)
      const ids = page.data.map((row) => row.id)
      expect(ids).toContain(marked)
      expect(ids).toContain(plain)
      // Прямой запрос с полем, скрытым от роли, — как с неизвестным кодом.
      const direct = await limited.api('GET', `/v1/contacts/list?filter=${q(conditions)}`, {
        project: projectA,
      })
      expect(direct.status).toBe(422)
      expect(await direct.text()).toContain('CUSTOM_FIELD_UNKNOWN')
    })
  })

  describe('регистрации и пользовательские поля сделок (crm-filters/34)', () => {
    it('«Угода: Реєстрація: UTM source» и «Угода: <поле угоди>» — по сделкам, где контакт основной (и сделкам организации); сделка вне охвата «свои» не раскрывается', async () => {
      const group = await json<FieldGroupSummary>(
        await admin.api('POST', '/v1/field-groups', {
          project: projectA,
          body: { entity: 'deal', nameUk: 'Угоди 34' },
        }),
        201,
      )
      await json<FieldDefinitionSummary>(
        await admin.api('POST', '/v1/fields', {
          project: projectA,
          body: { groupId: group.id, nameUk: 'Канал угоди', code: 'deal_channel', type: 'text' },
        }),
        201,
      )
      const created = await json<RoleSummary>(
        await admin.api('POST', '/roles', {
          project: projectA,
          body: {
            name: 'Свої угоди 34',
            permissions: {
              actions: { deals: ['view'], contacts: ['view'], organizations: ['view'] },
              scopes: {
                deals: { read: 'own', write: 'own' },
                contacts: { read: 'all', write: 'all' },
              },
              standalone: [],
              fieldGroups: {},
            },
          },
        }),
        201,
      )
      const scoped = await h.signIn()
      await h.owner
        .insertInto('project_member')
        .values({ project_id: projectA, user_id: scoped.id, role_id: created.id })
        .execute()
      const orgMine = await organization('Реєстрації своя')
      const orgForeign = await organization('Реєстрації чужа')
      const orgOther = await organization('Реєстрації інша')
      const mine = await contact({ organization: orgMine })
      const foreign = await contact({ organization: orgForeign })
      const other = await contact({ organization: orgOther })
      const onlyParticipant = await contact()
      const mineDeal = await deal({
        contact: mine,
        organization: orgMine,
        owner: scoped.id,
        custom: { deal_channel: 'партнер' },
      })
      await registration(mineDeal, mine, { utmSource: 'facebook' })
      await participant(mineDeal, onlyParticipant)
      const foreignDeal = await deal({
        contact: foreign,
        organization: orgForeign,
        owner: admin.id,
        custom: { deal_channel: 'партнер' },
      })
      await registration(foreignDeal, foreign, { utmSource: 'facebook' })
      const otherDeal = await deal({
        contact: other,
        organization: orgOther,
        owner: scoped.id,
        custom: { deal_channel: 'сайт' },
      })
      await registration(otherDeal, other, { utmSource: 'google' })
      const people = [mine, foreign, other, onlyParticipant]
      const orgs = [orgMine, orgForeign, orgOther]
      const listed = async (
        user: SignedInUser,
        entity: 'contacts' | 'organizations',
        filter: FilterGroup,
      ) => {
        const page = await json<{ data: { id: string }[] }>(
          await user.api('GET', `/v1/${entity}/list?filter=${q(filter)}&limit=100`, {
            project: projectA,
          }),
        )
        const ids = new Set(page.data.map((row) => row.id))
        return (entity === 'contacts' ? people : orgs).filter((id) => ids.has(id)).sort()
      }
      for (const filter of [
        one('deal.registration.utmSource', 'eq', 'facebook'),
        one('deal.custom.deal_channel', 'eq', 'партнер'),
      ]) {
        const label = JSON.stringify(filter)
        // Администратор (охват сделок «все») — и по чужой сделке; участник сделки не считается.
        expect(await listed(admin, 'contacts', filter), label).toEqual(sorted(mine, foreign))
        expect(await listed(scoped, 'contacts', filter), label).toEqual([mine])
        expect(await listed(admin, 'organizations', filter), label).toEqual(
          sorted(orgMine, orgForeign),
        )
        expect(await listed(scoped, 'organizations', filter), label).toEqual([orgMine])
      }
      // Фильтр не открывает саму сделку.
      expect(
        (await scoped.api('GET', `/v1/deals/${foreignDeal}`, { project: projectA })).status,
      ).toBe(404)
    })

    it('«Угода: Реєстрація: Сторінка» — только регистрации с контактом в охвате; «порожньо» — ни у одной сделки в охвате', async () => {
      const ownContacts = {
        actorId: manager.id,
        tasks: role('manager', manager.id, (p) => {
          p.scopes.deals.read = 'all'
          p.scopes.contacts.read = 'own'
        }),
      }
      const own = await contact({ createdBy: manager.id })
      const alien = await contact({ createdBy: admin.id })
      await registration(await deal({ contact: own }), own, {
        pageUrl: 'https://alpi.example/?email=own@example.com',
        form: 'Вебінар 34',
      })
      await registration(await deal({ contact: alien }), alien, {
        pageUrl: 'https://alpi.example/?email=alien@example.com',
        form: 'Вебінар 34',
      })
      const pair = [own, alien]
      const byPage = one('deal.registration.pageUrl', 'contains', 'email=')
      expect(await matching('contacts', pair, byPage, ownContacts)).toEqual([own])
      expect(await matching('contacts', pair, byPage)).toEqual(sorted(own, alien))
      // Форма — без охвата контакта регистрации, как у фильтра сделок.
      const byForm = one('deal.registration.form', 'eq', 'Вебінар 34')
      expect(await matching('contacts', pair, byForm, ownContacts)).toEqual(sorted(own, alien))

      const ownDeals = {
        actorId: manager.id,
        tasks: role('manager', manager.id, (p) => {
          p.scopes.deals.read = 'own'
          p.scopes.contacts.read = 'all'
        }),
      }
      const withForeign = await contact()
      const withOwn = await contact()
      await registration(await deal({ contact: withForeign, owner: admin.id }), withForeign, {
        utmSource: 'facebook',
      })
      await registration(await deal({ contact: withOwn, owner: manager.id }), withOwn, {
        utmSource: 'facebook',
      })
      const both = [withForeign, withOwn]
      const empty = one('deal.registration.utmSource', 'empty')
      // Сделка вне охвата — как её нет: её регистрация не отвечает ни одним оператором.
      expect(await matching('contacts', both, empty, ownDeals)).toEqual([withForeign])
      expect(
        await matching(
          'contacts',
          both,
          one('deal.registration.utmSource', 'eq', 'facebook'),
          ownDeals,
        ),
      ).toEqual([withOwn])
      expect(await matching('contacts', both, empty)).toEqual([])
    })

    it('регистрации проекта B не влияют на фильтр в A', async () => {
      const pipelineB = await pipelineOf(projectB, 'reg34')
      const stageB = await stageOf(projectB, pipelineB, 'Етап Б', 1)
      const contactA = await contact()
      await deal({ contact: contactA })
      const contactB = await contact({ projectId: projectB })
      const dealB = await deal({
        contact: contactB,
        projectId: projectB,
        pipeline: pipelineB,
        stage: stageB,
      })
      await registration(
        dealB,
        contactB,
        { utmSource: 'facebook' },
        { id: projectB, pipeline: pipelineB },
      )
      const pair = [contactA, contactB]
      const byUtm = one('deal.registration.utmSource', 'eq', 'facebook')
      expect(await matching('contacts', pair, byUtm)).toEqual([])
      expect(await matching('contacts', pair, one('deal.registration.utmSource', 'empty'))).toEqual(
        [contactA],
      )
      expect(await matching('contacts', pair, byUtm, undefined, projectB)).toEqual([contactB])
    })
  })

  describe('изоляция проектов', () => {
    it('условия по связанным записям не видят строк другого проекта', async () => {
      const contactA = await contact()
      const orgA = await organization('Ізоляція А')
      await line(
        await deal({ contact: contactA, organization: orgA, title: 'Угода проекту' }),
        start,
      )
      await task({ type: callBack, contacts: [contactA], organization: orgA })
      await contact({ organization: orgA, language: 'uk' })
      const pipelineB = await pipelineOf(projectB, 'cob')
      const stageB = await stageOf(projectB, pipelineB, 'Етап Б', 1)
      const orgB = await organization('Ізоляція Б', projectB)
      const contactB = await contact({ projectId: projectB })
      await contact({ projectId: projectB, organization: orgB, language: 'uk' })
      const startB = await productOf(projectB, 'START')
      const dealB = await h.owner
        .insertInto('deal')
        .values({
          project_id: projectB,
          title: 'Угода проекту',
          pipeline_id: pipelineB,
          stage_id: stageB,
          amount: 0,
          currency: 'EUR',
          owner_id: admin.id,
          primary_contact_id: contactB,
          organization_id: orgB,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await line(dealB.id, startB, projectB)
      const typeB = await typeOf(projectB, 'Передзвонити')
      await task({ projectId: projectB, type: typeB, contacts: [contactB], organization: orgB })
      const byTitle = one('deal.title', 'contains', 'Угода проекту')
      const contacts = [contactA, contactB]
      const orgs = [orgA, orgB]
      expect(await matching('contacts', contacts, byTitle)).toEqual([contactA])
      expect(await matching('contacts', contacts, byTitle, undefined, projectB)).toEqual([contactB])
      expect(await matching('organizations', orgs, byTitle)).toEqual([orgA])
      expect(await matching('organizations', orgs, byTitle, undefined, projectB)).toEqual([orgB])
      // Тип задачи проекта A в контексте B не находит ничего.
      expect(
        await matching('contacts', contacts, one('task.type', 'eq', callBack), undefined, projectB),
      ).toEqual([])
      expect(
        await matching(
          'organizations',
          orgs,
          one('task.type', 'eq', callBack),
          undefined,
          projectB,
        ),
      ).toEqual([])
      // Товар и люди — тоже только своего проекта; товар A в контексте B не находит ничего.
      const byProduct = one('product.name', 'eq', 'START')
      expect(await matching('contacts', contacts, byProduct)).toEqual([contactA])
      expect(await matching('contacts', contacts, byProduct, undefined, projectB)).toEqual([
        contactB,
      ])
      expect(
        await matching('contacts', contacts, one('product', 'eq', start), undefined, projectB),
      ).toEqual([])
      const byPerson = one('contact.language', 'eq', 'uk')
      expect(await matching('organizations', orgs, byPerson)).toEqual([orgA])
      expect(await matching('organizations', orgs, byPerson, undefined, projectB)).toEqual([orgB])
    })
  })
})
