import { randomUUID } from 'node:crypto'
import {
  FILTER_ENTITIES,
  FILTER_FIELDS,
  FILTER_OPERATORS,
  type FilterFieldSpec,
  type FilterGroup,
  type FilterOperator,
  type ListCount,
  operatorsOf,
  parseFilter,
  ROLE_TEMPLATES,
  type SavedFilterResponse,
  STARTER_VALUES,
  VALUELESS_OPERATORS,
} from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ContactListPage } from '../contacts/list.ts'
import type { DealsPage } from '../deals/board.ts'
import type { OrganizationListPage } from '../organizations/list.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { zonesOf } from '../time-zone/zones.ts'
import { compileFilter, dealRottenSinceSql } from './compile.ts'

/** Часовой пояс проектов по умолчанию (migrations/0001_project_isolation.ts). */
const KYIV = 'Europe/Kyiv'

// Списки, фильтры и сохранённые фильтры (тикет crm-deals/12) на настоящем PostgreSQL: API ходит
// ролью приложения (без BYPASSRLS). Имена — вымышленные.

interface Pipeline {
  id: string
  stages: string[]
}

describe('списки и фильтры', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let manager: SignedInUser
  let colleague: SignedInUser
  let teamlead: SignedInUser
  let teamMember: SignedInUser
  let otherTeamMember: SignedInUser
  let projectA: string
  let projectB: string
  let teamId: string
  let otherTeamId: string
  let counter = 0

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_lists')
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Списки А')).id
    projectB = (await h.createProject(admin, 'Списки Б')).id
    manager = await h.signIn()
    colleague = await h.signIn()
    teamlead = await h.signIn()
    teamMember = await h.signIn()
    await h.addMember(projectA, manager.id, 'manager')
    await h.addMember(projectA, colleague.id, 'manager')
    await h.addMember(projectA, teamlead.id, 'teamlead')
    await h.addMember(projectA, teamMember.id, 'manager')
    // Команда тимлида: он сам и teamMember (тимлид состоит в своей команде).
    teamId = await h.owner.transaction().execute(async (trx) => {
      const team = await trx
        .insertInto('team')
        .values({ project_id: projectA, name: 'Команда А', lead_user_id: teamlead.id })
        .returning('id')
        .executeTakeFirstOrThrow()
      await trx
        .insertInto('team_member')
        .values(
          [teamlead.id, teamMember.id].map((userId) => ({
            project_id: projectA,
            team_id: team.id,
            user_id: userId,
          })),
        )
        .execute()
      return team.id
    })
    // Другая команда того же проекта: её участник не должен видеть фильтр команды тимлида.
    otherTeamMember = await h.signIn()
    await h.addMember(projectA, otherTeamMember.id, 'manager')
    otherTeamId = await h.owner.transaction().execute(async (trx) => {
      const team = await trx
        .insertInto('team')
        .values({ project_id: projectA, name: 'Команда Б', lead_user_id: otherTeamMember.id })
        .returning('id')
        .executeTakeFirstOrThrow()
      await trx
        .insertInto('team_member')
        .values({ project_id: projectA, team_id: team.id, user_id: otherTeamMember.id })
        .execute()
      return team.id
    })
  })

  afterAll(async () => {
    await h?.stop()
  })

  async function createPipeline(projectId: string, stages = ['Новий лід', 'Дзвінок']) {
    counter += 1
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({
        project_id: projectId,
        code: `l${counter}`,
        name: `Воронка ${counter}`,
        position: counter,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const ids: string[] = []
    for (const [index, name] of stages.entries()) {
      const stage = await h.owner
        .insertInto('stage')
        .values({ project_id: projectId, pipeline_id: id, name, position: index + 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      ids.push(stage.id)
    }
    return { id, stages: ids } satisfies Pipeline
  }

  interface SeedDeal {
    stage: string
    amount?: number
    owner?: string | null
    createdAt?: string
    archived?: boolean
    deleted?: boolean
    title?: string
    createdBy?: string | null
    updatedAt?: string
    expectedCloseDate?: string | null
    archivedAt?: string
  }

  /** Сделки прямо в базе одной вставкой, у каждой — свой контакт. */
  async function seed(projectId: string, pipeline: Pipeline, deals: SeedDeal[]): Promise<string[]> {
    const contacts = await h.owner
      .insertInto('contact')
      .values(
        deals.map(() => {
          counter += 1
          return { project_id: projectId, first_name: `Клієнт${counter}`, last_name: 'Вигаданий' }
        }),
      )
      .returning('id')
      .execute()
    const rows = await h.owner
      .insertInto('deal')
      .values(
        deals.map((deal, index) => ({
          project_id: projectId,
          title: deal.title ?? `Угода ${counter}-${index}`,
          pipeline_id: pipeline.id,
          stage_id: deal.stage,
          amount: deal.amount ?? 0,
          owner_id: deal.owner === undefined ? admin.id : deal.owner,
          primary_contact_id: contacts[index]?.id ?? '',
          created_at: deal.createdAt ?? new Date().toISOString(),
          archived_at: deal.archivedAt ?? (deal.archived ? new Date() : null),
          deleted_at: deal.deleted ? new Date() : null,
          created_by: deal.createdBy ?? null,
          updated_at: deal.updatedAt ?? new Date().toISOString(),
          expected_close_date: deal.expectedCloseDate ?? null,
        })),
      )
      .returning('id')
      .execute()
    return rows.map((row) => row.id)
  }

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const q = (filter: FilterGroup) => encodeURIComponent(JSON.stringify(filter))

  /** Все страницы выдачи `path` (с параметрами) — id по порядку. */
  async function allPages(user: SignedInUser, path: string, project = projectA) {
    const ids: string[] = []
    let cursor: string | null = null
    do {
      const sep = path.includes('?') ? '&' : '?'
      const url: string = cursor ? `${path}${sep}cursor=${encodeURIComponent(cursor)}` : path
      const page: { data: { id: string }[]; next_cursor: string | null } = await json(
        await user.api('GET', url, { project }),
      )
      ids.push(...page.data.map((item) => item.id))
      cursor = page.next_cursor
    } while (cursor)
    return ids
  }

  describe('построитель фильтра', () => {
    it('«(этап = Новий лід И создана раньше даты) ИЛИ ответственный пуст» — те же строки, что прямой SQL; архивные скрыты', async () => {
      const pipeline = await createPipeline(projectA)
      const [lead, call] = pipeline.stages as [string, string]
      const cutoff = '2026-10-01T00:00:00.000Z'
      const old = '2026-09-01T10:00:00.000Z'
      const fresh = '2026-11-01T10:00:00.000Z'
      await seed(projectA, pipeline, [
        { stage: lead, createdAt: old },
        { stage: lead, createdAt: old },
        { stage: lead, createdAt: fresh },
        { stage: call, createdAt: old },
        { stage: call, createdAt: fresh, owner: null },
        { stage: lead, createdAt: old, archived: true },
        { stage: call, createdAt: fresh, owner: null, archived: true },
        { stage: lead, createdAt: old, deleted: true },
      ])
      const filter: FilterGroup = {
        or: [
          {
            and: [
              { field: 'pipeline', op: 'eq', value: pipeline.id },
              { field: 'stage', op: 'eq', value: lead },
              { field: 'createdAt', op: 'lt', value: cutoff },
            ],
          },
          {
            and: [
              { field: 'pipeline', op: 'eq', value: pipeline.id },
              { field: 'owner', op: 'empty' },
            ],
          },
        ],
      }
      const viaApi = await allPages(
        admin,
        `/v1/deals?status=any&archived=any&limit=2&filter=${q(filter)}`,
      )
      const direct = await sql<{ id: string }>`
        select id from deal
        where project_id = ${projectA} and deleted_at is null and archived_at is null
          and pipeline_id = ${pipeline.id}
          and ((stage_id = ${lead} and created_at < ${cutoff}::timestamptz) or owner_id is null)
      `.execute(h.owner)
      expect(direct.rows).toHaveLength(3)
      expect([...viaApi].sort()).toEqual(direct.rows.map((r) => r.id).sort())

      // С условием «архив = да» — только архивные.
      const archived = await allPages(
        admin,
        `/v1/deals?status=any&archived=any&filter=${q({
          and: [
            { field: 'pipeline', op: 'eq', value: pipeline.id },
            { field: 'archived', op: 'eq', value: true },
          ],
        })}`,
      )
      expect(archived).toHaveLength(2)

      // Счётчик — по тем же условиям.
      const count = await json<ListCount>(
        await admin.api('GET', `/v1/deals/count?status=any&archived=any&filter=${q(filter)}`, {
          project: projectA,
        }),
      )
      expect(count).toEqual({ count: 3, approximate: false })

      // Канбан принимает тот же фильтр: агрегаты колонки «Новий лід» — только старые.
      const aggregates = await json<{ stages: { stageId: string; count: number }[] }>(
        await admin.api(
          'GET',
          `/v1/pipelines/${pipeline.id}/aggregates?filter=${q({
            and: [{ field: 'createdAt', op: 'lt', value: cutoff }],
          })}`,
          { project: projectA },
        ),
      )
      expect(aggregates.stages.find((s) => s.stageId === lead)?.count).toBe(2)
    })

    it('только параметризованный SQL: имя поля из запроса не доходит до базы, значение — параметр', async () => {
      const injected = "x'); drop table deal; --"
      const compiled = h.appDb
        .selectFrom('deal')
        .select('deal.id')
        .where(
          compileFilter(
            'deals',
            {
              or: [
                { field: 'title', op: 'contains', value: injected },
                { field: 'owner', op: 'in', value: [injected] },
                { field: 'createdAt', op: 'lt', value: '2026-01-01T00:00:00Z' },
              ],
            },
            { actorId: 'me-id', zones: zonesOf(KYIV, null) },
          ),
        )
        .compile()
      expect(compiled.sql).not.toContain('drop table')
      expect(compiled.sql).toMatch(/\$1/)
      expect(compiled.parameters).toContain(`%${injected}%`)

      // Каждое поле каждого списка с каждым своим оператором: значение — только в параметрах,
      // в тексте SQL его нет. Строки — с попыткой вставки SQL (поле-пользователь пропускает
      // любую строку до 100 символов).
      const tables = { deals: 'deal', contacts: 'contact', organizations: 'organization' } as const
      const seen = new Set<FilterOperator>()
      let n = 0
      const scalar = (spec: FilterFieldSpec): string | number | boolean => {
        n += 1
        switch (spec.type) {
          case 'id':
            return randomUUID()
          case 'user':
            return `${injected} u${n}`
          case 'enum':
            if (spec.list === 'currencies') return 'EUR'
            return (spec.list ? STARTER_VALUES[spec.list].at(-1)?.code : spec.values?.at(-1)) ?? ''
          case 'number':
            return 4242.5 + n
          case 'date':
            return `2026-03-04T05:06:${String(n % 60).padStart(2, '0')}Z`
          case 'day':
            return `2${String(100 + (n % 900))}-03-04`
          case 'text':
            return `${injected} t${n}`
          case 'phone':
            // Из телефона в запрос идут только цифры, поэтому вставки SQL здесь нет.
            return String(7_770_000_000 + n)
          case 'email':
            return `${injected} e${n}`
          case 'boolean':
            return true
          case 'stage_entry':
            // Этап «увійшов на етап»; время входа — ниже, в значении-объекте.
            return randomUUID()
          case 'id_set':
            // «Мітки» (crm-pipedrive-look/44): список id меток — ниже.
            return randomUUID()
        }
      }
      for (const entity of FILTER_ENTITIES) {
        const fields: Record<string, FilterFieldSpec> = FILTER_FIELDS[entity]
        for (const [field, spec] of Object.entries(fields)) {
          for (const op of operatorsOf(spec)) {
            seen.add(op)
            // «Належить команді» — id команды, а не пользователя.
            const one = op === 'in_team' ? randomUUID() : scalar(spec)
            const listed = op === 'in' || op === 'not_in' || op === 'was' || spec.type === 'id_set'
            // «Між» — у дня: пара [от, до].
            const pair = op === 'between'
            // «Увійшов на етап» — объект { stage, at }: в параметрах и этап, и время.
            const at = `2026-03-04T07:08:${String(n % 60).padStart(2, '0')}Z`
            const entry = spec.type === 'stage_entry'
            const values = listed
              ? [String(one)]
              : entry
                ? [one, at]
                : pair
                  ? [one, '2999-12-31']
                  : [one]
            const condition = VALUELESS_OPERATORS.includes(op)
              ? { field, op }
              : { field, op, value: listed || pair ? values : entry ? { stage: one, at } : one }
            const label = `${entity}.${field} ${op}`
            const parsed = parseFilter(entity, { and: [condition] })
            expect(parsed.ok, label).toBe(true)
            if (!parsed.ok) continue
            const { sql: text, parameters } = h.appDb
              .selectFrom(tables[entity])
              .select('id')
              .where(
                compileFilter(entity, parsed.filter, {
                  actorId: 'me-id',
                  zones: zonesOf(KYIV, null),
                }),
              )
              .compile()
            if (VALUELESS_OPERATORS.includes(op) || spec.type === 'boolean') continue
            const flat = parameters.flatMap((p) => (Array.isArray(p) ? p : [p]))
            // «ru» — язык контакта и буквы в «is true» самого условия (rowExists).
            const written = text.replaceAll(' is true)', ')')
            for (const value of values) {
              expect(written, label).not.toContain(String(value))
              expect(
                flat.some((p) =>
                  typeof value === 'string' ? String(p).includes(value) : p === value,
                ),
                `${label}: значения нет в параметрах ${JSON.stringify(parameters)}`,
              ).toBe(true)
            }
          }
        }
      }
      // «Включає» — только у пользовательских полей (filters/custom-fields.test.ts).
      expect([...seen].sort()).toEqual(FILTER_OPERATORS.filter((op) => op !== 'includes').sort())
      // 'me' у поля-пользователя — id того, кто смотрит, тоже параметром.
      const me = h.appDb
        .selectFrom('deal')
        .select('id')
        .where(
          compileFilter(
            'deals',
            { and: [{ field: 'owner', op: 'eq', value: 'me' }] },
            { actorId: 'viewer-marker', zones: zonesOf(KYIV, null) },
          ),
        )
        .compile()
      expect(me.sql).not.toContain('viewer-marker')
      expect(me.parameters).toContain('viewer-marker')

      // Неизвестное поле, оператор не того типа, значение не той формы — 400, без запроса.
      for (const filter of [
        { and: [{ field: 'title; drop table deal', op: 'contains', value: 'x' }] },
        { and: [{ field: 'amount', op: 'contains', value: 'x' }] },
        { and: [{ field: 'stage', op: 'eq', value: "' or 1=1 --" }] },
        { and: [{ field: '__proto__', op: 'eq', value: 'x' }] },
        { and: [], extra: 1 },
      ]) {
        const res = await admin.api('GET', `/v1/deals?filter=${q(filter as FilterGroup)}`, {
          project: projectA,
        })
        expect(res.status, JSON.stringify(filter)).toBe(400)
      }
      const res = await admin.api(
        'GET',
        `/v1/deals?status=any&filter=${q({ and: [{ field: 'title', op: 'contains', value: injected }] })}`,
        { project: projectA },
      )
      expect((await json<DealsPage>(res)).data).toEqual([])
      const table = await sql<{ n: number }>`select count(*)::int as n from deal`.execute(h.owner)
      expect(table.rows[0]?.n).toBeGreaterThan(0)
    })
  })

  describe('язык условий (crm-filters/02)', () => {
    /**
     * id сделок воронки `pipeline` по условиям `conditions`: все статусы, archived=any — архивные
     * скрыты, пока фильтр не упоминает архив (`archived` или `archivedAt`).
     */
    async function dealsWhere(
      pipeline: Pipeline,
      conditions: object[],
      user: SignedInUser = admin,
    ) {
      const filter = { and: [{ field: 'pipeline', op: 'eq', value: pipeline.id }, ...conditions] }
      return (
        await allPages(user, `/v1/deals?status=any&archived=any&filter=${q(filter as FilterGroup)}`)
      ).sort()
    }
    const pick = (ids: string[], ...indexes: number[]) => indexes.map((i) => ids[i] ?? '').sort()

    it('текст: «починається з», «не починається з», «не містить», «дорівнює», «не дорівнює» — без учёта регистра; `50%_` ищется буквально', async () => {
      const pipeline = await createPipeline(projectA)
      const stage = pipeline.stages[0] ?? ''
      const ids = await seed(
        projectA,
        pipeline,
        [
          'Альфа 50%_ знижка',
          'альфа звичайна',
          'Бета Альфа',
          '50 відсотків',
          'Гама',
          '50%_ акція',
          'Шлях\\100',
          'Шлях100',
        ].map((title) => ({ stage, title })),
      )
      const cases: [string, object, number[]][] = [
        ['починається з', { field: 'title', op: 'starts_with', value: 'АЛЬФА' }, [0, 1]],
        [
          'не починається з',
          { field: 'title', op: 'not_starts_with', value: 'альфа' },
          [2, 3, 4, 5, 6, 7],
        ],
        ['не містить', { field: 'title', op: 'not_contains', value: 'альфа' }, [3, 4, 5, 6, 7]],
        ['дорівнює', { field: 'title', op: 'eq', value: 'гама' }, [4]],
        ['не дорівнює', { field: 'title', op: 'neq', value: 'ГАМА' }, [0, 1, 2, 3, 5, 6, 7]],
        // `%` и `_` — обычные символы: «50 відсотків» не подходит ни к одному из условий.
        ['починається з 50%_', { field: 'title', op: 'starts_with', value: '50%_' }, [5]],
        ['містить 50%_', { field: 'title', op: 'contains', value: '50%_' }, [0, 5]],
        [
          'не починається з 50%_',
          { field: 'title', op: 'not_starts_with', value: '50%_' },
          [0, 1, 2, 3, 4, 6, 7],
        ],
        // `\` — тоже обычный символ: «Шлях100» без него не подходит.
        ['містить \\1', { field: 'title', op: 'contains', value: 'х\\1' }, [6]],
        ['починається з шлях\\', { field: 'title', op: 'starts_with', value: 'шлях\\' }, [6]],
        ['дорівнює з \\', { field: 'title', op: 'eq', value: 'шлях\\100' }, [6]],
      ]
      for (const [label, condition, expected] of cases) {
        expect({ label, found: await dealsWhere(pipeline, [condition]) }).toEqual({
          label,
          found: pick(ids, ...expected),
        })
      }
    })

    it('«не …» у текста пропускают пустые значения (адрес организации)', async () => {
      const prefix = `Орг02-${randomUUID().slice(0, 8)}`
      const rows = await h.owner
        .insertInto('organization')
        .values([
          { project_id: projectA, name: `${prefix} А`, address: 'Київ, Хрещатик 1' },
          { project_id: projectA, name: `${prefix} Б`, address: 'Львів, Ринок 2' },
          { project_id: projectA, name: `${prefix} В`, address: null },
        ])
        .returning('id')
        .execute()
      const ids = rows.map((r) => r.id)
      const orgs = async (condition: object) =>
        (
          await allPages(
            admin,
            `/v1/organizations/list?filter=${q({
              and: [{ field: 'name', op: 'starts_with', value: prefix }, condition],
            } as FilterGroup)}`,
          )
        ).sort()
      const cases: [string, object, number[]][] = [
        ['не дорівнює', { field: 'address', op: 'neq', value: 'львів, ринок 2' }, [0]],
        ['не містить', { field: 'address', op: 'not_contains', value: 'львів' }, [0]],
        ['не починається з', { field: 'address', op: 'not_starts_with', value: 'київ' }, [1]],
        ['порожнє', { field: 'address', op: 'empty' }, [2]],
        ['не порожнє', { field: 'address', op: 'not_empty' }, [0, 1]],
      ]
      for (const [label, condition, expected] of cases) {
        expect({ label, found: await orgs(condition) }).toEqual({
          label,
          found: pick(ids, ...expected),
        })
      }
    })

    it('«Відповідальний належить команді» — сделки участников команды и только их, с охватом роли', async () => {
      const pipeline = await createPipeline(projectA)
      const stage = pipeline.stages[0] ?? ''
      const ids = await seed(projectA, pipeline, [
        { stage, owner: teamlead.id },
        { stage, owner: teamMember.id },
        { stage, owner: otherTeamMember.id },
        { stage, owner: manager.id },
        { stage, owner: null },
        { stage, owner: admin.id },
      ])
      const inTeam = (team: string) => [{ field: 'owner', op: 'in_team', value: team }]
      expect(await dealsWhere(pipeline, inTeam(teamId))).toEqual(pick(ids, 0, 1))
      expect(await dealsWhere(pipeline, inTeam(otherTeamId))).toEqual(pick(ids, 2))
      // Охват роли остаётся: тимлид видит только свою команду, менеджер — свои и общую очередь.
      expect(await dealsWhere(pipeline, inTeam(teamId), teamlead)).toEqual(pick(ids, 0, 1))
      expect(await dealsWhere(pipeline, inTeam(otherTeamId), teamlead)).toEqual([])
      expect(await dealsWhere(pipeline, inTeam(teamId), manager)).toEqual([])
      // Команда другого проекта — ничего, хотя admin (ответственный сделки 5) состоит в ней
      // в проекте Б.
      const foreign = await h.owner.transaction().execute(async (trx) => {
        const team = await trx
          .insertInto('team')
          .values({ project_id: projectB, name: 'Чужа', lead_user_id: admin.id })
          .returning('id')
          .executeTakeFirstOrThrow()
        await trx
          .insertInto('team_member')
          .values({ project_id: projectB, team_id: team.id, user_id: admin.id })
          .execute()
        return team.id
      })
      expect(await dealsWhere(pipeline, inTeam(foreign))).toEqual([])
    })

    it('«етап на першому місці у воронці» — только сделки первого не удалённого этапа своей воронки', async () => {
      const first = await createPipeline(projectA, ['Один', 'Два', 'Три'])
      const second = await createPipeline(projectA, ['Видалений', 'Перший живий', 'Останній'])
      const [a1, a2, a3] = await seed(
        projectA,
        first,
        first.stages.map((stage) => ({ stage })),
      )
      const [b2, b3] = await seed(projectA, second, [
        { stage: second.stages[1] ?? '' },
        { stage: second.stages[2] ?? '' },
      ])
      await h.owner
        .updateTable('stage')
        .set({ deleted_at: new Date() })
        .where('id', '=', second.stages[0] ?? '')
        .execute()
      const filter = {
        and: [
          { field: 'pipeline', op: 'in', value: [first.id, second.id] },
          { field: 'stage', op: 'first_in_pipeline' },
        ],
      } as FilterGroup
      const found = await allPages(admin, `/v1/deals?status=any&archived=any&filter=${q(filter)}`)
      expect(found.sort()).toEqual([a1, b2].sort())
      expect(found).not.toContain(a2)
      expect(found).not.toContain(a3)
      expect(found).not.toContain(b3)
    })

    it('новые поля сделки: автор, час оновлення, очікувана дата закриття, архів (дата), контакт; дата «є» — в этот день', async () => {
      const pipeline = await createPipeline(projectA)
      const stage = pipeline.stages[0] ?? ''
      const ids = await seed(projectA, pipeline, [
        {
          stage,
          createdBy: teamMember.id,
          createdAt: '2026-09-01T10:00:00.000Z',
          updatedAt: '2026-10-01T10:00:00.000Z',
          expectedCloseDate: '2026-05-10',
        },
        {
          stage,
          createdBy: admin.id,
          // Последний миг суток 1 сентября (UTC).
          createdAt: '2026-09-01T23:59:59.999Z',
          updatedAt: '2026-11-01T10:00:00.000Z',
          expectedCloseDate: '2026-05-11',
        },
        {
          stage,
          createdBy: colleague.id,
          // Ровно начало следующих суток.
          createdAt: '2026-09-02T00:00:00.000Z',
          updatedAt: '2026-11-02T10:00:00.000Z',
          expectedCloseDate: '2026-05-09',
        },
        {
          stage,
          createdBy: null,
          createdAt: '2026-08-31T23:59:59.000Z',
          updatedAt: '2026-10-02T10:00:00.000Z',
          expectedCloseDate: null,
        },
        // Единственная архивная: видна только с условием на архив.
        { stage, createdBy: null, archivedAt: '2026-08-01T10:00:00.000Z' },
      ])
      const contacts = await h.owner
        .selectFrom('deal')
        .select(['id', 'primary_contact_id'])
        .where('id', 'in', ids)
        .execute()
      const contactOf = (i: number) =>
        contacts.find((row) => row.id === ids[i])?.primary_contact_id ?? ''
      const cutoff = '2026-10-15T00:00:00.000Z'
      // Полночь 10 мая по Киеву (пояс проекта) = 9 мая 21:00 UTC. Дата без времени сравнивается
      // полночью в поясе проекта: «після 10 травня» не включает 10 мая, хотя полночь 10 мая по UTC
      // позже присланного момента.
      const may10 = '2026-05-10T00:00:00+03:00'
      const cases: [string, object, number[]][] = [
        ['автор =', { field: 'createdBy', op: 'eq', value: teamMember.id }, [0]],
        ['автор — я', { field: 'createdBy', op: 'eq', value: 'me' }, [1]],
        // Архивная сделка 4 без автора скрыта: фильтр не упоминает архив.
        ['автор пусто', { field: 'createdBy', op: 'empty' }, [3]],
        ['автор не пусто', { field: 'createdBy', op: 'not_empty' }, [0, 1, 2]],
        ['автор ≠', { field: 'createdBy', op: 'neq', value: teamMember.id }, [1, 2, 3]],
        ['автор належить команді', { field: 'createdBy', op: 'in_team', value: teamId }, [0]],
        ['час оновлення <', { field: 'updatedAt', op: 'lt', value: cutoff }, [0, 3]],
        ['час оновлення >', { field: 'updatedAt', op: 'gt', value: cutoff }, [1, 2]],
        [
          'час оновлення ≥ (край включно)',
          { field: 'updatedAt', op: 'gte', value: '2026-11-01T10:00:00.000Z' },
          [1, 2],
        ],
        ['очікувана дата =', { field: 'expectedCloseDate', op: 'eq', value: may10 }, [0]],
        ['очікувана дата ≠', { field: 'expectedCloseDate', op: 'neq', value: may10 }, [1, 2, 3]],
        ['очікувана дата після', { field: 'expectedCloseDate', op: 'gt', value: may10 }, [1]],
        ['очікувана дата до', { field: 'expectedCloseDate', op: 'lt', value: may10 }, [2]],
        [
          'очікувана дата точно або до',
          { field: 'expectedCloseDate', op: 'lte', value: may10 },
          [0, 2],
        ],
        [
          'очікувана дата точно або після',
          { field: 'expectedCloseDate', op: 'gte', value: may10 },
          [0, 1],
        ],
        ['очікувана дата пусто', { field: 'expectedCloseDate', op: 'empty' }, [3]],
        // Условие на дату архива снимает скрытие архивных, как условие «архів».
        ['архів: не пусто', { field: 'archivedAt', op: 'not_empty' }, [4]],
        ['архів: раніше', { field: 'archivedAt', op: 'lt', value: cutoff }, [4]],
        ['архів: пусто', { field: 'archivedAt', op: 'empty' }, [0, 1, 2, 3]],
        ['контакт =', { field: 'contact', op: 'eq', value: contactOf(1) }, [1]],
        [
          'контакт серед',
          { field: 'contact', op: 'in', value: [contactOf(0), contactOf(2)] },
          [0, 2],
        ],
        ['контакт ≠', { field: 'contact', op: 'neq', value: contactOf(0) }, [1, 2, 3]],
        // Сутки от присланного момента: последний миг внутри, начало следующих суток — нет.
        [
          'створено в цей день',
          { field: 'createdAt', op: 'eq', value: '2026-09-01T00:00:00.000Z' },
          [0, 1],
        ],
        [
          'створено не в цей день',
          { field: 'createdAt', op: 'neq', value: '2026-09-01T00:00:00.000Z' },
          [2, 3],
        ],
        [
          'створено в цей день (полночь по Києву)',
          { field: 'createdAt', op: 'eq', value: '2026-09-01T00:00:00+03:00' },
          [0, 3],
        ],
      ]
      for (const [label, condition, expected] of cases) {
        expect({ label, found: await dealsWhere(pipeline, [condition]) }).toEqual({
          label,
          found: pick(ids, ...expected),
        })
      }
    })

    it('«да/нет» системного поля: «є» и «не є» (контакт — можливий дубль)', async () => {
      const prefix = `Дубль02-${randomUUID().slice(0, 8)}`
      const rows = await h.owner
        .insertInto('contact')
        .values([
          {
            project_id: projectA,
            first_name: prefix,
            last_name: 'Перший',
            possible_duplicate: true,
          },
          {
            project_id: projectA,
            first_name: prefix,
            last_name: 'Другий',
            possible_duplicate: false,
          },
        ])
        .returning('id')
        .execute()
      const ids = rows.map((r) => r.id)
      const found = async (condition: object) =>
        (
          await allPages(
            admin,
            `/v1/contacts/list?filter=${q({
              and: [{ field: 'name', op: 'starts_with', value: prefix }, condition],
            } as FilterGroup)}`,
          )
        ).sort()
      const cases: [object, number[]][] = [
        [{ field: 'possibleDuplicate', op: 'eq', value: true }, [0]],
        [{ field: 'possibleDuplicate', op: 'neq', value: true }, [1]],
        [{ field: 'possibleDuplicate', op: 'neq', value: false }, [0]],
      ]
      for (const [condition, expected] of cases) {
        expect({ condition, found: await found(condition) }).toEqual({
          condition,
          found: pick(ids, ...expected),
        })
      }
    })
  })

  describe('сортировка и курсор', () => {
    it('по сумме с равными значениями — все строки ровно по одному разу, в порядке суммы', async () => {
      const pipeline = await createPipeline(projectA)
      const stage = pipeline.stages[0] ?? ''
      const amounts = [100, 100, 100, 50, 50, 200, 100, 100, 0, 0, 0]
      const ids = await seed(
        projectA,
        pipeline,
        amounts.map((amount) => ({ stage, amount })),
      )
      const filter = q({ and: [{ field: 'pipeline', op: 'eq', value: pipeline.id }] })
      for (const direction of ['desc', 'asc'] as const) {
        const seen = await allPages(
          admin,
          `/v1/deals?status=any&archived=any&limit=2&sort=amount:${direction}&filter=${filter}`,
        )
        expect(seen).toHaveLength(ids.length)
        expect(new Set(seen).size).toBe(ids.length)
        expect([...seen].sort()).toEqual([...ids].sort())
        const byId = new Map(ids.map((id, i) => [id, amounts[i] ?? 0]))
        const values = seen.map((id) => byId.get(id) ?? 0)
        const sorted = [...values].sort((a, b) => (direction === 'desc' ? b - a : a - b))
        expect(values).toEqual(sorted)
      }
      // Курсор другой сортировки и неизвестная колонка — 400.
      const first = await json<DealsPage>(
        await admin.api('GET', `/v1/deals?status=any&limit=2&sort=amount:desc&filter=${filter}`, {
          project: projectA,
        }),
      )
      const wrong = await admin.api(
        'GET',
        `/v1/deals?status=any&limit=2&sort=title:asc&cursor=${first.next_cursor ?? ''}`,
        { project: projectA },
      )
      expect(wrong.status).toBe(400)
      // owner сортируется с тикета crm-filters/24; неизвестная колонка — 400.
      expect(
        (await admin.api('GET', '/v1/deals?sort=probability:asc', { project: projectA })).status,
      ).toBe(400)
    })
  })

  describe('охват и права', () => {
    it('менеджер «свои» видит в списке только свои сделки и общую очередь', async () => {
      const pipeline = await createPipeline(projectA)
      const stage = pipeline.stages[0] ?? ''
      const [mine, queue, theirs] = await seed(projectA, pipeline, [
        { stage, owner: manager.id },
        { stage, owner: null },
        { stage, owner: colleague.id },
      ])
      const filter = q({ and: [{ field: 'pipeline', op: 'eq', value: pipeline.id }] })
      const seen = await allPages(manager, `/v1/deals?status=any&archived=any&filter=${filter}`)
      expect(seen.sort()).toEqual([mine, queue].sort())
      expect(seen).not.toContain(theirs)
      const count = await json<ListCount>(
        await manager.api('GET', `/v1/deals/count?status=any&archived=any&filter=${filter}`, {
          project: projectA,
        }),
      )
      expect(count.count).toBe(2)
    })

    it('сохранённые фильтры: менеджеру для проекта — 403, тимлиду для проекта — 403, для своей команды — да', async () => {
      const filter: FilterGroup = { and: [{ field: 'owner', op: 'eq', value: 'me' }] }
      const save = (user: SignedInUser, body: Record<string, unknown>, project = projectA) =>
        user.api('POST', '/v1/filters', {
          project,
          body: { type: 'deals', name: 'Мої', conditions: filter, ...body },
        })

      expect((await save(manager, { visibility: 'project' })).status).toBe(403)
      expect((await save(manager, { visibility: 'team' })).status).toBe(403)
      const personal = await json<SavedFilterResponse>(
        await save(manager, { visibility: 'personal' }),
        201,
      )
      expect(personal).toMatchObject({ visibility: 'personal', teamId: null, canEdit: true })

      expect((await save(teamlead, { visibility: 'project' })).status).toBe(403)
      const team = await json<SavedFilterResponse>(
        await save(teamlead, { visibility: 'team', name: 'Команда' }),
        201,
      )
      expect(team).toMatchObject({ visibility: 'team', teamId })
      // Чужую команду тимлид не выбирает.
      expect((await save(teamlead, { visibility: 'team', teamId: randomUUID() })).status).toBe(403)

      const shared = await json<SavedFilterResponse>(
        await save(admin, { visibility: 'project', name: 'Для всіх' }),
        201,
      )

      // Встроенные фильтры проекта (тикет crm-filters/06, их создаёт триггер на project) видит
      // каждый участник: список проверяет это и сравнивает остальные фильтры без них.
      const builtinIds = (
        await h.owner
          .selectFrom('saved_filter')
          .select('id')
          .where('project_id', '=', projectA)
          .where('builtin_key', 'is not', null)
          .execute()
      ).map((row) => row.id)
      expect(builtinIds).toHaveLength(4)
      const list = async (user: SignedInUser, project = projectA) => {
        const ids = (
          await json<SavedFilterResponse[]>(
            await user.api('GET', '/v1/filters?type=deals', { project }),
          )
        ).map((f) => f.id)
        if (project === projectA) expect(ids).toEqual(expect.arrayContaining(builtinIds))
        return ids.filter((id) => !builtinIds.includes(id))
      }
      // Участник команды видит фильтр команды, менеджер вне команды — нет; личный — только автор.
      expect(await list(teamMember)).toEqual(expect.arrayContaining([team.id, shared.id]))
      expect(await list(teamMember)).not.toContain(personal.id)
      expect(await list(colleague)).toEqual([shared.id])
      // Участник другой команды того же проекта фильтр этой команды тоже не видит.
      expect(await list(otherTeamMember)).toEqual([shared.id])
      expect(await list(manager)).toEqual(expect.arrayContaining([personal.id, shared.id]))
      // Удалить чужой фильтр нельзя: не видно — 404, виден — 403.
      expect(
        (await colleague.api('DELETE', `/v1/filters/${personal.id}`, { project: projectA })).status,
      ).toBe(404)
      expect(
        (await colleague.api('DELETE', `/v1/filters/${shared.id}`, { project: projectA })).status,
      ).toBe(403)
      // Неверный фильтр не сохраняется.
      expect(
        (await save(manager, { visibility: 'personal', conditions: { and: [{ field: 'x' }] } }))
          .status,
      ).toBe(400)
      expect(
        (await manager.api('DELETE', `/v1/filters/${personal.id}`, { project: projectA })).status,
      ).toBe(204)
    })

    it('право «общие фильтры» — в шаблонах руководителя и тимлида, у менеджера нет', () => {
      const standalone = (key: string) =>
        ROLE_TEMPLATES.find((t) => t.key === key)?.permissions.standalone ?? []
      expect(standalone('head')).toContain('shared_filters')
      expect(standalone('teamlead')).toContain('shared_filters')
      expect(standalone('manager')).not.toContain('shared_filters')
    })
  })

  describe('изоляция проектов', () => {
    it('список, счётчик и сохранённые фильтры проекта A не показывают записей B; фильтр A не виден в B', async () => {
      const pipelineB = await createPipeline(projectB)
      const [inB] = await seed(projectB, pipelineB, [{ stage: pipelineB.stages[0] ?? '' }])
      const fromA = await allPages(admin, '/v1/deals?status=any&archived=any&limit=200')
      expect(fromA).not.toContain(inB)
      const bFilter = q({ and: [{ field: 'pipeline', op: 'eq', value: pipelineB.id }] })
      const count = await json<ListCount>(
        await admin.api('GET', `/v1/deals/count?status=any&archived=any&filter=${bFilter}`, {
          project: projectA,
        }),
      )
      expect(count.count).toBe(0)

      const saved = await json<SavedFilterResponse>(
        await admin.api('POST', '/v1/filters', {
          project: projectA,
          body: { type: 'deals', name: 'Тільки А', visibility: 'project', conditions: { and: [] } },
        }),
        201,
      )
      const inProjectB = await json<SavedFilterResponse[]>(
        await admin.api('GET', '/v1/filters?type=deals', { project: projectB }),
      )
      expect(inProjectB.map((f) => f.id)).not.toContain(saved.id)
      expect(
        (await admin.api('DELETE', `/v1/filters/${saved.id}`, { project: projectB })).status,
      ).toBe(404)

      // Организации и контакты проекта B — тоже не видны.
      await h.owner
        .insertInto('organization')
        .values({ project_id: projectB, name: 'Організація Б' })
        .execute()
      const orgs = await allPages(admin, '/v1/organizations/list?limit=200')
      const orgNames = await h.owner
        .selectFrom('organization')
        .select('id')
        .where('project_id', '=', projectB)
        .execute()
      for (const { id } of orgNames) expect(orgs).not.toContain(id)
    })
  })

  describe('контакты и организации', () => {
    it('список контактов: фильтр по имени, охват «свои», сортировка с курсором', async () => {
      const created = await manager.api('POST', '/v1/contacts', {
        project: projectA,
        body: { firstName: 'Зоряна', lastName: 'Вигадана', phones: ['+380671112233'] },
      })
      const own = await json<{ id: string }>(created, 201)
      const others = await h.owner
        .insertInto('contact')
        .values({ project_id: projectA, first_name: 'Зоряна', last_name: 'Чужа' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const filter = q({ and: [{ field: 'name', op: 'contains', value: 'зоряна' }] })
      const asManager = await json<ContactListPage>(
        await manager.api('GET', `/v1/contacts/list?filter=${filter}`, { project: projectA }),
      )
      expect(asManager.data.map((c) => c.id)).toEqual([own.id])
      expect(asManager.data[0]?.phone).toBe('+380671112233')
      const asAdmin = await allPages(
        admin,
        `/v1/contacts/list?limit=1&sort=name:asc&filter=${filter}`,
      )
      expect(asAdmin.sort()).toEqual([own.id, others.id].sort())
    })

    it('список организаций: сортировка по названию, курсор без повторов', async () => {
      await h.owner
        .insertInto('organization')
        .values(['Гамма', 'Альфа', 'Бета', 'Альфа'].map((name) => ({ project_id: projectA, name })))
        .execute()
      const ids = await allPages(admin, '/v1/organizations/list?limit=1&sort=name:asc')
      expect(new Set(ids).size).toBe(ids.length)
      const page = await json<OrganizationListPage>(
        await admin.api('GET', '/v1/organizations/list?limit=200&sort=name:asc', {
          project: projectA,
        }),
      )
      const names = page.data.map((o) => o.name)
      expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)))
    })
  })

  describe('относительные даты (crm-filters/13)', () => {
    /** 4 декабря 2026, 00:30 по Киеву (UTC+2), пятница; по UTC ещё 3 декабря. */
    const NOW = '2026-12-03T22:30:00.000Z'

    const pick = (ids: string[], ...indexes: number[]) => indexes.map((i) => ids[i] ?? '').sort()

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
     * id сделок воронки `pipeline` по условию `condition` (parseFilter и построитель, прямо в
     * базе) в момент `now` в поясе `timezone`.
     */
    async function matching(
      pipeline: Pipeline,
      condition: object,
      now: string,
      timezone = KYIV,
    ): Promise<string[]> {
      const parsed = parseFilter('deals', {
        and: [{ field: 'pipeline', op: 'eq', value: pipeline.id }, condition],
      })
      expect(parsed.ok, JSON.stringify(parsed)).toBe(true)
      if (!parsed.ok) return []
      const rows = await h.owner
        .selectFrom('deal')
        .select('deal.id')
        .where(
          compileFilter('deals', parsed.filter, {
            actorId: admin.id,
            zones: zonesOf(timezone, null),
            now: new Date(now),
          }),
        )
        .execute()
      return rows.map((row) => row.id).sort()
    }

    it('периоды и дни N назад/вперёд у полуночи по Киеву: границы — по поясу проекта, а не по UTC', async () => {
      const pipeline = await createPipeline(projectA)
      const stage = pipeline.stages[0] ?? ''
      // Моменты создания (UTC) и день по Киеву: зимой UTC+2, до 25 октября — UTC+3.
      const created = [
        '2026-12-03T22:10:00Z', // 0: 4 груд. 00:10 — сьогодні (по UTC — 3 груд.)
        '2026-12-03T21:50:00Z', // 1: 3 груд. 23:50 — вчора (по UTC — тот же день, что 0)
        '2026-12-04T21:59:00Z', // 2: 4 груд. 23:59 — сьогодні
        '2026-12-04T22:00:00Z', // 3: 5 груд. 00:00 — завтра
        '2026-11-29T21:59:00Z', // 4: неділя 29 лист. 23:59 — минулий тиждень
        '2026-11-29T22:00:00Z', // 5: понеділок 30 лист. 00:00 — цей тиждень
        '2026-10-31T21:59:00Z', // 6: 31 жовт. 23:59 — не минулий місяць
        '2026-10-31T22:00:00Z', // 7: 1 лист. 00:00 — минулий місяць
        '2026-09-30T20:59:00Z', // 8: 30 вер. 23:59 (UTC+3) — не цей квартал
        '2026-09-30T21:00:00Z', // 9: 1 жовт. 00:00 — цей квартал
        '2026-09-03T21:00:00Z', // 10: 4 вер. 00:00 — 3 місяці тому
        '2026-09-04T20:59:00Z', // 11: 4 вер. 23:59 — 3 місяці тому
        '2026-09-04T21:00:00Z', // 12: 5 вер. 00:00 — нет
        '2026-11-19T22:00:00Z', // 13: 20 лист. 00:00 — 2 тижні тому
        '2026-11-20T21:59:00Z', // 14: 20 лист. 23:59 — 2 тижні тому
        '2026-12-10T22:00:00Z', // 15: 11 груд. 00:00 — через 1 тиждень
        '2026-12-11T22:00:00Z', // 16: 12 груд. 00:00
      ]
      const ids = await seed(
        projectA,
        pipeline,
        created.map((createdAt) => ({ stage, createdAt })),
      )
      const all = ids.map((_, index) => index)
      const before = [1, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]
      const cases: [string, object, number[]][] = [
        ['сьогодні', { relative: 'today' }, [0, 2]],
        ['вчора', { relative: 'yesterday' }, [1]],
        ['до сьогодні', { relative: 'before_today' }, before],
        ['завтра або пізніше', { relative: 'tomorrow_or_later' }, [3, 15, 16]],
        ['цей тиждень', { relative: 'this_week' }, [0, 1, 2, 3, 5]],
        ['минулий місяць', { relative: 'last_month' }, [4, 5, 7, 13, 14]],
        ['цей квартал', { relative: 'this_quarter' }, [0, 1, 2, 3, 4, 5, 6, 7, 9, 13, 14, 15, 16]],
        ['3 місяці тому', { relative: 'months_ago', n: 3 }, [10, 11]],
        ['2 тижні тому', { relative: 'weeks_ago', n: 2 }, [13, 14]],
        ['через 1 тиждень', { relative: 'weeks_ahead', n: 1 }, [15]],
      ]
      for (const [label, value, expected] of cases) {
        expect(
          await matching(pipeline, { field: 'createdAt', op: 'eq', value }, NOW),
          label,
        ).toEqual(pick(ids, ...expected))
      }
      // Операторы промежутка «сьогодні» = [4 груд., 5 груд.) по Киеву.
      const today = { relative: 'today' }
      const ops: [string, number[]][] = [
        ['neq', all.filter((i) => i !== 0 && i !== 2)],
        ['lt', before],
        ['lte', [...before, 0, 2]],
        ['gt', [3, 15, 16]],
        ['gte', [0, 2, 3, 15, 16]],
      ]
      for (const [op, expected] of ops) {
        expect(
          await matching(pipeline, { field: 'createdAt', op, value: today }, NOW),
          `сьогодні ${op}`,
        ).toEqual(pick(ids, ...expected))
      }
      // «Зараз» — сам момент запроса.
      const now = { relative: 'now' }
      expect(await matching(pipeline, { field: 'createdAt', op: 'lt', value: now }, NOW)).toEqual(
        pick(ids, ...all.filter((i) => ![2, 3, 15, 16].includes(i))),
      )
      expect(await matching(pipeline, { field: 'createdAt', op: 'gte', value: now }, NOW)).toEqual(
        pick(ids, 2, 3, 15, 16),
      )
      // Тот же момент в проекте с другим поясом: в Нью-Йорке (UTC−5) ещё 3 декабря.
      expect(
        await matching(
          pipeline,
          { field: 'createdAt', op: 'eq', value: today },
          NOW,
          'America/New_York',
        ),
      ).toEqual(pick(ids, 0, 1))
    })

    it('только параметры: пояс проекта, границы дней и момент запроса не попадают в текст SQL', () => {
      const filter: FilterGroup = {
        or: [
          { field: 'createdAt', op: 'eq', value: { relative: 'today' } },
          { field: 'wonAt', op: 'lte', value: { relative: 'months_ago', n: 120 } },
          { field: 'expectedCloseDate', op: 'gt', value: { relative: 'next_quarter' } },
          { field: 'stageChangedAt', op: 'gte', value: { relative: 'now' } },
          { field: 'updatedAt', op: 'lt', value: { relative: 'rotting' } },
        ],
      }
      const compiled = h.appDb
        .selectFrom('deal')
        .select('deal.id')
        .where(
          compileFilter('deals', filter, {
            actorId: 'me-id',
            zones: zonesOf('Asia/Kolkata', null),
            now: new Date(NOW),
          }),
        )
        .compile()
      expect(compiled.sql).not.toContain('Kolkata')
      expect(compiled.sql).not.toMatch(/20\d\d-/)
      expect(compiled.parameters).toContain('Asia/Kolkata')
      expect(compiled.parameters).toContain(NOW)
    })

    it('31 марта «1 місяць тому» — 28 февраля, в високосный год — 29-е', async () => {
      const pipeline = await createPipeline(projectA)
      const stage = pipeline.stages[0] ?? ''
      const ids = await seed(
        projectA,
        pipeline,
        [
          '2026-02-27T21:59:00Z', // 0: 27 лют. 23:59 по Киеву
          '2026-02-27T22:00:00Z', // 1: 28 лют. 00:00
          '2026-02-28T21:59:00Z', // 2: 28 лют. 23:59
          '2026-02-28T22:00:00Z', // 3: 1 бер. 00:00
          '2028-02-28T21:59:00Z', // 4: 28 лют. 2028 23:59
          '2028-02-28T22:00:00Z', // 5: 29 лют. 2028 00:00
        ].map((createdAt) => ({ stage, createdAt })),
      )
      const monthAgo = { field: 'createdAt', op: 'eq', value: { relative: 'months_ago', n: 1 } }
      // 31 марта 12:00 по Киеву (с 29 марта — UTC+3).
      expect(await matching(pipeline, monthAgo, '2026-03-31T09:00:00Z')).toEqual(pick(ids, 1, 2))
      expect(await matching(pipeline, monthAgo, '2028-03-31T09:00:00Z')).toEqual(pick(ids, 5))
    })

    it('день без времени (expectedCloseDate) — по полуночи пояса проекта; «не …» у даты включает пустые значения', async () => {
      const pipeline = await createPipeline(projectA)
      const stage = pipeline.stages[0] ?? ''
      const ids = await seed(projectA, pipeline, [
        { stage, expectedCloseDate: '2026-12-04' }, // 0: сьогодні по Киеву (по UTC — завтра)
        { stage, expectedCloseDate: '2026-12-03' }, // 1: вчора по Киеву (по UTC — сегодня)
        { stage, expectedCloseDate: null }, // 2: без даты
      ])
      const won = ['2026-12-03T22:10:00Z', '2026-12-03T21:50:00Z'] // сьогодні и вчора по Киеву
      for (const [index, wonAt] of won.entries()) {
        await h.owner
          .updateTable('deal')
          .set({ status: 'won', won_at: wonAt })
          .where('id', '=', ids[index] ?? '')
          .execute()
      }
      const today = { relative: 'today' }
      const cases: [string, object, number[]][] = [
        ['закриття сьогодні', { field: 'expectedCloseDate', op: 'eq', value: today }, [0]],
        ['закриття до сьогодні', { field: 'expectedCloseDate', op: 'lt', value: today }, [1]],
        ['закриття не сьогодні', { field: 'expectedCloseDate', op: 'neq', value: today }, [1, 2]],
        ['закриття з сьогодні', { field: 'expectedCloseDate', op: 'gte', value: today }, [0]],
        ['виграно не сьогодні', { field: 'wonAt', op: 'neq', value: today }, [1, 2]],
        ['виграно вчора', { field: 'wonAt', op: 'eq', value: { relative: 'yesterday' } }, [1]],
        ['виграно до зараз', { field: 'wonAt', op: 'lt', value: { relative: 'now' } }, [0, 1]],
      ]
      for (const [label, condition, expected] of cases) {
        expect(await matching(pipeline, condition, NOW), label).toEqual(pick(ids, ...expected))
      }
    })

    it('«час неактивності»: этап со сроком 7 днів — обновлённая 8 дней назад подходит, 6 дней — нет; этап без срока — никогда', async () => {
      const pipeline = await createPipeline(projectA, ['Сім днів', 'Без строку'])
      const [rotting, plain] = pipeline.stages as [string, string]
      await h.owner
        .updateTable('stage')
        .set({ rotting_days: 7 })
        .where('id', '=', rotting)
        .execute()
      const ago = (days: number, minutes = 0) =>
        new Date(Date.parse(NOW) - days * 86_400_000 - minutes * 60_000).toISOString()
      const ids = await seed(projectA, pipeline, [
        { stage: rotting, updatedAt: ago(8) }, // 0: застоялась
        { stage: rotting, updatedAt: ago(6) }, // 1: нет
        { stage: rotting, updatedAt: ago(7, 1) }, // 2: на минуту дольше срока — застоялась
        { stage: plain, updatedAt: ago(400) }, // 3: этап без срока — никогда
        { stage: rotting, updatedAt: ago(8) }, // 4: выиграна (ниже) — отметки нет
      ])
      await h.owner
        .updateTable('deal')
        .set({ status: 'won', won_at: new Date(NOW), updated_at: ago(8) })
        .where('id', '=', ids[4] ?? '')
        .execute()
      const stale = { field: 'updatedAt', op: 'lt', value: { relative: 'rotting' } }
      expect(await matching(pipeline, stale, NOW)).toEqual(pick(ids, 0, 2, 4))
      // «Точно або після часу неактивності» — тоже только у этапа со сроком.
      expect(
        await matching(
          pipeline,
          { field: 'updatedAt', op: 'gte', value: { relative: 'rotting' } },
          NOW,
        ),
      ).toEqual(pick(ids, 1))

      // Отметка канбана (тикет 14) — то же выражение: застоялась открытая сделка, с момента
      // «Час оновлення» + срок.
      const marks = await h.owner
        .selectFrom('deal')
        .select(['deal.id', dealRottenSinceSql(new Date(NOW), KYIV).as('rotten_since')])
        .where('deal.id', 'in', ids)
        .execute()
      const since = Object.fromEntries(
        marks.map((row) => [
          row.id,
          row.rotten_since === null ? null : new Date(row.rotten_since as string).toISOString(),
        ]),
      )
      const plus7 = (iso: string) => new Date(Date.parse(iso) + 7 * 86_400_000).toISOString()
      expect(since).toEqual({
        [ids[0] ?? '']: plus7(ago(8)),
        [ids[1] ?? '']: null,
        [ids[2] ?? '']: plus7(ago(7, 1)),
        [ids[3] ?? '']: null,
        [ids[4] ?? '']: null,
      })

      // Через API в момент NOW: встроенный «Застояні» — открытые и «Час оновлення» раньше
      // «часу неактивності».
      const filter = {
        and: [
          { field: 'pipeline', op: 'eq', value: pipeline.id },
          { field: 'status', op: 'eq', value: 'open' },
          stale,
        ],
      }
      const viaApi = await at(NOW, () =>
        allPages(admin, `/v1/deals?status=any&filter=${q(filter as FilterGroup)}`),
      )
      expect(viaApi.sort()).toEqual(pick(ids, 0, 2))
    })

    it('«час неактивності» через переход на летнее время 29 марта: 7 календарных дней в поясе проекта, а не 7 × 24 часа', async () => {
      const pipeline = await createPipeline(projectA)
      const stage = pipeline.stages[0] ?? ''
      await h.owner.updateTable('stage').set({ rotting_days: 7 }).where('id', '=', stage).execute()
      // PostgreSQL прибавляет дни к timestamptz по поясу сессии базы, поэтому второй пояс — не
      // тот, что у сервера разработчика (Киев) или CI (UTC): иначе «7 × 24 часа в поясе сессии»
      // совпало бы с верным ответом.
      const cases: {
        timezone: string
        now: string
        updated: [string, string]
        rottenSince: string
      }[] = [
        {
          // 2 квітня 12:00 по Киеву (UTC+3). Порог — 26 березня 12:00 (ещё UTC+2) = 10:00Z;
          // 7 × 24 часа дали бы 09:00Z. Застоялась с 2 квітня 11:30 по Киеву.
          timezone: KYIV,
          now: '2026-04-02T09:00:00Z',
          updated: ['2026-03-26T09:30:00Z', '2026-03-26T10:30:00Z'],
          rottenSince: '2026-04-02T08:30:00.000Z',
        },
        {
          // Нью-Йорк, переход 8 марта: 12 березня 12:00 (UTC−4). Порог — 5 березня 12:00
          // (UTC−5) = 17:00Z; 7 × 24 часа дали бы 16:00Z. Застоялась с 12 березня 11:30.
          timezone: 'America/New_York',
          now: '2026-03-12T16:00:00Z',
          updated: ['2026-03-05T16:30:00Z', '2026-03-05T17:30:00Z'],
          rottenSince: '2026-03-12T15:30:00.000Z',
        },
      ]
      const stale = { field: 'updatedAt', op: 'lt', value: { relative: 'rotting' } }
      for (const { timezone, now, updated, rottenSince } of cases) {
        const ids = await seed(projectA, pipeline, [
          { stage, updatedAt: updated[0] }, // 0: за полчаса до порога — застоялась
          { stage, updatedAt: updated[1] }, // 1: через полчаса после порога — нет
        ])
        expect(await matching(pipeline, stale, now, timezone), timezone).toEqual(pick(ids, 0))
        const marks = await h.owner
          .selectFrom('deal')
          .select(['deal.id', dealRottenSinceSql(new Date(now), timezone).as('rotten_since')])
          .where('deal.id', 'in', ids)
          .execute()
        const since = Object.fromEntries(
          marks.map((row) => [
            row.id,
            row.rotten_since === null ? null : new Date(row.rotten_since as string).toISOString(),
          ]),
        )
        // С того же местного часа, что у «Час оновлення», через 7 дней.
        expect(since, timezone).toEqual({ [ids[0] ?? '']: rottenSince, [ids[1] ?? '']: null })
        await h.owner.deleteFrom('deal').where('id', 'in', ids).execute()
      }
    })

    it('API: «Створено — сьогодні» у полуночи по Киеву — сделки, контакты и организации «сегодня» по поясу проекта, а не по UTC', async () => {
      const created = { field: 'createdAt', op: 'eq', value: { relative: 'today' } }
      const filter = q({ and: [created] } as FilterGroup)
      // Контакты сделок seed создаёт с настоящим «сейчас»: в списке контактов — только свои.
      const named = q({
        and: [created, { field: 'name', op: 'starts_with', value: 'Відносн' }],
      } as FilterGroup)
      // По Киеву: 0 — 4 груд. 00:10 (сьогодні), 1 — 3 груд. 23:50 (вчора). По UTC оба — 3 груд.
      const moments = ['2026-12-03T22:10:00Z', '2026-12-03T21:50:00Z']
      const kyiv = (await h.createProject(admin, 'Відносні дати')).id
      // Тот же момент в проекте в Нью-Йорке (UTC−5): там «сьогодні» — 3 груд., обе записи.
      const newYork = (await h.createProject(admin, 'Відносні дати NY')).id
      await h.owner
        .updateTable('project')
        .set({ timezone: 'America/New_York' })
        .where('id', '=', newYork)
        .execute()
      const cases: [string, string, number[]][] = [
        ['Київ', kyiv, [0]],
        ['Нью-Йорк', newYork, [0, 1]],
      ]
      for (const [label, projectId, want] of cases) {
        const pipeline = await createPipeline(projectId)
        const deals = await seed(
          projectId,
          pipeline,
          moments.map((createdAt) => ({ stage: pipeline.stages[0] ?? '', createdAt })),
        )
        const contacts = await h.owner
          .insertInto('contact')
          .values(
            moments.map((created_at, index) => ({
              project_id: projectId,
              first_name: `Відносний${index}`,
              created_at,
            })),
          )
          .returning('id')
          .execute()
        const organizations = await h.owner
          .insertInto('organization')
          .values(
            moments.map((created_at, index) => ({
              project_id: projectId,
              name: `Відносна${index}`,
              created_at,
            })),
          )
          .returning('id')
          .execute()
        await at(NOW, async () => {
          const list = async (path: string) => (await allPages(admin, path, projectId)).sort()
          expect(await list(`/v1/deals?status=any&filter=${filter}`), `${label}: сделки`).toEqual(
            pick(deals, ...want),
          )
          expect(await list(`/v1/contacts/list?filter=${named}`), `${label}: контакты`).toEqual(
            pick(
              contacts.map((row) => row.id),
              ...want,
            ),
          )
          expect(
            await list(`/v1/organizations/list?filter=${named}`),
            `${label}: организации`,
          ).toEqual(
            pick(
              organizations.map((row) => row.id),
              ...want,
            ),
          )
        })
      }
    })
  })
})
