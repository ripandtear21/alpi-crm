import { randomUUID } from 'node:crypto'
import { withProject } from '@alpi/db'
import {
  FIELD_TYPES,
  type FieldDefinitionSummary,
  type FieldGroupSummary,
  type FilterGroup,
  type FilterNode,
  fullPermissions,
  type KanbanCardFields,
  type ListCount,
  type RoleSummary,
  type SavedFilterResponse,
} from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createApp } from '../app.ts'
import type { BulkJobDetails, BulkJobSummary } from '../bulk/routes.ts'
import { type BulkJobMessage, runBulkJob } from '../bulk/runner.ts'
import type { DealsPage } from '../deals/board.ts'
import { archiveDeals, DEAL_BULK_REGISTRY } from '../deals/bulk.ts'
import { buildFieldIndex } from '../jobs/field-index.ts'
import { loadMemberAccess } from '../roles/access.ts'
import { PROJECT_TEAMS, resolveViewer } from '../roles/scope.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { problemFields } from '../testing/problem.ts'
import { zonesOf } from '../time-zone/zones.ts'
import { compileFilter } from './compile.ts'
import { loadFilterCatalog } from './custom.ts'

/** Часовой пояс проектов по умолчанию (migrations/0001_project_isolation.ts). */
const KYIV = 'Europe/Kyiv'

/** 4 декабря 2026, 00:30 по Киеву (UTC+2); по UTC ещё 3 декабря (crm-filters/13). */
const NOW = '2026-12-03T22:30:00.000Z'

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

// Пользовательские поля в фильтрах, списках, сохранённых фильтрах, выгрузке и на карточке
// канбана, копия значений «часто фильтруют» (тикет crm-fields/07) — на настоящем PostgreSQL;
// API ходит ролью приложения без BYPASSRLS. Имена вымышленные.

describe('пользовательские поля в списках и фильтрах', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let manager: SignedInUser
  let limited: SignedInUser
  let projectA: string
  let projectB: string
  let pipeline: string
  let stages: string[]
  let group: FieldGroupSummary
  let hiddenGroup: FieldGroupSummary
  const field: Record<string, FieldDefinitionSummary> = {}
  let secret: FieldDefinitionSummary
  let options: string[]
  /** Сделки D1…D5 по порядку. */
  let deals: string[]
  /** Команда, в которой состоит manager. */
  let teamId: string
  let counter = 0

  const api =
    (user: SignedInUser, project = projectA) =>
    (method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown) =>
      user.api(method, `/v1${path}`, { project, ...(body === undefined ? {} : { body }) })

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return (text === '' ? null : JSON.parse(text)) as T
  }

  const q = (value: unknown) => encodeURIComponent(JSON.stringify(value))

  async function createField(
    project: string,
    groupId: string,
    code: string,
    type: string,
    extra: Record<string, unknown> = {},
  ): Promise<FieldDefinitionSummary> {
    return json(
      await api(admin, project)('POST', '/fields', {
        groupId,
        nameUk: `Поле ${code}`,
        nameRu: `Поле ${code} ru`,
        code,
        type,
        ...extra,
      }),
      201,
    )
  }

  async function createPipeline(project: string, stageNames = ['Новий', 'Дзвінок']) {
    counter += 1
    const created = await json<{ id: string }>(
      await api(admin, project)('POST', '/pipelines', {
        name: `Воронка ${counter}`,
        code: `cf${counter}`,
      }),
      201,
    )
    const ids: string[] = []
    for (const name of stageNames) {
      const stage = await json<{ id: string }>(
        await api(admin, project)('POST', `/pipelines/${created.id}/stages`, { name }),
        201,
      )
      ids.push(stage.id)
    }
    return { id: created.id, stages: ids }
  }

  /** Сделки прямо в базе (служебной ролью), у каждой свой контакт и свои значения `custom`. */
  async function seed(
    project: string,
    pipelineId: string,
    stageId: string,
    customs: Record<string, unknown>[],
    titles?: string[],
  ): Promise<string[]> {
    const contacts = await h.owner
      .insertInto('contact')
      .values(
        customs.map(() => {
          counter += 1
          return { project_id: project, first_name: `Клієнт${counter}` }
        }),
      )
      .returning('id')
      .execute()
    const rows = await h.owner
      .insertInto('deal')
      .values(
        customs.map((custom, index) => ({
          project_id: project,
          title: titles?.[index] ?? `Угода ${index + 1}`,
          pipeline_id: pipelineId,
          stage_id: stageId,
          owner_id: admin.id,
          primary_contact_id: contacts[index]?.id ?? '',
          custom: JSON.stringify(custom),
        })),
      )
      .returning('id')
      .execute()
    return rows.map((row) => row.id)
  }

  /** id сделок выдачи по фильтру (все страницы), по порядку выдачи. */
  async function ids(user: SignedInUser, params: string, project = projectA): Promise<string[]> {
    const out: string[] = []
    let cursor: string | null = null
    do {
      const url: string = `/deals?status=any&${params}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
      const page: DealsPage = await json(await api(user, project)('GET', url))
      out.push(...page.data.map((item) => item.id))
      cursor = page.next_cursor
    } while (cursor)
    return out
  }

  const D = (...numbers: number[]) => numbers.map((n) => deals[n - 1] ?? '')

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_custom_filters')
    admin = await h.signIn('owner')
    manager = await h.signIn()
    limited = await h.signIn()
    projectA = (await h.createProject(admin, 'Поля А')).id
    projectB = (await h.createProject(admin, 'Поля Б')).id
    await h.addMember(projectA, manager.id, 'manager')
    const created = await createPipeline(projectA)
    pipeline = created.id
    stages = created.stages
    group = await json(
      await api(admin)('POST', '/field-groups', { entity: 'deal', nameUk: 'Фільтри' }),
      201,
    )
    hiddenGroup = await json(
      await api(admin)('POST', '/field-groups', { entity: 'deal', nameUk: 'Таємна' }),
      201,
    )
    const types: [string, string, Record<string, unknown>?][] = [
      ['txt', 'text'],
      ['longtxt', 'long_text'],
      ['ph', 'phone'],
      ['em', 'email'],
      ['site', 'url'],
      ['addr', 'address'],
      ['num', 'number'],
      ['money', 'money'],
      ['dt', 'date'],
      ['tm', 'time'],
      ['rng', 'date_range'],
      [
        'one',
        'single_option',
        { options: [{ nameUk: 'Перший' }, { nameUk: 'Другий' }, { nameUk: 'Третій' }] },
      ],
      ['many', 'multi_option', { options: [{ nameUk: 'А' }, { nameUk: 'Б' }, { nameUk: 'В' }] }],
      ['flag', 'boolean'],
      ['who', 'user'],
    ]
    for (const [code, type, extra] of types) {
      field[code] = await createField(projectA, group.id, code, type, extra)
    }
    secret = await createField(projectA, hiddenGroup.id, 'secret', 'text')
    options = (field.one?.options ?? []).map((o) => o.id)
    const many = (field.many?.options ?? []).map((o) => o.id)
    const [o1, o2, o3] = options
    const [m1, m2, m3] = many
    deals = await seed(
      projectA,
      pipeline,
      stages[0] ?? '',
      [
        {
          txt: 'Київ центр',
          longtxt: 'Довгий опис угоди',
          ph: '+380501112233',
          em: 'a@example.com',
          site: 'https://example.com/a',
          addr: 'Київ, Хрещатик 1',
          num: 5,
          money: { amount: 100, currency: 'UAH' },
          dt: '2026-01-10',
          tm: '09:00',
          rng: { from: '2026-01-01', to: '2026-01-31' },
          one: o1,
          many: [m1, m2],
          flag: true,
          who: admin.id,
          secret: 'таємниця-1',
        },
        {
          txt: 'Львів',
          ph: '067 123 45 67',
          addr: 'Львів, Ринок 2',
          num: -3,
          money: { amount: 500, currency: 'EUR' },
          dt: '2026-03-01',
          tm: '13:30',
          rng: { from: '2026-02-10', to: '2026-03-10' },
          one: o2,
          many: [m3],
          flag: false,
          who: manager.id,
        },
        {
          txt: 'Одеса',
          num: 10.5,
          money: { amount: 1000, currency: 'USD' },
          dt: '2026-12-31',
          tm: '18:45',
          one: o1,
          many: [m2],
        },
        { num: 100 },
        {},
      ],
      ['Альфа', 'Бета', 'Гама', 'Дельта', 'Епсилон'],
    )
    void o3
    // Команда менеджера: условие «належить команді» у поля «пользователь».
    teamId = await h.owner.transaction().execute(async (trx) => {
      const team = await trx
        .insertInto('team')
        .values({ project_id: projectA, name: 'Команда полів', lead_user_id: manager.id })
        .returning('id')
        .executeTakeFirstOrThrow()
      await trx
        .insertInto('team_member')
        .values({ project_id: projectA, team_id: team.id, user_id: manager.id })
        .execute()
      return team.id
    })
    // Роль «Обмежена»: группа «Таємна» скрыта, выгрузка разрешена.
    const role = await json<RoleSummary>(
      await admin.api('POST', '/roles', {
        project: projectA,
        body: {
          name: 'Обмежена',
          permissions: {
            actions: { deals: ['view', 'create', 'edit'] },
            scopes: { deals: { read: 'all', write: 'all' } },
            standalone: ['export'],
            fieldGroups: { [hiddenGroup.id]: 'hidden' },
          },
        },
      }),
      201,
    )
    await h.owner
      .insertInto('project_member')
      .values({ project_id: projectA, user_id: limited.id, role_id: role.id })
      .execute()
  })

  afterAll(async () => {
    await h?.stop()
  })

  /** Таблица операций тикета: условие → ровно эти сделки (номера D1…D5). */
  function operationCases(): [string, FilterNode, number[]][] {
    const [o1, o2] = options
    const [, m2] = (field.many?.options ?? []).map((o) => o.id)
    const id = (code: string) => `custom.${field[code]?.id}`
    return [
      ['текст содержит', { field: 'custom.txt', op: 'contains', value: 'центр' }, [1]],
      ['текст равно', { field: id('txt'), op: 'eq', value: 'Львів' }, [2]],
      ['текст пусто', { field: 'custom.txt', op: 'empty' }, [4, 5]],
      ['текст не пусто', { field: 'custom.txt', op: 'not_empty' }, [1, 2, 3]],
      [
        'телефон равно: номер записан и введён по-разному',
        { field: 'custom.ph', op: 'eq', value: '050 111 22 33' },
        [1],
      ],
      [
        'телефон равно: в базе без кода',
        { field: id('ph'), op: 'eq', value: '+380671234567' },
        [2],
      ],
      [
        'email равно (нижний регистр)',
        { field: 'custom.em', op: 'eq', value: 'A@Example.com' },
        [1],
      ],
      ['число =', { field: 'custom.num', op: 'eq', value: 5 }, [1]],
      ['число <', { field: id('num'), op: 'lt', value: 0 }, [2]],
      ['число >', { field: 'custom.num', op: 'gt', value: 10 }, [3, 4]],
      ['число между', { field: 'custom.num', op: 'between', value: [5, 10.5] }, [1, 3]],
      ['число пусто', { field: 'custom.num', op: 'empty' }, [5]],
      ['число не пусто', { field: 'custom.num', op: 'not_empty' }, [1, 2, 3, 4]],
      ['деньги =', { field: 'custom.money', op: 'eq', value: 500 }, [2]],
      ['деньги <', { field: 'custom.money', op: 'lt', value: 200 }, [1]],
      ['деньги >', { field: 'custom.money', op: 'gt', value: 200 }, [2, 3]],
      ['деньги между', { field: 'custom.money', op: 'between', value: [100, 500] }, [1, 2]],
      ['деньги пусто', { field: 'custom.money', op: 'empty' }, [4, 5]],
      ['дата =', { field: 'custom.dt', op: 'eq', value: '2026-03-01' }, [2]],
      ['дата <', { field: 'custom.dt', op: 'lt', value: '2026-03-01' }, [1]],
      ['дата >', { field: 'custom.dt', op: 'gt', value: '2026-03-01' }, [3]],
      [
        'дата между',
        { field: 'custom.dt', op: 'between', value: ['2026-01-01', '2026-03-01'] },
        [1, 2],
      ],
      ['дата не пусто', { field: 'custom.dt', op: 'not_empty' }, [1, 2, 3]],
      ['время =', { field: 'custom.tm', op: 'eq', value: '13:30' }, [2]],
      ['время <', { field: 'custom.tm', op: 'lt', value: '13:30' }, [1]],
      ['время >', { field: 'custom.tm', op: 'gt', value: '13:30' }, [3]],
      ['время между', { field: 'custom.tm', op: 'between', value: ['09:00', '13:30'] }, [1, 2]],
      ['время пусто', { field: 'custom.tm', op: 'empty' }, [4, 5]],
      ['интервал: начало <', { field: 'custom.rng.start', op: 'lt', value: '2026-02-01' }, [1]],
      ['интервал: начало >', { field: `${id('rng')}.start`, op: 'gt', value: '2026-02-01' }, [2]],
      [
        'интервал: конец между',
        { field: 'custom.rng.end', op: 'between', value: ['2026-01-31', '2026-02-28'] },
        [1],
      ],
      ['интервал: конец >', { field: 'custom.rng.end', op: 'gt', value: '2026-02-28' }, [2]],
      ['интервал: пусто', { field: 'custom.rng.start', op: 'empty' }, [3, 4, 5]],
      ['один вариант: любой из', { field: 'custom.one', op: 'in', value: [o1 ?? ''] }, [1, 3]],
      [
        'один вариант: ни один из',
        { field: 'custom.one', op: 'not_in', value: [o1 ?? ''] },
        [2, 4, 5],
      ],
      ['один вариант: пусто', { field: 'custom.one', op: 'empty' }, [4, 5]],
      ['один вариант: не пусто', { field: 'custom.one', op: 'not_empty' }, [1, 2, 3]],
      [
        'один вариант: любой из двух',
        { field: id('one'), op: 'in', value: [o1 ?? '', o2 ?? ''] },
        [1, 2, 3],
      ],
      ['несколько: любой из', { field: 'custom.many', op: 'in', value: [m2 ?? ''] }, [1, 3]],
      [
        'несколько: ни один из',
        { field: 'custom.many', op: 'not_in', value: [m2 ?? ''] },
        [2, 4, 5],
      ],
      ['несколько: пусто', { field: 'custom.many', op: 'empty' }, [4, 5]],
      ['несколько: не пусто', { field: 'custom.many', op: 'not_empty' }, [1, 2, 3]],
      ['да', { field: 'custom.flag', op: 'eq', value: true }, [1]],
      ['нет', { field: 'custom.flag', op: 'eq', value: false }, [2]],
      ['да/нет: пусто', { field: 'custom.flag', op: 'empty' }, [3, 4, 5]],
      ['пользователь: я', { field: 'custom.who', op: 'eq', value: 'me' }, [1]],
      [
        'пользователь: любой из',
        { field: 'custom.who', op: 'in', value: [manager.id, 'me'] },
        [1, 2],
      ],
      ['пользователь: пусто', { field: 'custom.who', op: 'empty' }, [3, 4, 5]],
      ['пользователь: не пусто', { field: 'custom.who', op: 'not_empty' }, [1, 2]],
      ...languageCases(),
    ]
  }

  /**
   * Операторы тикета crm-filters/02 (таблица spec.md «Операторы по типам полей»). «Не …» у текста
   * пропускают пустые значения; у остальных типов «не …» пустые значения включают, как прежние
   * «ни один из» и системное «не дорівнює».
   */
  function languageCases(): [string, FilterNode, number[]][] {
    const [o1] = options
    const [m1, m2, m3] = (field.many?.options ?? []).map((o) => o.id)
    return [
      ['текст дорівнює без регістру', { field: 'custom.txt', op: 'eq', value: 'львів' }, [2]],
      ['текст не дорівнює', { field: 'custom.txt', op: 'neq', value: 'ЛЬВІВ' }, [1, 3]],
      ['текст не містить', { field: 'custom.txt', op: 'not_contains', value: 'київ' }, [2, 3]],
      ['текст починається з', { field: 'custom.txt', op: 'starts_with', value: 'Ки' }, [1]],
      [
        'текст не починається з',
        { field: 'custom.txt', op: 'not_starts_with', value: 'ки' },
        [2, 3],
      ],
      ['адреса не містить', { field: 'custom.addr', op: 'not_contains', value: 'київ' }, [2]],
      ['url починається з', { field: 'custom.site', op: 'starts_with', value: 'https://' }, [1]],
      ['довгий текст містить', { field: 'custom.longtxt', op: 'contains', value: 'опис' }, [1]],
      ['телефон не дорівнює', { field: 'custom.ph', op: 'neq', value: '050 111 22 33' }, [2]],
      ['телефон містить', { field: 'custom.ph', op: 'contains', value: '067123' }, [2]],
      ['телефон містить кінець', { field: 'custom.ph', op: 'contains', value: '34-567' }, [2]],
      ['телефон містить: порядок', { field: 'custom.ph', op: 'contains', value: '0123' }, []],
      ['телефон не містить', { field: 'custom.ph', op: 'not_contains', value: '067123' }, [1]],
      ['телефон починається з', { field: 'custom.ph', op: 'starts_with', value: '0671' }, [2]],
      [
        'телефон починається: середина',
        { field: 'custom.ph', op: 'starts_with', value: '123' },
        [],
      ],
      [
        'телефон не починається з',
        { field: 'custom.ph', op: 'not_starts_with', value: '0671' },
        [1],
      ],
      ['число ≠', { field: 'custom.num', op: 'neq', value: 5 }, [2, 3, 4, 5]],
      ['число ≤', { field: 'custom.num', op: 'lte', value: 5 }, [1, 2]],
      ['число ≥', { field: 'custom.num', op: 'gte', value: 10.5 }, [3, 4]],
      ['деньги ≠', { field: 'custom.money', op: 'neq', value: 500 }, [1, 3, 4, 5]],
      ['деньги ≥', { field: 'custom.money', op: 'gte', value: 500 }, [2, 3]],
      ['дата ≠', { field: 'custom.dt', op: 'neq', value: '2026-03-01' }, [1, 3, 4, 5]],
      ['дата ≤', { field: 'custom.dt', op: 'lte', value: '2026-03-01' }, [1, 2]],
      ['дата ≥', { field: 'custom.dt', op: 'gte', value: '2026-03-01' }, [2, 3]],
      ['время ≥', { field: 'custom.tm', op: 'gte', value: '13:30' }, [2, 3]],
      [
        'интервал: починається в',
        { field: 'custom.rng.start', op: 'eq', value: '2026-02-10' },
        [2],
      ],
      [
        'интервал: починається не в',
        { field: 'custom.rng.start', op: 'neq', value: '2026-02-10' },
        [1, 3, 4, 5],
      ],
      [
        'интервал: починається точно або до',
        { field: 'custom.rng.start', op: 'lte', value: '2026-02-10' },
        [1, 2],
      ],
      [
        'интервал: починається після',
        { field: 'custom.rng.start', op: 'gt', value: '2026-01-01' },
        [2],
      ],
      [
        'интервал: закінчується до',
        { field: 'custom.rng.end', op: 'lt', value: '2026-03-10' },
        [1],
      ],
      [
        'интервал: закінчується точно або після',
        { field: 'custom.rng.end', op: 'gte', value: '2026-03-10' },
        [2],
      ],
      ['интервал: кінець не пусто', { field: 'custom.rng.end', op: 'not_empty' }, [1, 2]],
      ['интервал: включає', { field: 'custom.rng', op: 'includes', value: '2026-01-15' }, [1]],
      ['интервал: включає край', { field: 'custom.rng', op: 'includes', value: '2026-03-10' }, [2]],
      [
        'интервал: включає — нікого',
        { field: 'custom.rng', op: 'includes', value: '2026-02-05' },
        [],
      ],
      ['интервал: пусто', { field: 'custom.rng', op: 'empty' }, [3, 4, 5]],
      ['интервал: не пусто', { field: 'custom.rng', op: 'not_empty' }, [1, 2]],
      ['один вариант: є', { field: 'custom.one', op: 'eq', value: o1 ?? '' }, [1, 3]],
      ['один вариант: не є', { field: 'custom.one', op: 'neq', value: o1 ?? '' }, [2, 4, 5]],
      ['несколько: є (ровно набор)', { field: 'custom.many', op: 'eq', value: [m2 ?? ''] }, [3]],
      [
        'несколько: є (набор в другом порядке)',
        { field: 'custom.many', op: 'eq', value: [m2 ?? '', m1 ?? ''] },
        [1],
      ],
      ['несколько: не є', { field: 'custom.many', op: 'neq', value: [m2 ?? ''] }, [1, 2, 4, 5]],
      [
        'несколько: містить (все указанные)',
        { field: 'custom.many', op: 'contains', value: [m1 ?? '', m2 ?? ''] },
        [1],
      ],
      [
        'несколько: містить один',
        { field: 'custom.many', op: 'contains', value: [m2 ?? ''] },
        [1, 3],
      ],
      [
        'несколько: не містить',
        { field: 'custom.many', op: 'not_contains', value: [m1 ?? '', m2 ?? ''] },
        [2, 3, 4, 5],
      ],
      [
        'несколько: містить що-небудь з',
        { field: 'custom.many', op: 'in', value: [m1 ?? '', m3 ?? ''] },
        [1, 2],
      ],
      [
        'несколько: не містить нічого з',
        { field: 'custom.many', op: 'not_in', value: [m1 ?? '', m3 ?? ''] },
        [3, 4, 5],
      ],
      ['да/нет: не так', { field: 'custom.flag', op: 'neq', value: true }, [2, 3, 4, 5]],
      ['да/нет: не пусто', { field: 'custom.flag', op: 'not_empty' }, [1, 2]],
      ['пользователь: не я', { field: 'custom.who', op: 'neq', value: 'me' }, [2, 3, 4, 5]],
      [
        'пользователь: ни один из',
        { field: 'custom.who', op: 'not_in', value: [manager.id] },
        [1, 3, 4, 5],
      ],
      [
        'пользователь: належить команді',
        { field: 'custom.who', op: 'in_team', value: teamId },
        [2],
      ],
    ]
  }

  /** Какие сделки D1…D5 заполнили каждое поле (значения beforeAll). */
  const FILLED: Record<string, number[]> = {
    txt: [1, 2, 3],
    longtxt: [1],
    ph: [1, 2],
    em: [1],
    site: [1],
    addr: [1, 2],
    num: [1, 2, 3, 4],
    money: [1, 2, 3],
    dt: [1, 2, 3],
    tm: [1, 2, 3],
    rng: [1, 2],
    one: [1, 2, 3],
    many: [1, 2, 3],
    flag: [1, 2],
    who: [1, 2],
  }

  async function expectOperations() {
    for (const [label, condition, expected] of operationCases()) {
      const filter = { and: [{ field: 'pipeline', op: 'eq', value: pipeline }, condition] }
      const found = await ids(admin, `filter=${q(filter)}`)
      expect({ label, found: [...found].sort() }).toEqual({ label, found: D(...expected).sort() })
    }
  }

  async function markAndBuild(code: string, project = projectA) {
    const target = field[code]
    if (!target) throw new Error(`нет поля ${code}`)
    const updated = await json<FieldDefinitionSummary>(
      await api(admin, project)('PUT', `/fields/${target.id}`, { isFrequentlyFiltered: true }),
    )
    expect(updated.indexState).toBe('building')
    expect(await buildFieldIndex(h.appDb, { projectId: project, fieldId: target.id }, 2)).toBe(
      'ready',
    )
  }

  /** Строки копии поля: [номер части, текст, число] по записям. */
  async function copyOf(fieldId: string) {
    const rows = await h.owner
      .selectFrom('custom_value')
      .select(['record_id', 'part', 'value_text', 'value_number', 'project_id'])
      .where('field_id', '=', fieldId)
      .orderBy('record_id')
      .orderBy('part')
      .orderBy('value_text')
      .orderBy('value_number')
      .execute()
    return rows
  }

  describe('построитель запроса: таблица операций', () => {
    it('каждая строка таблицы операций находит ровно ожидаемые сделки (по `custom`, без копии)', async () => {
      await expectOperations()
    })

    it('«порожньо» и «не порожньо» — у всех 15 типов пользовательских полей', async () => {
      const types = Object.keys(FILLED).map((code) => field[code]?.type)
      expect([...new Set(types)].sort()).toEqual([...FIELD_TYPES].sort())
      for (const [code, filled] of Object.entries(FILLED)) {
        for (const op of ['empty', 'not_empty'] as const) {
          const filter = {
            and: [
              { field: 'pipeline', op: 'eq', value: pipeline },
              { field: `custom.${code}`, op },
            ],
          }
          const found = (await ids(admin, `filter=${q(filter)}`)).sort()
          const expected =
            op === 'not_empty' ? filled : [1, 2, 3, 4, 5].filter((n) => !filled.includes(n))
          expect({ code, op, found }).toEqual({ code, op, found: D(...expected).sort() })
        }
      }
    })

    it('группы И/ИЛИ с системными и пользовательскими полями вместе', async () => {
      const [o1] = options
      const filter: FilterGroup = {
        and: [
          { field: 'pipeline', op: 'eq', value: pipeline },
          {
            or: [
              {
                and: [
                  { field: 'title', op: 'contains', value: 'Аль' },
                  { field: 'custom.num', op: 'gt', value: 1 },
                ],
              },
              {
                and: [
                  { field: 'custom.one', op: 'in', value: [o1 ?? ''] },
                  { field: 'custom.dt', op: 'gt', value: '2026-06-01' },
                ],
              },
              { field: 'custom.money', op: 'empty' },
            ],
          },
        ],
      }
      expect((await ids(admin, `filter=${q(filter)}`)).sort()).toEqual(D(1, 3, 4, 5).sort())
      const count = await json<ListCount>(
        await api(admin)('GET', `/deals/count?status=any&filter=${q(filter)}`),
      )
      expect(count).toEqual({ count: 4, approximate: false })
    })

    it('значения — параметрами: код поля и значение не попадают в текст SQL', async () => {
      const injected = "x'); drop table deal; --"
      const catalog = await withProject(h.appDb, projectA, (trx) =>
        loadFilterCatalog(trx, fullPermissions(), 'deal'),
      )
      const compiled = h.appDb
        .selectFrom('deal')
        .select('deal.id')
        .where(
          compileFilter(
            'deals',
            {
              or: [
                { field: `custom.${field.txt?.id}`, op: 'contains', value: injected },
                { field: `custom.${field.txt?.id}`, op: 'eq', value: injected },
                { field: `custom.${field.num?.id}`, op: 'between', value: [1, 4242.5] },
                { field: `custom.${field.txt?.id}`, op: 'not_starts_with', value: injected },
                { field: `custom.${field.who?.id}`, op: 'in_team', value: randomUUID() },
                { field: `custom.${field.rng?.id}`, op: 'includes', value: '2026-04-24' },
              ],
            },
            { actorId: 'me-id', custom: catalog, zones: zonesOf(KYIV, null) },
          ),
        )
        .compile()
      expect(compiled.sql).not.toContain('drop table')
      expect(compiled.sql).not.toContain('txt')
      expect(compiled.sql).not.toContain('4242')
      expect(compiled.sql).not.toContain('2026-04-24')
      expect(compiled.parameters).toContain(injected)
      expect(compiled.parameters).toContain(`${injected}%`)
      expect(compiled.parameters).toContain('2026-04-24')
      expect(compiled.parameters).toContain('txt')
    })

    it('неверные условия — 400, неизвестный код — 422 CUSTOM_FIELD_UNKNOWN', async () => {
      const bad = [
        { field: 'custom.num', op: 'contains', value: 'x' },
        { field: 'custom.num', op: 'between', value: [5, 1] },
        { field: 'custom.rng', op: 'lt', value: '2026-01-01' },
        { field: 'custom.dt', op: 'eq', value: '2026-02-30' },
        { field: 'custom.one', op: 'in', value: ['не-uuid'] },
      ]
      for (const condition of bad) {
        const res = await api(admin)('GET', `/deals?filter=${q({ and: [condition] })}`)
        expect(res.status, JSON.stringify(condition)).toBe(400)
      }
      const unknown = await api(admin)(
        'GET',
        `/deals?filter=${q({ and: [{ field: 'custom.nope', op: 'empty' }] })}`,
      )
      expect(await json(unknown, 422)).toMatchObject({ code: 'CUSTOM_FIELD_UNKNOWN' })
    })
  })

  describe('колонки, сортировка и выгрузка', () => {
    it('сортировка по пользовательскому полю идёт по страницам курсором; пустые — в конце при обоих направлениях (тикет crm-filters/24)', async () => {
      const inPipeline = `pipeline=${pipeline}&limit=2`
      expect(await ids(admin, `${inPipeline}&sort=custom.num:asc`)).toEqual(D(2, 1, 3, 4, 5))
      expect(await ids(admin, `${inPipeline}&sort=custom.num:desc`)).toEqual(D(4, 3, 1, 2, 5))
      const byText = await ids(admin, `${inPipeline}&sort=custom.txt:asc`)
      expect(byText.slice(0, 3)).toEqual(D(1, 2, 3))
      expect(byText.slice(3).sort()).toEqual(D(4, 5).sort())
      // Один вариант — по порядку вариантов: «Перший» (D1, D3), «Другий» (D2).
      const byOption = await ids(admin, `${inPipeline}&sort=custom.one:asc`)
      expect(byOption.slice(0, 2).sort()).toEqual(D(1, 3).sort())
      expect(byOption[2]).toBe(D(2)[0])
      expect(byOption.slice(3).sort()).toEqual(D(4, 5).sort())
      // «Несколько вариантов» не сортируется.
      expect((await api(admin)('GET', `/deals?sort=custom.many:asc`)).status).toBe(400)
    })

    it('выгрузка: выбранные колонки полей, варианты и пользователи — названиями', async () => {
      const columns = [
        'title',
        'custom.one',
        'custom.many',
        'custom.flag',
        'custom.who',
        'custom.money',
        'custom.rng',
      ].join(',')
      const res = await api(admin)(
        'GET',
        `/deals/export.csv?status=any&pipeline=${pipeline}&sort=title:asc&columns=${columns}`,
      )
      const text = await res.text()
      expect(res.status, text).toBe(200)
      const lines = text.replace('﻿', '').trim().split('\r\n')
      expect(lines[0]).toBe('Назва,Поле one,Поле many,Поле flag,Поле who,Поле money,Поле rng')
      expect(lines[1]).toBe('Альфа,Перший,"А, Б",Так,Власник,100 UAH,2026-01-01 — 2026-01-31')
      expect(lines[2]).toBe('Бета,Другий,В,Ні,Користувач,500 EUR,2026-02-10 — 2026-03-10')
      const ru = await api(admin)(
        'GET',
        `/deals/export.csv?status=any&pipeline=${pipeline}&columns=custom.flag&lang=ru`,
      )
      expect((await ru.text()).replace('﻿', '').split('\r\n')[0]).toBe('Поле flag ru')
    })
  })

  describe('права: скрытая группа', () => {
    it('условие, сортировка и колонка выгрузки по скрытому полю — 422 CUSTOM_FIELD_UNKNOWN, как неизвестный код', async () => {
      const call = api(limited)
      const condition = { and: [{ field: 'custom.secret', op: 'not_empty' }] }
      const byId = { and: [{ field: `custom.${secret.id}`, op: 'not_empty' }] }
      for (const path of [
        `/deals?filter=${q(condition)}`,
        `/deals?filter=${q(byId)}`,
        `/deals/count?filter=${q(condition)}`,
        '/deals?sort=custom.secret:asc',
        '/deals/export.csv?columns=title,custom.secret',
      ]) {
        expect(problemFields(await json(await call('GET', path), 422), 422), path).toEqual({
          code: 'CUSTOM_FIELD_UNKNOWN',
          details: { field: expect.stringMatching(/^custom\./) },
        })
      }
      expect(
        await json(
          await call('POST', '/filters', {
            type: 'deals',
            name: 'Таємне',
            visibility: 'personal',
            conditions: condition,
          }),
          422,
        ),
      ).toMatchObject({ code: 'CUSTOM_FIELD_UNKNOWN' })
      // Администратору то же условие — 200.
      expect((await api(admin)('GET', `/deals?filter=${q(condition)}`)).status).toBe(200)
    })

    it('в выгрузке и выдаче канбана нет кода и значения скрытого поля', async () => {
      await json(
        await api(admin)('PUT', `/pipelines/${pipeline}/card-fields`, {
          fieldIds: [secret.id, field.num?.id],
        }),
      )
      const csv = await (
        await api(limited)(
          'GET',
          `/deals/export.csv?status=any&pipeline=${pipeline}&columns=title,custom.num`,
        )
      ).text()
      expect(csv).toContain('Поле num')
      for (const leak of ['secret', 'таємниця', secret.id]) expect(csv).not.toContain(leak)
      const page = await api(limited)('GET', `/deals?status=any&pipeline=${pipeline}&view=kanban`)
      const text = await page.text()
      expect(page.status, text).toBe(200)
      for (const leak of ['secret', 'таємниця']) expect(text).not.toContain(leak)
      const cardFields = await json<KanbanCardFields>(
        await api(limited)('GET', `/pipelines/${pipeline}/card-fields`),
      )
      expect(cardFields).toEqual({ fieldIds: [field.num?.id] })
      // Администратор видит оба поля карточки.
      const adminCard = await json<DealsPage>(
        await api(admin)('GET', `/deals?status=any&pipeline=${pipeline}&view=kanban`),
      )
      const first = adminCard.data.find((item) => item.id === D(1)[0])
      expect(first?.custom).toEqual({ secret: 'таємниця-1', num: 5 })
    })
  })

  describe('карточка канбана', () => {
    it('семь полей сохраняются по порядку, восемь — 422; выдача канбана отдаёт значения только выбранных полей', async () => {
      const eight = ['txt', 'num', 'dt', 'flag', 'tm', 'rng', 'money', 'site'].map(
        (code) => field[code]?.id,
      )
      const seven = eight.slice(0, 7)
      expect(
        await json<KanbanCardFields>(
          await api(admin)('PUT', `/pipelines/${pipeline}/card-fields`, { fieldIds: seven }),
        ),
      ).toEqual({ fieldIds: seven })
      const full = await json<DealsPage>(
        await api(admin)('GET', `/deals?status=any&pipeline=${pipeline}&view=kanban`),
      )
      expect(
        Object.keys(full.data.find((item) => item.id === D(1)[0])?.custom ?? {}).sort(),
      ).toEqual(['dt', 'flag', 'money', 'num', 'rng', 'tm', 'txt'])
      expect(
        await json(
          await api(admin)('PUT', `/pipelines/${pipeline}/card-fields`, { fieldIds: eight }),
          422,
        ),
      ).toMatchObject({ code: 'TOO_MANY_CARD_FIELDS', details: { limit: 7 } })
      const chosen = [field.flag?.id, field.txt?.id]
      expect(
        await json<KanbanCardFields>(
          await api(admin)('PUT', `/pipelines/${pipeline}/card-fields`, { fieldIds: chosen }),
        ),
      ).toEqual({ fieldIds: chosen })
      const page = await json<DealsPage>(
        await api(limited)('GET', `/deals?status=any&pipeline=${pipeline}&view=kanban`),
      )
      const byId = new Map(page.data.map((item) => [item.id, item.custom]))
      expect(byId.get(D(1)[0] ?? '')).toEqual({ flag: true, txt: 'Київ центр' })
      // Пустое поле карточки в ответе не приходит.
      expect(byId.get(D(3)[0] ?? '')).toEqual({ txt: 'Одеса' })
      expect(byId.get(D(5)[0] ?? '')).toEqual({})
      // Без выбора канбана список отдаёт все видимые поля: у D1 заполнены все 15 типов и «Таємна».
      const list = await json<DealsPage>(
        await api(admin)('GET', `/deals?status=any&pipeline=${pipeline}`),
      )
      expect(Object.keys(list.data.find((i) => i.id === D(1)[0])?.custom ?? {}).length).toBe(16)
      // view=kanban без воронки — 400; менеджер настройки не меняет — 403.
      expect((await api(manager)('GET', '/deals?view=kanban')).status).toBe(400)
      expect(
        (await api(manager)('PUT', `/pipelines/${pipeline}/card-fields`, { fieldIds: [] })).status,
      ).toBe(403)
      // Поле контакта и чужое поле на карточку сделки не ставятся.
      const contactGroup = await json<FieldGroupSummary>(
        await api(admin)('POST', '/field-groups', { entity: 'contact', nameUk: 'Контакт' }),
        201,
      )
      const contactField = await createField(projectA, contactGroup.id, 'city', 'text')
      expect(
        await json(
          await api(admin)('PUT', `/pipelines/${pipeline}/card-fields`, {
            fieldIds: [contactField.id],
          }),
          422,
        ),
      ).toMatchObject({ code: 'CUSTOM_FIELD_UNKNOWN' })
      // Архивное поле с карточки пропадает само.
      await json(await api(admin)('POST', `/fields/${field.flag?.id}/archive`))
      expect(
        await json<KanbanCardFields>(await api(admin)('GET', `/pipelines/${pipeline}/card-fields`)),
      ).toEqual({ fieldIds: [field.txt?.id] })
      await json(await api(admin)('POST', `/fields/${field.flag?.id}/restore`))
    })

    it('база не примет восьмое поле карточки', async () => {
      await expect(
        h.owner
          .insertInto('pipeline_card_field')
          .values({
            project_id: projectA,
            pipeline_id: pipeline,
            field_id: field.em?.id ?? '',
            position: 8,
          })
          .execute(),
      ).rejects.toThrow(/pipeline_card_field_position_check/)
    })
  })

  describe('сохранённые фильтры', () => {
    it('сохраняется, открывается и даёт тот же результат; после архива поля — пометка «умова недоступна» и без условия', async () => {
      const filter: FilterGroup = {
        and: [
          { field: 'pipeline', op: 'eq', value: pipeline },
          { field: 'custom.num', op: 'gt', value: 1 },
        ],
      }
      const direct = await ids(admin, `filter=${q(filter)}`)
      expect(direct.sort()).toEqual(D(1, 3, 4).sort())
      const saved = await json<SavedFilterResponse>(
        await api(admin)('POST', '/filters', {
          type: 'deals',
          name: 'Число більше 1',
          visibility: 'project',
          conditions: filter,
        }),
        201,
      )
      // Хранится по id поля.
      expect(saved.conditions).toEqual({
        and: [
          { field: 'pipeline', op: 'eq', value: pipeline },
          { field: `custom.${field.num?.id}`, op: 'gt', value: 1 },
        ],
      })
      const open = async (user: SignedInUser) =>
        (await json<SavedFilterResponse[]>(await api(user)('GET', '/filters?type=deals'))).find(
          (f) => f.id === saved.id,
        )
      const opened = await open(admin)
      expect(opened?.unavailableConditions).toBe(0)
      expect((await ids(admin, `filter=${q(opened?.conditions)}`)).sort()).toEqual(direct.sort())

      await json(await api(admin)('POST', `/fields/${field.num?.id}/archive`))
      const archived = await open(admin)
      expect(archived?.unavailableConditions).toBe(1)
      expect(archived?.conditions).toEqual({
        and: [{ field: 'pipeline', op: 'eq', value: pipeline }],
      })
      // Применить его можно: условие по архивному полю не применяется.
      expect((await ids(admin, `filter=${q(archived?.conditions)}`)).sort()).toEqual(
        D(1, 2, 3, 4, 5).sort(),
      )
      // Прямой запрос с архивным полем — 422.
      expect((await api(admin)('GET', `/deals?filter=${q(filter)}`)).status).toBe(422)

      await json(await api(admin)('POST', `/fields/${field.num?.id}/restore`))
      expect((await open(admin))?.unavailableConditions).toBe(0)
    })

    it('условие по полю, скрытому от того, кто открыл общий фильтр, не применяется', async () => {
      const saved = await json<SavedFilterResponse>(
        await api(admin)('POST', '/filters', {
          type: 'deals',
          name: 'З таємним полем',
          visibility: 'project',
          conditions: {
            or: [
              { field: 'custom.secret', op: 'not_empty' },
              { field: 'custom.num', op: 'eq', value: 5 },
            ],
          },
        }),
        201,
      )
      const list = await json<SavedFilterResponse[]>(
        await api(limited)('GET', '/filters?type=deals'),
      )
      const opened = list.find((f) => f.id === saved.id)
      expect(opened?.unavailableConditions).toBe(1)
      expect(JSON.stringify(opened)).not.toContain(secret.id)
      expect(opened?.conditions).toEqual({
        or: [{ field: `custom.${field.num?.id}`, op: 'eq', value: 5 }],
      })
    })
  })

  describe('контакты и организации', () => {
    it('фильтр, сортировка и выгрузка по полям контакта и организации', async () => {
      const contactGroup = await json<FieldGroupSummary>(
        await api(admin)('POST', '/field-groups', { entity: 'contact', nameUk: 'Контакти' }),
        201,
      )
      const age = await createField(projectA, contactGroup.id, 'age', 'number')
      const orgGroup = await json<FieldGroupSummary>(
        await api(admin)('POST', '/field-groups', {
          entity: 'organization',
          nameUk: 'Організації',
        }),
        201,
      )
      const size = await createField(projectA, orgGroup.id, 'size', 'single_option', {
        options: [{ nameUk: 'Мала' }, { nameUk: 'Велика' }],
      })
      const contacts = await h.owner
        .insertInto('contact')
        .values(
          [20, 40, 30].map((value, i) => ({
            project_id: projectA,
            first_name: `Вік${i}`,
            custom: JSON.stringify({ age: value }),
          })),
        )
        .returning('id')
        .execute()
      const [small, big] = size.options.map((o) => o.id)
      const orgs = await h.owner
        .insertInto('organization')
        .values(
          [small, big].map((option, i) => ({
            project_id: projectA,
            name: `Організація ${i}`,
            custom: JSON.stringify({ size: option }),
          })),
        )
        .returning('id')
        .execute()

      const contactPage = await json<{ data: { id: string }[] }>(
        await api(admin)(
          'GET',
          `/contacts/list?filter=${q({ and: [{ field: 'custom.age', op: 'gt', value: 25 }] })}&sort=custom.age:desc`,
        ),
      )
      expect(contactPage.data.map((i) => i.id)).toEqual([contacts[1]?.id, contacts[2]?.id])
      const orgPage = await json<{ data: { id: string }[] }>(
        await api(admin)(
          'GET',
          `/organizations/list?filter=${q({ and: [{ field: `custom.${size.id}`, op: 'in', value: [big] }] })}`,
        ),
      )
      expect(orgPage.data.map((i) => i.id)).toEqual([orgs[1]?.id])
      const csv = await (
        await api(admin)('GET', `/organizations/export.csv?columns=name,custom.size&sort=name:asc`)
      ).text()
      expect(csv).toContain('Організація 1,Велика')
      expect((await api(admin)('GET', `/contacts/list?sort=custom.unknown:asc`)).status).toBe(422)
      expect(age.entity).toBe('contact')
    })
  })

  describe('копия значений «часто фильтруют»', () => {
    it('с готовой копией таблица операций даёт те же сделки, а запрос идёт через custom_value', async () => {
      for (const code of Object.keys(field)) await markAndBuild(code)
      const [o1] = options
      // Копия: по строке на значение, у «несколько» — на каждый вариант, у интервала — две.
      const many = await copyOf(field.many?.id ?? '')
      expect(many.filter((r) => r.record_id === D(1)[0]).length).toBe(2)
      const rng = await copyOf(field.rng?.id ?? '')
      expect(rng.filter((r) => r.record_id === D(1)[0]).map((r) => [r.part, r.value_text])).toEqual(
        [
          [1, '2026-01-01'],
          [2, '2026-01-31'],
        ],
      )
      const money = await copyOf(field.money?.id ?? '')
      expect(money.map((r) => r.value_number).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([
        100, 500, 1000,
      ])
      await expectOperations()
      const catalog = await withProject(h.appDb, projectA, (trx) =>
        loadFilterCatalog(trx, fullPermissions(), 'deal'),
      )
      // Поля контакта и организации (via, crm-filters/16) копию здесь не строили.
      const own = catalog.filter((f) => f.via === undefined)
      expect(own.every((f) => f.indexReady || f.code === 'secret')).toBe(true)
      const compiled = h.appDb
        .selectFrom('deal')
        .select('deal.id')
        .where(
          compileFilter(
            'deals',
            { and: [{ field: `custom.${field.one?.id}`, op: 'in', value: [o1 ?? ''] }] },
            { actorId: admin.id, custom: catalog, zones: zonesOf(KYIV, null) },
          ),
        )
        .compile()
      expect(compiled.sql).toContain('custom_value')
    })

    it('копия следует за `custom`: изменение, очистка, запись в обход API, удаление записи', async () => {
      const num = field.num?.id ?? ''
      const [id] = await seed(projectA, pipeline, stages[1] ?? '', [{ num: 1 }])
      const valuesOf = async () =>
        (await copyOf(num)).filter((r) => r.record_id === id).map((r) => r.value_number)
      expect(await valuesOf()).toEqual([1])
      await json(await api(admin)('PUT', `/deals/${id}`, { custom: { num: 7 } }))
      expect(await valuesOf()).toEqual([7])
      await json(await api(admin)('PUT', `/deals/${id}`, { custom: { num: null } }))
      expect(await valuesOf()).toEqual([])
      // Запись в обход общего пути (как фоновые задачи): ролью приложения прямо в таблицу.
      await withProject(h.appDb, projectA, (trx) =>
        sql`update deal set custom = custom || '{"num": 9}'::jsonb where id = ${id}`.execute(trx),
      )
      expect(await valuesOf()).toEqual([9])
      // Массовая операция по фильтру с условием по пользовательскому полю: выбор — по копии.
      const access = await withProject(h.appDb, projectA, (trx) => loadMemberAccess(trx, admin.id))
      if (!access) throw new Error('нет доступа')
      const selected = await withProject(h.appDb, projectA, async (trx) =>
        archiveDeals.select(
          trx,
          { and: [{ field: 'custom.num', op: 'eq', value: 9 }] },
          {
            bulkJobId: randomUUID(),
            projectId: projectA,
            initiatorId: admin.id,
            access,
            viewer: await resolveViewer(trx, admin.id, PROJECT_TEAMS, 'all'),
            timeZone: null,
            params: {},
          },
        ),
      )
      expect(selected).toEqual([id])
      await h.owner
        .deleteFrom('deal')
        .where('id', '=', id ?? '')
        .execute()
      expect(await valuesOf()).toEqual([])
    })

    it('снятие отметки и архив убирают копию; восстановление строит её заново', async () => {
      const dt = field.dt?.id ?? ''
      expect((await copyOf(dt)).length).toBe(3)
      const off = await json<FieldDefinitionSummary>(
        await api(admin)('PUT', `/fields/${dt}`, { isFrequentlyFiltered: false }),
      )
      expect(off.indexState).toBeNull()
      expect(await copyOf(dt)).toEqual([])
      await markAndBuild('dt')
      expect((await copyOf(dt)).length).toBe(3)

      const archived = await json<FieldDefinitionSummary>(
        await api(admin)('POST', `/fields/${dt}/archive`),
      )
      expect(archived.indexState).toBeNull()
      expect(await copyOf(dt)).toEqual([])
      const restored = await json<FieldDefinitionSummary>(
        await api(admin)('POST', `/fields/${dt}/restore`),
      )
      expect(restored.indexState).toBe('building')
      // Пока строится, фильтр работает по `custom`.
      const filter = { and: [{ field: 'custom.dt', op: 'eq', value: '2026-03-01' }] }
      expect(await ids(admin, `filter=${q(filter)}`)).toEqual(D(2))
      expect(await buildFieldIndex(h.appDb, { projectId: projectA, fieldId: dt })).toBe('ready')
      expect((await copyOf(dt)).length).toBe(3)
    })

    it('задача: повторный запуск не размножает строки; прежняя копия «готово» не ставит', async () => {
      const txt = field.txt?.id ?? ''
      await json(await api(admin)('PUT', `/fields/${txt}`, { isFrequentlyFiltered: false }))
      await json(await api(admin)('PUT', `/fields/${txt}`, { isFrequentlyFiltered: true }))
      const outcomes = await Promise.all([
        buildFieldIndex(h.appDb, { projectId: projectA, fieldId: txt }, 1),
        buildFieldIndex(h.appDb, { projectId: projectA, fieldId: txt }, 1),
        buildFieldIndex(h.appDb, { projectId: projectA, fieldId: txt }, 2),
      ])
      expect(outcomes).toContain('ready')
      expect((await copyOf(txt)).map((r) => r.value_text).sort()).toEqual(
        ['Київ центр', 'Львів', 'Одеса'].sort(),
      )
      expect(await buildFieldIndex(h.appDb, { projectId: projectA, fieldId: txt })).toBe('skipped')
      // Та же строка второй раз база не примет.
      const [row] = await copyOf(txt)
      if (!row) throw new Error('нет строки')
      await expect(
        h.owner
          .insertInto('custom_value')
          .values({
            project_id: row.project_id,
            field_id: txt,
            record_id: row.record_id,
            part: row.part,
            value_text: row.value_text,
            value_number: row.value_number,
          })
          .execute(),
      ).rejects.toThrow(/custom_value_text_idx/)
    })

    it('ошибка задачи переводит поле в failed с текстом ошибки', async () => {
      const big = await createField(projectA, group.id, 'big', 'number')
      // Число, которого нет в float8: так значение могло лечь только в обход API.
      const [id] = await seed(projectA, pipeline, stages[1] ?? '', [{}])
      await sql`update deal set custom = '{"big": 1e400}'::jsonb where id = ${id}`.execute(h.owner)
      const marked = await json<FieldDefinitionSummary>(
        await api(admin)('PUT', `/fields/${big.id}`, { isFrequentlyFiltered: true }),
      )
      expect(marked.indexState).toBe('building')
      expect(await buildFieldIndex(h.appDb, { projectId: projectA, fieldId: big.id })).toBe(
        'failed',
      )
      const failed = await json<FieldDefinitionSummary>(
        await api(admin)('GET', `/fields/${big.id}`),
      )
      expect(failed.indexState).toBe('failed')
      expect(failed.indexError).toMatch(/out of range/)
      expect(await copyOf(big.id)).toEqual([])
      await h.owner
        .deleteFrom('deal')
        .where('id', '=', id ?? '')
        .execute()
    })
  })

  describe('массовая операция по фильтру с пользовательским полем', () => {
    const queued: BulkJobMessage[] = []
    const actions = new Map(DEAL_BULK_REGISTRY)
    let bulkApp: ReturnType<typeof createApp>
    /** Участник с «массовыми операциями»; группа «Таємна» от его роли скрыта. */
    let initiator: SignedInUser
    let roleId: string
    const basePermissions = {
      actions: { deals: ['view', 'create', 'edit', 'delete'] },
      scopes: { deals: { read: 'all', write: 'all' } },
      standalone: ['bulk_operations', 'transfer_deals'],
    }

    beforeAll(async () => {
      // Приложение с действиями сделок; очередь — список: операцию выполняет runBulkJob ниже.
      bulkApp = createApp({
        auth: h.auth,
        db: h.appDb,
        bulk: {
          actions,
          enqueue: async (_trx, message) => {
            queued.push(message)
          },
        },
      })
      initiator = await h.signIn()
      const role = await json<RoleSummary>(
        await admin.api('POST', '/roles', {
          project: projectA,
          body: {
            name: 'Масові',
            permissions: { ...basePermissions, fieldGroups: { [hiddenGroup.id]: 'hidden' } },
          },
        }),
        201,
      )
      roleId = role.id
      await h.owner
        .insertInto('project_member')
        .values({ project_id: projectA, user_id: initiator.id, role_id: role.id })
        .execute()
    })

    const start = (user: SignedInUser, body: unknown) =>
      user.call(bulkApp, 'POST', '/v1/bulk-jobs', { project: projectA, body })

    /** Выполняет операцию так же, как обработчик очереди, и отдаёт её состояние. */
    async function run(user: SignedInUser, started: BulkJobSummary) {
      const message = queued.find((m) => m.bulkJobId === started.id)
      if (!message) throw new Error('операции нет в очереди')
      await runBulkJob(h.appDb, actions, message)
      return json<BulkJobDetails>(
        await user.call(bulkApp, 'GET', `/v1/bulk-jobs/${started.id}`, { project: projectA }),
      )
    }

    /** Архив и корзина сделок — прямо из базы. */
    async function stateOf(dealIds: string[]) {
      const rows = await h.owner
        .selectFrom('deal')
        .select(['id', 'archived_at', 'deleted_at'])
        .where('id', 'in', dealIds)
        .execute()
      return Object.fromEntries(
        rows.map((r) => [
          r.id,
          { archived: r.archived_at !== null, deleted: r.deleted_at !== null },
        ]),
      )
    }
    const untouched = (dealIds: string[]) =>
      Object.fromEntries(dealIds.map((id) => [id, { archived: false, deleted: false }]))

    it('запуск проверяет фильтр целиком с каталогом инициатора: неверное условие после пользовательского — 400', async () => {
      const before = queued.length
      const cases: [Record<string, unknown>, string][] = [
        [
          {
            and: [
              { field: 'custom.num', op: 'contains', value: 'x' },
              { field: 'title', op: 'bogus' },
            ],
          },
          'фильтр: .and.0.op — оператор не подходит к полю',
        ],
        [
          {
            and: [
              { field: 'custom.num', op: 'eq', value: 5 },
              { field: 'title', op: 'bogus' },
            ],
          },
          'фильтр: .and.1.op — оператор не подходит к полю',
        ],
      ]
      const launches: [string, Record<string, unknown>][] = [
        ['deals.archive', {}],
        ['deals.unarchive', {}],
        ['deals.trash', {}],
        ['deals.assign', { ownerId: null }],
        ['deals.stage', { stageId: stages[1] }],
      ]
      for (const [filter, problem] of cases) {
        for (const [action, params] of launches) {
          const res = await start(initiator, { action, params, selection: { filter } })
          expect({ action, body: problemFields(await json(res, 400), 400) }).toEqual({
            action,
            body: { code: 'INVALID_PARAMS', detail: problem },
          })
        }
      }
      expect(queued.length).toBe(before)
      // Верное условие по видимому полю — запуск принят.
      const good = { and: [{ field: 'custom.num', op: 'eq', value: 5 }] }
      expect(
        (await start(initiator, { action: 'deals.archive', selection: { filter: good } })).status,
      ).toBe(202)
      expect(queued.length).toBe(before + 1)
    })

    it('неизвестное и скрытое от роли поле в фильтре запуска — один и тот же ответ', async () => {
      const answer = async (user: SignedInUser, field: string) => {
        const res = await start(user, {
          action: 'deals.archive',
          selection: { filter: { and: [{ field, op: 'eq', value: 'x' }] } },
        })
        return { status: res.status, body: await res.text() }
      }
      const unknownCode = await answer(initiator, 'custom.nope')
      expect(unknownCode).toEqual({
        status: 400,
        body: JSON.stringify({
          type: 'about:blank',
          title: 'Bad Request',
          status: 400,
          code: 'INVALID_PARAMS',
          detail: 'фильтр: .and.0.field — неизвестное поле',
        }),
      })
      expect(await answer(initiator, 'custom.secret')).toEqual(unknownCode)
      expect(await answer(initiator, `custom.${secret.id}`)).toEqual(
        await answer(initiator, `custom.${randomUUID()}`),
      )
      expect((await answer(initiator, `custom.${secret.id}`)).body).toBe(unknownCode.body)
      // Тот, кому группа видна, по тому же полю запускает.
      expect((await answer(admin, 'custom.secret')).status).toBe(202)
    })

    it('фильтр с относительной датой выбирает сделки по поясу проекта (crm-filters/13)', async () => {
      /** Две сделки «Створено — сьогодні» в корзину в момент NOW: какие ушли. */
      async function trashToday(): Promise<Record<string, boolean>> {
        const p = await createPipeline(projectA)
        const own = await seed(projectA, p.id, p.stages[0] ?? '', [{}, {}])
        // По Киеву: первая — 4 груд. 00:10 («сьогодні» в момент NOW), вторая — 3 груд. 23:50
        // («вчора»). По UTC и в Нью-Йорке (UTC−5) обе — 3 груд.
        const created = ['2026-12-03T22:10:00Z', '2026-12-03T21:50:00Z']
        for (const [index, id] of own.entries()) {
          await h.owner
            .updateTable('deal')
            .set({ created_at: created[index] ?? '' })
            .where('id', '=', id)
            .execute()
        }
        const filter = {
          and: [
            { field: 'pipeline', op: 'eq', value: p.id },
            { field: 'createdAt', op: 'eq', value: { relative: 'today' } },
          ],
        }
        const job = await at(NOW, async () => {
          const started = await json<BulkJobSummary>(
            await start(initiator, { action: 'deals.trash', selection: { filter } }),
            202,
          )
          return run(initiator, started)
        })
        expect(job).toMatchObject({ status: 'done' })
        const state = await stateOf(own)
        return {
          today: state[own[0] ?? '']?.deleted ?? false,
          yesterday: state[own[1] ?? '']?.deleted ?? false,
        }
      }

      expect(await trashToday(), 'Київ').toEqual({ today: true, yesterday: false })
      // Тот же момент, проект в Нью-Йорке: «сьогодні» там — 3 груд., обе сделки.
      const setZone = (timezone: string) =>
        h.owner.updateTable('project').set({ timezone }).where('id', '=', projectA).execute()
      await setZone('America/New_York')
      try {
        expect(await trashToday(), 'Нью-Йорк').toEqual({ today: true, yesterday: true })
      } finally {
        await setZone(KYIV)
      }
    })

    it('поле условия ушло в архив между запуском и выбором — операция failed, ни одна сделка не в корзине', async () => {
      const target = await createField(projectA, group.id, 'bulkarch', 'number')
      const p = await createPipeline(projectA)
      const own = await seed(projectA, p.id, p.stages[0] ?? '', [
        { bulkarch: 1 },
        { bulkarch: 1 },
        { bulkarch: 2 },
        {},
      ])
      const filter = {
        and: [
          { field: 'pipeline', op: 'eq', value: p.id },
          { field: 'custom.bulkarch', op: 'eq', value: 1 },
        ],
      }
      const started = await json<BulkJobSummary>(
        await start(initiator, { action: 'deals.trash', selection: { filter } }),
        202,
      )
      await json(await api(admin)('POST', `/fields/${target.id}/archive`))

      const job = await run(initiator, started)
      expect(job).toMatchObject({
        status: 'failed',
        failure: 'FILTER_UNAVAILABLE',
        total: null,
        processed: 0,
        failed: 0,
      })
      expect(job.finishedAt).not.toBeNull()
      expect(await stateOf(own)).toEqual(untouched(own))
      // Повтор той же задачи (как у pg-boss) ничего не меняет.
      await runBulkJob(h.appDb, actions, { projectId: projectA, bulkJobId: started.id })
      expect(await stateOf(own)).toEqual(untouched(own))

      // Проверка самой проверки: с восстановленным полем тот же фильтр берёт ровно две сделки.
      await json(await api(admin)('POST', `/fields/${target.id}/restore`))
      const again = await json<BulkJobSummary>(
        await start(initiator, { action: 'deals.trash', selection: { filter } }),
        202,
      )
      expect(await run(initiator, again)).toMatchObject({ status: 'done', total: 2, processed: 2 })
      const [first, second, ...rest] = own
      expect(await stateOf(own)).toEqual({
        ...untouched(rest),
        [first ?? '']: { archived: false, deleted: true },
        [second ?? '']: { archived: false, deleted: true },
      })
    })

    it('группа поля стала скрытой от инициатора между запуском и выбором — операция failed, ни одна сделка не в архиве', async () => {
      const closing = await json<FieldGroupSummary>(
        await api(admin)('POST', '/field-groups', { entity: 'deal', nameUk: 'Масова' }),
        201,
      )
      const target = await createField(projectA, closing.id, 'bulkhid', 'text')
      const p = await createPipeline(projectA)
      const own = await seed(projectA, p.id, p.stages[0] ?? '', [
        { bulkhid: 'так' },
        { bulkhid: 'ні' },
        {},
      ])
      const filter = {
        and: [
          { field: 'pipeline', op: 'eq', value: p.id },
          { field: `custom.${target.id}`, op: 'eq', value: 'так' },
        ],
      }
      const started = await json<BulkJobSummary>(
        await start(initiator, { action: 'deals.archive', selection: { filter } }),
        202,
      )
      await json(
        await admin.api('PUT', `/roles/${roleId}`, {
          project: projectA,
          body: {
            permissions: {
              ...basePermissions,
              fieldGroups: { [hiddenGroup.id]: 'hidden', [closing.id]: 'hidden' },
            },
          },
        }),
      )

      const job = await run(initiator, started)
      expect(job).toMatchObject({
        status: 'failed',
        failure: 'FILTER_UNAVAILABLE',
        total: null,
        processed: 0,
        failed: 0,
      })
      expect(await stateOf(own)).toEqual(untouched(own))

      // Проверка самой проверки: тот, кому группа видна, тем же фильтром архивирует одну сделку.
      const control = await json<BulkJobSummary>(
        await start(admin, { action: 'deals.archive', selection: { filter } }),
        202,
      )
      expect(await run(admin, control)).toMatchObject({ status: 'done', total: 1, processed: 1 })
      const [first, ...rest] = own
      expect(await stateOf(own)).toEqual({
        ...untouched(rest),
        [first ?? '']: { archived: true, deleted: false },
      })
    })
  })

  describe('изоляция проектов', () => {
    it('поле проекта A в контексте B — 422; поле B с тем же кодом находит только сделки B; копия A под withProject(B) не видна', async () => {
      const num = field.num?.id ?? ''
      const byIdA = { and: [{ field: `custom.${num}`, op: 'eq', value: 5 }] }
      expect((await api(admin, projectB)('GET', `/deals?filter=${q(byIdA)}`)).status).toBe(422)

      const pipelineB = await createPipeline(projectB, ['Новий'])
      const groupB = await json<FieldGroupSummary>(
        await api(admin, projectB)('POST', '/field-groups', { entity: 'deal', nameUk: 'Б' }),
        201,
      )
      const numB = await createField(projectB, groupB.id, 'num', 'number')
      const dealsB = await seed(projectB, pipelineB.id, pipelineB.stages[0] ?? '', [
        { num: 5 },
        { num: 6 },
      ])
      await json(
        await api(admin, projectB)('PUT', `/fields/${numB.id}`, { isFrequentlyFiltered: true }),
      )
      expect(await buildFieldIndex(h.appDb, { projectId: projectB, fieldId: numB.id })).toBe(
        'ready',
      )
      const byCode = { and: [{ field: 'custom.num', op: 'eq', value: 5 }] }
      expect(await ids(admin, `filter=${q(byCode)}`, projectB)).toEqual([dealsB[0]])
      expect(await ids(admin, `filter=${q(byCode)}`, projectA)).toEqual(D(1))

      // Строки копии поля A — только проекта A; под withProject(B) их не видно вовсе.
      const rowsA = await copyOf(num)
      expect(rowsA.length).toBeGreaterThan(0)
      expect(new Set(rowsA.map((r) => r.project_id))).toEqual(new Set([projectA]))
      const seenFromB = await withProject(h.appDb, projectB, (trx) =>
        trx.selectFrom('custom_value').select('record_id').where('field_id', '=', num).execute(),
      )
      expect(seenFromB).toEqual([])
      // Задача для поля A в контексте проекта B ничего не находит и не пишет.
      expect(await buildFieldIndex(h.appDb, { projectId: projectB, fieldId: num })).toBe('skipped')
      // Строку копии с чужим проектом роль приложения не вставит.
      await expect(
        withProject(h.appDb, projectB, (trx) =>
          trx
            .insertInto('custom_value')
            .values({
              project_id: projectA,
              field_id: num,
              record_id: D(1)[0] ?? '',
              value_number: 1,
            })
            .execute(),
        ),
      ).rejects.toThrow(/row-level security/)
    })
  })

  describe('100 тыс. сделок: план запроса роли приложения', () => {
    let projectC: string
    let numC: string

    beforeAll(async () => {
      projectC = (await h.createProject(admin, 'Поля В')).id
      const pipelineC = await createPipeline(projectC, ['Новий'])
      const groupC = await json<FieldGroupSummary>(
        await api(admin, projectC)('POST', '/field-groups', { entity: 'deal', nameUk: 'В' }),
        201,
      )
      numC = (await createField(projectC, groupC.id, 'score', 'number')).id
      await sql`
        insert into contact (project_id, first_name)
        select ${projectC}::uuid, 'Масовий ' || i from generate_series(1, 100000) i
      `.execute(h.owner)
      await sql`
        insert into deal (project_id, title, pipeline_id, stage_id, owner_id, primary_contact_id, custom)
        select c.project_id, 'Угода ' || c.first_name, ${pipelineC.id}::uuid,
          ${pipelineC.stages[0] ?? ''}::uuid, ${admin.id}, c.id,
          jsonb_build_object('score', row_number() over (order by c.id))
        from contact c where c.project_id = ${projectC}::uuid
      `.execute(h.owner)
    }, 300_000)

    it('отметка строит копию фоновой задачей («готово»), EXPLAIN фильтра «равно» под alpi_app в withProject идёт по индексу; снятие отметки копию удаляет', async () => {
      const marked = await json<FieldDefinitionSummary>(
        await api(admin, projectC)('PUT', `/fields/${numC}`, { isFrequentlyFiltered: true }),
      )
      expect(marked.indexState).toBe('building')
      expect(await buildFieldIndex(h.appDb, { projectId: projectC, fieldId: numC }, 20_000)).toBe(
        'ready',
      )
      const ready = await json<FieldDefinitionSummary>(
        await api(admin, projectC)('GET', `/fields/${numC}`),
      )
      expect(ready.indexState).toBe('ready')
      const copied = await sql<{ n: number }>`
        select count(*)::int as n from custom_value where field_id = ${numC}
      `.execute(h.owner)
      expect(copied.rows[0]?.n).toBe(100_000)
      await sql`analyze deal`.execute(h.owner)
      await sql`analyze custom_value`.execute(h.owner)

      const plan = await withProject(h.appDb, projectC, async (trx) => {
        const role = await sql<{ r: string }>`select current_user as r`.execute(trx)
        expect(role.rows[0]?.r).toBe('alpi_test_custom_filters')
        const catalog = await loadFilterCatalog(trx, fullPermissions(), 'deal')
        const [explained] = await trx
          .selectFrom('deal')
          .select('deal.id')
          .where(
            compileFilter(
              'deals',
              { and: [{ field: `custom.${numC}`, op: 'eq', value: 4242 }] },
              { actorId: admin.id, custom: catalog, zones: zonesOf(KYIV, null) },
            ),
          )
          .explain('json')
        return JSON.stringify(explained)
      })
      expect(plan).toMatch(/"Index Name":\s*"custom_value_number_idx"/)
      expect(plan).not.toMatch(/"Node Type":\s*"Seq Scan",[^}]*"Relation Name":\s*"custom_value"/)
      // Сама выдача находит ровно одну сделку.
      const found = await json<DealsPage>(
        await api(admin, projectC)(
          'GET',
          `/deals?filter=${q({ and: [{ field: 'custom.score', op: 'eq', value: 4242 }] })}`,
        ),
      )
      expect(found.data.length).toBe(1)

      const off = await json<FieldDefinitionSummary>(
        await api(admin, projectC)('PUT', `/fields/${numC}`, { isFrequentlyFiltered: false }),
      )
      expect(off.indexState).toBeNull()
      const left = await sql<{ n: number }>`
        select count(*)::int as n from custom_value where field_id = ${numC}
      `.execute(h.owner)
      expect(left.rows[0]?.n).toBe(0)
    }, 300_000)
  })

  describe('относительные даты (crm-filters/13)', () => {
    it('дата и начало/конец интервала дат: правила в поясе проекта у полуночи по Киеву — по `custom` и через копию «часто фильтруют»', async () => {
      field.reldt = await createField(projectA, group.id, 'reldt', 'date')
      field.relrng = await createField(projectA, group.id, 'relrng', 'date_range')
      const p = await createPipeline(projectA)
      const stage = p.stages[0] ?? ''
      await h.owner.updateTable('stage').set({ rotting_days: 7 }).where('id', '=', stage).execute()
      const own = await seed(projectA, p.id, stage, [
        { reldt: '2026-12-03', relrng: { from: '2026-11-23', to: '2026-12-04' } }, // 0
        { reldt: '2026-12-04', relrng: { from: '2026-11-30', to: '2026-12-01' } }, // 1
        { reldt: '2026-12-05' }, // 2
        { reldt: '2026-11-30' }, // 3
        { reldt: '2026-11-29' }, // 4
        {}, // 5: без значения
        { reldt: '2026-11-20' }, // 6
      ])
      // «Час неактивності» этапа (7 днів) в момент NOW — 27 лист. 00:30 по Киеву.
      const pick = (...indexes: number[]) => indexes.map((i) => own[i] ?? '').sort()
      const cases: [string, FilterNode, string[]][] = [
        // По Киеву сегодня 4 груд.; по UTC было бы 3 груд. (сделка 0).
        ['сьогодні', { field: 'custom.reldt', op: 'eq', value: { relative: 'today' } }, pick(1)],
        [
          'цей тиждень',
          { field: 'custom.reldt', op: 'eq', value: { relative: 'this_week' } },
          pick(0, 1, 2, 3),
        ],
        [
          'до сьогодні',
          { field: 'custom.reldt', op: 'lt', value: { relative: 'today' } },
          pick(0, 3, 4, 6),
        ],
        // «Не …» включает записи без значения, как у точной даты.
        [
          'не сьогодні',
          { field: 'custom.reldt', op: 'neq', value: { relative: 'today' } },
          pick(0, 2, 3, 4, 5, 6),
        ],
        [
          'точно або до вчора',
          { field: 'custom.reldt', op: 'lte', value: { relative: 'days_ago', n: 1 } },
          pick(0, 3, 4, 6),
        ],
        [
          'після сьогодні',
          { field: 'custom.reldt', op: 'gt', value: { relative: 'today' } },
          pick(2),
        ],
        [
          'зараз або пізніше',
          { field: 'custom.reldt', op: 'gte', value: { relative: 'now' } },
          pick(1, 2),
        ],
        [
          'до часу неактивності',
          { field: 'custom.reldt', op: 'lt', value: { relative: 'rotting' } },
          pick(6),
        ],
        [
          'початок — минулий тиждень',
          { field: 'custom.relrng.start', op: 'eq', value: { relative: 'last_week' } },
          pick(0),
        ],
        [
          'кінець — сьогодні',
          { field: 'custom.relrng.end', op: 'eq', value: { relative: 'today' } },
          pick(0),
        ],
      ]
      const check = async (label: string) => {
        for (const [name, condition, expected] of cases) {
          const filter = { and: [{ field: 'pipeline', op: 'eq', value: p.id }, condition] }
          const found = await at(NOW, () => ids(admin, `filter=${q(filter)}`))
          expect({ name, label, found: [...found].sort() }).toEqual({
            name,
            label,
            found: expected,
          })
        }
      }
      await check('по custom')
      await markAndBuild('reldt')
      await markAndBuild('relrng')
      await check('через копию')
    })
  })
})
