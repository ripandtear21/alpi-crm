import type { BuiltinFilterKey } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { pdCondition, pdFilter, pipedriveExport } from './fixtures.ts'
import { type ImportDatabase, startImportDatabase } from './fixtures-db.ts'
import { type ImportReport, importFilters } from './import.ts'
import { renderReport } from './report.ts'
import { readSource } from './source.ts'
import {
  normalizeFilterName,
  planStarters,
  STARTER_FILTER_NAMES,
  type StarterCandidate,
  type StarterRow,
  starterKeyOfName,
} from './starter.ts'

// Перенос из Pipedrive и стартовые фильтры проекта (тикет crm-filters/29): общий фильтр сделок
// Pipedrive с названием стартового обновляет стартовый фильтр проекта (условия,
// source_pipedrive_id; название остаётся украинским) вместо дубля; повторный --apply дублей не
// даёт; удалённый или переименованный стартовый не ищется; со стартовым совпадает один фильтр —
// с наименьшим id, остальные создаются отдельно; личный с тем же названием — обычный личный.
// Имена и id — выдуманные.

/** Условие «Час оновлення раніше за час неактивності» в форме Pipedrive (поле 6 — update_time). */
const ROTTING = pdCondition('deal', 6, '<', null, 'rotting')
/** То же условие после сопоставления. */
const ROTTING_MAPPED = { and: [{ field: 'updatedAt', op: 'lt', value: { relative: 'rotting' } }] }
/** Условия стартового «Застояні» (BUILTIN_FILTERS, 0042_builtin_filters). */
const STALE_STARTER = {
  and: [
    { field: 'status', op: 'eq', value: 'open' },
    { field: 'updatedAt', op: 'lt', value: { relative: 'rotting' } },
  ],
}
/** Украинское название стартового фильтра по ключу. */
const UK: Record<BuiltinFilterKey, string> = {
  open_without_tasks: 'Усі відкриті без задач',
  lost: 'Усі програні',
  stale: 'Застояні',
  older_than_3_months: 'Старші трьох місяців',
}

describe('стартовые фильтры: названия и выбор', () => {
  it('название сравнивается без регистра, пробелов по краям и «е»/«ё»', () => {
    expect(normalizeFilterName('  Старше Трёх Месяцев ')).toBe('старше трех месяцев')
    expect(starterKeyOfName('  ЗАСТОЯВШИЕСЯ ')).toBe('stale')
    expect(starterKeyOfName('Старше трех месяцев')).toBe('older_than_3_months')
    expect(starterKeyOfName('усі відкриті без задач')).toBe('open_without_tasks')
    expect(starterKeyOfName('Все открытые сделки без задач')).toBe('open_without_tasks')
    expect(starterKeyOfName('Застояні угоди')).toBeNull()
    expect(starterKeyOfName('Все удаленные')).toBeNull()
  })

  it('список названий: украинские владельца и русские из docs/research/pipedrive-filters.md', () => {
    expect(STARTER_FILTER_NAMES).toEqual({
      open_without_tasks: [
        'Усі відкриті без задач',
        'Все открытые сделки без задач',
        'Все открытые без задач',
      ],
      lost: ['Усі програні', 'Все проигранные'],
      stale: ['Застояні', 'Застоявшиеся'],
      older_than_3_months: ['Старші трьох місяців', 'Старше трёх месяцев'],
    })
  })

  const starter = (key: BuiltinFilterKey, linkedTo: number | null = null): StarterRow => ({
    id: `starter-${key}`,
    key,
    name: UK[key],
    linkedTo,
  })
  const candidate = (
    pipedriveId: number,
    name: string,
    extra: Partial<StarterCandidate> = {},
  ): StarterCandidate => ({
    pipedriveId,
    name,
    entity: 'deals',
    visibility: 'project',
    existingId: null,
    ...extra,
  })

  it('со стартовым совпадает общий фильтр сделок с наименьшим id, остальные — отдельно', () => {
    const plan = planStarters(
      [
        candidate(30, 'Застояні'),
        candidate(12, 'застоявшиеся'),
        candidate(5, 'Застояні', { visibility: 'personal' }),
        candidate(7, 'Застояні', { entity: 'contacts' }),
        candidate(40, 'Курси'),
        candidate(41, 'Усі програні'),
      ],
      [starter('stale'), starter('lost')],
    )
    expect([...plan.matched.entries()].map(([id, s]) => [id, s.key])).toEqual([
      [12, 'stale'],
      [41, 'lost'],
    ])
    expect([...plan.sameName].sort()).toEqual([30])
  })

  it('стартового нет (удалён или переименован) — совпадений и отметок нет', () => {
    const plan = planStarters([candidate(12, 'Застояні'), candidate(13, 'Застояні')], [])
    expect(plan.matched.size).toBe(0)
    expect(plan.sameName.size).toBe(0)
  })

  it('стартовый уже связан: новые с тем же названием — отдельно, связанный не сопоставляется', () => {
    const plan = planStarters(
      [candidate(12, 'Застояні', { existingId: 'starter-stale' }), candidate(13, 'Застояні')],
      [starter('stale', 12)],
    )
    expect(plan.matched.size).toBe(0)
    expect([...plan.sameName]).toEqual([13])
  })

  it('наименьший id уже перенесён отдельным фильтром — стартовый не занимает следующий', () => {
    const plan = planStarters(
      [candidate(12, 'Застояні', { existingId: 'other' }), candidate(13, 'Застояні')],
      [starter('stale')],
    )
    expect(plan.matched.size).toBe(0)
    expect([...plan.sameName]).toEqual([13])
  })
})

describe('перенос из Pipedrive обновляет стартовый фильтр вместо дубля', () => {
  let db: ImportDatabase
  let counter = 0

  beforeAll(async () => {
    db = await startImportDatabase()
  })

  afterAll(async () => {
    await db?.stop()
  })

  /** Новый проект (триггер даёт стартовый набор) с Іриною и Оленою — администраторами. */
  async function freshProject(): Promise<{ id: string; code: string }> {
    counter += 1
    const code = `starter-${counter}`
    const project = await db.owner
      .insertInto('project')
      .values({ code, name: `Стартові ${counter}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    const role = db.owner
      .selectFrom('role')
      .select('id')
      .where('project_id', '=', project.id)
      .where('is_admin', '=', true)
    await db.owner
      .insertInto('project_member')
      .values([
        { project_id: project.id, user_id: 'u-iryna', role_id: role },
        { project_id: project.id, user_id: 'u-olena', role_id: role },
      ])
      .execute()
    return { id: project.id, code }
  }

  /** Выгрузка с фильтрами `filters` (справочники — из общей выдуманной выгрузки). */
  const exportOf = (...filters: ReturnType<typeof pdFilter>[]) =>
    readSource({ ...pipedriveExport(), filters })

  const run = (code: string, source: ReturnType<typeof exportOf>, apply = true) =>
    importFilters(db.appDb, source, { projectCode: code, apply })

  /** Фильтры сделок проекта — служебной ролью. */
  const filtersOf = (projectId: string) =>
    db.owner
      .selectFrom('saved_filter')
      .select([
        'id',
        'name',
        'builtin_key',
        'source_pipedrive_id',
        'visibility',
        'owner_id',
        'filter',
      ])
      .where('project_id', '=', projectId)
      .where('entity', '=', 'deals')
      .orderBy('name')
      .orderBy('id')
      .execute()

  const starterOf = async (projectId: string, key: BuiltinFilterKey) =>
    (await filtersOf(projectId)).find((f) => f.builtin_key === key)

  const row = (report: ImportReport, id: number) => {
    const found = report.rows.find((r) => r.pipedriveId === id)
    if (!found) throw new Error(`в отчёте нет фильтра ${id}`)
    return found
  }

  const NAMES = Object.entries(STARTER_FILTER_NAMES).flatMap(([key, names]) =>
    names.map((name) => [key as BuiltinFilterKey, name] as const),
  )

  it.each(NAMES)(
    'общий «%s / %s» обновляет стартовый: условия и id Pipedrive, название — украинское',
    async (key, name) => {
      const p = await freshProject()
      const before = await starterOf(p.id, key)
      const source = exportOf(pdFilter(501, ` ${name.toUpperCase()} `, 3, '3', [ROTTING]))

      const report = await run(p.code, source)
      const after = await starterOf(p.id, key)
      expect(after).toMatchObject({
        id: before?.id,
        name: UK[key],
        source_pipedrive_id: 501,
        visibility: 'project',
        owner_id: null,
        filter: ROTTING_MAPPED,
      })
      expect(row(report, 501)).toMatchObject({
        status: 'updated',
        starter: 'matched',
        crmId: before?.id,
      })
      expect((await filtersOf(p.id)).length).toBe(4)

      // Повторный --apply — тот же стартовый, дублей нет.
      const again = await run(p.code, source)
      expect(row(again, 501)).toMatchObject({ status: 'updated', starter: 'matched' })
      expect((await filtersOf(p.id)).length).toBe(4)
      expect((await starterOf(p.id, key))?.name).toBe(UK[key])
    },
  )

  it('пробный прогон показывает совпадение и ничего не пишет; отчёт — строка «совпал со стартовым»', async () => {
    const p = await freshProject()
    const source = exportOf(pdFilter(502, 'Застоявшиеся', 3, '3', [ROTTING]))
    const dry = await run(p.code, source, false)
    expect(row(dry, 502)).toMatchObject({ status: 'would_update', starter: 'matched' })
    expect(await starterOf(p.id, 'stale')).toMatchObject({
      source_pipedrive_id: null,
      filter: STALE_STARTER,
    })
    expect(renderReport(dry)).toContain('совпал со стартовым фильтром — будет обновлён')
    const applied = await run(p.code, source)
    expect(renderReport(applied)).toContain('совпал со стартовым фильтром — обновлён')
  })

  it('удалённый стартовый не ищется — фильтр создаётся как обычно', async () => {
    const p = await freshProject()
    await db.owner
      .deleteFrom('saved_filter')
      .where('project_id', '=', p.id)
      .where('builtin_key', '=', 'stale')
      .execute()
    const report = await run(p.code, exportOf(pdFilter(503, 'Застояні', 3, '3', [ROTTING])))
    expect(row(report, 503)).toMatchObject({ status: 'created', starter: null })
    const named = (await filtersOf(p.id)).filter((f) => f.name === 'Застояні')
    expect(named).toEqual([
      expect.objectContaining({ builtin_key: null, source_pipedrive_id: 503, owner_id: 'u-iryna' }),
    ])
  })

  it('переименованный стартовый не ищется — создаётся новый, условия переименованного не меняются', async () => {
    const p = await freshProject()
    await db.owner
      .updateTable('saved_filter')
      .set({ name: 'Застиглі угоди' })
      .where('project_id', '=', p.id)
      .where('builtin_key', '=', 'stale')
      .execute()
    const report = await run(p.code, exportOf(pdFilter(504, 'Застояні', 3, '3', [ROTTING])))
    expect(row(report, 504)).toMatchObject({ status: 'created', starter: null })
    expect(await starterOf(p.id, 'stale')).toMatchObject({
      name: 'Застиглі угоди',
      source_pipedrive_id: null,
      filter: STALE_STARTER,
    })
    expect((await filtersOf(p.id)).filter((f) => f.source_pipedrive_id === 504)).toHaveLength(1)
  })

  it('два общих «Застояні» и «Застоявшиеся»: со стартовым совпадает один, второй создан отдельно; повтор без дублей', async () => {
    const p = await freshProject()
    const source = exportOf(
      pdFilter(611, 'Застоявшиеся', 3, '3', [ROTTING]),
      pdFilter(610, 'Застояні', 1, '3', [ROTTING, pdCondition('deal', 4, '=', 'open')]),
    )
    const report = await run(p.code, source)
    const stale = await starterOf(p.id, 'stale')
    expect(stale).toMatchObject({ name: 'Застояні', source_pipedrive_id: 610 })
    expect(row(report, 610)).toMatchObject({ status: 'updated', starter: 'matched' })
    expect(row(report, 611)).toMatchObject({ status: 'created', starter: 'same_name' })
    const separate = (await filtersOf(p.id)).find((f) => f.source_pipedrive_id === 611)
    expect(separate).toMatchObject({ name: 'Застоявшиеся', builtin_key: null })
    expect(renderReport(report)).toContain('то же название, что у стартового — создан отдельно')

    const count = (await filtersOf(p.id)).length
    const again = await run(p.code, source)
    expect((await filtersOf(p.id)).length).toBe(count)
    expect(row(again, 610)).toMatchObject({
      status: 'updated',
      starter: 'matched',
      crmId: stale?.id,
    })
    expect(row(again, 611)).toMatchObject({ status: 'updated', crmId: separate?.id })
  })

  it('личный фильтр Pipedrive с названием стартового — обычный личный, стартовый не тронут', async () => {
    const p = await freshProject()
    const report = await run(p.code, exportOf(pdFilter(620, 'Застояні', 1, '1', [ROTTING])))
    expect(row(report, 620)).toMatchObject({
      status: 'created',
      starter: null,
      visibility: 'personal',
    })
    expect(await starterOf(p.id, 'stale')).toMatchObject({
      source_pipedrive_id: null,
      filter: STALE_STARTER,
    })
    const personal = (await filtersOf(p.id)).find((f) => f.source_pipedrive_id === 620)
    expect(personal).toMatchObject({
      visibility: 'personal',
      owner_id: 'u-olena',
      builtin_key: null,
    })
  })

  it('перенос в проект не трогает стартовые фильтры другого проекта', async () => {
    const p = await freshProject()
    const other = await freshProject()
    await run(p.code, exportOf(pdFilter(630, 'Усі програні', 3, '3', [ROTTING])))
    expect((await starterOf(p.id, 'lost'))?.source_pipedrive_id).toBe(630)
    expect(await starterOf(other.id, 'lost')).toMatchObject({
      source_pipedrive_id: null,
      filter: { and: [{ field: 'status', op: 'eq', value: 'lost' }] },
    })
  })

  // Стартовый, которому в CRM дали автора (смена видимости через API — service.ts), — уже чужой
  // фильтр: повторный перенос его не открывает проекту и не меняет (ревью PR #175, раунд 1).

  /** Команда проекта с Оленою — для видимости «Моя команда». */
  async function teamOf(projectId: string) {
    return db.owner.transaction().execute(async (trx) => {
      const team = await trx
        .insertInto('team')
        .values({ project_id: projectId, name: 'Продажі', lead_user_id: 'u-olena' })
        .returning('id')
        .executeTakeFirstOrThrow()
      await trx
        .updateTable('project_member')
        .set({ team_id: team.id })
        .where('project_id', '=', projectId)
        .where('user_id', '=', 'u-olena')
        .execute()
      return team.id
    })
  }

  it.each(['personal', 'team'] as const)(
    'связанный стартовый, ставший в CRM «%s» с автором, повторный перенос не меняет — skipped',
    async (visibility) => {
      const p = await freshProject()
      const source = exportOf(pdFilter(640, 'Застояні', 3, '3', [ROTTING]))
      await run(p.code, source)
      const linked = await starterOf(p.id, 'stale')
      expect(linked).toMatchObject({ source_pipedrive_id: 640, owner_id: null })
      const teamId = visibility === 'team' ? await teamOf(p.id) : null
      await db.owner
        .updateTable('saved_filter')
        .set({
          visibility,
          team_id: teamId,
          owner_id: 'u-olena',
          filter: JSON.stringify({ and: [{ field: 'status', op: 'eq', value: 'won' }] }),
        })
        .where('id', '=', linked?.id ?? '')
        .execute()

      for (const apply of [false, true]) {
        const report = await run(p.code, source, apply)
        expect(row(report, 640)).toMatchObject({
          status: 'skipped',
          starter: 'matched',
          crmId: linked?.id,
          problems: [
            {
              reason: 'unknown_visibility',
              detail: 'стартовый фильтр в CRM стал личным или командным: не обновлён',
            },
          ],
        })
      }
      expect(await starterOf(p.id, 'stale')).toMatchObject({
        visibility,
        owner_id: 'u-olena',
        source_pipedrive_id: 640,
        filter: { and: [{ field: 'status', op: 'eq', value: 'won' }] },
      })
      expect((await filtersOf(p.id)).length).toBe(4)
    },
  )

  it('связанный стартовый с автором, которому вернули «проект», повторный перенос тоже не меняет', async () => {
    const p = await freshProject()
    const source = exportOf(pdFilter(641, 'Застояні', 3, '3', [ROTTING]))
    await run(p.code, source)
    await db.owner
      .updateTable('saved_filter')
      .set({ owner_id: 'u-olena', filter: JSON.stringify(STALE_STARTER) })
      .where('project_id', '=', p.id)
      .where('builtin_key', '=', 'stale')
      .execute()
    const report = await run(p.code, source)
    expect(row(report, 641)).toMatchObject({ status: 'skipped', starter: 'matched' })
    expect(await starterOf(p.id, 'stale')).toMatchObject({
      visibility: 'project',
      owner_id: 'u-olena',
      filter: STALE_STARTER,
    })
  })

  it('не связанный стартовый с автором не ищется — фильтр Pipedrive создаётся отдельно', async () => {
    const p = await freshProject()
    await db.owner
      .updateTable('saved_filter')
      .set({ owner_id: 'u-olena' })
      .where('project_id', '=', p.id)
      .where('builtin_key', '=', 'stale')
      .execute()
    const report = await run(p.code, exportOf(pdFilter(642, 'Застояні', 3, '3', [ROTTING])))
    expect(row(report, 642)).toMatchObject({ status: 'created', starter: null })
    expect(await starterOf(p.id, 'stale')).toMatchObject({
      source_pipedrive_id: null,
      filter: STALE_STARTER,
    })
  })

  it('связанный стартовый без автора, а в Pipedrive фильтр стал личным, — skipped, стартовый не тронут', async () => {
    const p = await freshProject()
    await run(p.code, exportOf(pdFilter(643, 'Застояні', 3, '3', [ROTTING])))
    const report = await run(p.code, exportOf(pdFilter(643, 'Застояні', 3, '1', [ROTTING])))
    expect(row(report, 643)).toMatchObject({
      status: 'skipped',
      starter: 'matched',
      problems: [{ reason: 'unknown_visibility' }],
    })
    expect(await starterOf(p.id, 'stale')).toMatchObject({
      visibility: 'project',
      owner_id: null,
      filter: ROTTING_MAPPED,
    })
  })
})
