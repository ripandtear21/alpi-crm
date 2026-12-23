import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { withSyncProject } from './context.ts'
import { link } from './links.ts'
import {
  defaultPipelineCode,
  findRoute,
  listRoutes,
  listSkippedPipelines,
  parsePipedrivePipelineId,
  RouteError,
  runRouteCommand,
  setRoute,
} from './routes.ts'
import { type SyncDatabase, startSyncDatabase } from './test-db.ts'

// Маршрут воронки Pipedrive (тикет crm-pipedrive-sync/07): запись и чтение pipedrive_route
// ролью приложения, проверки ввода команды `route`. Проекты тестовой базы — sync-a и sync-b, в
// каждом воронка с кодом `sync` без ссылки Pipedrive. Данные выдуманные.

let sync: SyncDatabase

beforeAll(async () => {
  sync = await startSyncDatabase('alpi_sync_routes_test')
})

afterAll(async () => {
  await sync?.stop()
})

describe('routes', () => {
  it('route set ставит маршрут, route list его показывает; повтор меняет маршрут, не дублирует', async () => {
    expect(await runRouteCommand(sync.appDb, ['list'])).toBe('маршрутов нет')
    expect(await runRouteCommand(sync.appDb, ['set', '11', 'sync-a', 'kurs'])).toBe(
      '11\tsync-a\tkurs',
    )
    expect(await runRouteCommand(sync.appDb, ['set', '12', 'sync-a'])).toBe('12\tsync-a\tpd-12')
    // Повтор с другим проектом и кодом — та же строка маршрута.
    expect(await runRouteCommand(sync.appDb, ['set', '11', 'sync-b', 'main'])).toBe(
      '11\tsync-b\tmain',
    )
    expect(await runRouteCommand(sync.appDb, ['list'])).toBe('11\tsync-b\tmain\n12\tsync-a\tpd-12')
    const rows = await sync.owner
      .selectFrom('pipedrive_route')
      .select('pipedrive_pipeline_id')
      .where('pipedrive_pipeline_id', '=', 11)
      .execute()
    expect(rows).toHaveLength(1)
    expect(await findRoute(sync.appDb, 11)).toEqual({
      pipedrivePipelineId: 11,
      projectId: sync.projects.b.id,
      projectCode: 'sync-b',
      pipelineCode: 'main',
    })
    expect(await findRoute(sync.appDb, 999)).toBeNull()
  })

  it('route skip ставит воронку в список «не переносить», unskip убирает; маршрут и список исключают друг друга', async () => {
    expect(await runRouteCommand(sync.appDb, ['skip', '91'])).toBe('91\tне переносить')
    // Повтор ничего не меняет.
    await runRouteCommand(sync.appDb, ['skip', '91'])
    expect(await listSkippedPipelines(sync.appDb)).toEqual([91])
    expect((await runRouteCommand(sync.appDb, ['list'])).split('\n').at(-1)).toBe(
      '91\tне переносить',
    )
    await expect(runRouteCommand(sync.appDb, ['set', '91', 'sync-a'])).rejects.toThrow(
      /в списке «не переносить»: сначала route unskip 91/,
    )
    await expect(runRouteCommand(sync.appDb, ['skip', '11'])).rejects.toThrow(
      /есть маршрут в проект «sync-b»/,
    )
    await expect(runRouteCommand(sync.appDb, ['skip', 'abc'])).rejects.toThrow(RouteError)
    await runRouteCommand(sync.appDb, ['unskip', '91'])
    expect(await listSkippedPipelines(sync.appDb)).toEqual([])
    await expect(runRouteCommand(sync.appDb, ['unskip', '91'])).rejects.toThrow(/нет в списке/)
  })

  it('route unset снимает маршрут: после него воронку можно внести в «не переносить»', async () => {
    await runRouteCommand(sync.appDb, ['set', '92', 'sync-a'])
    await expect(runRouteCommand(sync.appDb, ['skip', '92'])).rejects.toThrow(/route unset 92/)
    expect(await runRouteCommand(sync.appDb, ['unset', '92'])).toBe('92\tмаршрут снят')
    expect(await findRoute(sync.appDb, 92)).toBeNull()
    await runRouteCommand(sync.appDb, ['skip', '92'])
    await runRouteCommand(sync.appDb, ['unskip', '92'])
    await expect(runRouteCommand(sync.appDb, ['unset', '92'])).rejects.toThrow(/маршрута нет/)
    await expect(runRouteCommand(sync.appDb, ['unset', 'abc'])).rejects.toThrow(RouteError)
  })

  it('несуществующий проект, неверный код воронки и неверный id — отказ, маршрут не пишется', async () => {
    const before = await listRoutes(sync.appDb)
    await expect(runRouteCommand(sync.appDb, ['set', '21', 'nope'])).rejects.toThrow(
      /проекта с кодом «nope» нет/,
    )
    await expect(runRouteCommand(sync.appDb, ['set', '21', 'sync-a', 'Bad Code'])).rejects.toThrow(
      RouteError,
    )
    for (const id of ['0', '012', '-3', '1.5', 'abc', '2147483648']) {
      expect(() => parsePipedrivePipelineId(id)).toThrow(RouteError)
    }
    expect(parsePipedrivePipelineId('2147483647')).toBe(2147483647)
    await expect(runRouteCommand(sync.appDb, ['set', '21'])).rejects.toThrow(/использование/)
    await expect(runRouteCommand(sync.appDb, ['drop', '21'])).rejects.toThrow(/использование/)
    expect(await listRoutes(sync.appDb)).toEqual(before)
  })

  it('код воронки, занятый в проекте другим маршрутом или воронкой без этой ссылки, — отказ', async () => {
    await setRoute(sync.appDb, {
      pipedrivePipelineId: 31,
      projectCode: 'sync-a',
      pipelineCode: 'franch',
    })
    await expect(
      setRoute(sync.appDb, {
        pipedrivePipelineId: 32,
        projectCode: 'sync-a',
        pipelineCode: 'franch',
      }),
    ).rejects.toThrow(/уже у маршрута воронки Pipedrive 31/)
    // Воронка `sync` проекта создана не синхронизацией.
    await expect(
      setRoute(sync.appDb, {
        pipedrivePipelineId: 33,
        projectCode: 'sync-a',
        pipelineCode: 'sync',
      }),
    ).rejects.toThrow(/занят воронкой, не связанной/)
    // Та же воронка, связанная с воронкой Pipedrive 33, — её код можно оставить.
    await withSyncProject(sync.appDb, sync.projects.a.id, (trx) =>
      link(trx, 'pipeline', sync.projects.a.pipelineId, 33),
    )
    const route = await setRoute(sync.appDb, {
      pipedrivePipelineId: 33,
      projectCode: 'sync-a',
      pipelineCode: 'sync',
    })
    expect(route.pipelineCode).toBe('sync')
    expect(defaultPipelineCode(33)).toBe('pd-33')
  })
})
