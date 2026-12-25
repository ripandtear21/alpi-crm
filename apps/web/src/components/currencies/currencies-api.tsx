import {
  type AddedCurrency,
  type CurrencyCode,
  type ProjectCurrency,
  STARTER_CURRENCIES,
} from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { type ComponentProps, createContext, type ReactNode, use, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { type DirectoryOption, DirectorySelect } from '../directory-select/directory-select.tsx'
import { projectQueryKey } from '../project-switcher/current-project.tsx'
import { projectHeaders } from '../project-switcher/projects-api.ts'

// Клиент валют проекта (тикет crm-build/38; apps/api/src/currencies) и выбор валюты у суммы. Записи
// хранят код ISO 4217, и на экране валюта — этот код. Клиент берётся из контекста (как
// value-lists-api.tsx): тесты подставляют фейк (fake-currencies-api.ts), остальным на чтение отвечает
// сеть тестов (test/setup.ts).

/** Отказ API: код ответа и код ошибки тела ('' — тела нет или кода нет). */
export class CurrenciesApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string) {
    super(`Валюты: API ответил ${status}${code ? ` ${code}` : ''}`)
    this.name = 'CurrenciesApiError'
    this.status = status
    this.code = code
  }
}

export type CurrencyChange = { archived: boolean } | { isDefault: true }

export interface CurrenciesApi {
  /** Все валюты проекта по порядку, вместе с архивными. */
  list(projectId: string): Promise<ProjectCurrency[]>
  /** Добавляет валюту или возвращает её из архива; ответ говорит, есть ли у НБУ курс. */
  add(projectId: string, code: CurrencyCode): Promise<AddedCurrency>
  update(projectId: string, code: CurrencyCode, change: CurrencyChange): Promise<ProjectCurrency>
  /** Новый порядок всех валют (с архивными). */
  reorder(projectId: string, codes: CurrencyCode[]): Promise<ProjectCurrency[]>
  /** Удаляет валюту, которую ни разу не использовали. */
  remove(projectId: string, code: CurrencyCode): Promise<void>
}

export function createCurrenciesApi(
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): CurrenciesApi {
  async function send(
    projectId: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response> {
    const headers = projectHeaders(projectId)
    if (body !== undefined) headers.set('content-type', 'application/json')
    const res = await fetchImpl(`/api/v1/currencies${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (res.ok) return res
    const payload = (await res.json().catch(() => null)) as { code?: unknown } | null
    throw new CurrenciesApiError(res.status, typeof payload?.code === 'string' ? payload.code : '')
  }
  const json = async <T,>(sent: Promise<Response>) => (await (await sent).json()) as T

  return {
    list: (projectId) => json(send(projectId, 'GET', '?archived=true')),
    add: (projectId, code) => json(send(projectId, 'POST', '', { code })),
    update: (projectId, code, change) => json(send(projectId, 'PUT', `/${code}`, change)),
    reorder: (projectId, codes) => json(send(projectId, 'PUT', '/order', { codes })),
    remove: async (projectId, code) => {
      await send(projectId, 'DELETE', `/${code}`)
    },
  }
}

const CurrenciesApiContext = createContext<CurrenciesApi>(createCurrenciesApi())

export function CurrenciesApiProvider({
  api,
  children,
}: {
  api: CurrenciesApi
  children: ReactNode
}) {
  return <CurrenciesApiContext value={api}>{children}</CurrenciesApiContext>
}

export function useCurrenciesApi(): CurrenciesApi {
  return use(CurrenciesApiContext)
}

/** Ключ кэша валют проекта: правки в настройках сбрасывают его. */
export const currenciesQueryKey = (projectId: string) => projectQueryKey(projectId, 'currencies')

/** Валюты читают карточки и формы: без этого каждый экран перезапрашивал бы их. */
const STALE_MS = 5 * 60_000

export function useCurrenciesQuery(projectId: string) {
  const api = useCurrenciesApi()
  return useQuery({
    queryKey: currenciesQueryKey(projectId),
    queryFn: () => api.list(projectId),
    staleTime: STALE_MS,
  })
}

/** Все валюты проекта, вместе с архивными, — для отборов; пока список не пришёл — начальные. */
export function useCurrencyOptions(projectId: string): DirectoryOption[] {
  const { data } = useCurrenciesQuery(projectId)
  const codes = data?.map(({ code }) => code) ?? STARTER_CURRENCIES
  return codes.map((code) => ({ value: code, label: code }))
}

/**
 * Валюта проекта по умолчанию. Пока список не пришёл — '': угаданная валюта могла бы не совпасть с
 * валютой проекта.
 */
export function useDefaultCurrency(projectId: string): CurrencyCode {
  const { data } = useCurrenciesQuery(projectId)
  return data?.find(({ isDefault }) => isDefault)?.code ?? ''
}

/** Валюта новой суммы: выбранная, а до выбора — валюта проекта по умолчанию. */
export function useCurrencyChoice(projectId: string): [CurrencyCode, (code: string) => void] {
  const [picked, pick] = useState('')
  const byDefault = useDefaultCurrency(projectId)
  return [picked || byDefault, pick]
}

/**
 * Выбор валюты: действующие валюты проекта и та, что уже стоит у записи (`current`), даже архивная —
 * с пометкой. `emptyLabel` — пункт «не выбрана» там, где валюта необязательна.
 */
export function CurrencySelect({
  projectId,
  value,
  current,
  ...props
}: {
  projectId: string
  value: CurrencyCode
  current?: CurrencyCode | undefined
} & Omit<ComponentProps<typeof DirectorySelect>, 'options' | 'query' | 'value'>) {
  const { t } = useTranslation()
  const query = useCurrenciesQuery(projectId)
  const kept = [...new Set([current ?? '', value])].filter((code) => code !== '')
  const offered = (query.data ?? []).filter(
    ({ archivedAt, code }) => archivedAt === null || kept.includes(code),
  )
  const options = [
    ...offered.map(({ archivedAt, code }) => ({
      value: code,
      label: archivedAt === null ? code : t('currency.archived', { code }),
    })),
    ...kept
      .filter((code) => !offered.some((item) => item.code === code))
      .map((code) => ({ value: code, label: code })),
  ]
  return <DirectorySelect value={value} options={options} query={query} {...props} />
}
