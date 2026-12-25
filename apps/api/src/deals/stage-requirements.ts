import { type MissingFields, missingRequired, NOTHING_MISSING } from '../fields/requirements.ts'
import type { CustomValues } from '../fields/values.ts'
import type { DealContext } from './store.ts'
import { missingSystemFields, type PlacedDeal } from './system-requirements.ts'

// Требования этапа (тикет crm-deals/11; наполнили тикеты crm-fields/04 и 11): какие поля сделки должны
// быть заполнены, чтобы поставить её на этап или выиграть. Спрашивают создание сделки, смена
// этапа, выигрыш и перенос в другую воронку (deals.ts) и массовая смена этапа (bulk.ts); непустой
// ответ — 422 STAGE_REQUIREMENTS_MISSING (details — RequiredFieldsMissing из packages/shared), сделка
// остаётся на месте. Правило одно для экрана и API (ADR 0003): экран показывает тот же список
// из ответа и открывает форму заполнения.

/** Куда ставится сделка: этап воронки или выигрыш (этап не меняется). */
export type StageTarget =
  | { pipelineId: string; stageId: string }
  | { pipelineId: string; won: true }

export interface StageRequirements {
  /**
   * Незаполненные поля, без которых сделка `deal` со значениями `custom` (обе — после изменения) не
   * встанет в `target`. `viewer` — транзакция проекта и права того, кто действует: поля скрытых
   * от него групп — только числом, у системных — может ли он заполнить их сам.
   */
  missingFields(
    viewer: DealContext,
    target: StageTarget,
    custom: CustomValues,
    deal: PlacedDeal,
  ): Promise<MissingFields>
}

/** Свои поля сделки (fields/requirements.ts) и остальные (system-requirements.ts) — по умолчанию в API. */
export const STAGE_FIELD_REQUIREMENTS: StageRequirements = {
  async missingFields(viewer, target, custom, deal) {
    const missing = await missingRequired(viewer, { entity: 'deal', ...target }, custom)
    const { hiddenCount, ...other } = await missingSystemFields(viewer, target, deal)
    return { ...missing, ...other, hiddenCount: missing.hiddenCount + hiddenCount }
  },
}

/**
 * Требований нет: копия сделки (тикет crm-deals/32) — незаполненное её не останавливает, карточка
 * показывает его, как у других сделок, — и тесты, которым обязательность не нужна.
 */
export const NO_STAGE_REQUIREMENTS: StageRequirements = {
  async missingFields() {
    return NOTHING_MISSING
  },
}
