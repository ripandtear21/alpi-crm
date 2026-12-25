import { type CurrencyRateState, isCurrencyCode, type ProjectCurrency } from '@alpi/shared'
import { type CurrenciesApi, CurrenciesApiError } from './currencies-api.tsx'

// Подставной клиент валют для тестов (тикет crm-build/38): список в памяти, отказы — как у сервера в
// общих чертах. `failNext` — отказ на следующее изменение.

/** Валюта проекта; по умолчанию — действующая и ни разу не использованная. */
export function projectCurrency(
  overrides: Partial<ProjectCurrency> & Pick<ProjectCurrency, 'code'>,
): ProjectCurrency {
  return { position: 1, isDefault: false, archivedAt: null, used: false, ...overrides }
}

export interface FakeCurrenciesApi extends CurrenciesApi {
  currencies: ProjectCurrency[]
  /** Изменения, которые ушли, по порядку. */
  calls: unknown[][]
  failNext: CurrenciesApiError | null
  /** Что НБУ «ответит» о курсе добавленной валюты. */
  rate: CurrencyRateState
}

export function fakeCurrenciesApi(currencies: ProjectCurrency[]): FakeCurrenciesApi {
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
    rate: 'published',
    list: async () => sorted(),
    add: (_projectId, code) =>
      change(['add', code], () => {
        if (!isCurrencyCode(code)) throw new CurrenciesApiError(400, 'INVALID_INPUT')
        const known = api.currencies.find((currency) => currency.code === code)
        if (!known) {
          const currency = projectCurrency({ code, position: api.currencies.length + 1 })
          api.currencies.push(currency)
          return { currency, outcome: 'added' as const, rate: api.rate }
        }
        const outcome = known.archivedAt === null ? ('exists' as const) : ('restored' as const)
        known.archivedAt = null
        return { currency: known, outcome, rate: api.rate }
      }),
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
