import type { DealLabelColor } from '@alpi/shared'
import type { ProjectPlan } from './plan.ts'
import type { Random } from './random.ts'

// Метки сделок для pnpm seed (тикет crm-pipedrive-look/43; .scratch/crm-pipedrive-look/spec.md,
// «Модель данных» — метки) — чистая функция от плана проекта и генератора с зерном: при том же
// зерне — те же метки на тех же сделках. Пишет labels-store.ts прямой вставкой служебной ролью,
// как сделки (store.ts), в таблицы тикета 41 (deal_label, deal_label_link).
//
// - В проекте 4–5 выдуманных меток своих цветов (справочник проекта, порядок — как в списке).
// - Метки стоят у части сделок плана (около трети), у сделки — одна или две; каждая метка
//   проекта стоит хотя бы на одной сделке: экран меток, канбан и фильтр «Мітки» есть на чём
//   проверить.
// - Ключи меток (`label-…`) стабильны: по ним повторный запуск находит созданное (external_link,
//   как у сделок).

export interface PlannedLabel {
  key: string
  name: string
  color: DealLabelColor
}

/** Метки сделки плана: ключ сделки и ключи меток в порядке справочника. */
export interface PlannedDealLabels {
  dealKey: string
  labelKeys: string[]
}

export interface LabelsPlan {
  labels: PlannedLabel[]
  deals: PlannedDealLabels[]
}

export function emptyLabels(): LabelsPlan {
  return { labels: [], deals: [] }
}

/** Справочник меток проекта: названия и цвета. */
export type LabelsProfile = readonly Omit<PlannedLabel, 'key'>[]

/** Метки проекта ALPI: пять. */
export const ALPI_LABELS: LabelsProfile = []

/** Метки проекта «Франч»: четыре. */
export const FRANCH_LABELS: LabelsProfile = []

/** Заполняет `project.labels`: справочник `profile` и метки у части сделок плана. */
export function addLabels(_project: ProjectPlan, _random: Random, _profile: LabelsProfile): void {
  // Интерфейс для ранней проверки тестов: реализация — следующим коммитом.
}
