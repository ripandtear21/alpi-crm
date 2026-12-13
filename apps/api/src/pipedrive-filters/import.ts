// Перенос фильтров Pipedrive в один проект CRM (тикет crm-filters/09): сопоставление каждого
// фильтра выгрузки (map.ts) и — с `apply` — запись в saved_filter с `source_pipedrive_id` одной
// транзакцией проекта (withProject: row-level security не пустит запись в другой проект). Каждый
// запрос к таблицам проекта ещё и сам ограничен `project_id`: под ролью, которая обходит RLS
// (владелец таблиц), перенос всё равно не прочтёт и не перепишет чужой проект.
// Повтор не создаёт дублей: перенесённый раньше фильтр (тот же проект, сущность и id Pipedrive)
// получает новые условия и название. Без `apply` — пробный прогон: тот же отчёт, без записи.
// Общий фильтр сделок с названием стартового фильтра проекта обновляет стартовый вместо дубля
// (тикет crm-filters/29, starter.ts).

import { type Database, withProject } from '@alpi/db'
import { SAVED_FILTER_NAME_MAX } from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { mapFilter, type Problem, type SkipReason } from './map.ts'
import type { PdFilter, PdSource } from './source.ts'
import { loadStarters, planStarters } from './starter.ts'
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
  /**
   * Условий, сопоставленных по ссылке синхронизации Pipedrive (тикет crm-pipedrive-sync/10); у
   * не перенесённого — 0.
   */
  linkedConditions: number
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
  /** Условий перенесённых фильтров, сопоставленных по ссылке синхронизации Pipedrive. */
  linkedConditions: number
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
    // Сначала сопоставление всех фильтров прогона: со стартовым совпадает фильтр с наименьшим id
    // среди всех фильтров с его названием (starter.ts), поэтому решение — до первой записи.
    const prepared = []
    for (const filter of filters) {
      const mapped = mapFilter(filter, source, target)
      const existing = mapped.ok
        ? await trx
            .selectFrom('saved_filter')
            .select(['id', 'owner_id', 'api_key_id', 'builtin_key'])
            .where('project_id', '=', project.id)
            .where('entity', '=', mapped.entity)
            .where('source_pipedrive_id', '=', filter.id)
            // Строка блокируется до конца переноса: смена видимости через API (она даёт
            // стартовому автора) ждёт его, а не меняет строку между проверкой и записью.
            .forUpdate()
            .executeTakeFirst()
        : undefined
      prepared.push({ filter, mapped, existing })
    }
    const plan = planStarters(
      prepared.flatMap(({ filter, mapped, existing }) =>
        mapped.ok
          ? [
              {
                pipedriveId: filter.id,
                name: filter.name,
                entity: mapped.entity,
                visibility: mapped.visibility,
                existingId: existing?.id ?? null,
              },
            ]
          : [],
      ),
      await loadStarters(trx, project.id),
    )

    const result: ReportRow[] = []
    for (const { filter, mapped, existing } of prepared) {
      const base = { pipedriveId: filter.id, name: filter.name, type: filter.type }
      if (!mapped.ok) {
        result.push({
          ...base,
          status: 'skipped',
          crmId: null,
          ownerId: mapped.ownerId,
          visibility: null,
          starter: null,
          linkedConditions: 0,
          problems: mapped.problems,
        })
        continue
      }
      const done = (
        status: 'created' | 'updated',
        crmId: string | null,
        starter: StarterNote | null,
      ) =>
        result.push({
          ...base,
          status: options.apply ? status : status === 'created' ? 'would_create' : 'would_update',
          crmId,
          ownerId: mapped.ownerId,
          visibility: mapped.visibility,
          starter,
          linkedConditions: mapped.linkedConditions,
          problems: [],
        })

      const starter = plan.matched.get(filter.id)
      if (starter) {
        // Совпал со стартовым (тикет 29): условия и id Pipedrive — из выгрузки; название,
        // видимость и автор стартового остаются.
        if (options.apply) {
          await trx
            .updateTable('saved_filter')
            .set({
              source_pipedrive_id: filter.id,
              filter: JSON.stringify(mapped.filter),
              updated_at: sql`now()`,
            })
            .where('project_id', '=', project.id)
            .where('id', '=', starter.id)
            .execute()
        }
        done('updated', starter.id, 'matched')
        continue
      }

      // Стартовый, уже связанный с этим фильтром (повторный --apply). Обновляется, только пока
      // он общий фильтр проекта без автора и в Pipedrive тоже общий: владельца у него нет,
      // проверка владельца не нужна. Стартовый, которому в CRM дали автора (сделали личным или
      // командным, service.ts), — уже чужой фильтр: перенос его не трогает, иначе вернул бы
      // видимость «проект» личному фильтру.
      const linkedStarter = existing !== undefined && existing.builtin_key !== null
      if (linkedStarter && existing) {
        const authored = existing.owner_id !== null || existing.api_key_id !== null
        if (authored || mapped.visibility !== 'project') {
          result.push({
            ...base,
            status: 'skipped',
            crmId: existing.id,
            ownerId: mapped.ownerId,
            visibility: null,
            starter: 'matched',
            linkedConditions: 0,
            problems: [
              {
                reason: 'unknown_visibility',
                detail: authored
                  ? 'стартовый фильтр в CRM стал личным или командным: не обновлён'
                  : 'стартовый фильтр проекта стал личным в Pipedrive: не обновлён',
              },
            ],
          })
          continue
        }
      } else if (existing && existing.owner_id !== mapped.ownerId) {
        // Владельца сохранённого фильтра не меняют; личный фильтр не должен остаться у прежнего.
        result.push({
          ...base,
          status: 'skipped',
          crmId: existing.id,
          ownerId: mapped.ownerId,
          visibility: null,
          starter: null,
          linkedConditions: 0,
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
      if (existing) {
        if (options.apply) {
          // Повтор: условия, название и видимость — из выгрузки (общий мог стать личным). Команда
          // сбрасывается: в CRM фильтр могли сделать командным, а у личного и общего её нет
          // (ограничение saved_filter_team). У стартового название остаётся своё (тикет 29).
          await trx
            .updateTable('saved_filter')
            .set({
              ...(linkedStarter ? {} : { name }),
              visibility: mapped.visibility,
              team_id: null,
              filter: JSON.stringify(mapped.filter),
              updated_at: sql`now()`,
            })
            .where('project_id', '=', project.id)
            .where('id', '=', existing.id)
            .execute()
        }
        done('updated', existing.id, linkedStarter ? 'matched' : null)
        continue
      }
      let crmId: string | null = null
      if (options.apply) {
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
      done('created', crmId, plan.sameName.has(filter.id) ? 'same_name' : null)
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
    linkedConditions: rows.reduce((sum, r) => sum + r.linkedConditions, 0),
    byReason,
    rows,
  }
}

/** Название фильтра CRM: из Pipedrive, обрезанное до предела; пустое — «Фільтр Pipedrive <id>». */
function filterName(filter: PdFilter): string {
  const name = filter.name.trim() || `Фільтр Pipedrive ${filter.id}`
  return name.length > SAVED_FILTER_NAME_MAX ? `${name.slice(0, SAVED_FILTER_NAME_MAX - 1)}…` : name
}
