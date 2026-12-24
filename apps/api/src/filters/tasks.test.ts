import { withProject } from '@alpi/db'
import {
  type FilterGroup,
  parseFilter,
  ROLE_TEMPLATES,
  type RolePermissions,
  type RoleTemplateKey,
} from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TaskScopeRole } from '../tasks/scope.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { zonesOf } from '../time-zone/zones.ts'
import { compileFilter } from './compile.ts'

// Условия фильтра задач (тикет crm-filters/17): поля задачи, её сделки `deal.*`, любого контакта
// задачи `contact.*` и организации `organization.*` — на настоящем PostgreSQL, построитель — ролью
// приложения в контексте проекта (row-level security). Список задач и `filter_id` —
// apps/api/src/tasks/filter-id.test.ts. Имена и названия — вымышленные.

const KYIV = 'Europe/Kyiv'
/** 9 декабря 2026, среда, 12:00 по Киеву: «минулий тиждень» — 30 ноября … 6 декабря. */
const NOW = '2026-12-09T10:00:00Z'

interface SeedTask {
  type?: string
  subject?: string
  owner?: string
  deal?: string | null
  organization?: string | null
  contacts?: string[]
  /** Начало YYYY-MM-DD; по умолчанию 2026-12-10. */
  date?: string | null
  doneAt?: string
  busy?: 'busy' | 'free'
  projectId?: string
}

describe('условия фильтра задач (crm-filters/17)', () => {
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
  let counter = 0

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_filter_tasks')
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Задачі А')).id
    projectB = (await h.createProject(admin, 'Задачі Б')).id
    manager = await h.signIn()
    await h.addMember(projectA, manager.id, 'manager')
    callBack = await typeOf(projectA, 'Передзвонити')
    meeting = await typeOf(projectA, 'Встреча ✅')
    const created = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectA, code: 'tf1', name: 'Воронка задач', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    pipeline = created.id
    newLead = await stageOf(projectA, pipeline, 'Новий лід', 1)
    offer = await stageOf(projectA, pipeline, 'Пропозиція', 2)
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

  async function stageOf(projectId: string, pipelineId: string, name: string, position: number) {
    const row = await h.owner
      .insertInto('stage')
      .values({ project_id: projectId, pipeline_id: pipelineId, name, position })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  /** Контакт; `createdBy` — автор (контакт «свой» для него при охвате контактов «свои»). */
  async function contact(
    language: 'uk' | 'ru' | null,
    projectId = projectA,
    createdBy: string | null = null,
  ): Promise<string> {
    counter += 1
    const row = await h.owner
      .insertInto('contact')
      .values({
        project_id: projectId,
        first_name: `Клієнт${counter}`,
        language,
        created_by: createdBy,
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

  async function deal(stage: string, owner: string | null, title?: string): Promise<string> {
    counter += 1
    const row = await h.owner
      .insertInto('deal')
      .values({
        project_id: projectA,
        title: title ?? `Угода ${counter}`,
        pipeline_id: pipeline,
        stage_id: stage,
        amount: 0,
        currency: 'EUR',
        owner_id: owner,
        primary_contact_id: await contact(null),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  async function task(seed: SeedTask = {}): Promise<string> {
    counter += 1
    const projectId = seed.projectId ?? projectA
    const owner = seed.owner ?? admin.id
    const date = seed.date === undefined ? '2026-12-10' : seed.date
    const row = await h.owner
      .insertInto('task')
      .values({
        project_id: projectId,
        type_id: seed.type ?? callBack,
        subject: seed.subject ?? `Задача ${counter}`,
        start_date: date,
        end_date: date,
        owner_id: owner,
        deal_id: seed.deal ?? null,
        organization_id: seed.organization ?? null,
        busy: seed.busy ?? 'busy',
        created_by: owner,
        done_at: seed.doneAt ?? null,
        done_by: seed.doneAt ? owner : null,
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
   * id задач среди `among`, подходящих под фильтр `filter`: parseFilter и построитель ролью
   * приложения в контексте проекта; кто смотрит — администратор, если не сказано иное.
   */
  async function matching(
    among: readonly string[],
    filter: FilterGroup,
    who: { actorId: string; tasks: TaskScopeRole } = {
      actorId: admin.id,
      tasks: role('admin', admin.id),
    },
    projectId = projectA,
  ): Promise<string[]> {
    const parsed = parseFilter('tasks', filter)
    expect(parsed.ok, JSON.stringify(parsed)).toBe(true)
    if (!parsed.ok) return []
    const rows = await withProject(h.appDb, projectId, (trx) =>
      trx
        .selectFrom('task')
        .select('task.id')
        .where('task.id', 'in', [...among])
        .where(
          compileFilter('tasks', parsed.filter, {
            actorId: who.actorId,
            zones: zonesOf(KYIV, null),
            now: new Date(NOW),
            tasks: who.tasks,
          }),
        )
        .execute(),
    )
    return rows.map((row) => row.id).sort()
  }

  const sorted = (...ids: string[]) => [...ids].sort()

  it('«Тип = Передзвонити І Угода: етап = Новий лід»', async () => {
    const atLead = await deal(newLead, admin.id)
    const atOffer = await deal(offer, admin.id)
    const hit = await task({ deal: atLead })
    const otherType = await task({ deal: atLead, type: meeting })
    const otherStage = await task({ deal: atOffer })
    const noDeal = await task()
    const all = [hit, otherType, otherStage, noDeal]
    expect(
      await matching(all, {
        and: [
          { field: 'type', op: 'eq', value: callBack },
          { field: 'deal.stage', op: 'eq', value: newLead },
        ],
      }),
    ).toEqual([hit])
    // «Угода: етап — не Новий лід» — у задачи есть сделка на другом этапе.
    expect(
      await matching(all, { and: [{ field: 'deal.stage', op: 'neq', value: newLead }] }),
    ).toEqual([otherStage])
    // Сделка задачи — поле самой задачи.
    expect(await matching(all, { and: [{ field: 'deal', op: 'empty' }] })).toEqual([noDeal])
    expect(await matching(all, { and: [{ field: 'deal', op: 'eq', value: atOffer }] })).toEqual([
      otherStage,
    ])
  })

  it('«Контакт: мова = uk» — любой контакт задачи', async () => {
    const uk = await contact('uk')
    const ru = await contact('ru')
    const both = await task({ contacts: [ru, uk] })
    const onlyRu = await task({ contacts: [ru] })
    const nobody = await task()
    const all = [both, onlyRu, nobody]
    expect(
      await matching(all, { and: [{ field: 'contact.language', op: 'eq', value: 'uk' }] }),
    ).toEqual([both])
    // Люди задачи — связь: «є серед» и «без людей».
    expect(await matching(all, { and: [{ field: 'contact', op: 'in', value: [ru] }] })).toEqual(
      sorted(both, onlyRu),
    )
    expect(await matching(all, { and: [{ field: 'contact', op: 'empty' }] })).toEqual([nobody])
    expect(await matching(all, { and: [{ field: 'contact', op: 'neq', value: uk }] })).toEqual(
      sorted(onlyRu, nobody),
    )
  })

  it('«Організація: назва містить …» — без учёта регистра', async () => {
    const alpha = await organization('Альфа Груп')
    const beta = await organization('Бета')
    const atAlpha = await task({ organization: alpha })
    const atBeta = await task({ organization: beta })
    const without = await task()
    const all = [atAlpha, atBeta, without]
    expect(
      await matching(all, {
        and: [{ field: 'organization.name', op: 'contains', value: 'альфа' }],
      }),
    ).toEqual([atAlpha])
    expect(
      await matching(all, { and: [{ field: 'organization', op: 'eq', value: beta }] }),
    ).toEqual([atBeta])
    expect(await matching(all, { and: [{ field: 'organization', op: 'empty' }] })).toEqual([
      without,
    ])
  })

  it('дата «порожня» и «не порожня»; «раніше» и «пізніше» задачу без даты не находят (crm-tasks/16)', async () => {
    const early = await task({ date: '2026-12-01' })
    const late = await task({ date: '2026-12-20' })
    const undated = await task({ date: null })
    const all = [early, late, undated]
    for (const field of ['startDate', 'endDate']) {
      const run = (condition: object) =>
        matching(all, { and: [{ field, ...condition }] } as FilterGroup)
      expect(await run({ op: 'empty' }), field).toEqual([undated])
      expect(await run({ op: 'not_empty' }), field).toEqual(sorted(early, late))
      const day = '2026-12-10T00:00:00+02:00'
      expect(await run({ op: 'lt', value: day }), field).toEqual([early])
      expect(await run({ op: 'gt', value: day }), field).toEqual([late])
    }
  })

  it('«Дата виконання — минулий тиждень» — в поясе проекта', async () => {
    const lastWeek = await task({ doneAt: '2026-12-02T09:00:00Z' })
    // Понедельник прошлой недели, 00:30 по Киеву, — ещё прошлая неделя.
    const mondayStart = await task({ doneAt: '2026-11-29T22:30:00Z' })
    // Воскресенье позапрошлой недели, 23:30 по Киеву, — нет.
    const before = await task({ doneAt: '2026-11-29T21:30:00Z' })
    const thisWeek = await task({ doneAt: '2026-12-08T09:00:00Z' })
    const open = await task()
    const all = [lastWeek, mondayStart, before, thisWeek, open]
    expect(
      await matching(all, {
        and: [{ field: 'doneAt', op: 'eq', value: { relative: 'last_week' } }],
      }),
    ).toEqual(sorted(lastWeek, mondayStart))
    expect(await matching(all, { and: [{ field: 'done', op: 'eq', value: false }] })).toEqual([
      open,
    ])
  })

  it('поля задачи: тема, ответственный «я», занятость', async () => {
    const mine = await task({ subject: 'Передзвонити Олені', owner: manager.id, busy: 'free' })
    const theirs = await task({ subject: 'Надіслати КП' })
    const all = [mine, theirs]
    expect(
      await matching(all, {
        and: [{ field: 'subject', op: 'starts_with', value: 'передзвонити' }],
      }),
    ).toEqual([mine])
    expect(
      await matching(
        all,
        { and: [{ field: 'owner', op: 'eq', value: 'me' }] },
        {
          actorId: manager.id,
          tasks: role('manager', manager.id),
        },
      ),
    ).toEqual([mine])
    expect(await matching(all, { and: [{ field: 'busy', op: 'eq', value: 'free' }] })).toEqual([
      mine,
    ])
  })

  describe('сделка вне охвата сделок смотрящего', () => {
    it('условие по сделке — только по сделкам в охвате: чужая сделка как отсутствующая', async () => {
      // Менеджер видит все задачи (охват задач «все»), а сделки — только свои.
      const viewer = {
        actorId: manager.id,
        tasks: role('manager', manager.id, (p) => {
          p.scopes.tasks.read = 'all'
          p.scopes.deals.read = 'own'
        }),
      }
      const secret = await deal(newLead, admin.id, 'Таємна угода Омега')
      const own = await deal(newLead, manager.id, 'Своя угода')
      const onSecret = await task({ deal: secret, owner: manager.id })
      const onOwn = await task({ deal: own, owner: manager.id })
      const all = [onSecret, onOwn]
      // Название чужой сделки не подобрать перебором: ни «містить», ни «не містить».
      expect(
        await matching(
          all,
          { and: [{ field: 'deal.title', op: 'contains', value: 'Омега' }] },
          viewer,
        ),
      ).toEqual([])
      expect(
        await matching(
          all,
          { and: [{ field: 'deal.title', op: 'not_contains', value: 'Омега' }] },
          viewer,
        ),
      ).toEqual([onOwn])
      expect(
        await matching(all, { and: [{ field: 'deal.stage', op: 'eq', value: newLead }] }, viewer),
      ).toEqual([onOwn])
      // Администратор (охват сделок «все») находит обе.
      expect(
        await matching(all, { and: [{ field: 'deal.stage', op: 'eq', value: newLead }] }),
      ).toEqual(sorted(onSecret, onOwn))
      // Без права смотреть сделки — ни одной.
      expect(
        await matching(
          all,
          { and: [{ field: 'deal.stage', op: 'eq', value: newLead }] },
          {
            actorId: admin.id,
            tasks: role('admin', admin.id, (p) => {
              p.actions.deals = []
            }),
          },
        ),
      ).toEqual([])
    })
  })

  describe('контакт и организация вне охвата смотрящего', () => {
    /** Менеджер видит все задачи; контакты — только свои (созданные им или по своим сделкам). */
    const ownContacts = () => ({
      actorId: manager.id,
      tasks: role('manager', manager.id, (p) => {
        p.scopes.tasks.read = 'all'
        p.scopes.contacts.read = 'own'
      }),
    })

    it('чужой контакт задачи не находится ни одним оператором — и «не …», и «порожньо»', async () => {
      const foreign = await contact('uk')
      const foreignWithout = await contact(null)
      const own = await contact('uk', projectA, manager.id)
      const onForeign = await task({ contacts: [foreign] })
      const onForeignWithout = await task({ contacts: [foreignWithout] })
      const onOwn = await task({ contacts: [own] })
      const all = [onForeign, onForeignWithout, onOwn]
      const viewer = ownContacts()
      expect(
        await matching(
          all,
          { and: [{ field: 'contact.language', op: 'eq', value: 'uk' }] },
          viewer,
        ),
      ).toEqual([onOwn])
      expect(
        await matching(
          all,
          { and: [{ field: 'contact.name', op: 'contains', value: 'Клієнт' }] },
          viewer,
        ),
      ).toEqual([onOwn])
      expect(
        await matching(
          all,
          { and: [{ field: 'contact.name', op: 'not_contains', value: 'Олена' }] },
          viewer,
        ),
      ).toEqual([onOwn])
      expect(
        await matching(all, { and: [{ field: 'contact.language', op: 'empty' }] }, viewer),
      ).toEqual([])
      // Администратор (охват контактов «все») находит и чужие.
      expect(await matching(all, { and: [{ field: 'contact.language', op: 'empty' }] })).toEqual([
        onForeignWithout,
      ])
      // Сама связь «люди задачи» охвата контактов не требует: id людей — в ответе задачи.
      expect(
        await matching(all, { and: [{ field: 'contact', op: 'eq', value: foreign }] }, viewer),
      ).toEqual([onForeign])
    })

    it('без права смотреть контакты условие contact.* не находит ни одной задачи', async () => {
      const uk = await contact('uk', projectA, admin.id)
      const without = await contact(null, projectA, admin.id)
      const all = [await task({ contacts: [uk] }), await task({ contacts: [without] })]
      const viewer = {
        actorId: admin.id,
        tasks: role('admin', admin.id, (p) => {
          p.actions.contacts = []
        }),
      }
      for (const condition of [
        { field: 'contact.language', op: 'eq', value: 'uk' },
        { field: 'contact.language', op: 'empty' },
        { field: 'contact.name', op: 'not_contains', value: 'Олена' },
      ] as const) {
        expect(await matching(all, { and: [condition] }, viewer), condition.op).toEqual([])
      }
    })

    it('без права смотреть организации условие organization.* не находит ни одной задачи', async () => {
      const alpha = await organization('Альфа Без Прав')
      const all = [await task({ organization: alpha }), await task()]
      const viewer = {
        actorId: admin.id,
        tasks: role('admin', admin.id, (p) => {
          p.actions.organizations = []
        }),
      }
      for (const condition of [
        { field: 'organization.name', op: 'contains', value: 'Альфа' },
        { field: 'organization.name', op: 'not_contains', value: 'Бета' },
        { field: 'organization.address', op: 'empty' },
      ] as const) {
        expect(await matching(all, { and: [condition] }, viewer), condition.op).toEqual([])
      }
      // С правом «порожньо» — и задача без организации (как у организации сделки, тикет 16).
      expect(
        await matching(all, { and: [{ field: 'organization.address', op: 'empty' }] }),
      ).toEqual([...all].sort())
    })
  })

  describe('изоляция проектов', () => {
    it('условие по сделке не видит сделок другого проекта', async () => {
      const inA = await deal(newLead, admin.id, 'Угода проекту А')
      const taskA = await task({ deal: inA })
      const pipelineB = await h.owner
        .insertInto('pipeline')
        .values({ project_id: projectB, code: 'tfb', name: 'Воронка Б', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const stageB = await stageOf(projectB, pipelineB.id, 'Етап Б', 1)
      const contactB = await contact(null, projectB)
      const dealB = await h.owner
        .insertInto('deal')
        .values({
          project_id: projectB,
          title: 'Угода проекту Б',
          pipeline_id: pipelineB.id,
          stage_id: stageB,
          amount: 0,
          currency: 'EUR',
          owner_id: admin.id,
          primary_contact_id: contactB,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const typeB = await typeOf(projectB, 'Передзвонити')
      const taskB = await task({ projectId: projectB, deal: dealB.id, type: typeB })
      const both = [taskA, taskB]
      const byTitle = { and: [{ field: 'deal.title', op: 'contains', value: 'Угода проекту' }] }
      expect(await matching(both, byTitle as FilterGroup)).toEqual([taskA])
      expect(await matching(both, byTitle as FilterGroup, undefined, projectB)).toEqual([taskB])
      // Этап проекта A в контексте B не находит ничего.
      expect(
        await matching(
          both,
          { and: [{ field: 'deal.stage', op: 'eq', value: newLead }] },
          undefined,
          projectB,
        ),
      ).toEqual([])
    })
  })
})
