import { withProject } from '@alpi/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { F, PD_USERS, pdCondition, pdFilter, pipedriveExport } from './fixtures.ts'
import { type ImportDatabase, startImportDatabase } from './fixtures-db.ts'
import { type ImportReport, importFilters } from './import.ts'
import { renderReport } from './report.ts'
import { type PdSource, readSource } from './source.ts'
import { loadTarget } from './target.ts'

// Перенос в базу (тикет crm-filters/09): пробный прогон ничего не пишет; `apply` пишет в
// saved_filter с source_pipedrive_id, повтор не создаёт дублей и обновляет перенесённое; фильтр
// уходит в свой проект и своему владельцу; отчёт — без email и имён. Изоляция проекта держится и
// без row-level security: каждый запрос переноса сам ограничен project_id.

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
    // «Застояні» совпадает со стартовым фильтром проекта и обновил бы его (тикет 29).
    expect(row(report, F.rotting)).toMatchObject({ status: 'would_update', starter: 'matched' })
    expect(report.transferred).toBe(
      report.rows.filter((r) => r.status === 'would_create' || r.status === 'would_update').length,
    )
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
    // (F.rotting «Застояні» обновляет стартовый фильтр проекта, у которого автора нет, — тикет 29.)
    byId(F.alpiPipeline).user_id = 1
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
    expect(after.get(F.alpiPipeline)?.owner_id).toBe('u-iryna')
    expect(row(report, F.alpiPipeline)).toMatchObject({
      status: 'skipped',
      crmId: before.get(F.alpiPipeline)?.id,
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

  it('повтор сбрасывает команду: фильтр, сделанный в CRM командным, получает видимость Pipedrive', async () => {
    // Тимлид состоит в своей команде (отложенный внешний ключ): команда и участник — одной транзакцией.
    const team = await db.owner.transaction().execute(async (trx) => {
      const created = await trx
        .insertInto('team')
        .values({ project_id: db.projects.alpi, name: 'Продажі', lead_user_id: 'u-iryna' })
        .returning('id')
        .executeTakeFirstOrThrow()
      await trx
        .updateTable('project_member')
        .set({ team_id: created.id })
        .where('project_id', '=', db.projects.alpi)
        .where('user_id', '=', 'u-iryna')
        .execute()
      return created
    })
    for (const id of [F.generalNoPipeline, F.related]) {
      await db.owner
        .updateTable('saved_filter')
        .set({ visibility: 'team', team_id: team.id })
        .where('project_id', '=', db.projects.alpi)
        .where('source_pipedrive_id', '=', id)
        .execute()
    }
    const report = await importFilters(db.appDb, source(), { projectCode: 'alpi', apply: true })
    const rows = await db.owner
      .selectFrom('saved_filter')
      .select(['source_pipedrive_id', 'visibility', 'team_id'])
      .where('project_id', '=', db.projects.alpi)
      .where('source_pipedrive_id', 'in', [F.generalNoPipeline, F.related])
      .orderBy('source_pipedrive_id')
      .execute()
    expect(rows).toEqual([
      { source_pipedrive_id: F.related, visibility: 'personal', team_id: null },
      { source_pipedrive_id: F.generalNoPipeline, visibility: 'project', team_id: null },
    ])
    expect(row(report, F.generalNoPipeline).status).toBe('updated')
    expect(row(report, F.related).status).toBe('updated')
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

  it('метка сделки (crm-pipedrive-look/44): переносится по названию метки CRM из базы, без неё — в отчёт', async () => {
    const label = await db.owner
      .insertInto('deal_label')
      .values({ project_id: db.projects.alpi, name: 'Назначена встреча', color: 'green' })
      .returning('id')
      .executeTakeFirstOrThrow()
    const exported = pipedriveExport()
    exported.dictionaries.dealFields = [
      ...exported.dictionaries.dealFields,
      {
        id: 40,
        key: 'label_ids',
        name: 'Метка',
        field_type: 'set',
        options: [{ id: 7, label: 'Назначена встреча', color: 'green' }],
      },
    ]
    exported.filters = [
      ...exported.filters,
      // Владелец — Ірина: она в обоих проектах.
      pdFilter(900, 'Зустрічі', 3, '3', [pdCondition('deal', 40, '=', '7')]),
    ]
    const only = new Set([900])
    await importFilters(db.appDb, readSource(exported), { projectCode: 'alpi', apply: true, only })
    expect((await imported(db.projects.alpi)).get(900)?.filter).toEqual({
      and: [{ field: 'labels', op: 'eq', value: [label.id] }],
    })
    // У «Франча» такой метки нет: строка отчёта, фильтр не создан.
    const franch = await importFilters(db.appDb, readSource(exported), {
      projectCode: 'franch',
      apply: false,
      only,
    })
    expect(row(franch, 900).status).toBe('skipped')
    expect(row(franch, 900).problems.map((p) => p.reason)).toEqual(['no_option'])
  })

  it('ссылки синхронизации (crm-pipedrive-sync/10): поле, вариант и пользователь — по ссылкам проекта; число в отчёте', async () => {
    const { alpi, franch } = db.projects
    const key = '7'.repeat(40)
    const sql = await db.owner
      .selectFrom('field_definition')
      .select('id')
      .where('project_id', '=', alpi)
      .where('code', '=', 'sql')
      .executeTakeFirstOrThrow()
    const sql1 = await db.owner
      .selectFrom('field_option')
      .select('id')
      .where('field_id', '=', sql.id)
      .where('name_uk', '=', 'SQL1')
      .executeTakeFirstOrThrow()
    const pdLink = (projectId: string, type: string, entityId: string, externalId: string) => ({
      project_id: projectId,
      entity_type: type,
      entity_id: entityId,
      source: 'pipedrive',
      external_id: externalId,
    })
    await db.owner
      .insertInto('external_link')
      .values([
        pdLink(alpi, 'field', sql.id, key),
        pdLink(alpi, 'field_option', sql1.id, `${key}:901`),
        pdLink(alpi, 'user', 'u-iryna', '5'),
        // У «Франча» тот же пользователь Pipedrive связан с Петром: в ALPI эта ссылка не видна.
        pdLink(franch, 'user', 'u-petro', '5'),
      ])
      .execute()
    // Поле переименовано в Pipedrive (названия нет в таблице codes.ts), у пользователя 5 email
    // в CRM другой: сопоставить можно только по ссылкам.
    const exported = pipedriveExport()
    exported.dictionaries.dealFields = [
      ...exported.dictionaries.dealFields,
      {
        id: 60,
        key,
        name: 'Кваліфікація (перейменоване)',
        field_type: 'enum',
        options: [{ id: 901, label: 'Перший рівень' }],
      },
    ]
    exported.dictionaries.users = [
      ...exported.dictionaries.users,
      { id: 5, name: 'Ірина Нова', email: 'iryna.new@example.test', active_flag: true },
    ]
    exported.filters = [
      ...exported.filters,
      pdFilter(910, 'Кваліфіковані', 5, '1', [
        pdCondition('deal', 60, '=', 901),
        pdCondition('deal', 1, '=', 5),
        pdCondition('deal', 9, "LIKE '%$%'", 'курс'),
      ]),
    ]
    const only = new Set([910])

    const dry = await importFilters(db.appDb, readSource(exported), {
      projectCode: 'alpi',
      apply: false,
      only,
    })
    expect(row(dry, 910)).toMatchObject({
      status: 'would_create',
      ownerId: 'u-iryna',
      linkedConditions: 2,
    })
    expect(dry.linkedConditions).toBe(2)
    expect(renderReport(dry)).toContain('- Сопоставлено по ссылке синхронизации: 2 условий.')

    // Ролью без row-level security — то же: ссылка «Франча» не попадает в сопоставление ALPI.
    const asOwner = await importFilters(db.owner, readSource(exported), {
      projectCode: 'alpi',
      apply: true,
      only,
    })
    expect(row(asOwner, 910)).toMatchObject({ status: 'created', ownerId: 'u-iryna' })
    const created = (await imported(alpi)).get(910)
    expect(created?.owner_id).toBe('u-iryna')
    expect(created?.filter).toEqual({
      and: [
        { field: `custom.${sql.id}`, op: 'eq', value: sql1.id },
        { field: 'owner', op: 'eq', value: 'u-iryna' },
        { field: 'title', op: 'contains', value: 'курс' },
      ],
    })

    // У «Франча» ссылок на поле нет: поле не сопоставлено, фильтр в отчёте.
    const other = await importFilters(db.appDb, readSource(exported), {
      projectCode: 'franch',
      apply: false,
      only,
    })
    expect(row(other, 910).status).toBe('skipped')
    expect(other.linkedConditions).toBe(0)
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

  it('справочники проекта: роль без row-level security видит то же, что роль приложения', async () => {
    const franch = db.projects.franch
    // У «Франча» — строка в каждом справочнике, иначе утечку из него не увидеть.
    await db.owner.insertInto('product').values({ project_id: franch, name: 'Франшиза' }).execute()
    await db.owner
      .insertInto('task_type')
      .values({ project_id: franch, name: 'Дзвінок франчайзі', icon: 'call', sort: 1 })
      .execute()
    const group = await db.owner
      .insertInto('field_group')
      .values({ project_id: franch, entity: 'deal', name_uk: 'Франшиза' })
      .returning('id')
      .executeTakeFirstOrThrow()
    const field = await db.owner
      .insertInto('field_definition')
      .values({
        project_id: franch,
        entity: 'deal',
        group_id: group.id,
        code: 'franch_kanal',
        name_uk: 'Канал',
        type: 'single_option',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await db.owner
      .insertInto('field_option')
      .values({ project_id: franch, field_id: field.id, name_uk: 'Партнер' })
      .execute()
    await db.owner
      .insertInto('deal_label')
      .values({ project_id: franch, name: 'Франшиза', color: 'blue' })
      .execute()
    // Ссылки синхронизации «Франча» (crm-pipedrive-sync/10): поле и пользователь Pipedrive.
    await db.owner
      .insertInto('external_link')
      .values([
        {
          project_id: franch,
          entity_type: 'field',
          entity_id: field.id,
          source: 'pipedrive',
          external_id: 'f'.repeat(40),
        },
        {
          project_id: franch,
          entity_type: 'user',
          entity_id: 'u-petro',
          source: 'pipedrive',
          external_id: '2',
        },
      ])
      .execute()
    const tables = [
      'project_member',
      'pipeline',
      'stage',
      'lost_reason',
      'product',
      'task_type',
      'field_definition',
      'field_option',
      'deal_label',
      'external_link',
    ] as const
    for (const table of tables) {
      const { count } = await db.owner
        .selectFrom(table)
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .where('project_id', '=', franch)
        .executeTakeFirstOrThrow()
      expect(Number(count), table).toBeGreaterThan(0)
    }

    const project = await db.owner
      .selectFrom('project')
      .select(['id', 'code', 'timezone'])
      .where('id', '=', db.projects.alpi)
      .executeTakeFirstOrThrow()
    const asApp = await withProject(db.appDb, project.id, (trx) => loadTarget(trx, project))
    const asOwner = await withProject(db.owner, project.id, (trx) => loadTarget(trx, project))
    expect(asOwner).toEqual(asApp)
    expect(asOwner.members.map((m) => m.userId).sort()).toEqual(['u-iryna', 'u-olena'])
    expect(asOwner.links.users.has('2')).toBe(false)
    expect(asOwner.links.fields.has('f'.repeat(40))).toBe(false)
  })

  it('ролью без row-level security перенос в ALPI не трогает «Франч» и не даёт фильтр чужому', async () => {
    const { alpi, franch } = db.projects
    const all = (projectId: string) =>
      db.owner
        .selectFrom('saved_filter')
        .selectAll()
        .where('project_id', '=', projectId)
        .orderBy('id')
        .execute()
    // «Франч» уже перенесён; ALPI — заново: поиск перенесённого без project_id нашёл бы фильтр
    // «Франча» с тем же id Pipedrive.
    await db.owner
      .deleteFrom('saved_filter')
      .where('project_id', '=', alpi)
      .where('source_pipedrive_id', 'is not', null)
      .execute()
    const franchBefore = await all(franch)
    expect(franchBefore.map((r) => r.source_pipedrive_id)).toContain(F.generalNoPipeline)

    const changed = pipedriveExport()
    const general = changed.filters.find(
      (f) => (f as { id: number }).id === F.generalNoPipeline,
    ) as { name: string }
    general.name = 'Курси (ALPI, власник таблиць)'
    const expected = await importFilters(db.appDb, readSource(changed), {
      projectCode: 'alpi',
      apply: false,
    })
    const report = await importFilters(db.owner, readSource(changed), {
      projectCode: 'alpi',
      apply: true,
    })

    expect(await all(franch)).toEqual(franchBefore)
    const shape = (r: ImportReport['rows'][number]) => ({
      pipedriveId: r.pipedriveId,
      status: { would_create: 'created', would_update: 'updated' }[r.status as string] ?? r.status,
      ownerId: r.ownerId,
      visibility: r.visibility,
      problems: r.problems,
    })
    expect(report.rows.map(shape)).toEqual(expected.rows.map(shape))
    const alpiRows = await all(alpi)
    const transferred = alpiRows.filter((r) => r.source_pipedrive_id !== null)
    expect(transferred.map((r) => r.source_pipedrive_id)).not.toContain(F.petroPersonal)
    expect(transferred.map((r) => r.source_pipedrive_id)).not.toContain(F.franchStage)
    for (const r of transferred) expect(['u-iryna', 'u-olena']).toContain(r.owner_id)
    expect(transferred.find((r) => r.source_pipedrive_id === F.generalNoPipeline)?.name).toBe(
      'Курси (ALPI, власник таблиць)',
    )
    expect(row(report, F.generalNoPipeline).status).toBe('created')
  })
})
