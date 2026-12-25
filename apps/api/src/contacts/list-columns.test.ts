import { withProject } from '@alpi/db'
import { fullPermissions, type RolePermissions } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createRole } from '../testing/api-key.ts'
import { zonesOf } from '../time-zone/zones.ts'
import { type ContactListPage, listContactsPage } from './list.ts'

// Колонки списка контактов как в Pipedrive (тикет crm-pipedrive-look/19) на настоящем
// PostgreSQL, API ходит ролью приложения: закрытые и открытые сделки, где контакт основной, дата
// ближайшей невыполненной задачи контакта — только сделки и задачи в охвате того, кто смотрит;
// считаются только запрошенные колонки; «Власник» — имя владельца и сортировка по нему; выгрузка
// CSV; страница на 50 строк — то же число запросов к базе, что на 5. Имена — выдуманные.

const q = (filter: unknown) => encodeURIComponent(JSON.stringify(filter))

describe('колонки списка контактов: сделки, следующая задача, «Власник»', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let manager: SignedInUser
  let colleague: SignedInUser
  let dealless: SignedInUser
  let projectA: string
  /** Воронки и их этапы: открытые сделки одного контакта — в разных воронках. */
  const funnels: { pipeline: string; stage: string }[] = []
  let taskType: string
  let counter = 0

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const get = (user: SignedInUser, path: string, project = projectA) =>
    user.api('GET', path, { project })

  async function contact(
    seed: { createdBy?: string; owner?: string | null; name?: string; projectId?: string } = {},
  ): Promise<string> {
    counter += 1
    const row = await h.owner
      .insertInto('contact')
      .values({
        project_id: seed.projectId ?? projectA,
        first_name: seed.name ?? `Клієнт ${counter}`,
        created_by: seed.createdBy ?? null,
        owner_id: seed.owner ?? null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  async function deal(seed: {
    contact: string
    owner: string | null
    status?: 'open' | 'won' | 'lost'
    deleted?: boolean
    archived?: boolean
    /** Номер воронки в `funnels`; нет — первая. */
    funnel?: number
  }): Promise<string> {
    counter += 1
    const status = seed.status ?? 'open'
    const funnel = funnels[seed.funnel ?? 0]
    if (!funnel) throw new Error(`нет воронки ${seed.funnel}`)
    const row = await h.owner
      .insertInto('deal')
      .values({
        project_id: projectA,
        title: `Угода ${counter}`,
        pipeline_id: funnel.pipeline,
        stage_id: funnel.stage,
        amount: 0,
        currency: 'EUR',
        owner_id: seed.owner,
        primary_contact_id: seed.contact,
        status,
        won_at: status === 'won' ? '2026-12-01T10:00:00Z' : null,
        lost_at: status === 'lost' ? '2026-12-01T10:00:00Z' : null,
        lost_reason_text: status === 'lost' ? 'Дорого' : null,
        archived_at: seed.archived ? '2026-12-02T10:00:00Z' : null,
        deleted_at: seed.deleted ? '2026-12-02T10:00:00Z' : null,
        deleted_by: seed.deleted ? admin.id : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  async function task(seed: {
    contacts: string[]
    owner: string
    /** null — задача без даты. */
    date: string | null
    time?: string
    done?: boolean
    deleted?: boolean
  }): Promise<string> {
    counter += 1
    const row = await h.owner
      .insertInto('task')
      .values({
        project_id: projectA,
        type_id: taskType,
        subject: `Задача ${counter}`,
        start_date: seed.date,
        start_time: seed.time ?? null,
        end_date: seed.date,
        end_time: seed.time ?? null,
        owner_id: seed.owner,
        busy: 'busy',
        created_by: seed.owner,
        done_at: seed.done ? '2026-12-01T10:00:00Z' : null,
        done_by: seed.done ? seed.owner : null,
        deleted_at: seed.deleted ? '2026-12-02T10:00:00Z' : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    for (const contactId of seed.contacts) {
      await h.owner
        .insertInto('task_contact')
        .values({ project_id: projectA, task_id: row.id, contact_id: contactId })
        .execute()
    }
    return row.id
  }

  /** Строки списка контактов по фильтру «имя начинается с `prefix`». */
  async function rows(user: SignedInUser, prefix: string, extra = '') {
    const filter = q({ and: [{ field: 'name', op: 'starts_with', value: prefix }] })
    const page = await json<ContactListPage>(
      await get(user, `/v1/contacts/list?sort=name:asc&filter=${filter}${extra}`),
    )
    return page.data
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_contact_list_columns')
    admin = await h.signIn('owner')
    manager = await h.signIn()
    colleague = await h.signIn()
    dealless = await h.signIn()
    projectA = (await h.createProject(admin, 'Колонки контактів')).id
    await h.addMember(projectA, manager.id, 'manager')
    await h.addMember(projectA, colleague.id, 'manager')
    // Только контакты: без «угоди: дивитись» и «задачі: дивитись».
    const contactsOnly = fullPermissions()
    contactsOnly.actions.deals = []
    contactsOnly.actions.tasks = []
    const role = await createRole(h, projectA, contactsOnly satisfies RolePermissions)
    await h.owner
      .insertInto('project_member')
      .values({ project_id: projectA, user_id: dealless.id, role_id: role })
      .execute()
    await h.owner
      .updateTable('user')
      .set({ name: 'Богдана Вигадана' })
      .where('id', '=', manager.id)
      .execute()
    await h.owner
      .updateTable('user')
      .set({ name: 'Арсен Тестовий' })
      .where('id', '=', colleague.id)
      .execute()
    for (const position of [1, 2, 3]) {
      const pipeline = (
        await h.owner
          .insertInto('pipeline')
          .values({
            project_id: projectA,
            code: `kc${position}`,
            name: `Воронка kc${position}`,
            position,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id
      const stage = (
        await h.owner
          .insertInto('stage')
          .values({ project_id: projectA, pipeline_id: pipeline, name: 'Новий лід', position: 1 })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id
      funnels.push({ pipeline, stage })
    }
    taskType = (
      await h.owner
        .selectFrom('task_type')
        .select('id')
        .where('project_id', '=', projectA)
        .orderBy('sort')
        .limit(1)
        .executeTakeFirstOrThrow()
    ).id
  }, 180_000)

  afterAll(async () => {
    await h?.stop()
  })

  describe('сделки и следующая задача', () => {
    let target: string
    let empty: string

    beforeAll(async () => {
      // Контакт менеджера (он автор — контакт в его охвате «свои»).
      target = await contact({ name: 'Числа Перший', createdBy: manager.id, owner: manager.id })
      empty = await contact({ name: 'Числа Другий', createdBy: manager.id })
      // Открытые: менеджера, коллеги (вне охвата «свои»), общей очереди.
      await deal({ contact: target, owner: manager.id })
      await deal({ contact: target, owner: colleague.id, funnel: 1 })
      await deal({ contact: target, owner: null, funnel: 2 })
      // Закрытые: выигранная менеджера, проигранная коллеги (вне охвата).
      await deal({ contact: target, owner: manager.id, status: 'won' })
      await deal({ contact: target, owner: colleague.id, status: 'lost' })
      // Не считаются никем: в архиве — открытая и выигранная, как в списке сделок по умолчанию
      // (решение оркестратора, подтвердить с владельцем); в корзине; слитая с другой сделкой;
      // контакт — только участник, не основной.
      await deal({ contact: target, owner: manager.id, archived: true })
      await deal({ contact: target, owner: manager.id, status: 'won', archived: true })
      await deal({ contact: target, owner: manager.id, deleted: true })
      const other = await contact({ createdBy: manager.id })
      const shared = await deal({ contact: other, owner: manager.id })
      await h.owner
        .insertInto('deal_participant')
        .values({ project_id: projectA, deal_id: shared, contact_id: target })
        .execute()
      const merged = await deal({ contact: target, owner: manager.id, status: 'won' })
      await h.owner
        .updateTable('deal')
        .set({ merged_into_id: shared, merged_at: '2026-12-03T10:00:00Z' })
        .where('id', '=', merged)
        .execute()
      // Задачи контакта: выполненная и удалённая — раньше всех, но не считаются; задача коллеги —
      // раньше задачи менеджера, но вне охвата задач менеджера.
      await task({ contacts: [target], owner: manager.id, date: '2026-12-01', done: true })
      await task({ contacts: [target], owner: manager.id, date: '2026-12-02', deleted: true })
      await task({ contacts: [target], owner: colleague.id, date: '2026-12-05' })
      await task({ contacts: [target], owner: manager.id, date: '2026-12-08', time: '15:30' })
      await task({ contacts: [target, empty], owner: manager.id, date: '2026-12-20' })
      // Задача другого контакта — не задача этого.
      await task({ contacts: [other], owner: manager.id, date: '2026-11-20' })
    })

    it('администратор (охват «все»): все сделки и ближайшая задача', async () => {
      // По имени: «Другий» раньше «Перший».
      const [second, first] = await rows(admin, 'Числа')
      expect(first).toMatchObject({ id: target, closedDeals: 2, openDeals: 3 })
      expect(first?.nextTaskDate).toBe('2026-12-05')
      expect(second).toMatchObject({ id: empty, closedDeals: 0, openDeals: 0 })
      expect(second?.nextTaskDate).toBe('2026-12-20')
    })

    it('менеджер с охватом «свои»: сделки и задачи коллеги не считаются', async () => {
      const [first] = await rows(manager, 'Числа Перший')
      // Открытые: своя и общей очереди; закрытые: своя выигранная.
      expect(first).toMatchObject({ id: target, closedDeals: 1, openDeals: 2 })
      expect(first?.nextTaskDate).toBe('2026-12-08')
    })

    it('только задача без даты: дата пуста, но признак и выгрузка говорят «без даты»', async () => {
      const lonely = await contact({ name: 'Бездатний' })
      await task({ contacts: [lonely], owner: admin.id, date: null })
      // Рядом с датой задача без даты ближайшей не становится.
      await task({ contacts: [target], owner: admin.id, date: null })
      const [row] = await rows(admin, 'Бездатний')
      expect(row).toMatchObject({ id: lonely, nextTaskDate: null, nextTaskUndated: true })
      const [first] = await rows(admin, 'Числа Перший')
      expect(first?.nextTaskDate).toBe('2026-12-05')
      expect(first).not.toHaveProperty('nextTaskUndated')

      const filter = q({ and: [{ field: 'name', op: 'starts_with', value: 'Бездатний' }] })
      for (const [lang, cell] of [
        ['uk', 'Без дати'],
        ['ru', 'Без даты'],
      ]) {
        const res = await get(
          admin,
          `/v1/contacts/export.csv?columns=nextTaskDate&lang=${lang}&filter=${filter}`,
        )
        expect((await res.text()).trim().split(/\r?\n/)[1]).toBe(cell)
      }
    })

    it('без права смотреть сделки и задачи: ни одной сделки и задачи', async () => {
      const [first] = await rows(dealless, 'Числа Перший')
      expect(first).toMatchObject({ id: target, closedDeals: 0, openDeals: 0, nextTaskDate: null })
    })

    it('считаются только запрошенные колонки', async () => {
      const [only] = await rows(admin, 'Числа Перший', '&columns=name,openDeals')
      expect(only?.openDeals).toBe(3)
      expect(only).not.toHaveProperty('closedDeals')
      expect(only).not.toHaveProperty('nextTaskDate')
      const [none] = await rows(admin, 'Числа Перший', '&columns=name,owner')
      expect(none).not.toHaveProperty('openDeals')
      expect(none).not.toHaveProperty('closedDeals')
      expect(none).not.toHaveProperty('nextTaskDate')
      // Владелец — всегда, тем же запросом.
      expect(none?.ownerName).toBe('Богдана Вигадана')
      const [task] = await rows(admin, 'Числа Перший', '&columns=nextTaskDate')
      expect(task?.nextTaskDate).toBe('2026-12-05')
      expect(task).not.toHaveProperty('openDeals')
    })

    it('неизвестная колонка в columns — 400', async () => {
      const res = await get(admin, '/v1/contacts/list?columns=name,dealsWon')
      expect(res.status).toBe(400)
    })

    it('выгрузка CSV: колонки сделок, задачи и «Власник»', async () => {
      const filter = q({ and: [{ field: 'name', op: 'starts_with', value: 'Числа' }] })
      const res = await get(
        admin,
        `/v1/contacts/export.csv?columns=name,closedDeals,openDeals,nextTaskDate,owner&sort=name:asc&filter=${filter}`,
      )
      expect(res.status).toBe(200)
      const lines = (await res.text()).replace(/^﻿/, '').trim().split(/\r?\n/)
      expect(lines).toEqual([
        "Ім'я,Закриті угоди,Відкриті угоди,Дата наступної задачі,Власник",
        'Числа Другий,0,0,2026-12-20,',
        'Числа Перший,2,3,2026-12-05,Богдана Вигадана',
      ])
      const ru = await get(
        admin,
        `/v1/contacts/export.csv?columns=closedDeals,openDeals,nextTaskDate,owner&lang=ru&filter=${filter}`,
      )
      expect((await ru.text()).replace(/^﻿/, '').split(/\r?\n/)[0]).toBe(
        'Закрытые сделки,Открытые сделки,Дата следующей задачи,Владелец',
      )
    })
  })

  describe('колонка «Власник»', () => {
    it('имя владельца, без владельца — null; сортировка по имени владельца', async () => {
      const withManager = await contact({
        name: 'Власник 1',
        createdBy: admin.id,
        owner: manager.id,
      })
      const withColleague = await contact({
        name: 'Власник 2',
        createdBy: admin.id,
        owner: colleague.id,
      })
      const without = await contact({ name: 'Власник 3', createdBy: admin.id })
      const filter = q({ and: [{ field: 'name', op: 'starts_with', value: 'Власник' }] })
      const asc = await json<ContactListPage>(
        await get(admin, `/v1/contacts/list?sort=owner:asc&filter=${filter}`),
      )
      expect(asc.data.map((row) => [row.id, row.ownerId, row.ownerName])).toEqual([
        [without, null, null],
        [withColleague, colleague.id, 'Арсен Тестовий'],
        [withManager, manager.id, 'Богдана Вигадана'],
      ])
      const desc = await json<ContactListPage>(
        await get(admin, `/v1/contacts/list?sort=owner:desc&filter=${filter}`),
      )
      expect(desc.data.map((row) => row.id)).toEqual([withManager, withColleague, without])
      // Курсор по имени владельца: по одной строке — те же три по порядку.
      const ids: string[] = []
      let cursor: string | null = null
      do {
        const next: ContactListPage = await json<ContactListPage>(
          await get(
            admin,
            `/v1/contacts/list?limit=1&sort=owner:asc&filter=${filter}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
          ),
        )
        ids.push(...next.data.map((row) => row.id))
        cursor = next.next_cursor
      } while (cursor !== null)
      expect(ids).toEqual([without, withColleague, withManager])
    })
  })

  it('страница на 50 строк — столько же запросов к базе, сколько на 5', async () => {
    const projectC = (await h.createProject(admin, 'Колонки контактів В')).id
    const contacts = await h.owner
      .insertInto('contact')
      .values(
        Array.from({ length: 50 }, (_, i) => ({
          project_id: projectC,
          first_name: `Контакт ${String(i).padStart(2, '0')}`,
          owner_id: i % 2 === 0 ? admin.id : null,
        })),
      )
      .returning('id')
      .execute()
    const pipelineC = (
      await h.owner
        .insertInto('pipeline')
        .values({ project_id: projectC, code: 'kc9', name: 'Воронка kc9', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    const stageC = (
      await h.owner
        .insertInto('stage')
        .values({ project_id: projectC, pipeline_id: pipelineC, name: 'Новий лід', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    const typeC = (
      await h.owner
        .selectFrom('task_type')
        .select('id')
        .where('project_id', '=', projectC)
        .limit(1)
        .executeTakeFirstOrThrow()
    ).id
    await h.owner
      .insertInto('deal')
      .values(
        contacts.map((row, i) => ({
          project_id: projectC,
          title: `Угода ${i}`,
          pipeline_id: pipelineC,
          stage_id: stageC,
          amount: 0,
          currency: 'EUR',
          owner_id: admin.id,
          primary_contact_id: row.id,
        })),
      )
      .execute()
    const tasks = await h.owner
      .insertInto('task')
      .values(
        contacts.map((_, i) => ({
          project_id: projectC,
          type_id: typeC,
          subject: `Задача ${i}`,
          start_date: '2026-12-10',
          end_date: '2026-12-10',
          owner_id: admin.id,
          busy: 'busy',
          created_by: admin.id,
        })),
      )
      .returning('id')
      .execute()
    await h.owner
      .insertInto('task_contact')
      .values(
        tasks.map((row, i) => ({
          project_id: projectC,
          task_id: row.id,
          contact_id: contacts[i]?.id ?? '',
        })),
      )
      .execute()
    let queries = 0
    const counting = h.appDb.withPlugin({
      transformQuery: (args) => {
        queries += 1
        return args.node
      },
      transformResult: async (args) => args.result,
    })
    const countFor = async (limit: number) => {
      queries = 0
      const page = await withProject(counting, projectC, (trx) =>
        listContactsPage(
          {
            db: trx,
            projectId: projectC,
            actorId: admin.id,
            scope: 'all',
            viewer: { userId: admin.id, teamUserIds: [], pipelines: 'all' },
            permissions: fullPermissions(),
          },
          {
            filter: undefined,
            custom: [],
            zones: zonesOf('Europe/Kyiv', null),
            sort: { column: 'name', direction: 'asc' },
            limit,
            counted: ['closedDeals', 'openDeals', 'nextTaskDate'],
          },
        ),
      )
      expect(page.data).toHaveLength(limit)
      expect(
        page.data.every((row) => row.openDeals === 1 && row.nextTaskDate === '2026-12-10'),
      ).toBe(true)
      return queries
    }
    expect(await countFor(50)).toBe(await countFor(5))
  })
})
