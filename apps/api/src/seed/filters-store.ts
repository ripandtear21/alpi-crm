import type { Database } from '@alpi/db'
import {
  type CustomFilterField,
  type FieldEntity,
  type FieldType,
  type FilterGroup,
  parseFilter,
} from '@alpi/shared'
import { type Kysely, type SqlBool, sql } from 'kysely'
import type { PlannedFilter, PlannedFilterRef, PlannedRotting, SeedRef } from './filters-plan.ts'
import type { ProjectPlan } from './plan.ts'
import { ensure, findSeedProject, link, SEED_SOURCE, seededIds, type Trx } from './store.ts'

// Запись сохранённых фильтров pnpm seed (тикет crm-filters/10) после людей, сделок, приёма,
// истории и задач — прямой вставкой служебной ролью, как задачи (tasks-store.ts): без событий,
// apps/api/src/saved-filters не участвует. Каждая запись помечена ссылкой external_link
// (`seed`, вид — имя таблицы, ключ плана): повторный запуск досоздаёт только недостающее,
// --reset удаляет только помеченное (store.ts, resetProjects).
//
// - Ссылки плана (этап, причина проигрыша, команда, тип задачи, вариант поля) переводятся в id
//   проекта; условия проверяет parseFilter из @alpi/shared по каталогу пользовательских полей
//   проекта и хранятся в том виде, что он вернул (код поля — уже id). Фильтр, чью ссылку не
//   нашли (этап переименовали, команду удалили руками), или чей автор больше не участник проекта,
//   не создаётся; условие, которое parseFilter не принял, — ошибка seed, а не пропуск.
// - Фильтр ключа API — у тестового ключа seed (history-store.ts, ключ плана `api-key`); ключ,
//   созданный не командой seed, фильтра не получает.
// - Стартовые фильтры проекта (builtin_key) seed не создаёт и не меняет: «Обране» и закреплённые
//   находят их по builtin_key в базе. Нет такого — строка пропускается.
// - «Обране» и закреплённые, которые человек уже отметил сам, не дублируются и пометки seed не
//   получают (уникальность в базе, on conflict do nothing).
// - Срок неактивности ставится только этапу без срока; пометка `stage` с ключом
//   `rotting:<дней>:<воронка>:<этап>` — --reset снимает срок, только если он не менялся.

export interface FilterCounts {
  filters: number
  favorites: number
  pins: number
  rotting: number
  /** Не созданы: нет ссылки, автора или ключа API. */
  skipped: number
}

/** Пишет фильтры плана проекта `plan` (проект, участники, команды, задачи уже созданы). */
export async function writeFilters(
  serviceDb: Kysely<Database>,
  plan: ProjectPlan,
  userIds: ReadonlyMap<string, string>,
): Promise<FilterCounts> {
  return serviceDb.transaction().execute(async (db) => {
    const pid = await findSeedProject(db, plan.code)
    if (!pid) throw new Error(`нет проекта seed ${plan.code}`)
    const counts: FilterCounts = { filters: 0, favorites: 0, pins: 0, rotting: 0, skipped: 0 }
    const refs = await loadRefs(db, pid)
    const members = new Set(
      (
        await db
          .selectFrom('project_member')
          .select('user_id')
          .where('project_id', '=', pid)
          .execute()
      ).map((m) => m.user_id),
    )
    const memberId = (key: string) => {
      const id = userIds.get(key)
      return id && members.has(id) ? id : null
    }
    const teams = await seededIds(db, pid, 'team')
    const apiKeyId = (await seededIds(db, pid, 'api_key')).get('api-key') ?? null

    // ---- Фильтры ----
    const writable: (PlannedFilter & { conditions: FilterGroup })[] = []
    for (const filter of plan.filters.filters) {
      const owner = 'userKey' in filter.owner ? memberId(filter.owner.userKey) : apiKeyId
      const teamId = filter.teamKey === null ? null : (teams.get(filter.teamKey) ?? null)
      const resolved = resolveRefs(filter.conditions, refs, teams)
      if (owner === null || (filter.teamKey !== null && teamId === null) || resolved === null) {
        counts.skipped++
        continue
      }
      const parsed = parseFilter(filter.entity, resolved, refs.catalog[filter.entity])
      if (!parsed.ok) {
        throw new Error(
          `условия фильтра seed ${filter.key} не прошли parseFilter: ${parsed.error.path} — ${parsed.error.message}`,
        )
      }
      writable.push({ ...filter, conditions: parsed.filter })
    }
    const filters = await ensure(db, pid, 'saved_filter', writable, async (rows) => {
      const inserted = await db
        .insertInto('saved_filter')
        .values(
          rows.map(({ id, item }) => {
            const apiKey = 'apiKey' in item.owner
            return {
              id,
              project_id: pid,
              entity: item.entity,
              name: item.name,
              visibility: item.visibility,
              team_id: item.teamKey === null ? null : (teams.get(item.teamKey) ?? null),
              owner_id: apiKey ? null : memberId((item.owner as { userKey: string }).userKey),
              api_key_id: apiKey ? apiKeyId : null,
              filter: JSON.stringify(item.conditions),
            }
          }),
        )
        .returning('id')
        .execute()
      return inserted.map((r) => r.id)
    })
    counts.filters = filters.created

    const builtins = new Map(
      (
        await db
          .selectFrom('saved_filter')
          .select(['id', 'builtin_key'])
          .where('project_id', '=', pid)
          .where('builtin_key', 'is not', null)
          .execute()
      ).map((r) => [r.builtin_key, r.id]),
    )
    const filterId = (ref: PlannedFilterRef) =>
      ('filterKey' in ref ? filters.ids.get(ref.filterKey) : builtins.get(ref.builtin)) ?? null

    // ---- «Обране» ----
    const favorites = plan.filters.favorites.flatMap((item) => {
      const user = memberId(item.userKey)
      const target = item.target
      const row =
        'userKey' in target
          ? { kind: 'user' as const, target_user_id: memberId(target.userKey) }
          : 'teamKey' in target
            ? { kind: 'team' as const, team_id: teams.get(target.teamKey) ?? null }
            : { kind: 'filter' as const, saved_filter_id: filterId(target) }
      const resolved = Object.values(row).every((value) => value !== null)
      if (user === null || !resolved) {
        counts.skipped++
        return []
      }
      return [{ ...item, row: { ...row, user_id: user } }]
    })
    const favorited = await ensure(db, pid, 'filter_favorite', favorites, async (rows) => {
      const inserted = await db
        .insertInto('filter_favorite')
        .values(rows.map(({ id, item }) => ({ id, project_id: pid, sort: item.sort, ...item.row })))
        .onConflict((oc) => oc.doNothing())
        .returning('id')
        .execute()
      return inserted.map((r) => r.id)
    })
    counts.favorites = favorited.created

    // ---- Закреплённые ----
    const pins = plan.filters.pins.flatMap((item) => {
      const user = memberId(item.userKey)
      const filter = filterId(item.filter)
      if (user === null || filter === null) {
        counts.skipped++
        return []
      }
      return [{ ...item, user, filter }]
    })
    const pinned = await ensure(db, pid, 'filter_pin', pins, async (rows) => {
      const inserted = await db
        .insertInto('filter_pin')
        .values(
          rows.map(({ id, item }) => ({
            id,
            project_id: pid,
            user_id: item.user,
            saved_filter_id: item.filter,
            sort: item.sort,
          })),
        )
        .onConflict((oc) => oc.doNothing())
        .returning('id')
        .execute()
      return inserted.map((r) => r.id)
    })
    counts.pins = pinned.created

    counts.rotting = await writeRotting(db, pid, plan.filters.rotting, refs)
    return counts
  })
}

/**
 * --reset в проекте `pid` (store.ts, resetProjects): закреплённые и «Обране» seed, затем фильтры
 * seed. Фильтр seed, который человек отметил в «Обране» или закрепил, остаётся: каскад унёс бы
 * ручную строку, как ручную заметку со сделкой (store.ts, deleteDeals). Такой фильтр держит и
 * проект (hasHandMadeData). Стартовые (builtin_key) не трогаются. Срок неактивности этапа
 * снимается, только если он всё ещё тот, что поставил seed (ключ ссылки `rotting:<дней>:…`):
 * изменённый руками остаётся.
 * Возвращает, сколько фильтров удалено.
 */
export async function resetFilters(db: Trx, pid: string): Promise<number> {
  const marked = (table: 'saved_filter' | 'filter_favorite' | 'filter_pin', column: string) =>
    sql<SqlBool>`${sql.raw(column)}::text in (
      select l.entity_id from external_link l
      where l.project_id = ${pid} and l.source = ${SEED_SOURCE} and l.entity_type = ${table}
    )`
  await sql`
    delete from filter_pin p where p.project_id = ${pid} and ${marked('filter_pin', 'p.id')}
  `.execute(db)
  await sql`
    delete from filter_favorite f
    where f.project_id = ${pid} and ${marked('filter_favorite', 'f.id')}
  `.execute(db)
  const filters = await sql<{ id: string }>`
    delete from saved_filter f
    where f.project_id = ${pid} and f.builtin_key is null and ${marked('saved_filter', 'f.id')}
      -- Строки seed уже удалены выше: оставшиеся «Обране» и закреплённые — ручные.
      and not exists (select 1 from filter_favorite x where x.saved_filter_id = f.id)
      and not exists (select 1 from filter_pin x where x.saved_filter_id = f.id)
    returning f.id
  `.execute(db)
  await sql`
    update stage s set rotting_days = null
    from external_link l
    where l.project_id = ${pid} and l.source = ${SEED_SOURCE} and l.entity_type = 'stage'
      and l.entity_id = s.id::text and s.project_id = ${pid}
      and s.rotting_days = split_part(l.external_id, ':', 2)::int
  `.execute(db)
  await sql`
    delete from external_link
    where project_id = ${pid} and source = ${SEED_SOURCE} and entity_type = 'stage'
  `.execute(db)
  return filters.rows.length
}

/** Ставит сроки неактивности этапам без срока; возвращает, скольким поставлен. */
async function writeRotting(
  db: Trx,
  pid: string,
  rotting: readonly PlannedRotting[],
  refs: Refs,
): Promise<number> {
  const done = await seededIds(db, pid, 'stage')
  let count = 0
  for (const item of rotting) {
    if (done.has(item.key)) continue
    const stageId = refs.stages.get(stageKey(item.pipelineCode, item.stageName))
    if (!stageId) continue
    const updated = await db
      .updateTable('stage')
      .set({ rotting_days: item.days })
      .where('id', '=', stageId)
      .where('rotting_days', 'is', null)
      .returning('id')
      .executeTakeFirst()
    if (!updated) continue
    await link(db, pid, 'stage', [{ id: stageId, key: item.key }])
    count++
  }
  return count
}

interface Refs {
  /** `<воронка>/<этап>` → id этапа (не удалённого). */
  stages: Map<string, string>
  lostReasons: Map<string, string>
  taskTypes: Map<string, string>
  /** `<код поля>/<вариант>` → id варианта. */
  options: Map<string, string>
  catalog: Record<PlannedFilter['entity'], CustomFilterField[]>
}

const stageKey = (pipeline: string, name: string) => `${pipeline}/${name}`

async function loadRefs(db: Trx, pid: string): Promise<Refs> {
  const stages = await db
    .selectFrom('stage as s')
    .innerJoin('pipeline as p', 'p.id', 's.pipeline_id')
    .select(['s.id', 's.name', 'p.code'])
    .where('s.project_id', '=', pid)
    .where('s.deleted_at', 'is', null)
    .orderBy('s.position')
    .execute()
  const reasons = await db
    .selectFrom('lost_reason')
    .select(['id', 'name'])
    .where('project_id', '=', pid)
    .where('archived_at', 'is', null)
    .orderBy('position')
    .execute()
  const types = await db
    .selectFrom('task_type')
    .select(['id', 'name'])
    .where('project_id', '=', pid)
    .where('archived_at', 'is', null)
    .orderBy('sort')
    .execute()
  const fields = await db
    .selectFrom('field_definition')
    .select(['id', 'code', 'type', 'entity'])
    .where('project_id', '=', pid)
    .where('archived_at', 'is', null)
    .where('purge_requested_at', 'is', null)
    .orderBy('position')
    .execute()
  const options = await db
    .selectFrom('field_option as o')
    .innerJoin('field_definition as f', 'f.id', 'o.field_id')
    .select(['o.id', 'o.name_uk', 'f.code'])
    .where('o.project_id', '=', pid)
    .where('o.archived_at', 'is', null)
    .orderBy('o.position')
    .execute()
  const field = (row: (typeof fields)[number], via?: FieldEntity): CustomFilterField => ({
    id: row.id,
    code: row.code,
    type: row.type as FieldType,
    ...(via ? { via } : {}),
  })
  // Первое по порядку — при одинаковых названиях.
  const firstBy = <T>(rows: T[], key: (row: T) => string, id: (row: T) => string) => {
    const map = new Map<string, string>()
    for (const row of rows) if (!map.has(key(row))) map.set(key(row), id(row))
    return map
  }
  return {
    stages: firstBy(
      stages,
      (s) => stageKey(s.code, s.name),
      (s) => s.id,
    ),
    lostReasons: firstBy(
      reasons,
      (r) => r.name,
      (r) => r.id,
    ),
    taskTypes: firstBy(
      types,
      (t) => t.name,
      (t) => t.id,
    ),
    options: firstBy(
      options,
      (o) => `${o.code}/${o.name_uk}`,
      (o) => o.id,
    ),
    // Каталоги, как у API (apps/api/src/filters/custom.ts): у сделок — свои поля и поля контакта
    // и организации с отметкой `via`; у задач своих нет — поля сделки, контакта и организации.
    catalog: {
      deals: fields.map((f) => (f.entity === 'deal' ? field(f) : field(f, f.entity))),
      tasks: fields.map((f) => field(f, f.entity)),
    },
  }
}

/** Условия плана с id вместо ссылок; null — какой-то ссылки в проекте нет. */
function resolveRefs(
  value: unknown,
  refs: Refs,
  teams: ReadonlyMap<string, string>,
): unknown | null {
  let missing = false
  const lookup = (ref: SeedRef): string | null => {
    switch (ref.ref) {
      case 'stage':
        return refs.stages.get(stageKey(ref.pipeline, ref.name)) ?? null
      case 'lostReason':
        return refs.lostReasons.get(ref.name) ?? null
      case 'team':
        return teams.get(ref.key) ?? null
      case 'taskType':
        return refs.taskTypes.get(ref.name) ?? null
      case 'option':
        return refs.options.get(`${ref.field}/${ref.name}`) ?? null
    }
  }
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk)
    if (typeof node !== 'object' || node === null) return node
    if ('ref' in node && typeof node.ref === 'string') {
      const id = lookup(node as SeedRef)
      if (id === null) missing = true
      return id
    }
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v)]))
  }
  const resolved = walk(value)
  return missing ? null : resolved
}
