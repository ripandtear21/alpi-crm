import { type ProjectCurrency, STARTER_CURRENCIES } from '@alpi/shared'
import { type CurrenciesApi, CurrenciesApiError } from './currencies-api.tsx'

// Подставной клиент валют для тестов (тикет crm-build/38): список в памяти, отказы — как у сервера в
// общих чертах. `failNext` — отказ на следующее изменение.

/** Валюта проекта; по умолчанию — действующая и ни разу не использованная. */
export function projectCurrency(
  overrides: Partial<ProjectCurrency> & Pick<ProjectCurrency, 'code'>,
): ProjectCurrency {
  return { position: 1, isDefault: false, archivedAt: null, used: false, ...overrides }
}

/** Начальный список проекта: по умолчанию EUR. */
export const starterCurrencies = (): ProjectCurrency[] =>
  STARTER_CURRENCIES.map((code, index) =>
    projectCurrency({ code, position: index + 1, isDefault: code === 'EUR' }),
  )

export interface FakeCurrenciesApi extends CurrenciesApi {
  currencies: ProjectCurrency[]
  /** Изменения, которые ушли, по порядку. */
  calls: unknown[][]
  failNext: CurrenciesApiError | null
}

export function fakeCurrenciesApi(currencies = starterCurrencies()): FakeCurrenciesApi {
  const sorted = () => structuredClone([...api.currencies].sort((a, b) => a.position - b.position))
  const find = (code: string) => {
    const found = api.currencies.find((currency) => currency.code === code)
    if (!found) throw new CurrenciesApiError(404, 'NOT_FOUND')
    return found
  }
  const change = async <T>(call: unknown[], run: () => T): Promise<T> => {
    api.calls.push(call)
    const failure = api.failNext
    api.failNext = null
    if (failure) throw failure
    return structuredClone(run())
  }
  const api: FakeCurrenciesApi = {
    currencies,
    calls: [],
    failNext: null,
    list: async () => sorted(),
    update: (_projectId, code, next) =>
      change(['update', code, next], () => {
        const found = find(code)
        if ('archived' in next) found.archivedAt = next.archived ? '2026-12-01T10:00:00.000Z' : null
        else for (const currency of api.currencies) currency.isDefault = currency === found
        return found
      }),
    reorder: (_projectId, codes) =>
      change(['reorder', codes], () => {
        for (const [index, code] of codes.entries()) find(code).position = index + 1
        return sorted()
      }),
    remove: (_projectId, code) =>
      change(['remove', code], () => {
        if (find(code).used) throw new CurrenciesApiError(409, 'CURRENCY_IN_USE')
        api.currencies = api.currencies.filter((currency) => currency.code !== code)
      }),
  }
  return api
}
