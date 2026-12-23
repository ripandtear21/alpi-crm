import { type Database, withProject } from '@alpi/db'
import { type Kysely, sql, type Transaction } from 'kysely'
import { findLinked, PIPEDRIVE_SOURCE } from './links.ts'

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
// Проект загруженной воронки не меняется (тикет 31): перенос всех её записей между проектами смешал
// бы их с тем, что удалили и правили в CRM. `setRoute` отказывает, а загрузка, опрос и ночная сверка
// проверяют то же до первой записи (loadedElsewhere): маршрут могли изменить и мимо команды. Ошиблись
// с привязкой — чистая база и новая загрузка. Сделка, которую в самом Pipedrive перенесли в воронку
// другого проекта, переходит как обычно: её прежняя копия стоит в прежней воронке, а та — на месте.
//
// Воронки, которые владелец решил не переносить (тикет 31), — список рядом с маршрутами:
// pipedrive_pipeline_skip (0070), `route skip`. Их сделки, задачи и заметки этих сделок не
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

/** Сделки воронки Pipedrive, записанные не в проект её маршрута. */
interface LoadedElsewhere {
  /** Проект, где они есть, код воронки в нём и число сделок вместе с корзиной. */
  loadedIn: { projectId: string; projectCode: string; pipelineCode: string }
  deals: number
  route: PipedriveRoute
}

/**
 * Воронки маршрутов `routes`, у которых уже есть сделки в другом проекте. По запросу на проект, и
 * сделки он читает, только когда воронка с чужим маршрутом в проекте нашлась.
 */
async function loadedElsewhere(
  db: Kysely<Database>,
  routes: readonly PipedriveRoute[],
): Promise<LoadedElsewhere[]> {
  const found: LoadedElsewhere[] = []
  if (routes.length === 0) return found
  for (const project of await db.selectFrom('project').select(['id', 'code']).execute()) {
    const others = routes.filter((route) => route.projectId !== project.id)
    if (others.length === 0) continue
    const { rows } = await withProject(db, project.id, (trx) =>
      sql<{ pipeline: string; code: string; deals: number }>`
        select w.external_id as pipeline, p.code, count(*)::int as deals
        from external_link w join pipeline p on p.id = w.entity_id::uuid
          join deal d on d.pipeline_id = p.id
        where w.project_id = ${project.id} and d.project_id = ${project.id}
          and w.source = ${PIPEDRIVE_SOURCE} and w.entity_type = 'pipeline'
          and w.external_id in (${sql.join(others.map((route) => String(route.pipedrivePipelineId)))})
        group by w.external_id, p.code
      `.execute(trx),
    )
    for (const { pipeline, code, deals } of rows) {
      const route = others.find((r) => String(r.pipedrivePipelineId) === pipeline)
      if (!route) continue
      const loadedIn = { projectId: project.id, projectCode: project.code, pipelineCode: code }
      found.push({ loadedIn, deals, route })
    }
  }
  return found.sort((a, b) => a.route.pipedrivePipelineId - b.route.pipedrivePipelineId)
}

/**
 * Пустые копии воронок Pipedrive в проекте транзакции `trx` — id воронок CRM. Привязку сменили или
 * сняли после загрузки справочников, до первой сделки: воронка в проект больше не ведёт, сделок (и в
 * корзине) в ней нет. Поля и фильтры по таким не настраиваются (тикет 32). Воронка со сделками сюда
 * не попадает и без привязки: её сделки остались в проекте. `project_id` — в самом запросе: перенос
 * фильтров бывает и под ролью без row-level security.
 */
export async function emptyCopies(
  trx: Transaction<Database>,
  projectId: string,
): Promise<ReadonlySet<string>> {
  const { rows } = await sql<{ id: string }>`
    select l.entity_id as id from external_link l
    where l.project_id = ${projectId} and l.source = ${PIPEDRIVE_SOURCE}
      and l.entity_type = 'pipeline'
      and not exists (select from pipedrive_route r
        where r.project_id = l.project_id and r.pipedrive_pipeline_id::text = l.external_id)
      and not exists (select from deal d
        where d.project_id = l.project_id and d.pipeline_id = l.entity_id::uuid)
  `.execute(trx)
  return new Set(rows.map((row) => row.id))
}

/** Команда стенда для привязки; код воронки — только свой: без него `route set` ставит `pd-<id>`. */
function setCommand(route: Omit<PipedriveRoute, 'projectId'>): string {
  const { pipedrivePipelineId: id, projectCode, pipelineCode } = route
  const own = pipelineCode === defaultPipelineCode(id) ? '' : ` ${pipelineCode}`
  return `pnpm stand route set ${id} ${projectCode}${own}`
}

/** Что сделать, если верны новые привязки: команды `routes` — в чистой базе. */
const startOver = (routes: readonly string[]) =>
  `удалите пробную базу и загрузите заново: pnpm stand delete, pnpm stand up, pnpm stand owner <email>, ${routes.join(', ')} и остальные привязки, pnpm stand load`

/**
 * Привязки, которые ведут загруженные воронки в другой проект: что нашлось (`reason`) и команды
 * стенда, чтобы исправить (`advice`); все на месте — null. С такими ничего не пишут ни загрузка, ни
 * опрос, ни ночная сверка.
 */
export async function wrongRoutes(
  db: Kysely<Database>,
): Promise<{ reason: string; advice: string } | null> {
  const found = await loadedElsewhere(db, await listRoutes(db))
  if (found.length === 0) return null
  const lines = found.map(
    ({ route, loadedIn, deals }) =>
      `воронка Pipedrive ${route.pipedrivePipelineId} привязана к проекту «${route.projectCode}», а её сделки уже в проекте «${loadedIn.projectCode}» (${deals} вместе с корзиной)`,
  )
  const before = found.map(({ route, loadedIn }) => ({ ...route, ...loadedIn }))
  const anew = startOver([...new Set(found.map(({ route }) => setCommand(route)))])
  // Сделки одной воронки в нескольких проектах: прежнюю привязку `route set` тоже не примет.
  const advice =
    (await loadedElsewhere(db, before)).length > 0
      ? `Прежнюю привязку не вернуть: сделки воронки — в нескольких проектах. Проверьте привязки, ${anew}`
      : `Верна прежняя привязка — верните её: ${before.map(setCommand).join(', ')}. Верна новая — ${anew}`
  return {
    reason: `проект загруженной воронки изменить нельзя, ничего не записано: ${lines.join('; ')}`,
    advice,
  }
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
 * переносить», и что её сделок (вместе с корзиной) нет в другом проекте. Нарушение — `RouteError`,
 * маршрут не меняется.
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

  const target = {
    pipedrivePipelineId,
    projectId: project.id,
    projectCode: project.code,
    pipelineCode,
  }
  const [loaded] = await loadedElsewhere(db, [target])
  if (loaded) {
    throw new RouteError(
      `воронку Pipedrive ${pipedrivePipelineId} нельзя привязать к проекту «${project.code}»: её сделки уже в проекте «${loaded.loadedIn.projectCode}», ${loaded.deals} вместе с корзиной. Привязка не изменилась. Нужен другой проект — ${startOver([setCommand(target)])}`,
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
