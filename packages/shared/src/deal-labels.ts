// Метки сделок (тикет crm-pipedrive-look/41; .scratch/crm-pipedrive-look/spec.md, «Модель
// данных» — метки; GLOSSARY.md — «Метка сделки»). Справочник проекта `/api/v1/deal-labels`:
// читают сессией и ключом API, ведут с правом «воронки»; ключ — создаёт и правит (тикет
// crm-integrations-api/31). Удаление настоящее, не в архив: метка снимается со всех сделок, и ключу
// оно закрыто.

/**
 * Восемь цветов метки — ключи, а не коды цвета: отображение ключа в токены дизайн-системы
 * (светлая и тёмная темы) — на клиенте (тикет 01). Тот же список держит проверка базы
 * `deal_label_color_values` (migrations/0050_deal_labels.ts); новый цвет — новой миграцией.
 */
export const DEAL_LABEL_COLORS = [
  'green',
  'blue',
  'red',
  'yellow',
  'orange',
  'purple',
  'pink',
  'gray',
] as const

export type DealLabelColor = (typeof DEAL_LABEL_COLORS)[number]

/** Наибольшая длина названия метки (не пустое, без пробелов по краям). */
export const MAX_DEAL_LABEL_NAME_LENGTH = 50

/**
 * Не больше стольких меток в проекте: следующая — `422 LABEL_LIMIT_REACHED` (решение владельца
 * 2026-12-24, тикет crm-fields/10; было 100).
 */
export const MAX_DEAL_LABELS_PER_PROJECT = 1000

/**
 * Не больше стольких меток у сделки, как в Pipedrive: следующая — `422 DEAL_LABEL_LIMIT_REACHED`
 * (решение владельца 2026-12-24, тикет crm-fields/10; было 20). Предел один для API, экрана,
 * слияния сделок и загрузки из Pipedrive.
 */
export const MAX_LABELS_PER_DEAL = 100

/** Метка сделки в ответах API. */
export interface DealLabelSummary {
  id: string
  /** Уникально в проекте без учёта регистра. */
  name: string
  color: DealLabelColor
  /** Порядок в справочнике: 1, 2, 3… */
  position: number
}

/** Ответ `DELETE /v1/deal-labels/:id`: со скольких сделок метка снята. */
export interface DealLabelDeleteResult {
  dealCount: number
}

/** Коды отказов справочника меток. */
export type DealLabelsErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_ORDER'
  | 'LABEL_NOT_FOUND'
  | 'LABEL_NAME_TAKEN'
  | 'LABEL_LIMIT_REACHED'

/** Ключ цвета из DEAL_LABEL_COLORS; другое значение — null. */
export function dealLabelColor(value: unknown): DealLabelColor | null {
  return DEAL_LABEL_COLORS.find((color) => color === value) ?? null
}
