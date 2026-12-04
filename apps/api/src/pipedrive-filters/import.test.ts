import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { F, PD_USERS, pipedriveExport } from './fixtures.ts'
import { type ImportDatabase, startImportDatabase } from './fixtures-db.ts'
import { type ImportReport, importFilters } from './import.ts'
import { renderReport } from './report.ts'
import { type PdSource, readSource } from './source.ts'

// Перенос в базу (тикет crm-filters/09): пробный прогон ничего не пишет; `apply` пишет в
// saved_filter с source_pipedrive_id, повтор не создаёт дублей и обновляет перенесённое; фильтр
// уходит в свой проект и своему владельцу; отчёт — без email и имён.

describe('перенос фильтров Pipedrive в проект', () => {
  let db: ImportDatabase

  beforeAll(async () => {
    db = await startImportDatabase()
  })

  afterAll(async () => {
    await db?.stop()
  })

  const source = (): PdSource => readSource(pipedriveExport())

  /** Перенесённые фильтры проекта: id Pipedrive → строка. */
  async function imported(projectId: string) {
    const rows = await db.owner
      .selectFrom('saved_filter')
      .select(['id', 'source_pipedrive_id', 'name', 'visibility', 'owner_id', 'entity', 'filter'])
      .where('project_id', '=', projectId)
      .where('source_pipedrive_id', 'is not', null)
      .execute()
    return new Map(rows.map((r) => [r.source_pipedrive_id, r]))
  }

  const row = (report: ImportReport, id: number) => {
    const found = report.rows.find((r) => r.pipedriveId === id)
    if (!found) throw new Error(`в отчёте нет фильтра ${id}`)
    return found
  }

  it('пробный прогон ничего не пишет, но отчёт тот же', async () => {
    const report = await importFilters(db.appDb, source(), { projectCode: 'alpi', apply: false })
    expect(report.apply).toBe(false)
    expect((await imported(db.projects.alpi)).size).toBe(0)
    expect(row(report, F.allFields).status).toBe('would_create')
    expect(row(report, F.franchStage).status).toBe('skipped')
    expect(report.transferred).toBe(report.rows.filter((r) => r.status === 'would_create').length)
    expect(report.considered).toBe(source().filters.length)
  })

  it('apply создаёт фильтры в проекте; личный — своему владельцу, общий — проекту', async () => {
    const report = await importFilters(db.appDb, source(), { projectCode: 'alpi', apply: true })
    const rows = await imported(db.projects.alpi)
    expect(rows.size).toBe(report.transferred)
    const personal = rows.get(F.related)
    expect(personal?.visibility).toBe('personal')
    expect(personal?.owner_id).toBe('u-olena')
    const general = rows.get(F.allFields)
    expect(general?.visibility).toBe('project')
    expect(general?.entity).toBe('deals')
    expect(row(report, F.allFields)).toMatchObject({ status: 'created', crmId: general?.id })
    // Чужие и несопоставимые — не созданы.
    for (const id of [
      F.franchStage,
      F.bothPipelines,
      F.petroPersonal,
      F.gonePersonal,
      F.unmapped,
      F.franchCustom,
      F.activity,
    ]) {
      expect(rows.has(id)).toBe(false)
      expect(row(report, id).status).toBe('skipped')
    }
    // Этап «Франча» — у F.franchStage и F.franchCustom.
    expect(report.byReason).toMatchObject({ other_project: 2, both_projects: 1, no_user: 2 })
  })

  it('повторный apply не создаёт дублей, а обновляет условия и название', async () => {
    const before = await imported(db.projects.alpi)
    const changed = pipedriveExport()
    const target = changed.filters.find(
      (f) => (f as { id: number }).id === F.generalNoPipeline,
    ) as { name: string; conditions: { conditions: Array<{ conditions: unknown[] }> } }
    target.name = 'Курси (нова назва)'
    target.conditions.conditions[0]?.conditions.push({
      object: 'deal',
      field_id: '10',
      operator: '>',
      value: 5,
      extra_value: null,
    })
    const byId = (id: number) =>
      changed.filters.find((f) => (f as { id: number }).id === id) as {
        visible_to: string
        user_id: number
      }
    // Общий фильтр стал личным — видимость обновляется, проект его больше не видит.
    byId(F.allFields).visible_to = '1'
    // Сменился владелец — перенесённый фильтр не трогается: владельца сохранённого не меняют.
    byId(F.rotting).user_id = 1
    const report = await importFilters(db.appDb, readSource(changed), {
      projectCode: 'alpi',
      apply: true,
    })
    const after = await imported(db.projects.alpi)
    expect(after.size).toBe(before.size)
    expect([...after.values()].map((r) => r.id).sort()).toEqual(
      [...before.values()].map((r) => r.id).sort(),
    )
    const updated = after.get(F.generalNoPipeline)
    expect(updated?.name).toBe('Курси (нова назва)')
    expect(updated?.filter).toEqual({
      and: [
        { field: 'title', op: 'contains', value: 'курс' },
        { field: 'amount', op: 'gt', value: 5 },
      ],
    })
    expect(row(report, F.generalNoPipeline)).toMatchObject({
      status: 'updated',
      crmId: updated?.id,
    })
    expect(after.get(F.allFields)?.visibility).toBe('personal')
    expect(after.get(F.allFields)?.owner_id).toBe('u-olena')
    expect(after.get(F.rotting)?.owner_id).toBe('u-iryna')
    expect(row(report, F.rotting)).toMatchObject({
      status: 'skipped',
      crmId: before.get(F.rotting)?.id,
      problems: [{ reason: 'no_user' }],
    })
    // Пробный прогон после переноса показывает, что фильтр обновился бы, и не пишет.
    const dry = await importFilters(db.appDb, source(), { projectCode: 'alpi', apply: false })
    expect(row(dry, F.generalNoPipeline)).toMatchObject({
      status: 'would_update',
      crmId: updated?.id,
    })
    expect((await imported(db.projects.alpi)).get(F.generalNoPipeline)?.name).toBe(
      'Курси (нова назва)',
    )
  })

  it('«Франч»: этап «Франча» и личный Петра — туда, воронка ALPI — нет', async () => {
    const report = await importFilters(db.appDb, source(), { projectCode: 'franch', apply: true })
    const rows = await imported(db.projects.franch)
    expect(rows.get(F.franchStage)?.owner_id).toBe('u-iryna')
    expect(rows.get(F.petroPersonal)?.owner_id).toBe('u-petro')
    expect(rows.has(F.generalNoPipeline)).toBe(true)
    expect(rows.has(F.alpiPipeline)).toBe(false)
    expect(row(report, F.alpiPipeline).problems.map((p) => p.reason)).toEqual(['other_project'])
    expect(row(report, F.franchCustom).problems.map((p) => p.reason)).toEqual(['no_field'])
  })

  it('--only: только перечисленные фильтры', async () => {
    const report = await importFilters(db.appDb, source(), {
      projectCode: 'alpi',
      apply: false,
      only: new Set([F.rotting]),
    })
    expect(report.considered).toBe(1)
    expect(report.rows.map((r) => r.pipedriveId)).toEqual([F.rotting])
  })

  it('неизвестный код проекта — ошибка, ничего не записано', async () => {
    await expect(
      importFilters(db.appDb, source(), { projectCode: 'nemaye', apply: true }),
    ).rejects.toThrow(/nemaye/)
  })

  it('отчёт: числа, причины, таблица «id Pipedrive → id CRM»; без email и имён', async () => {
    const report = await importFilters(db.appDb, source(), { projectCode: 'alpi', apply: false })
    const markdown = renderReport(report)
    const json = JSON.stringify(report)
    for (const text of [markdown, json]) {
      for (const user of PD_USERS) {
        expect(text).not.toContain(user.email)
        expect(text).not.toContain(user.name)
      }
      for (const name of ['Ірина', 'Олена', 'Петро']) expect(text).not.toContain(name)
    }
    expect(markdown).toContain('за 30 дней')
    expect(markdown).toContain(`| ${F.allFields} | ${row(report, F.allFields).crmId} |`)
    expect(markdown).toContain('нет в CRM')
    expect(markdown).toContain('неизвестный оператор')
    expect(markdown).toContain('u-olena')
  })
})
