/** Пределы фильтра: защита базы от огромных запросов. */
export const FILTER_LIMITS = {
  /** Глубина вложенности групп (корень — 1). */
  depth: 3,
  /** Условий во всём дереве. */
  conditions: 50,
  /** Значений в списке in / not_in. */
  listValues: 200,
  /** Длина текстового значения. */
  text: 200,
  /** Наибольшее число (сумма сделки — numeric(14, 2)). */
  number: 999_999_999_999,
} as const

/** Ошибка «в списке условия больше значений, чем listValues»: предел — и числом, для экрана. */
export const LIST_TOO_LONG = {
  message: `в списке больше ${FILTER_LIMITS.listValues} значений`,
  listLimit: FILTER_LIMITS.listValues,
} as const
