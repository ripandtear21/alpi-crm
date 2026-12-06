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
export const ALPI_LABELS: LabelsProfile = [
  { name: 'Призначена зустріч', color: 'blue' },
  { name: 'VIP', color: 'purple' },
  { name: 'Повторний клієнт', color: 'green' },
  { name: 'Гарячий лід', color: 'red' },
  { name: 'Чекає на оплату', color: 'yellow' },
]

/** Метки проекта «Франч»: четыре. */
export const FRANCH_LABELS: LabelsProfile = [
  { name: 'Призначена зустріч', color: 'blue' },
  { name: 'VIP', color: 'purple' },
  { name: 'Новий партнер', color: 'green' },
  { name: 'Потребує дзвінка', color: 'orange' },
]

/** Доля сделок плана с метками. */
const WITH_LABELS = 0.3
/** Сколько меток у сделки с метками: одна или две — веса. */
const COUNT_WEIGHTS = [70, 30] as const

/** Заполняет `project.labels`: справочник `profile` и метки у части сделок плана. */
export function addLabels(project: ProjectPlan, random: Random, profile: LabelsProfile): void {
  const labels = profile.map((label, n) => ({
    key: `label-${String(n + 1).padStart(2, '0')}`,
    ...label,
  }))
  const order = new Map(labels.map((label, n) => [label.key, n]))
  const byPosition = (keys: Iterable<string>) =>
    [...keys].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0))
  const deals: PlannedDealLabels[] = []
  for (const deal of project.deals) {
    if (!random.chance(WITH_LABELS)) continue
    const count = random.weighted(COUNT_WEIGHTS) + 1
    const keys = new Set<string>()
    while (keys.size < Math.min(count, labels.length)) keys.add(random.pick(labels).key)
    deals.push({ dealKey: deal.key, labelKeys: byPosition(keys) })
  }
  // Метка, которая случайно не попала ни на одну сделку, — сделкам плана без меток по порядку:
  // каждую метку справочника видно на канбане и в фильтре.
  const used = new Set(deals.flatMap((d) => d.labelKeys))
  const labelled = new Set(deals.map((d) => d.dealKey))
  const free = project.deals.filter((deal) => !labelled.has(deal.key))
  for (const label of labels) {
    if (used.has(label.key)) continue
    const deal = free.shift()
    if (!deal) break
    deals.push({ dealKey: deal.key, labelKeys: [label.key] })
  }
  project.labels = { labels, deals }
}
