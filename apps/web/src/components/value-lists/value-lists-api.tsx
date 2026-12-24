import {
  type FieldNames,
  fieldName,
  type ListValue,
  STARTER_VALUES,
  VALUE_LIST_PATHS,
  type ValueListKey,
} from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { type ComponentProps, createContext, type ReactNode, use, useId, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../../ui/button.tsx'
import { Select } from '../../ui/field.tsx'
import { useFieldLocale } from '../custom-fields/field-editor.tsx'
import { projectQueryKey } from '../project-switcher/current-project.tsx'
import { projectHeaders } from '../project-switcher/projects-api.ts'

// Клиент справочников проекта «код — название» (тикет crm-tasks/19): результаты задач и языки
// контакта, apps/api/src/value-lists. Записи хранят код; название для экрана — из справочника, и у
// архивного значения. Клиент берётся из контекста (как deal-labels-api.tsx): тесты подставляют фейк
// (fake-value-lists-api.ts), остальным на чтение отвечает сеть тестов (test/setup.ts).

/** Отказ API: код ответа и код ошибки тела ('' — тела нет или кода нет). */
export class ValueListsApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string) {
    super(`Справочники: API ответил ${status}${code ? ` ${code}` : ''}`)
    this.name = 'ValueListsApiError'
    this.status = status
    this.code = code
  }
}

export interface ListValueChange {
  nameUk?: string
  nameRu?: string | null
  archived?: boolean
}

export interface ValueListsApi {
  /** Все значения проекта по порядку, вместе с архивными. */
  list(projectId: string, list: ValueListKey): Promise<ListValue[]>
  create(projectId: string, list: ValueListKey, name: string): Promise<ListValue>
  update(
    projectId: string,
    list: ValueListKey,
    id: string,
    change: ListValueChange,
  ): Promise<ListValue>
  /** Новый порядок всех значений (с архивными). */
  reorder(projectId: string, list: ValueListKey, ids: string[]): Promise<ListValue[]>
  /** Удаляет значение, которое ни разу не использовали. */
  remove(projectId: string, list: ValueListKey, id: string): Promise<void>
}

export function createValueListsApi(
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): ValueListsApi {
  async function send(
    projectId: string,
    list: ValueListKey,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response> {
    const headers = projectHeaders(projectId)
    if (body !== undefined) headers.set('content-type', 'application/json')
    const res = await fetchImpl(`/api/v1/${VALUE_LIST_PATHS[list]}${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (res.ok) return res
    const payload = (await res.json().catch(() => null)) as { code?: unknown } | null
    throw new ValueListsApiError(res.status, typeof payload?.code === 'string' ? payload.code : '')
  }
  const json = async <T,>(sent: Promise<Response>) => (await (await sent).json()) as T

  return {
    list: (projectId, list) => json(send(projectId, list, 'GET', '?archived=true')),
    create: (projectId, list, nameUk) => json(send(projectId, list, 'POST', '', { nameUk })),
    update: (projectId, list, id, change) =>
      json(send(projectId, list, 'PUT', `/${encodeURIComponent(id)}`, change)),
    reorder: (projectId, list, ids) => json(send(projectId, list, 'PUT', '/order', { ids })),
    remove: async (projectId, list, id) => {
      await send(projectId, list, 'DELETE', `/${encodeURIComponent(id)}`)
    },
  }
}

const ValueListsApiContext = createContext<ValueListsApi>(createValueListsApi())

export function ValueListsApiProvider({
  api,
  children,
}: {
  api: ValueListsApi
  children: ReactNode
}) {
  return <ValueListsApiContext value={api}>{children}</ValueListsApiContext>
}

export function useValueListsApi(): ValueListsApi {
  return use(ValueListsApiContext)
}

/** Ключ кэша справочника: правки в настройках сбрасывают его. */
export const valueListQueryKey = (projectId: string, list: ValueListKey) =>
  projectQueryKey(projectId, 'value-list', list)

/** Справочник читают карточки, списки и ленты: без этого каждый экран перезапрашивал бы его. */
const STALE_MS = 5 * 60_000

export function useValueListQuery(projectId: string, list: ValueListKey) {
  const api = useValueListsApi()
  return useQuery({
    queryKey: valueListQueryKey(projectId, list),
    queryFn: () => api.list(projectId, list),
    staleTime: STALE_MS,
  })
}

interface Option {
  value: string
  label: string
}

export interface ValueListView {
  /** Название по коду, и у архивного значения; кода нет в справочнике — сам код. */
  name(code: string): string
  /** Что предложить в записи: действующие значения и её нынешнее `current`, даже архивное. */
  options(current: string | null): Option[]
  /** Все значения, вместе с архивными: отборы. */
  all: Option[]
}

/**
 * Значения справочника проекта на языке интерфейса. Пока справочник не пришёл (или закрыт), названия —
 * начальные, а выбрать можно только то, что уже стоит у записи: о загрузке и отказе говорит
 * ValueListSelect.
 */
export function useValueList(projectId: string, list: ValueListKey): ValueListView {
  const locale = useFieldLocale()
  const { data } = useValueListQuery(projectId, list)
  const option = (value: FieldNames & { code: string }): Option => ({
    value: value.code,
    label: fieldName(value, locale),
  })
  const all = (data ?? STARTER_VALUES[list]).map(option)
  const name = (code: string) => all.find(({ value }) => value === code)?.label ?? code
  return {
    name,
    options(current) {
      const offered = (data ?? [])
        .filter((value) => value.archivedAt === null || value.code === current)
        .map(option)
      return current === null || offered.some(({ value }) => value === current)
        ? offered
        : [...offered, { value: current, label: name(current) }]
    },
    all,
  }
}

/**
 * Выбор значения для записи, где сейчас стоит `current`. Пока справочника нет, под полем сказано,
 * что он загружается или не загрузился, с повтором: иначе короткий список приняли бы за полный.
 */
export function ValueListSelect({
  projectId,
  list,
  current,
  emptyLabel,
  ...props
}: {
  projectId: string
  list: ValueListKey
  current: string | null
  /** Пункт «не выбрано». */
  emptyLabel: string
} & Omit<ComponentProps<typeof Select>, 'children' | 'ref' | 'aria-describedby'>) {
  const { t } = useTranslation()
  const noteId = useId()
  const select = useRef<HTMLSelectElement>(null)
  const { data, isError, refetch } = useValueListQuery(projectId, list)
  const { options } = useValueList(projectId, list)
  const loaded = data !== undefined
  return (
    <>
      <Select ref={select} aria-describedby={loaded ? undefined : noteId} {...props}>
        <option value="">{emptyLabel}</option>
        {options(current).map(({ value, label }) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </Select>
      {!loaded && !isError && (
        <span id={noteId} className="ui-field__hint" role="status">
          {t('ui.loading')}
        </span>
      )}
      {!loaded && isError && (
        <span>
          <span id={noteId} className="ui-field__error" role="alert">
            {t('valueList.loadFailed')}
          </span>{' '}
          <Button
            variant="quiet"
            size="sm"
            // Кнопка исчезает после нажатия. Фокус остаётся у поля: уйди он из ячейки списка, она
            // сохранилась бы и закрылась (inline-cell.tsx).
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              select.current?.focus()
              void refetch()
            }}
          >
            {t('valueList.retry')}
          </Button>
        </span>
      )}
    </>
  )
}

/** Название значения по коду: строки ленты и истории. */
export function ValueName({
  projectId,
  list,
  code,
}: {
  projectId: string
  list: ValueListKey
  code: string
}) {
  return useValueList(projectId, list).name(code)
}
