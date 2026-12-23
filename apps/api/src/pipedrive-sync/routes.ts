import { type Database, withProject } from '@alpi/db'
import type { Kysely } from 'kysely'
import { findLinked } from './links.ts'

// Маршрут воронки Pipedrive (тикет crm-pipedrive-sync/07; spec.md, «Модель данных»): какой
// проект CRM получает воронку Pipedrive, её этапы и сделки, и какой код у воронки в проекте.
// Маршрут — данные, а не код: таблица аккаунта pipedrive_route (0059) без RLS, её пишет
// владелец командой `route set` (CLI подключает тикет 15) и читает синхронизация до выбора
// проекта. Воронка без маршрута в CRM не создаётся; её сделки — проблема NO_ROUTE (тикет 11).
//
// Защита маршрута. RLS у таблицы нет по замыслу (0059): неверный маршрут уводит сделки воронки
// в чужой проект. Поэтому записать маршрут можно только здесь, из командной строки (доступ к
// серверу и DATABASE_URL), HTTP-маршрута записи нет; `setRoute` проверяет, что проект
// существует, а код воронки допустим и не занят в проекте другой воронкой.
//
// Воронки, которые владелец решил не переносить (тикет 31), — список рядом с маршрутами:
// pipedrive_pipeline_skip (0069), `route skip`. Их сделки, задачи и заметки этих сделок не
// пишутся и проблемой не считаются. Воронка — либо в маршрутах, либо в списке.

/** Код воронки в проекте — как у `pipeline.code` (0008_pipelines). */
export const PIPELINE_CODE = /^[a-z][a-z0-9_-]{0,39}$/

/** id воронки Pipedrive: каноническая десятичная запись без ведущих нулей, в пределах integer. */
const PIPEDRIVE_ID = /^[1-9][0-9]{0,9}$/
const MAX_INTEGER = 2_147_483_647

export interface PipedriveRoute {
  pipedrivePipelineId: number
  projectId: string
  projectCode: string
  /** Код воронки в проекте (`pipeline.code`). */
  pipelineCode: string
}

/** Ошибка ввода команды маршрута: текст — для владельца, без данных клиентов. */
export class RouteError extends Error {
  override name = 'RouteError'
}

/** Код воронки по умолчанию: `pd-<id воронки Pipedrive>`. */
export function defaultPipelineCode(pipedrivePipelineId: number): string {
  return `pd-${pipedrivePipelineId}`
}

/** Разбирает id воронки Pipedrive из ввода; не число в пределах integer — `RouteError`. */
export function parsePipedrivePipelineId(input: string): number {
  const id = PIPEDRIVE_ID.test(input) ? Number(input) : Number.NaN
  if (!Number.isSafeInteger(id) || id > MAX_INTEGER) {
    throw new RouteError(`id воронки Pipedrive должен быть целым числом от 1: «${input}»`)
  }
  return id
}

/** Все маршруты по возрастанию id воронки Pipedrive. */
export async function listRoutes(db: Kysely<Database>): Promise<PipedriveRoute[]> {
  const rows = await db
    .selectFrom('pipedrive_route as r')
    .innerJoin('project as p', 'p.id', 'r.project_id')
    .select([
      'r.pipedrive_pipeline_id',
      'r.project_id',
      'p.code as project_code',
      'r.pipeline_code',
    ])
    .orderBy('r.pipedrive_pipeline_id')
    .execute()
  return rows.map((r) => ({
    pipedrivePipelineId: r.pipedrive_pipeline_id,
    projectId: r.project_id,
    projectCode: r.project_code,
    pipelineCode: r.pipeline_code,
  }))
}

/** Воронки Pipedrive, которые владелец решил не переносить, по возрастанию id. */
export async function listSkippedPipelines(db: Kysely<Database>): Promise<number[]> {
  const rows = await db
    .selectFrom('pipedrive_pipeline_skip')
    .select('pipedrive_pipeline_id')
    .orderBy('pipedrive_pipeline_id')
    .execute()
  return rows.map((r) => r.pipedrive_pipeline_id)
}

/** Ставит воронку в список «не переносить»; у неё есть маршрут — `RouteError`. */
export async function skipPipeline(db: Kysely<Database>, id: number): Promise<void> {
  const route = await findRoute(db, id)
  if (route) {
    throw new RouteError(
      `у воронки Pipedrive ${id} есть маршрут в проект «${route.projectCode}»: воронка либо переносится, либо нет — сначала route unset ${id}`,
    )
  }
  await db
    .insertInto('pipedrive_pipeline_skip')
    .values({ pipedrive_pipeline_id: id })
    .onConflict((oc) => oc.doNothing())
    .execute()
}

/** Убирает воронку из списка «не переносить»; её там нет — `RouteError`. */
export async function unskipPipeline(db: Kysely<Database>, id: number): Promise<void> {
  const removed = await db
    .deleteFrom('pipedrive_pipeline_skip')
    .where('pipedrive_pipeline_id', '=', id)
    .returning('pipedrive_pipeline_id')
    .executeTakeFirst()
  if (!removed) throw new RouteError(`воронки Pipedrive ${id} нет в списке «не переносить»`)
}

/** Снимает маршрут воронки; его нет — `RouteError`. */
export async function removeRoute(db: Kysely<Database>, id: number): Promise<void> {
  const removed = await db
    .deleteFrom('pipedrive_route')
    .where('pipedrive_pipeline_id', '=', id)
    .returning('pipedrive_pipeline_id')
    .executeTakeFirst()
  if (!removed) throw new RouteError(`у воронки Pipedrive ${id} маршрута нет`)
}

/** Маршрут воронки Pipedrive или `null` — маршрута нет. */
export async function findRoute(
  db: Kysely<Database>,
  pipedrivePipelineId: number,
): Promise<PipedriveRoute | null> {
  const routes = await listRoutes(db)
  return routes.find((r) => r.pipedrivePipelineId === pipedrivePipelineId) ?? null
}

export interface RouteInput {
  pipedrivePipelineId: number
  projectCode: string
  /** Код воронки в проекте; без него — `defaultPipelineCode`. */
  pipelineCode?: string
}

/**
 * Ставит или меняет маршрут воронки Pipedrive. Проверяет, что проект с кодом существует, код
 * воронки допустим (`PIPELINE_CODE`), не занят в проекте маршрутом другой воронки Pipedrive и
 * воронкой CRM, которая не связана с этой воронкой Pipedrive, и что воронка не в списке «не
 * переносить». Нарушение — `RouteError`, маршрут не меняется.
 */
export async function setRoute(db: Kysely<Database>, input: RouteInput): Promise<PipedriveRoute> {
  const { pipedrivePipelineId } = input
  if (!Number.isSafeInteger(pipedrivePipelineId) || pipedrivePipelineId < 1) {
    throw new RouteError('id воронки Pipedrive должен быть целым числом от 1')
  }
  const pipelineCode = input.pipelineCode ?? defaultPipelineCode(pipedrivePipelineId)
  if (!PIPELINE_CODE.test(pipelineCode)) {
    throw new RouteError(
      `код воронки «${pipelineCode}»: латинская строчная буква, затем до 39 строчных латинских букв, цифр, «_» или «-»`,
    )
  }
  const project = await db
    .selectFrom('project')
    .select(['id', 'code'])
    .where('code', '=', input.projectCode)
    .executeTakeFirst()
  if (!project) throw new RouteError(`проекта с кодом «${input.projectCode}» нет`)

  if ((await listSkippedPipelines(db)).includes(pipedrivePipelineId)) {
    throw new RouteError(
      `воронка Pipedrive ${pipedrivePipelineId} в списке «не переносить»: сначала route unskip ${pipedrivePipelineId}`,
    )
  }

  const sameCode = await db
    .selectFrom('pipedrive_route')
    .select('pipedrive_pipeline_id')
    .where('project_id', '=', project.id)
    .where('pipeline_code', '=', pipelineCode)
    .where('pipedrive_pipeline_id', '!=', pipedrivePipelineId)
    .executeTakeFirst()
  if (sameCode) {
    throw new RouteError(
      `код воронки «${pipelineCode}» в проекте «${project.code}» уже у маршрута воронки Pipedrive ${sameCode.pipedrive_pipeline_id}`,
    )
  }
  const taken = await withProject(db, project.id, async (trx) => {
    const pipeline = await trx
      .selectFrom('pipeline')
      .select('id')
      .where('code', '=', pipelineCode)
      .executeTakeFirst()
    if (!pipeline) return false
    return (await findLinked(trx, 'pipeline', pipedrivePipelineId)) !== pipeline.id
  })
  if (taken) {
    throw new RouteError(
      `код воронки «${pipelineCode}» в проекте «${project.code}» занят воронкой, не связанной с воронкой Pipedrive ${pipedrivePipelineId}`,
    )
  }

  await db
    .insertInto('pipedrive_route')
    .values({
      pipedrive_pipeline_id: pipedrivePipelineId,
      project_id: project.id,
      pipeline_code: pipelineCode,
    })
    .onConflict((oc) =>
      oc.column('pipedrive_pipeline_id').doUpdateSet({
        project_id: project.id,
        pipeline_code: pipelineCode,
        updated_at: new Date(),
      }),
    )
    .execute()
  return { pipedrivePipelineId, projectId: project.id, projectCode: project.code, pipelineCode }
}

const USAGE =
  'pipedrive-sync route set <id воронки Pipedrive> <код проекта> [<код воронки>] | route unset <id воронки Pipedrive> | route skip <id воронки Pipedrive> | route unskip <id воронки Pipedrive> | route list'

/** Строка маршрута для вывода: id воронки Pipedrive, код проекта, код воронки — через табуляцию. */
function routeLine(route: PipedriveRoute): string {
  return `${route.pipedrivePipelineId}\t${route.projectCode}\t${route.pipelineCode}`
}

/** Строка воронки из списка «не переносить». */
const skipLine = (id: number) => `${id}\tне переносить`

/**
 * Подкоманда `route` для CLI `pipedrive-sync` (подключает тикет 15): `args` — аргументы после
 * слова `route`. Возвращает текст для вывода; неверный ввод — `RouteError` с подсказкой.
 */
export async function runRouteCommand(db: Kysely<Database>, args: string[]): Promise<string> {
  const [action, ...rest] = args
  if (action === 'list' && rest.length === 0) {
    const routes = await listRoutes(db)
    const skipped = (await listSkippedPipelines(db)).map(skipLine)
    return [...(routes.length === 0 ? ['маршрутов нет'] : routes.map(routeLine)), ...skipped].join(
      '\n',
    )
  }
  if ((action === 'skip' || action === 'unskip') && rest.length === 1) {
    const id = parsePipedrivePipelineId(rest[0] ?? '')
    if (action === 'skip') {
      await skipPipeline(db, id)
      return skipLine(id)
    }
    await unskipPipeline(db, id)
    return `${id}\tубрана из списка «не переносить»`
  }
  if (action === 'unset' && rest.length === 1) {
    const id = parsePipedrivePipelineId(rest[0] ?? '')
    await removeRoute(db, id)
    return `${id}\tмаршрут снят`
  }
  if (action === 'set' && (rest.length === 2 || rest.length === 3)) {
    const [id = '', projectCode = '', pipelineCode] = rest
    const route = await setRoute(db, {
      pipedrivePipelineId: parsePipedrivePipelineId(id),
      projectCode,
      ...(pipelineCode === undefined ? {} : { pipelineCode }),
    })
    return routeLine(route)
  }
  throw new RouteError(`использование: ${USAGE}`)
}
