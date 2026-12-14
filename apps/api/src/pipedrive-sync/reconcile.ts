import { type Database, withProject } from '@alpi/db'
import { type Kysely, type RawBuilder, sql } from 'kysely'
import type { ArchiveList } from './archive.ts'
import { trySyncLock } from './context.ts'
import {
  ENTITIES,
  type EntityDef,
  type EntityResult,
  emptyResult,
  entityDef,
  LOAD_ENTITIES,
  type LoadContext,
  type LoadEntity,
  recordId,
} from './entities.ts'
import { trashLinked as trashLead } from './leads.ts'
import { pdTime, sameTime } from './pd-schema.ts'
import { type PipelineRow, pipelineRows } from './pipeline-report.ts'
import {
  mirrorProjects,
  prepareContext,
  type RefreshEntity,
  refreshRecord,
  type SyncOptions,
} from './poll.ts'
import { projectIds } from './trash-links.ts'

// Ночная полная сверка Pipedrive и CRM (тикет crm-pipedrive-sync/16; spec.md, «Поток
// изменений», «Конфликты»; решение владельца по В4 — удалённое в Pipedrive в корзину CRM).
//
// - Полные списки всех сущностей реестра (entities.ts) против ссылок CRM (external_link) во всех
//   проектах. Запись — обычным путём модулей сущностей, только проекты зеркала.
// - Записываются заново: записи без живой копии в CRM (пропущенные опросом, стёртые очисткой
//   корзины — ссылка ведёт в никуда, запись создаётся заново), с другим `update_time` (запись
//   изменилась во время выгрузки загрузки или не записалась из-за ошибки одной записи, долг
//   тикета 15), с открытой проблемой (досвязывание, вытесненная сделка, сбой закрытия проблемы
//   после коммита — долг тикета 14), копии контакта или организации без владельца при
//   ответственном в Pipedrive (тикет 09), задачи и заметки не в проекте своей сделки (перенос
//   сделки) или на записи в корзине (объединение организации, контакта, сделки).
// - Живой копии в CRM нет записи в Pipedrive — запись перечитывается по id: нет (404, 410) —
//   копии в корзину (не стираются), `merged_to_id` — объединение, есть — запись. Удаление без
//   подтверждения по id не делается: неполный список Pipedrive не уводит CRM в корзину.
//   Подозрительно много таких записей (больше SUSPICIOUS_GONE и пятой части живых копий) — шаг
//   удаления сущности пропускается с записью в журнал.
// - Ссылки не числом (контакт-заглушка сделки без персоны `no-person:<id сделки>`, тикет 11) —
//   не записи Pipedrive: сверка их не трогает.
// - Товары сделок пишутся по всем сделкам: удаление строки товара и строка, которую не
//   записали (товара не было в каталоге), догоняются (долг тикета 12).
// - Лиды (тикет 17): живые копии лидов, которых нет ни в активных, ни в архивных, — в корзину до
//   записи сделок (сделка из превращённого лида пишется той же сверкой, без OPEN_DEAL_CONFLICT);
//   затем все лиды пишутся по версии — лид, ждавший контакт (PENDING_LINK), дописывается.
// - Итог — числа и суммы сделок по воронкам и этапам в обеих системах (pipeline-report.ts) —
//   в `pipedrive_cursor.backfill_state` строки `reconcile` для отчёта тикета 21; у курсоров
//   сущностей — `last_full_at`.

/** Строка `pipedrive_cursor` с итогом сверки. */
export const RECONCILE_STATE_ENTITY = 'reconcile'

/** Сколько исчезнувших из Pipedrive записей сущности перечитывать без подозрений. */
export const SUSPICIOUS_GONE = 200

/** Сущности, которые сверка сравнивает по копиям. */
const COMPARED: Readonly<Partial<Record<LoadEntity, RefreshEntity>>> = {
  organization: 'organization',
  contact: 'contact',
  deal: 'deal',
  task: 'task',
  note: 'note',
}

/** Копия записи Pipedrive в проекте CRM. */
interface Copy {
  projectId: string
  /** id записи CRM, на которую ведёт ссылка. */
  entityId: string
  /** Строка есть и не в корзине. */
  live: boolean
  updatedAt: Date | null
  /** Копия контакта или организации без владельца. */
  ownerMissing: boolean
  /** Задача или заметка на записи (сделке, контакте, организации) в корзине. */
  attachedTrashed: boolean
}

export interface ReconcileEntity {
  name: LoadEntity
  /** Записей в полном списке Pipedrive. */
  records: number
  /** Записаны заново. */
  rewritten: number
  /** Живые копии без записи в Pipedrive: перечитаны по id. */
  gone: { trashed: number; merged: number; written: number; skipped: number }
  result: EntityResult
}

export interface ReconcileResult {
  /** Как у опроса (PollResult): `done`, `no-mirror`, `no-load`, `busy`. */
  status: 'done' | 'no-mirror' | 'no-load' | 'busy'
  entities: ReconcileEntity[]
  pipelines: PipelineRow[]
}

const skipped = (status: ReconcileResult['status']): ReconcileResult => ({
  status,
  entities: [],
  pipelines: [],
})

/** Ночная полная сверка. */
export async function runReconcile(opts: SyncOptions): Promise<ReconcileResult> {
  const projects = await mirrorProjects(opts.db)
  if (projects.size === 0) return skipped('no-mirror')
  const run = await trySyncLock(opts.db, () => reconcile(opts, projects))
  if (!run.locked) {
    opts.log('Сверка Pipedrive пропущена: идёт загрузка, опрос или другая сверка')
    return skipped('busy')
  }
  return run.value
}

async function reconcile(
  opts: SyncOptions,
  projects: ReadonlySet<string>,
): Promise<ReconcileResult> {
  const startedAt = opts.now()
  const loaded = await opts.db
    .selectFrom('pipedrive_cursor')
    .select('entity')
    .where('entity', '=', 'deal')
    .executeTakeFirst()
  if (!loaded) {
    opts.log('Сверка Pipedrive пропущена: первичной загрузки не было (pipedrive-sync load)')
    return skipped('no-load')
  }
  // Пользователи и описания полей — свежие (сверка пишет поля по полным спискам).
  const { db, client, now, log } = opts
  const { ctx } = await prepareContext({ db, client, now, log }, projects, true)
  const full = new Map<ArchiveList, unknown[]>()
  for (const def of ENTITIES) {
    if (def.name === 'user' || def.name === 'field') continue
    const lists = await def.fetchAll(opts.client, ctx)
    for (const [list, items] of Object.entries(lists)) {
      full.set(list as ArchiveList, items ?? [])
      ctx.setList(list as ArchiveList, items ?? [])
    }
  }

  const entities: ReconcileEntity[] = []
  const plain = (name: LoadEntity, result: EntityResult, records = 0): ReconcileEntity => ({
    name,
    records,
    rewritten: 0,
    gone: { trashed: 0, merged: 0, written: 0, skipped: 0 },
    result,
  })
  entities.push(plain('user', (await ctx.users()).result, (await ctx.list('users')).length))
  entities.push(plain('dictionary', await entityDef('dictionary').write(ctx)))
  entities.push(plain('field', await entityDef('field').write(ctx)))

  // Лиды, которых нет ни в активных, ни в архивных (удалены, в том числе превращены в сделку), —
  // в корзину до записи сделок: сделка из превращённого лида не упирается в сделку-лид
  // (OPEN_DEAL_CONFLICT) и пишется этой же сверкой.
  const leadsGone = await trashGoneLeads(opts, [
    ...(full.get('leads') ?? []),
    ...(full.get('archived_leads') ?? []),
  ])

  /** Проект живой копии сделки по id Pipedrive (для задач и заметок). */
  const dealProjects = new Map<number, string>()
  for (const def of ENTITIES) {
    const entity = COMPARED[def.name]
    if (def.name === 'deal_product') {
      // Товары — по всем сделкам: удаление строки и незаписанная строка догоняются.
      const deals = await ctx.list('deals')
      entities.push(plain('deal_product', await def.write(ctx), deals.length))
      continue
    }
    if (def.name === 'lead') {
      // Лиды — все (запись по версии): лид, ждавший контакт (PENDING_LINK; досвязывание
      // загрузки лиды не повторяет — id лида uuid), дописывается.
      const records = (full.get('leads') ?? []).length + (full.get('archived_leads') ?? []).length
      const report = plain('lead', await def.write(ctx), records)
      report.gone.trashed = leadsGone
      entities.push(report)
      continue
    }
    if (entity === undefined || def.cursorList === null) continue
    const list = def.cursorList
    const records = full.get(list) ?? []
    const copies = await crmCopies(opts.db, entity)
    if (entity === 'deal') {
      for (const [id, found] of copies) {
        const live = found.find((c) => c.live)
        if (live) dealProjects.set(id, live.projectId)
      }
    }
    const issues = await openIssueIds(opts.db, def)
    const pd = new Map<number, unknown>()
    for (const raw of records) {
      const id = recordId(raw)
      if (id !== null) pd.set(id, raw)
    }
    const owners = await ownerProjects(ctx, entity)
    const toWrite = new Set<number>()
    for (const [id, raw] of pd) {
      const found = copies.get(id) ?? []
      if (needsWrite(entity, raw, found, issues.has(id), dealProjects, owners(id, found))) {
        toWrite.add(id)
      }
    }
    const result = toWrite.size > 0 ? await def.write(ctx, toWrite) : emptyResult()
    const report: ReconcileEntity = { ...plain(def.name, result, records.length) }
    report.rewritten = toWrite.size

    // Живые копии, которых нет в полном списке: перечитать по id. Ссылка проигравшей объединения
    // ведёт на копию победителя (mergeLinked) — это копия записи из списка, не исчезнувшая.
    const listed = new Set<string>()
    for (const [id, found] of copies) {
      if (!pd.has(id)) continue
      for (const c of found) if (c.live) listed.add(`${c.projectId}:${c.entityId}`)
    }
    const gone = [...copies]
      .filter(
        ([id, found]) =>
          !pd.has(id) && found.some((c) => c.live && !listed.has(`${c.projectId}:${c.entityId}`)),
      )
      .map(([id]) => id)
    const liveCount = [...copies.values()].filter((found) => found.some((c) => c.live)).length
    if (gone.length > SUSPICIOUS_GONE && gone.length > liveCount / 5) {
      opts.log(
        `Сверка Pipedrive: ${def.name} — ${gone.length} живых копий нет в списке Pipedrive (из ${liveCount}); удаление пропущено, проверьте список`,
      )
    } else {
      for (const id of gone) {
        const outcome = await refreshRecord(opts, ctx, entity, id)
        report.gone[outcome] += 1
      }
      // Перечитывание заменило список сущности одной записью: следующим шагам нужен полный.
      if (gone.length > 0) {
        ctx.setList(list, records)
        if (entity === 'deal') ctx.setList('deal_products', full.get('deal_products') ?? [])
      }
    }
    entities.push(report)
  }

  const pipelines = await pipelineRows(ctx)
  await saveReport(opts.db, startedAt, entities, pipelines)
  for (const entry of entities) {
    if (entry.result.failed.length > 0) {
      opts.log(
        `Сверка Pipedrive: ${entry.name} — не записано ${entry.result.failed.length} (${entry.result.failed
          .slice(0, 20)
          .map((f) => `${f.id} ${f.code}`)
          .join(', ')})`,
      )
    }
  }
  return { status: 'done', entities, pipelines }
}

/**
 * Проекты, где запись контакта или организации ставит владельца копии (право на участие,
 * contacts.ts): проекты маршрутов её сделок по полному указателю, а у контакта без сделок с
 * единственной копией в проекте по умолчанию — он (долг тикета 09). В остальных проектах копия
 * без владельца — норма, перезапись её не меняет.
 */
async function ownerProjects(
  ctx: LoadContext,
  entity: RefreshEntity,
): Promise<(id: number, copies: Copy[]) => ReadonlySet<string>> {
  if (entity !== 'contact' && entity !== 'organization') return () => new Set()
  const index = await ctx.index()
  const routes = await ctx.routes()
  const defaultProject = await ctx.defaultProject()
  return (id, copies) => {
    const pipelines = entity === 'contact' ? index.persons.get(id) : index.organizations.get(id)
    const projects = new Set<string>()
    for (const pipeline of pipelines ?? []) {
      const project = routes.get(pipeline)
      if (project !== undefined) projects.add(project)
    }
    if (
      entity === 'contact' &&
      projects.size === 0 &&
      copies.length === 1 &&
      copies[0]?.projectId === defaultProject
    ) {
      projects.add(defaultProject)
    }
    return projects
  }
}

/**
 * Живые копии лидов (ссылка `lead`) во всех проектах, которых нет в полном списке `listed`
 * (активные и архивные): лид удалён в Pipedrive — копии в корзину (leads.ts, trashLinked).
 * Возвращает, сколько лидов ушло в корзину.
 */
async function trashGoneLeads(opts: SyncOptions, listed: unknown[]): Promise<number> {
  const present = new Set(listed.map((raw) => String((raw as { id?: unknown } | null)?.id)))
  const linked = new Set<string>()
  for (const projectId of await projectIds(opts.db)) {
    const rows = await withProject(opts.db, projectId, (trx) =>
      trx
        .selectFrom('external_link')
        .innerJoin('deal', (join) =>
          join.on(sql`deal.id::text`, '=', sql.ref('external_link.entity_id')),
        )
        .select('external_link.external_id')
        .where('external_link.entity_type', '=', 'lead')
        .where('external_link.source', '=', 'pipedrive')
        .where('deal.deleted_at', 'is', null)
        .execute(),
    )
    for (const r of rows) if (!present.has(r.external_id)) linked.add(r.external_id)
  }
  if (linked.size > SUSPICIOUS_GONE && linked.size > present.size / 5) {
    opts.log(
      `Сверка Pipedrive: lead — ${linked.size} живых копий нет в списке Pipedrive; удаление пропущено, проверьте список`,
    )
    return 0
  }
  // shortcut: лид не перечитывается по id, как остальные записи, — клиент Pipedrive не пускает
  // путь с uuid (`/v1/leads/<uuid>`, SAFE_PATH в pipedrive-filters/client.ts); удаление — по
  // отсутствию в обоих полных списках (как задумано в leads.ts) под тем же порогом подозрительно
  // большого числа. when приёмнику вебхука (эпик запуска) понадобится перечитывать лид по id —
  // разрешить «-» в пути клиента и проверять здесь так же по id.
  let trashed = 0
  for (const id of linked) {
    if ((await trashLead(opts.db, id)).length > 0) trashed += 1
  }
  return trashed
}

/** Записать ли запись Pipedrive `raw` заново (см. заголовок модуля). */
function needsWrite(
  entity: RefreshEntity,
  raw: unknown,
  copies: Copy[],
  hasIssue: boolean,
  dealProjects: ReadonlyMap<number, string>,
  ownerProjects: ReadonlySet<string>,
): boolean {
  if (hasIssue) return true
  const live = copies.filter((c) => c.live)
  if (live.length === 0) return true
  const record = raw as { update_time?: unknown; owner_id?: unknown; deal_id?: unknown }
  const time = typeof record.update_time === 'string' ? pdTime(record.update_time) : null
  if (time && live.some((c) => c.updatedAt === null || !sameTime(time, c.updatedAt))) return true
  if (
    (entity === 'contact' || entity === 'organization') &&
    typeof record.owner_id === 'number' &&
    record.owner_id > 0 &&
    live.some((c) => c.ownerMissing && ownerProjects.has(c.projectId))
  ) {
    return true
  }
  if (entity === 'task' || entity === 'note') {
    if (live.some((c) => c.attachedTrashed)) return true
    const dealProject =
      typeof record.deal_id === 'number' ? dealProjects.get(record.deal_id) : undefined
    if (dealProject !== undefined && live.some((c) => c.projectId !== dealProject)) return true
  }
  return false
}

/** Признаки копии, свои у таблицы сущности. */
function copyColumns(entity: RefreshEntity): {
  owner: RawBuilder<boolean>
  attached: RawBuilder<boolean>
} {
  const trashed = (table: 'deal' | 'contact' | 'organization', column: string) =>
    sql<boolean>`exists (
      select 1 from ${sql.table(table)} r
      where r.id = ${sql.ref(`t.${column}`)} and r.deleted_at is not null
    )`
  switch (entity) {
    case 'organization':
    case 'contact':
      return { owner: sql<boolean>`t.owner_id is null`, attached: sql<boolean>`false` }
    case 'deal':
      return { owner: sql<boolean>`false`, attached: sql<boolean>`false` }
    case 'task':
      return {
        owner: sql<boolean>`false`,
        attached: sql<boolean>`(${trashed('deal', 'deal_id')} or ${trashed('organization', 'organization_id')})`,
      }
    case 'note':
      return {
        owner: sql<boolean>`false`,
        attached: sql<boolean>`(${trashed('deal', 'deal_id')} or ${trashed('contact', 'contact_id')} or ${trashed('organization', 'organization_id')})`,
      }
  }
}

/**
 * Копии записей Pipedrive сущности `entity` во всех проектах: id Pipedrive → копии. Ссылка без
 * строки (стёрла очистка корзины) — копия не живая. Ссылки не числом (заглушки `no-person:`) —
 * не записи Pipedrive, пропускаются.
 */
async function crmCopies(
  db: Kysely<Database>,
  entity: RefreshEntity,
): Promise<Map<number, Copy[]>> {
  const copies = new Map<number, Copy[]>()
  const { owner, attached } = copyColumns(entity)
  for (const projectId of await projectIds(db)) {
    const { rows } = await withProject(db, projectId, (trx) =>
      sql<{
        external_id: string
        entity_id: string
        exists: boolean
        live: boolean
        updated_at: Date | null
        owner_missing: boolean
        attached_trashed: boolean
      }>`
        select l.external_id, l.entity_id, t.id is not null as exists,
          (t.id is not null and t.deleted_at is null) as live, t.updated_at,
          coalesce(${owner}, false) as owner_missing,
          coalesce(${attached}, false) as attached_trashed
        from external_link l
        left join ${sql.table(entity)} t on t.id::text = l.entity_id
        where l.entity_type = ${entity} and l.source = 'pipedrive'
          and l.external_id ~ '^[0-9]{1,15}$'
      `.execute(trx),
    )
    for (const row of rows) {
      const id = Number(row.external_id)
      const list = copies.get(id) ?? []
      list.push({
        projectId,
        entityId: row.entity_id,
        live: row.live,
        updatedAt: row.updated_at === null ? null : new Date(row.updated_at),
        ownerMissing: row.exists && row.owner_missing,
        attachedTrashed: row.exists && row.attached_trashed,
      })
      copies.set(id, list)
    }
  }
  return copies
}

/** id Pipedrive записей сущности с открытой проблемой — в любом проекте и без проекта. */
async function openIssueIds(db: Kysely<Database>, def: EntityDef): Promise<Set<number>> {
  const ids = new Set<number>()
  if (def.issueEntity === null) return ids
  const entity = def.issueEntity
  const put = (value: string) => {
    const id = Number(value)
    if (Number.isSafeInteger(id) && id > 0) ids.add(id)
  }
  for (const projectId of await projectIds(db)) {
    const rows = await withProject(db, projectId, (trx) =>
      trx
        .selectFrom('pipedrive_issue')
        .select('pipedrive_id')
        .where('entity', '=', entity)
        .where('resolved_at', 'is', null)
        .execute(),
    )
    for (const r of rows) put(r.pipedrive_id)
  }
  const { rows } = await sql<{ pipedrive_id: string }>`
    select pipedrive_id from pipedrive_account_issues()
    where entity = ${entity} and resolved_at is null
  `.execute(db)
  for (const r of rows) put(r.pipedrive_id)
  return ids
}

/**
 * Итог сверки — строка `reconcile` в `pipedrive_cursor` (`backfill_state`: время, числа по
 * сущностям, сделки по воронкам и этапам), `last_full_at` — у неё и у курсоров сущностей.
 */
async function saveReport(
  db: Kysely<Database>,
  at: Date,
  entities: ReconcileEntity[],
  pipelines: PipelineRow[],
): Promise<void> {
  const state = JSON.stringify({
    at: at.toISOString(),
    entities: entities.map((e) => ({
      name: e.name,
      records: e.records,
      rewritten: e.rewritten,
      gone: e.gone,
      outcomes: e.result.outcomes,
      failed: e.result.failed.length,
    })),
    pipelines,
  })
  await db
    .insertInto('pipedrive_cursor')
    .values({ entity: RECONCILE_STATE_ENTITY, last_full_at: at, backfill_state: state })
    .onConflict((oc) =>
      oc.column('entity').doUpdateSet({ last_full_at: at, backfill_state: state }),
    )
    .execute()
  await db
    .updateTable('pipedrive_cursor')
    .set({ last_full_at: at })
    .where('entity', 'in', [...LOAD_ENTITIES])
    .execute()
}
