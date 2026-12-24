import { type CreateAttempt, useCreateAttempt } from '../../create-attempt.ts'
import type { DealWarnings } from '../../routes/deals/owner-warning.ts'
import type { CustomValues } from './custom-fields-api.tsx'
import type { DealFill } from './system-fields-form.tsx'

// Форма обязательных полей без второй записи (тикет crm-fields/11): смена этапа, выигрыш и перенос
// из неё уходят с `Idempotency-Key`, правила — в ../../create-attempt.ts. Ответ потерялся, нажали
// «Зберегти» ещё раз — сервер вернёт прежний ответ, и строки товаров не задвоятся.

/** Значения формы, как они уходят в запросе. */
export interface FilledValues {
  custom: CustomValues
  fill?: DealFill | undefined
}

/**
 * Действие выполнила прошлая попытка, ответ на которую не дошёл; изменённые после неё значения не
 * записаны. Форму экран закрывает: ещё одно «Зберегти» добавило бы товары второй раз.
 */
export class AlreadyFilledError extends Error {
  constructor() {
    super('Действие выполнила прошлая попытка')
    this.name = 'AlreadyFilledError'
  }
}

/** Ответ действия: ответственный из `fill` может не видеть сделки (тикет crm-build/33). */
export type FillAttempt = CreateAttempt<FilledValues, DealWarnings>

/** Попытка формы: живёт, пока форма открыта. */
export const useFillAttempt = (): FillAttempt =>
  useCreateAttempt<FilledValues, DealWarnings>(() => new AlreadyFilledError())
