import { withProject } from '@alpi/db'
import {
  type ConditionEntity,
  type FilterGroup,
  parseFilter,
  ROLE_TEMPLATES,
  type RoleTemplateKey,
} from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TaskScopeRole } from '../tasks/scope.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { compileFilter } from './compile.ts'

// Условие «Мітки» (тикет crm-pipedrive-look/44) на настоящем PostgreSQL: восемь операторов поля с
// несколькими вариантами по строкам deal_label_link (migrations/0050_deal_labels.ts), то же
// условие через `deal.` в фильтрах контактов, организаций и задач, удалённая метка и изоляция
// проектов. Построитель — ролью приложения в контексте проекта (row-level security). Названия
// меток и имена — вымышленные.

const KYIV = 'Europe/Kyiv'
const NOW = '2026-12-09T10:00:00Z'

/** Таблица строки фильтра сущности в запросе. */
const TABLE = {
  deals: 'deal',
  contacts: 'contact',
  organizations: 'organization',
  tasks: 'task',
} as const

describe('условие «Мітки» (crm-pipedrive-look/44)', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let projectA: string
  let projectB: string
  let counter = 0

  /** Метки проекта A: «Гаряча», «Назначена встреча», «VIP»; метка проекта B. */
  let hot: string
  let meeting: string
  let vip: string
  let foreign: string
  /** Метка, которую удалили после того, как она стояла на сделке. */
  let removed: string

  /** Сделки проекта A по набору меток. */
  const deal = { none: '', hot: '', hotMeeting: '', all: '', meeting: '', vip: '' }
  /** Основной контакт каждой сделки. */
  const contactOf: Record<keyof typeof deal, string> = { ...deal }
  /** Организация со сделкой «Гаряча», организация со сделкой без меток. */
  let orgHot: string
  let orgNone: string
  /** Задачи сделок «Назначена встреча» и без меток, задача без сделки. */
  let taskMeeting: string
  let taskNone: string
  let taskWithoutDeal: string
  /** Сделка проекта B с меткой проекта B. */
  let dealB: string

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_filter_labels')
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Мітки А')).id
    projectB = (await h.createProject(admin, 'Мітки Б')).id

    hot = await label(projectA, 'Гаряча')
    meeting = await label(projectA, 'Назначена встреча')
    vip = await label(projectA, 'VIP')
    removed = await label(projectA, 'Тимчасова')
    foreign = await label(projectB, 'Гаряча')

    const pipelineA = await pipelineOf(projectA)
    orgHot = await organization(projectA, 'Альфа')
    orgNone = await organization(projectA, 'Бета')
    const sets: Record<keyof typeof deal, string[]> = {
      none: [],
      hot: [hot],
      hotMeeting: [hot, meeting],
      all: [hot, meeting, vip],
      meeting: [meeting, removed],
      vip: [vip],
    }
    for (const key of Object.keys(sets) as (keyof typeof deal)[]) {
      contactOf[key] = await contact(projectA)
      const organizationId = key === 'hot' ? orgHot : key === 'none' ? orgNone : null
      deal[key] = await insertDeal(projectA, pipelineA, contactOf[key], organizationId)
      for (const labelId of sets[key]) await link(projectA, deal[key], labelId)
    }
    // Метку удалили после сохранения фильтра: связи уходят каскадом (migrations/0050).
    await h.owner.deleteFrom('deal_label').where('id', '=', removed).execute()

    const type = await taskTypeOf(projectA)
    taskMeeting = await task(projectA, type, deal.meeting)
    taskNone = await task(projectA, type, deal.none)
    taskWithoutDeal = await task(projectA, type, null)

    const pipelineB = await pipelineOf(projectB)
    dealB = await insertDeal(projectB, pipelineB, await contact(projectB), null)
    await link(projectB, dealB, foreign)
  })

  afterAll(async () => {
    await h?.stop()
  })

  async function label(projectId: string, name: string): Promise<string> {
    counter += 1
    const row = await h.owner
      .insertInto('deal_label')
      .values({ project_id: projectId, name, color: 'green', position: counter })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  async function link(projectId: string, dealId: string, labelId: string) {
    await h.owner
      .insertInto('deal_label_link')
      .values({ project_id: projectId, deal_id: dealId, label_id: labelId, created_by: admin.id })
      .execute()
  }

  async function pipelineOf(projectId: string): Promise<{ id: string; stage: string }> {
    counter += 1
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({
        project_id: projectId,
        code: `lb${counter}`,
        name: `Воронка ${counter}`,
        position: 1,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: projectId, pipeline_id: pipeline.id, name: 'Новий лід', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { id: pipeline.id, stage: stage.id }
  }

  async function contact(projectId: string): Promise<string> {
    counter += 1
    const row = await h.owner
      .insertInto('contact')
      .values({ project_id: projectId, first_name: `Клієнт${counter}`, last_name: 'Вигаданий' })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  async function organization(projectId: string, name: string): Promise<string> {
    const row = await h.owner
      .insertInto('organization')
      .values({ project_id: projectId, name })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  async function insertDeal(
    projectId: string,
    pipeline: { id: string; stage: string },
    contactId: string,
    organizationId: string | null,
  ): Promise<string> {
    counter += 1
    const row = await h.owner
      .insertInto('deal')
      .values({
        project_id: projectId,
        title: `Угода ${counter}`,
        pipeline_id: pipeline.id,
        stage_id: pipeline.stage,
        amount: 0,
        currency: 'EUR',
        owner_id: admin.id,
        primary_contact_id: contactId,
        organization_id: organizationId,
        status: 'open',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  async function taskTypeOf(projectId: string): Promise<string> {
    const row = await h.owner
      .selectFrom('task_type')
      .select('id')
      .where('project_id', '=', projectId)
      .orderBy('sort')
      .executeTakeFirstOrThrow()
    return row.id
  }

  async function task(projectId: string, typeId: string, dealId: string | null) {
    counter += 1
    const row = await h.owner
      .insertInto('task')
      .values({
        project_id: projectId,
        type_id: typeId,
        subject: `Задача ${counter}`,
        start_date: '2026-12-10',
        end_date: '2026-12-10',
        owner_id: admin.id,
        deal_id: dealId,
        busy: 'busy',
        created_by: admin.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  function adminRole(key: RoleTemplateKey = 'admin'): TaskScopeRole {
    const template = ROLE_TEMPLATES.find((t) => t.key === key)
    if (!template) throw new Error(`нет шаблона роли ${key}`)
    return {
      permissions: structuredClone(template.permissions),
      viewer: { userId: admin.id, teamUserIds: [] },
    }
  }

  /** id записей `entity` проекта `projectId`, подходящих под условие: parseFilter и построитель. */
  async function matching(
    entity: ConditionEntity,
    condition: { field: string; op: string; value?: unknown },
    projectId = projectA,
  ): Promise<string[]> {
    const parsed = parseFilter(entity, { and: [condition] } as FilterGroup)
    expect(parsed.ok, JSON.stringify(parsed)).toBe(true)
    if (!parsed.ok) return []
    const table = TABLE[entity]
    const where = compileFilter(entity, parsed.filter, {
      actorId: admin.id,
      timezone: KYIV,
      now: new Date(NOW),
      tasks: adminRole(),
    })
    const rows = await withProject(h.appDb, projectId, (trx) =>
      trx.selectFrom(table).select(`${table}.id as id`).where(where).execute(),
    )
    return rows.map((row) => row.id).sort()
  }

  const sorted = (...ids: string[]) => [...ids].sort()
  const deals = (...keys: (keyof typeof deal)[]) => sorted(...keys.map((key) => deal[key]))
  const contacts = (...keys: (keyof typeof deal)[]) => sorted(...keys.map((k) => contactOf[k]))
  const labels = (op: string, value?: unknown) =>
    matching(
      'deals',
      value === undefined ? { field: 'labels', op } : { field: 'labels', op, value },
    )

  describe('фильтр сделок: восемь операторов', () => {
    it('«є Гаряча, Назначена встреча» (eq) — ровно этот набор, порядок не важен', async () => {
      expect(await labels('eq', [hot, meeting])).toEqual(deals('hotMeeting'))
      expect(await labels('eq', [meeting, hot])).toEqual(deals('hotMeeting'))
      expect(await labels('eq', [vip])).toEqual(deals('vip'))
    })

    it('«не є Гаряча, Назначена встреча» (neq) — все, у кого набор другой, и без меток', async () => {
      expect(await labels('neq', [hot, meeting])).toEqual(
        deals('none', 'hot', 'all', 'meeting', 'vip'),
      )
    })

    it('«є будь-яка з» (in) — хотя бы одна из меток', async () => {
      expect(await labels('in', [hot])).toEqual(deals('hot', 'hotMeeting', 'all'))
      expect(await labels('in', [meeting, vip])).toEqual(
        deals('hotMeeting', 'all', 'meeting', 'vip'),
      )
    })

    it('«є всі» (contains) — все указанные метки, другие не мешают', async () => {
      expect(await labels('contains', [hot, meeting])).toEqual(deals('hotMeeting', 'all'))
      expect(await labels('contains', [vip])).toEqual(deals('all', 'vip'))
    })

    it('«немає всіх» (not_contains) — нет хотя бы одной из указанных', async () => {
      expect(await labels('not_contains', [hot, meeting])).toEqual(
        deals('none', 'hot', 'meeting', 'vip'),
      )
    })

    it('«немає жодної з» (not_in) — ни одной из меток, и сделки без меток', async () => {
      expect(await labels('not_in', [hot])).toEqual(deals('none', 'meeting', 'vip'))
    })

    it('«порожньо» и «не порожньо»', async () => {
      expect(await labels('empty')).toEqual(deals('none'))
      expect(await labels('not_empty')).toEqual(deals('hot', 'hotMeeting', 'all', 'meeting', 'vip'))
    })

    it('условие «Мітки» в группе с другим условием', async () => {
      const parsed = parseFilter('deals', {
        or: [
          { field: 'labels', op: 'eq', value: [vip] },
          { field: 'labels', op: 'empty' },
        ],
      })
      expect(parsed.ok).toBe(true)
      if (!parsed.ok) return
      const where = compileFilter('deals', parsed.filter, {
        actorId: admin.id,
        timezone: KYIV,
        now: new Date(NOW),
      })
      const rows = await withProject(h.appDb, projectA, (trx) =>
        trx.selectFrom('deal').select('deal.id as id').where(where).execute(),
      )
      expect(rows.map((r) => r.id).sort()).toEqual(deals('none', 'vip'))
    })
  })

  describe('удалённая после сохранения фильтра метка', () => {
    it('условие не падает, а не совпадает: «є», «є всі», «є будь-яка з» — ни одной сделки', async () => {
      expect(await labels('in', [removed])).toEqual([])
      expect(await labels('contains', [removed])).toEqual([])
      expect(await labels('eq', [removed])).toEqual([])
      // Сделка «Назначена встреча» несла и удалённую метку: набор с ней ей больше не равен.
      expect(await labels('eq', [meeting, removed])).toEqual([])
      expect(await labels('eq', [meeting])).toEqual(deals('meeting'))
      expect(await labels('contains', [meeting, removed])).toEqual([])
      // С живой меткой в том же списке «є будь-яка з» находит по ней.
      expect(await labels('in', [vip, removed])).toEqual(deals('all', 'vip'))
    })

    it('«немає жодної з» удалённой — все сделки', async () => {
      expect(await labels('not_in', [removed])).toEqual(
        deals('none', 'hot', 'hotMeeting', 'all', 'meeting', 'vip'),
      )
    })
  })

  describe('через `deal.` в фильтрах контактов, организаций и задач', () => {
    it('фильтр контактов «Угода: мітки — є будь-яка з Гаряча» — люди сделок с этой меткой', async () => {
      expect(await matching('contacts', { field: 'deal.labels', op: 'in', value: [hot] })).toEqual(
        contacts('hot', 'hotMeeting', 'all'),
      )
    })

    it('фильтр контактов «Угода: мітки — порожньо» — ни у одной сделки контакта нет меток', async () => {
      const found = await matching('contacts', { field: 'deal.labels', op: 'empty' })
      expect(found).toContain(contactOf.none)
      for (const key of ['hot', 'hotMeeting', 'all', 'meeting', 'vip'] as const) {
        expect(found, key).not.toContain(contactOf[key])
      }
    })

    it('фильтр организаций «Угода: мітки — є всі Гаряча»', async () => {
      expect(
        await matching('organizations', { field: 'deal.labels', op: 'contains', value: [hot] }),
      ).toEqual([orgHot])
      expect(await matching('organizations', { field: 'deal.labels', op: 'empty' })).toEqual(
        sorted(orgNone),
      )
    })

    it('фильтр задач «Угода: мітки — є Назначена встреча»', async () => {
      expect(await matching('tasks', { field: 'deal.labels', op: 'eq', value: [meeting] })).toEqual(
        [taskMeeting],
      )
      // Задача без сделки не отвечает ни одним оператором — как будто сделки нет.
      const notIn = await matching('tasks', { field: 'deal.labels', op: 'not_in', value: [hot] })
      expect(notIn).toEqual(sorted(taskMeeting, taskNone))
      expect(notIn).not.toContain(taskWithoutDeal)
    })
  })

  describe('изоляция проектов', () => {
    it('метка проекта A в контексте проекта B ничего не находит', async () => {
      for (const op of ['eq', 'contains', 'in']) {
        expect(
          await matching('deals', { field: 'labels', op, value: [hot] }, projectB),
          op,
        ).toEqual([])
      }
      // Своя метка проекта B — находит свою сделку.
      expect(
        await matching('deals', { field: 'labels', op: 'in', value: [foreign] }, projectB),
      ).toEqual([dealB])
    })

    it('метка проекта B в контексте проекта A ничего не находит, «порожньо» её строк не видит', async () => {
      expect(await labels('in', [foreign])).toEqual([])
      expect(await labels('eq', [foreign])).toEqual([])
      expect(await labels('empty')).toEqual(deals('none'))
    })

    it('условие проверяет project_id строки связи, а не только RLS: служебной ролью — то же', async () => {
      // Служебная роль (владелец таблиц) RLS обходит: чужие связи отсекает равенство project_id.
      const parsed = parseFilter('deals', {
        and: [{ field: 'labels', op: 'in', value: [foreign] }],
      })
      expect(parsed.ok).toBe(true)
      if (!parsed.ok) return
      const where = compileFilter('deals', parsed.filter, {
        actorId: admin.id,
        timezone: KYIV,
        now: new Date(NOW),
      })
      const rows = await h.owner
        .selectFrom('deal')
        .select('deal.id as id')
        .where('deal.project_id', '=', projectA)
        .where(where)
        .execute()
      expect(rows).toEqual([])
    })
  })

  describe('API: сохранённый фильтр', () => {
    async function create(conditions: unknown): Promise<Response> {
      return admin.api('POST', '/v1/filters', {
        project: projectA,
        body: { type: 'deals', name: `Мітки ${++counter}`, visibility: 'personal', conditions },
      })
    }

    it('неизвестный оператор и не-uuid значение — 400 INVALID_FILTER с путём', async () => {
      for (const [condition, path] of [
        [{ field: 'labels', op: 'starts_with', value: [hot] }, 'conditions.and.0.op'],
        [{ field: 'labels', op: 'in', value: ['Гаряча'] }, 'conditions.and.0.value'],
        [{ field: 'labels', op: 'eq', value: hot }, 'conditions.and.0.value'],
      ] as const) {
        const res = await create({ and: [condition] })
        const body = (await res.json()) as { code?: string; details?: { path?: string } }
        expect(res.status, JSON.stringify(condition)).toBe(400)
        expect(body).toMatchObject({ code: 'INVALID_FILTER', details: { path } })
      }
    })

    it('фильтр с «Мітки» сохраняется и применяется к списку сделок', async () => {
      const res = await create({
        and: [{ field: 'labels', op: 'contains', value: [hot, meeting] }],
      })
      expect(res.status, await res.clone().text()).toBe(201)
      const saved = (await res.json()) as { id: string }
      const list = await admin.api('GET', `/v1/deals?filter_id=${saved.id}&limit=100`, {
        project: projectA,
      })
      const text = await list.text()
      expect(list.status, text).toBe(200)
      const ids = (JSON.parse(text) as { data: { id: string }[] }).data.map((d) => d.id).sort()
      expect(ids).toEqual(deals('hotMeeting', 'all'))
    })
  })
})
