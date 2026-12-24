import { withProject } from '@alpi/db'
import {
  BUILTIN_FILTER_KEYS,
  BUILTIN_FILTERS,
  type BuiltinFilterKey,
  type FilterGroup,
  parseFilter,
  type SavedFilterResponse,
} from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { zonesOf } from '../time-zone/zones.ts'
import { compileFilter } from './compile.ts'

// Встроенные фильтры сделок (тикет crm-filters/06) на настоящем PostgreSQL: проект, созданный
// маршрутом POST /projects (public.create_project), получает четыре фильтра триггером миграции
// 0042_builtin_filters; условия её снимка совпадают с BUILTIN_FILTERS из packages/shared и
// отбирают те сделки, что описывает spec.md «Встроенные фильтры». Имена — вымышленные.

/** Часовой пояс проектов по умолчанию (migrations/0001_project_isolation.ts). */
const KYIV = 'Europe/Kyiv'

/** 4 декабря 2026, 00:30 по Киеву (UTC+2); по UTC ещё 3 декабря. */
const NOW = '2026-12-03T22:30:00.000Z'

interface Pipeline {
  id: string
  /** Этап со сроком неактивности 7 днів. */
  rotting: string
  /** Этап без срока. */
  plain: string
}

interface SeedDeal {
  stage?: 'rotting' | 'plain'
  status?: 'open' | 'won' | 'lost'
  createdAt?: string
  updatedAt?: string
  /** Задачи сделки: невыполненная, она же без даты, выполненная, невыполненная в корзине. */
  tasks?: ('open' | 'undated' | 'done' | 'deleted')[]
}

describe('встроенные фильтры сделок', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let projectA: string
  let projectB: string
  let lostReason: string
  let typeId: string
  let counter = 0

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_builtin_filters')
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Вбудовані А')).id
    projectB = (await h.createProject(admin, 'Вбудовані Б')).id
    const group = await h.owner
      .insertInto('lost_reason_group')
      .values({ project_id: projectA, name: 'Група', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    lostReason = (
      await h.owner
        .insertInto('lost_reason')
        .values({ project_id: projectA, group_id: group.id, name: 'Дорого' })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    // Стартовый тип задач проекта (migrations/0037_task_type_starter.ts).
    typeId = (
      await h.owner
        .selectFrom('task_type')
        .select('id')
        .where('project_id', '=', projectA)
        .executeTakeFirstOrThrow()
    ).id
  })

  afterAll(async () => {
    await h?.stop()
  })

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  /** Строки встроенных фильтров проекта по ключу — служебной ролью. */
  async function storedBuiltins(projectId: string) {
    return h.owner
      .selectFrom('saved_filter')
      .selectAll()
      .where('project_id', '=', projectId)
      .where('builtin_key', 'is not', null)
      .orderBy('builtin_key')
      .execute()
  }

  /** Условия встроенного фильтра `key` проекта A, как их хранит база. */
  async function storedConditions(key: BuiltinFilterKey): Promise<FilterGroup> {
    const row = await h.owner
      .selectFrom('saved_filter')
      .select('filter')
      .where('project_id', '=', projectA)
      .where('builtin_key', '=', key)
      .executeTakeFirstOrThrow()
    return row.filter as FilterGroup
  }

  async function createPipeline(): Promise<Pipeline> {
    counter += 1
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({
        project_id: projectA,
        code: `b${counter}`,
        name: `Воронка ${counter}`,
        position: counter,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const [rotting, plain] = await h.owner
      .insertInto('stage')
      .values([
        {
          project_id: projectA,
          pipeline_id: pipeline.id,
          name: 'Сім днів',
          position: 1,
          rotting_days: 7,
        },
        { project_id: projectA, pipeline_id: pipeline.id, name: 'Без строку', position: 2 },
      ])
      .returning('id')
      .execute()
    return { id: pipeline.id, rotting: rotting?.id ?? '', plain: plain?.id ?? '' }
  }

  /** Сделки прямо в базе (у каждой свой контакт); id — по порядку `deals`. */
  async function seed(pipeline: Pipeline, deals: SeedDeal[]): Promise<string[]> {
    const ids: string[] = []
    for (const deal of deals) {
      counter += 1
      const contact = await h.owner
        .insertInto('contact')
        .values({ project_id: projectA, first_name: `Клієнт${counter}`, last_name: 'Вигаданий' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const status = deal.status ?? 'open'
      const row = await h.owner
        .insertInto('deal')
        .values({
          project_id: projectA,
          title: `Угода ${counter}`,
          pipeline_id: pipeline.id,
          stage_id: deal.stage === 'plain' ? pipeline.plain : pipeline.rotting,
          amount: 0,
          owner_id: admin.id,
          primary_contact_id: contact.id,
          status,
          won_at: status === 'won' ? new Date(NOW) : null,
          lost_at: status === 'lost' ? new Date(NOW) : null,
          lost_reason_id: status === 'lost' ? lostReason : null,
          created_at: deal.createdAt ?? NOW,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      for (const task of deal.tasks ?? []) {
        await h.owner
          .insertInto('task')
          .values({
            project_id: projectA,
            type_id: typeId,
            subject: `Задача ${counter}`,
            start_date: task === 'undated' ? null : '2026-12-10',
            end_date: task === 'undated' ? null : '2026-12-10',
            owner_id: admin.id,
            deal_id: row.id,
            created_by: admin.id,
            done_at: task === 'done' ? new Date(NOW) : null,
            done_by: task === 'done' ? admin.id : null,
            deleted_at: task === 'deleted' ? new Date(NOW) : null,
            deleted_by: task === 'deleted' ? admin.id : null,
          })
          .execute()
      }
      // «Час оновлення» — последним: выполненная задача сама обновляет его (миграция 0040).
      await h.owner
        .updateTable('deal')
        .set({ updated_at: deal.updatedAt ?? NOW })
        .where('id', '=', row.id)
        .execute()
      ids.push(row.id)
    }
    return ids
  }

  /** Запрос «в момент» `now` (ISO, UTC): подменяются только часы Date. */
  async function at<T>(now: string, run: () => Promise<T>): Promise<T> {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(now))
    try {
      return await run()
    } finally {
      vi.useRealTimers()
    }
  }

  /**
   * id сделок воронки `pipeline`, которые отбирает встроенный фильтр `key` из базы (parseFilter
   * и построитель) в момент `now` в поясе проекта.
   */
  async function matching(pipeline: Pipeline, key: BuiltinFilterKey, now = NOW) {
    const parsed = parseFilter('deals', {
      and: [{ field: 'pipeline', op: 'eq', value: pipeline.id }, await storedConditions(key)],
    })
    expect(parsed.ok, JSON.stringify(parsed)).toBe(true)
    if (!parsed.ok) return []
    const filter = parsed.filter
    const rows = await at(now, () =>
      h.owner
        .selectFrom('deal')
        .select('deal.id')
        .where(
          compileFilter('deals', filter, {
            actorId: admin.id,
            zones: zonesOf(KYIV, null),
            now: new Date(now),
          }),
        )
        .execute(),
    )
    return rows.map((row) => row.id).sort()
  }

  const pick = (ids: string[], ...indexes: number[]) => indexes.map((i) => ids[i] ?? '').sort()

  describe('создание', () => {
    it('проект, созданный маршрутом, получает ровно четыре встроенных фильтра сделок с видимостью «проект»', async () => {
      const rows = await storedBuiltins(projectA)
      expect(rows.map((row) => row.builtin_key)).toEqual([...BUILTIN_FILTER_KEYS].sort())
      for (const row of rows) {
        expect(row, row.builtin_key ?? '').toMatchObject({
          entity: 'deals',
          visibility: 'project',
          owner_id: null,
          api_key_id: null,
          team_id: null,
        })
      }

      // Список фильтров администратора (тикет 29): все видимые по названию — личный «А…» первым,
      // стартовые не первыми; название — хранимое украинское, без перевода; администратор их
      // меняет; поля `builtin` в ответе нет.
      const own = await json<SavedFilterResponse>(
        await admin.api('POST', '/v1/filters', {
          project: projectA,
          body: {
            type: 'deals',
            name: 'А мій перший',
            visibility: 'personal',
            conditions: { and: [{ field: 'status', op: 'eq', value: 'open' }] },
          },
        }),
        201,
      )
      const listed = await json<SavedFilterResponse[]>(
        await admin.api('GET', '/v1/filters?type=deals', { project: projectA }),
      )
      expect(listed.map((f) => f.name)).toEqual([
        'А мій перший',
        'Застояні',
        'Старші трьох місяців',
        'Усі відкриті без задач',
        'Усі програні',
      ])
      expect(listed[0]?.id).toBe(own.id)
      const byId = new Map(rows.map((row) => [row.id, row]))
      const starters = listed.filter((f) => byId.has(f.id))
      expect(starters).toHaveLength(4)
      for (const filter of starters) {
        const key = byId.get(filter.id)?.builtin_key
        const constant = BUILTIN_FILTERS.find((item) => item.key === key)
        expect(filter, key ?? '').toMatchObject({
          type: 'deals',
          visibility: 'project',
          ownerId: null,
          apiKeyId: null,
          canEdit: true,
          name: constant?.name,
        })
        expect(filter).not.toHaveProperty('builtin')
      }
    })

    it('условия снимка миграции совпадают с константами packages/shared и проходят parseFilter', async () => {
      const rows = await storedBuiltins(projectA)
      for (const constant of BUILTIN_FILTERS) {
        const row = rows.find((item) => item.builtin_key === constant.key)
        expect(row?.name, constant.key).toBe(constant.name)
        expect(row?.filter, constant.key).toEqual(constant.conditions)
        expect(parseFilter('deals', row?.filter), constant.key).toEqual({
          ok: true,
          filter: constant.conditions,
        })
      }
    })
  })

  describe('условия на базе', () => {
    it('«Усі відкриті без задач» — только открытые без невыполненных задач', async () => {
      const pipeline = await createPipeline()
      const ids = await seed(pipeline, [
        {}, // 0: открыта, задач нет — да
        { tasks: ['open'] }, // 1: невыполненная задача — нет
        { tasks: ['done'] }, // 2: только выполненная — да
        { tasks: ['deleted'] }, // 3: невыполненная в корзине не считается — да
        { tasks: ['done', 'open'] }, // 4: есть невыполненная — нет
        { status: 'won' }, // 5: выиграна — нет
        { status: 'lost' }, // 6: проиграна — нет
        { tasks: ['undated'] }, // 7: задача есть, хоть и без даты — нет (crm-tasks/16)
      ])
      expect(await matching(pipeline, 'open_without_tasks')).toEqual(pick(ids, 0, 2, 3))
    })

    it('«Усі програні» — только проигранные', async () => {
      const pipeline = await createPipeline()
      const ids = await seed(pipeline, [
        {}, // 0
        { status: 'won' }, // 1
        { status: 'lost' }, // 2
        { status: 'lost', stage: 'plain', tasks: ['open'] }, // 3
      ])
      expect(await matching(pipeline, 'lost')).toEqual(pick(ids, 2, 3))
    })

    it('«Застояні» — открытая сделка этапа со сроком 7 днів, не обновлённая 8 дней; обновлённая вчера и этап без срока — нет', async () => {
      const pipeline = await createPipeline()
      const ago = (days: number) => new Date(Date.parse(NOW) - days * 86_400_000).toISOString()
      const ids = await seed(pipeline, [
        { updatedAt: ago(8) }, // 0: застояла — да
        { updatedAt: ago(1) }, // 1: обновлена вчера — нет
        { stage: 'plain', updatedAt: ago(400) }, // 2: этап без срока — нет
        { status: 'lost', updatedAt: ago(8) }, // 3: проиграна — нет
        { status: 'won', updatedAt: ago(8) }, // 4: выиграна — нет
      ])
      expect(await matching(pipeline, 'stale')).toEqual(pick(ids, 0))
    })

    it('«Старші трьох місяців» — создана раньше дня «3 місяці тому» в поясе проекта', async () => {
      const pipeline = await createPipeline()
      // В момент NOW по Киеву 4 декабря: «3 місяці тому» — 4 сентября, его полночь по Киеву
      // (UTC+3) — 3 сентября 21:00 UTC. По UTC «сегодня» было бы 3 декабря, граница — 3 сентября.
      const ids = await seed(pipeline, [
        { createdAt: '2026-09-03T20:59:00Z' }, // 0: 3 вер. 23:59 по Киеву — да
        { createdAt: '2026-09-03T21:00:00Z' }, // 1: 4 вер. 00:00 по Киеву — нет
        { createdAt: '2026-11-01T10:00:00Z' }, // 2: месяц назад — нет
        { createdAt: '2026-01-15T10:00:00Z' }, // 3: давно — да
        { createdAt: '2026-01-15T10:00:00Z', status: 'lost' }, // 4: давно, но проиграна — нет
        { createdAt: '2026-01-15T10:00:00Z', status: 'won' }, // 5: давно, но выиграна — нет
      ])
      expect(await matching(pipeline, 'older_than_3_months')).toEqual(pick(ids, 0, 3))
      // Сутками позже граница сдвигается на 5 сентября: сделка 1 тоже старше трёх месяцев.
      expect(await matching(pipeline, 'older_than_3_months', '2026-12-04T22:30:00.000Z')).toEqual(
        pick(ids, 0, 1, 3),
      )
    })
  })

  describe('изоляция проектов', () => {
    it('встроенные фильтры проекта A не видны в контексте B', async () => {
      const ofA = (await storedBuiltins(projectA)).map((row) => row.id)
      const ofB = (await storedBuiltins(projectB)).map((row) => row.id)
      expect(ofA).toHaveLength(4)
      expect(ofB).toHaveLength(4)

      // Ролью приложения в контексте B — только свои четыре, строк A нет даже по id.
      const visible = await withProject(h.appDb, projectB, (trx) =>
        trx.selectFrom('saved_filter').select('id').where('builtin_key', 'is not', null).execute(),
      )
      expect(visible.map((row) => row.id).sort()).toEqual([...ofB].sort())
      const foreign = await withProject(h.appDb, projectB, (trx) =>
        trx.selectFrom('saved_filter').select('id').where('id', 'in', ofA).execute(),
      )
      expect(foreign).toEqual([])

      // Через API: список проекта B без фильтров A, фильтр A по id в проекте B — 404.
      const listed = await json<SavedFilterResponse[]>(
        await admin.api('GET', '/v1/filters?type=deals', { project: projectB }),
      )
      expect(listed.map((f) => f.id).filter((id) => ofA.includes(id))).toEqual([])
      const res = await admin.api('GET', `/v1/filters/${ofA[0]}`, { project: projectB })
      expect(res.status).toBe(404)
    })
  })
})
