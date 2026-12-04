// Перенос фильтров Pipedrive в один проект CRM (тикет crm-filters/09): сопоставление каждого
// фильтра выгрузки (map.ts) и — с `apply` — запись в saved_filter с `source_pipedrive_id` одной
// транзакцией проекта (withProject: row-level security не пустит запись в другой проект). Каждый
// запрос к таблицам проекта ещё и сам ограничен `project_id`: под ролью, которая обходит RLS
// (владелец таблиц), перенос всё равно не прочтёт и не перепишет чужой проект.
// Повтор не создаёт дублей: перенесённый раньше фильтр (тот же проект, сущность и id Pipedrive)
// получает новые условия и название. Без `apply` — пробный прогон: тот же отчёт, без записи.

import { type Database, withProject } from '@alpi/db'
import { SAVED_FILTER_NAME_MAX } from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { mapFilter, type Problem, type SkipReason } from './map.ts'
import type { PdFilter, PdSource } from './source.ts'
import { loadTarget } from './target.ts'

export interface ImportOptions {
  /** Код проекта CRM (`project.code`). */
  projectCode: string
  /** Только эти id фильтров Pipedrive из выгрузки. */
  only?: ReadonlySet<number>
  /** Записывать; без него — пробный прогон. */
  apply: boolean
}

/**
 * Что стало с фильтром: создан / обновлён (с `apply`), был бы создан / обновлён (пробный прогон),
 * не перенесён.
 */
export type RowStatus = 'created' | 'updated' | 'would_create' | 'would_update' | 'skipped'

/** Строка отчёта: фильтр Pipedrive и что с ним стало. Пользователь — только id CRM. */
export interface ReportRow {
  pipedriveId: number
  name: string
  /** Сущность Pipedrive: deals, people, org, activity…. */
  type: string
  status: RowStatus
  /** id сохранённого фильтра CRM (у пробного прогона — только у уже перенесённых). */
  crmId: string | null
  /** Владелец — id пользователя CRM; не найден — null. */
  ownerId: string | null
  visibility: 'personal' | 'project' | null
  /**
   * Стартовый фильтр проекта (тикет 29, starter.ts): `matched` — фильтр совпал со стартовым и
   * обновил его вместо создания нового; `same_name` — то же название, что у стартового, создан
   * отдельно; null — не связан со стартовым.
   */
  starter: StarterNote | null
  problems: Problem[]
}

/** Отметка строки отчёта о стартовом фильтре. */
export type StarterNote = 'matched' | 'same_name'

export interface ImportReport {
  format: 'alpi-crm/pipedrive-filters-import'
  version: 1
  project: { id: string; code: string }
  apply: boolean
  exportedAt: string
  /** Как выбраны фильтры при выгрузке: правило дней или список id. */
  selection: PdSource['selection']
  /** Сколько фильтров каждой сущности выбрано при выгрузке. */
  selectedByType: Record<string, number>
  /** Фильтров в этом прогоне (после `--only`). */
  considered: number
  /** Перенесено (или было бы перенесено) в этот проект. */
  transferred: number
  skipped: number
  /** Сколько фильтров не перенесено по каждой причине (у фильтра бывает несколько причин). */
  byReason: Partial<Record<SkipReason, number>>
  rows: ReportRow[]
}

/** Переносит (или пробует перенести) фильтры выгрузки в проект с кодом `options.projectCode`. */
export async function importFilters(
  db: Kysely<Database>,
  source: PdSource,
  options: ImportOptions,
): Promise<ImportReport> {
  const project = await db
    .selectFrom('project')
    .select(['id', 'code', 'timezone'])
    .where('code', '=', options.projectCode)
    .executeTakeFirst()
  if (!project) throw new Error(`проекта с кодом «${options.projectCode}» нет`)
  const filters = options.only
    ? source.filters.filter((f) => options.only?.has(f.id))
    : source.filters

  const rows = await withProject(db, project.id, async (trx) => {
    const target = await loadTarget(trx, project)
    const result: ReportRow[] = []
    for (const filter of filters) {
      const mapped = mapFilter(filter, source, target)
      const base = { pipedriveId: filter.id, name: filter.name, type: filter.type, starter: null }
      if (!mapped.ok) {
        result.push({
          ...base,
          status: 'skipped',
          crmId: null,
          ownerId: mapped.ownerId,
          visibility: null,
          problems: mapped.problems,
        })
        continue
      }
      const existing = await trx
        .selectFrom('saved_filter')
        .select(['id', 'owner_id'])
        .where('project_id', '=', project.id)
        .where('entity', '=', mapped.entity)
        .where('source_pipedrive_id', '=', filter.id)
        .executeTakeFirst()
      if (existing && existing.owner_id !== mapped.ownerId) {
        // Владельца сохранённого фильтра не меняют; личный фильтр не должен остаться у прежнего.
        result.push({
          ...base,
          status: 'skipped',
          crmId: existing.id,
          ownerId: mapped.ownerId,
          visibility: null,
          problems: [
            {
              reason: 'no_user',
              detail: 'владелец фильтра в Pipedrive сменился: перенесённый фильтр не обновлён',
            },
          ],
        })
        continue
      }
      const name = filterName(filter)
      let crmId = existing?.id ?? null
      if (options.apply && existing) {
        // Повтор: условия, название и видимость — из выгрузки (общий мог стать личным). Команда
        // сбрасывается: в CRM фильтр могли сделать командным, а у личного и общего её нет
        // (ограничение saved_filter_team).
        await trx
          .updateTable('saved_filter')
          .set({
            name,
            visibility: mapped.visibility,
            team_id: null,
            filter: JSON.stringify(mapped.filter),
            updated_at: sql`now()`,
          })
          .where('project_id', '=', project.id)
          .where('id', '=', existing.id)
          .execute()
      } else if (options.apply) {
        const inserted = await trx
          .insertInto('saved_filter')
          .values({
            project_id: project.id,
            entity: mapped.entity,
            name,
            visibility: mapped.visibility,
            team_id: null,
            owner_id: mapped.ownerId,
            source_pipedrive_id: filter.id,
            filter: JSON.stringify(mapped.filter),
          })
          .returning('id')
          .executeTakeFirstOrThrow()
        crmId = inserted.id
      }
      result.push({
        ...base,
        status: existing
          ? options.apply
            ? 'updated'
            : 'would_update'
          : options.apply
            ? 'created'
            : 'would_create',
        crmId,
        ownerId: mapped.ownerId,
        visibility: mapped.visibility,
        problems: [],
      })
    }
    return result
  })

  const byReason: Partial<Record<SkipReason, number>> = {}
  for (const row of rows) {
    for (const reason of new Set(row.problems.map((p) => p.reason))) {
      byReason[reason] = (byReason[reason] ?? 0) + 1
    }
  }
  const skipped = rows.filter((r) => r.status === 'skipped').length
  return {
    format: 'alpi-crm/pipedrive-filters-import',
    version: 1,
    project: { id: project.id, code: project.code },
    apply: options.apply,
    exportedAt: source.exportedAt,
    selection: source.selection,
    selectedByType: source.selectedByType,
    considered: rows.length,
    transferred: rows.length - skipped,
    skipped,
    byReason,
    rows,
  }
}

/** Название фильтра CRM: из Pipedrive, обрезанное до предела; пустое — «Фільтр Pipedrive <id>». */
function filterName(filter: PdFilter): string {
  const name = filter.name.trim() || `Фільтр Pipedrive ${filter.id}`
  return name.length > SAVED_FILTER_NAME_MAX ? `${name.slice(0, SAVED_FILTER_NAME_MAX - 1)}…` : name
}
