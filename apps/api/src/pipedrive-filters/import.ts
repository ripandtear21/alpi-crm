// Перенос фильтров Pipedrive в один проект CRM (тикет crm-filters/09): сопоставление каждого
// фильтра выгрузки (map.ts) и — с `apply` — запись в saved_filter с `source_pipedrive_id` одной
// транзакцией проекта (withProject: row-level security не пустит запись в другой проект).
// Повтор не создаёт дублей: перенесённый раньше фильтр (тот же проект, сущность и id Pipedrive)
// получает новые условия и название. Без `apply` — пробный прогон: тот же отчёт, без записи.

import type { Database } from '@alpi/db'
import type { Kysely } from 'kysely'
import type { Problem, SkipReason } from './map.ts'
import type { PdSource } from './source.ts'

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
  problems: Problem[]
}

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
  _db: Kysely<Database>,
  _source: PdSource,
  _options: ImportOptions,
): Promise<ImportReport> {
  throw new Error('not implemented')
}
