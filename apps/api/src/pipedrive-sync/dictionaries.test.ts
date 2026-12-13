import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPipedriveClient } from '../pipedrive-filters/client.ts'
import { withSyncProject } from './context.ts'
import {
  DELETED_IN_USE,
  type DictionariesInput,
  fetchDictionaries,
  lostReasonId,
  NO_LOST_REASON,
  PIPEDRIVE_LOST_REASON_GROUP,
  PIPELINE_CODE_TAKEN,
  rottingDays,
  splitLostReason,
  syncDictionaries,
} from './dictionaries.ts'
import { setRoute } from './routes.ts'
import { type SyncDatabase, startSyncDatabase } from './test-db.ts'

// Справочники 1:1 из Pipedrive (тикет crm-pipedrive-sync/07): воронки и этапы, причины
// проигрыша, типы задач, товары — в проекты маршрутов, ролью приложения. Поддельный Pipedrive —
// подставной fetch клиента; данные выдуманные. Проект sync-a играет ALPI, sync-b — «Франч».
// Тесты идут по порядку и продолжают состояние базы друг друга.

let sync: SyncDatabase

beforeAll(async () => {
  sync = await startSyncDatabase('alpi_sync_dictionaries_test')
})

afterAll(async () => {
  await sync?.stop()
})

// Поддельный Pipedrive. 101 → ALPI, 102 → «Франч», 104 → ALPI (пустая), 103 — без маршрута.
const pipelines = [
  { id: 102, name: 'Франч', order_nr: 2, is_deleted: false, add_time: '2024-01-01T00:00:00Z' },
  { id: 101, name: 'Школа AI', order_nr: 1, is_deleted: false },
  { id: 103, name: 'Без маршруту', order_nr: 3, is_deleted: false },
  { id: 104, name: 'Курс', order_nr: 4, is_deleted: false },
]
let stages: Record<string, unknown>[] = [
  {
    id: 1003,
    pipeline_id: 101,
    name: 'Оплата',
    order_nr: 3,
    is_deal_rot_enabled: true,
    days_to_rotten: 30,
  },
  {
    id: 1001,
    pipeline_id: 101,
    name: 'Новий',
    order_nr: 1,
    is_deal_rot_enabled: true,
    days_to_rotten: 5,
  },
  {
    id: 1002,
    pipeline_id: 101,
    name: 'Дзвінок',
    order_nr: 2,
    is_deal_rot_enabled: false,
    days_to_rotten: 7,
  },
  {
    id: 1102,
    pipeline_id: 102,
    name: 'Зустріч',
    order_nr: 2,
    is_deal_rot_enabled: false,
    days_to_rotten: null,
  },
  {
    id: 1101,
    pipeline_id: 102,
    name: 'Заявка',
    order_nr: 1,
    is_deal_rot_enabled: true,
    days_to_rotten: 10,
  },
  { id: 1201, pipeline_id: 103, name: 'Етап без маршруту', order_nr: 1 },
  { id: 1401, pipeline_id: 104, name: 'Курс — новий', order_nr: 1 },
]
const activityTypes = [
  { id: 1, name: 'Дзвінок', icon_key: 'call', active_flag: true, order_nr: 1, key_string: 'call' },
  { id: 2, name: 'Зустріч', icon_key: 'meeting', active_flag: true, order_nr: 2 },
  { id: 3, name: 'Старий тип', icon_key: 'camera', active_flag: false, order_nr: 3 },
  { id: 4, name: 'дзвінок', icon_key: 'call', active_flag: false, order_nr: 4 },
  { id: 5, name: 'Дожим', icon_key: 'tool', active_flag: true, order_nr: 5 },
]
const products = [
  {
    id: 501,
    name: 'PRO',
    is_deleted: false,
    prices: [
      { currency: 'UAH', price: 1000 },
      { currency: 'PLN', price: 5 },
    ],
  },
  { id: 502, name: 'Старий пакет', is_deleted: true, prices: [] },
]
const deals = [
  { pipeline_id: 101, lost_reason: 'АІ 3 Дорого', title: 'не потрібне поле' },
  { pipeline_id: 101, lost_reason: null },
  { pipeline_id: 101, lost_reason: '  Не відповідає ' },
  { pipeline_id: 102, lost_reason: 'Франч | Ціна | Дорого' },
  { pipeline_id: 102, lost_reason: 'Франч | Ціна | Дорого' },
  { pipeline_id: 103, lost_reason: 'Без маршруту причина' },
]

/** Поддельный fetch Pipedrive: списки по адресу, одна страница. */
function fakePipedrive() {
  const paths: string[] = []
  const fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input))
    paths.push(url.pathname)
    const data: Record<string, unknown[]> = {
      '/api/v2/pipelines': pipelines,
      '/api/v2/stages': stages,
      '/v1/activityTypes': activityTypes,
      '/api/v2/products': products,
    }
    const body = data[url.pathname]
    if (!body) return new Response('{}', { status: 404 })
    return new Response(
      JSON.stringify({ success: true, data: body, additional_data: { next_cursor: null } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }) as typeof globalThis.fetch
  const client = createPipedriveClient({
    token: 'vygadanyi-token',
    fetch,
    sleep: async () => {},
  })
  return { client, paths }
}

/** Вход прохода из поддельного Pipedrive. */
async function input(extra: Partial<DictionariesInput> = {}): Promise<DictionariesInput> {
  const { client } = fakePipedrive()
  return { ...(await fetchDictionaries(client)), deals, ...extra }
}

/** Воронки проекта, связанные с Pipedrive, с этапами по порядку — служебной ролью. */
async function syncedPipelines(projectId: string) {
  const rows = await sync.owner
    .selectFrom('pipeline as p')
    .innerJoin('external_link as l', (j) =>
      j.on(sql<boolean>`l.entity_id = p.id::text`).on('l.entity_type', '=', 'pipeline'),
    )
    .select(['p.id', 'p.code', 'p.name', 'p.position', 'p.archived_at', 'l.external_id'])
    .where('p.project_id', '=', projectId)
    .orderBy('p.position')
    .execute()
  return Promise.all(
    rows.map(async (p) => ({
      pipedriveId: p.external_id,
      code: p.code,
      name: p.name,
      archived: p.archived_at !== null,
      stages: await sync.owner
        .selectFrom('stage')
        .select(['id', 'name', 'position', 'rotting_days', 'deleted_at'])
        .where('pipeline_id', '=', p.id)
        .orderBy('position')
        .execute(),
    })),
  )
}

/** Причины проекта «группа / причина» — служебной ролью. */
async function lostReasons(projectId: string) {
  const rows = await sync.owner
    .selectFrom('lost_reason as r')
    .innerJoin('lost_reason_group as g', 'g.id', 'r.group_id')
    .select(['g.name as group', 'r.name as reason'])
    .where('r.project_id', '=', projectId)
    .execute()
  return rows.map((r) => `${r.group} / ${r.reason}`).sort()
}

/** Число строк таблиц справочников и ссылок — служебной ролью. */
async function counts() {
  const tables = [
    'pipeline',
    'stage',
    'lost_reason_group',
    'lost_reason',
    'task_type',
    'product',
    'external_link',
  ] as const
  const out: Record<string, number> = {}
  for (const table of tables) {
    const row = await sync.owner
      .selectFrom(table)
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .executeTakeFirstOrThrow()
    out[table] = Number(row.n)
  }
  return out
}

async function openIssues() {
  return sync.owner
    .selectFrom('pipedrive_issue')
    .select(['entity', 'pipedrive_id', 'code', 'project_id', 'blocking'])
    .where('resolved_at', 'is', null)
    .orderBy('pipedrive_id')
    .execute()
}

describe('справочники Pipedrive', () => {
  it('две воронки с маршрутами в ALPI и «Франч»: у каждого проекта своя воронка с этапами в порядке Pipedrive и сроком неактивности', async () => {
    await setRoute(sync.appDb, {
      pipedrivePipelineId: 101,
      projectCode: 'sync-a',
      pipelineCode: 'alpi',
    })
    await setRoute(sync.appDb, {
      pipedrivePipelineId: 102,
      projectCode: 'sync-b',
      pipelineCode: 'franch',
    })
    await setRoute(sync.appDb, {
      pipedrivePipelineId: 104,
      projectCode: 'sync-a',
      pipelineCode: 'kurs',
    })
    // Стартовый тип задачи проекта без ссылки — его займёт тип Pipedrive с тем же названием.
    await sync.owner
      .insertInto('task_type')
      .values({ project_id: sync.projects.a.id, name: 'Дожим', icon: 'tool', sort: 9 })
      .execute()

    const fake = fakePipedrive()
    const source = await fetchDictionaries(fake.client)
    expect(fake.paths.sort()).toEqual([
      '/api/v2/pipelines',
      '/api/v2/products',
      '/api/v2/stages',
      '/v1/activityTypes',
    ])
    const reports = await syncDictionaries(sync.appDb, { ...source, deals })

    const view = (ps: Awaited<ReturnType<typeof syncedPipelines>>) =>
      ps.map((p) => ({
        pipedriveId: p.pipedriveId,
        code: p.code,
        name: p.name,
        archived: p.archived,
        stages: p.stages.map((s) => [s.name, s.position, s.rotting_days]),
      }))
    expect(view(await syncedPipelines(sync.projects.a.id))).toEqual([
      {
        pipedriveId: '101',
        code: 'alpi',
        name: 'Школа AI',
        archived: false,
        stages: [
          ['Новий', 1, 5],
          ['Дзвінок', 2, null],
          ['Оплата', 3, 30],
        ],
      },
      // Воронка без сделок — архивная (В1).
      {
        pipedriveId: '104',
        code: 'kurs',
        name: 'Курс',
        archived: true,
        stages: [['Курс — новий', 1, null]],
      },
    ])
    expect(view(await syncedPipelines(sync.projects.b.id))).toEqual([
      {
        pipedriveId: '102',
        code: 'franch',
        name: 'Франч',
        archived: false,
        stages: [
          ['Заявка', 1, 10],
          ['Зустріч', 2, null],
        ],
      },
    ])
    expect(reports.map((r) => [r.projectId, r.pipelines, r.stages, r.issues])).toEqual([
      [sync.projects.a.id, 2, 4, []],
      [sync.projects.b.id, 1, 2, []],
    ])
  })

  it('причины «АІ 3 Дорого» и «Франч | Ціна | Дорого» разложены на группу и причину; «Без причини» есть в каждом проекте', async () => {
    expect(splitLostReason('АІ 3 Дорого')).toEqual({ group: 'АІ 3', reason: 'Дорого' })
    expect(splitLostReason('AI 6: Не цільовий')).toEqual({ group: 'АІ 6', reason: 'Не цільовий' })
    expect(splitLostReason('Франч | Ціна | Дорого')).toEqual({ group: 'Ціна', reason: 'Дорого' })
    expect(splitLostReason('НЕ АКТУАЛЬНО | Франч | Ціна | Дорого')).toEqual({
      group: 'НЕ АКТУАЛЬНО | Франч | Ціна',
      reason: 'Дорого',
    })
    expect(splitLostReason('Франч | Інше')).toEqual({ group: 'Франч', reason: 'Інше' })
    expect(splitLostReason('АІ 7 Дорого')).toEqual({ group: 'Pipedrive', reason: 'АІ 7 Дорого' })
    expect(splitLostReason(`Дуже ${'довга '.repeat(30)}`).reason).toHaveLength(80)

    const noReason = `${PIPEDRIVE_LOST_REASON_GROUP} / ${NO_LOST_REASON}`
    expect(await lostReasons(sync.projects.a.id)).toEqual(
      ['АІ 3 / Дорого', noReason, 'Pipedrive / Не відповідає'].sort(),
    )
    expect(await lostReasons(sync.projects.b.id)).toEqual([noReason, 'Ціна / Дорого'].sort())

    await withSyncProject(sync.appDb, sync.projects.b.id, async (trx) => {
      const id = await lostReasonId(trx, ' Франч | Ціна | Дорого ')
      const row = await trx
        .selectFrom('lost_reason')
        .select('name')
        .where('id', '=', id ?? '')
        .executeTakeFirst()
      expect(row?.name).toBe('Дорого')
      const none = await lostReasonId(trx, null)
      const noRow = await trx
        .selectFrom('lost_reason')
        .select('name')
        .where('id', '=', none ?? '')
        .executeTakeFirst()
      expect(noRow?.name).toBe(NO_LOST_REASON)
      // Причина другого проекта здесь не видна.
      expect(await lostReasonId(trx, 'АІ 3 Дорого')).toBeNull()
    })
  })

  it('типы задач с отключёнными: отключённые — в архиве, стартовый тип с тем же названием занят ссылкой', async () => {
    const rows = await sync.owner
      .selectFrom('task_type as t')
      .leftJoin('external_link as l', (j) =>
        j.on(sql<boolean>`l.entity_id = t.id::text`).on('l.entity_type', '=', 'task_type'),
      )
      .select(['t.name', 't.icon', 't.sort', 't.archived_at', 'l.external_id'])
      .where('t.project_id', '=', sync.projects.a.id)
      .orderBy('t.sort')
      .execute()
    expect(
      rows.map((r) => [r.external_id, r.name, r.icon, r.sort, r.archived_at !== null]),
    ).toEqual([
      ['1', 'Дзвінок', 'call', 1, false],
      ['2', 'Зустріч', 'meeting', 2, false],
      ['3', 'Старий тип', 'task', 3, true],
      ['4', 'дзвінок', 'call', 4, true],
      ['5', 'Дожим', 'tool', 5, false],
    ])
    const inB = await sync.owner
      .selectFrom('task_type')
      .select(['name', 'archived_at'])
      .where('project_id', '=', sync.projects.b.id)
      .execute()
    expect(inB).toHaveLength(5)
    expect(
      inB
        .filter((t) => t.archived_at !== null)
        .map((t) => t.name)
        .sort(),
    ).toEqual(['Старий тип', 'дзвінок'].sort())
  })

  it('каталог товаров — в каждый проект маршрута; удалённый в Pipedrive — в архиве; цены EUR/UAH/USD', async () => {
    for (const project of [sync.projects.a, sync.projects.b]) {
      const rows = await sync.owner
        .selectFrom('product')
        .select(['name', 'price_eur', 'price_uah', 'price_usd', 'archived_at'])
        .where('project_id', '=', project.id)
        .orderBy('name')
        .execute()
      expect(
        rows.map((r) => [r.name, r.price_eur, r.price_uah, r.price_usd, r.archived_at !== null]),
      ).toEqual([
        ['PRO', null, '1000.00', null, false],
        ['Старий пакет', null, null, null, true],
      ])
    }
  })

  it('повтор — без дублей; переименование этапа в Pipedrive — переименован в CRM, сделки этапа на месте', async () => {
    const [alpi] = await syncedPipelines(sync.projects.a.id)
    const call = alpi?.stages.find((s) => s.name === 'Дзвінок')
    const pipeline = await sync.owner
      .selectFrom('pipeline')
      .select('id')
      .where('code', '=', 'alpi')
      .executeTakeFirstOrThrow()
    const deal = await sync.owner
      .insertInto('deal')
      .values({
        project_id: sync.projects.a.id,
        title: 'Угода на етапі',
        pipeline_id: pipeline.id,
        stage_id: call?.id ?? '',
        primary_contact_id: await sync.createContact(sync.projects.a),
      })
      .returning('id')
      .executeTakeFirstOrThrow()

    const before = await counts()
    stages = stages.map((s) => (s.id === 1002 ? { ...s, name: 'Дзвінок клієнту' } : s))
    await syncDictionaries(sync.appDb, await input())
    expect(await counts()).toEqual(before)

    const [renamed] = await syncedPipelines(sync.projects.a.id)
    const stage = renamed?.stages.find((s) => s.id === call?.id)
    expect(stage?.name).toBe('Дзвінок клієнту')
    const after = await sync.owner
      .selectFrom('deal')
      .select('stage_id')
      .where('id', '=', deal.id)
      .executeTakeFirstOrThrow()
    expect(after.stage_id).toBe(call?.id)
  })

  it('воронка без маршрута в CRM не создаётся, проблема NO_ROUTE не поднимается', async () => {
    const names = await sync.owner.selectFrom('pipeline').select('name').execute()
    expect(names.map((n) => n.name)).not.toContain('Без маршруту')
    const links = await sync.owner
      .selectFrom('external_link')
      .select('external_id')
      .where('entity_type', 'in', ['pipeline', 'stage', 'lost_reason'])
      .where('external_id', 'in', ['103', '1201', 'Без маршруту причина'])
      .execute()
    expect(links).toEqual([])
    expect((await openIssues()).filter((i) => i.code === 'NO_ROUTE')).toEqual([])
  })

  it('удалённый в Pipedrive этап без сделок — в корзине; со сделками — остаётся, проблема DELETED_IN_USE; вернулся — проблема закрыта', async () => {
    const original = stages
    // 1003 «Оплата» без сделок пропал из списка; 1002 со сделкой помечен удалённым.
    stages = original
      .filter((s) => s.id !== 1003)
      .map((s) => (s.id === 1002 ? { ...s, is_deleted: true } : s))
    await syncDictionaries(sync.appDb, await input())
    const [alpi] = await syncedPipelines(sync.projects.a.id)
    const byName = new Map(alpi?.stages.map((s) => [s.name, s.deleted_at !== null]))
    expect(Object.fromEntries(byName)).toEqual({
      Новий: false,
      'Дзвінок клієнту': false,
      Оплата: true,
    })
    expect(await openIssues()).toEqual([
      {
        entity: 'stage',
        pipedrive_id: '1002',
        code: DELETED_IN_USE,
        project_id: sync.projects.a.id,
        blocking: false,
      },
    ])

    stages = original
    await syncDictionaries(sync.appDb, await input())
    const [restored] = await syncedPipelines(sync.projects.a.id)
    expect(restored?.stages.map((s) => [s.name, s.deleted_at])).toEqual([
      ['Новий', null],
      ['Дзвінок клієнту', null],
      ['Оплата', null],
    ])
    expect(await openIssues()).toEqual([])
  })

  it('код маршрута занят в проекте воронкой без этой ссылки — воронка не пишется, блокирующая проблема', async () => {
    // В обход setRoute: код `sync` проекта sync-b занят воронкой не из Pipedrive.
    await sync.owner
      .insertInto('pipedrive_route')
      .values({ pipedrive_pipeline_id: 103, project_id: sync.projects.b.id, pipeline_code: 'sync' })
      .execute()
    const [, franch] = await syncDictionaries(sync.appDb, await input())
    expect(franch?.issues).toEqual([
      { entity: 'pipeline', pipedriveId: '103', code: PIPELINE_CODE_TAKEN },
    ])
    const sameCode = await sync.owner
      .selectFrom('pipeline')
      .select(['id', 'name'])
      .where('project_id', '=', sync.projects.b.id)
      .where('code', '=', 'sync')
      .execute()
    expect(sameCode).toEqual([{ id: sync.projects.b.pipelineId, name: 'Синхронізація' }])
    expect((await openIssues()).map((i) => [i.pipedrive_id, i.code, i.blocking])).toEqual([
      ['103', PIPELINE_CODE_TAKEN, true],
    ])
    await sync.owner
      .deleteFrom('pipedrive_route')
      .where('pipedrive_pipeline_id', '=', 103)
      .execute()
    await syncDictionaries(sync.appDb, await input())
    expect(await openIssues()).toEqual([])
  })

  it('товары — только в выбранные проекты, если они заданы', async () => {
    products.push({
      id: 503,
      name: 'Новий товар',
      is_deleted: false,
      prices: [{ currency: 'EUR', price: 9.5 }],
    })
    await syncDictionaries(
      sync.appDb,
      await input({ productProjectIds: new Set([sync.projects.a.id]) }),
    )
    const rows = await sync.owner
      .selectFrom('product')
      .select(['project_id', 'price_eur'])
      .where('name', '=', 'Новий товар')
      .execute()
    expect(rows).toEqual([{ project_id: sync.projects.a.id, price_eur: '9.50' }])
  })

  it('исходящих событий CRM нет: webhook_event пуст', async () => {
    const events = await sync.owner.selectFrom('webhook_event').select('id').execute()
    expect(events).toEqual([])
  })

  it('срок неактивности: выключен или вне 1…3650 — null', () => {
    expect(rottingDays({ is_deal_rot_enabled: true, days_to_rotten: 14 })).toBe(14)
    expect(rottingDays({ is_deal_rot_enabled: false, days_to_rotten: 14 })).toBeNull()
    expect(rottingDays({ is_deal_rot_enabled: true, days_to_rotten: 0 })).toBeNull()
    expect(rottingDays({ is_deal_rot_enabled: true, days_to_rotten: 4000 })).toBeNull()
    expect(rottingDays({ is_deal_rot_enabled: true, days_to_rotten: null })).toBeNull()
  })

  it('запись Pipedrive не той формы — ошибка без данных записи, база не меняется', async () => {
    const before = await counts()
    await expect(
      syncDictionaries(sync.appDb, {
        ...(await input()),
        stages: [{ id: 'x', name: 'Секрет клієнта' }],
      }),
    ).rejects.toThrow(/^Pipedrive stage №0: запись не той формы \(id\)$/)
    expect(await counts()).toEqual(before)
  })
})
