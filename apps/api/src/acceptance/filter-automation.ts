import type { KeyAnswer } from './history-automation.ts'

// Только для тестов: внешняя автоматизация приёмки эпика crm-filters (тикет crm-filters/11;
// .scratch/crm-filters/spec.md, «Приёмка владельцем», шаг 11), как её делает владелец в n8n или
// `curl`: настоящий HTTP-запрос (`fetch`) к `/v1/filters` и к спискам с `filter_id`. Заголовки —
// только `Authorization: Bearer <секрет ключа>` и у запросов с телом `Content-Type:
// application/json`; без cookie, Origin и X-Project-Id: проект ключа API знает сам.
//
// Им пользуется сценарий apps/api/src/acceptance/crm-filters.acceptance.test.ts (API на своём
// порту). `base` — любой адрес, под которым API отвечает на `/v1/…`, в том числе стенд e2e за
// прокси (`<адрес>/api`). Все данные — выдуманные.

/** Сущность сохранённого фильтра и списка `/v1/<сущность>`. */
export type FilterEntity = 'deals' | 'contacts' | 'organizations' | 'tasks'

/** Видимость сохранённого фильтра. */
export type FilterVisibility = 'personal' | 'team' | 'project'

/** Сохранённый фильтр в ответе API (saved-filters/openapi.ts, SavedFilter) — поля автоматизации. */
export interface KeyFilter {
  id: string
  type: FilterEntity
  name: string
  visibility: FilterVisibility
  teamId: string | null
  ownerId: string | null
  apiKeyId: string | null
  conditions: Record<string, unknown>
  columns: string[] | null
  canEdit: boolean
  [field: string]: unknown
}

/** Новый фильтр ключом: у ключа нет команды, поэтому видимость — `personal` или `project`. */
export interface KeyFilterInput {
  type: FilterEntity
  name: string
  visibility: FilterVisibility
  conditions: Record<string, unknown>
  columns?: string[]
}

/** Изменение фильтра: только переданные поля; `columns: null` — снять столбцы. */
export interface KeyFilterChange {
  name?: string
  visibility?: FilterVisibility
  conditions?: Record<string, unknown>
  columns?: string[] | null
}

/** Страница списка `/v1/<сущность>`: записи и курсор следующей страницы. */
export interface KeyPage<T> {
  data: T[]
  next_cursor: string | null
  [field: string]: unknown
}

/** Запись списка — у всех сущностей есть id. */
export interface KeyRecord {
  id: string
  [field: string]: unknown
}

export interface FilterAutomation {
  /** `GET <base>/v1/filters?type=<сущность>` — фильтры, которые видит ключ. */
  listFilters(type: FilterEntity): Promise<KeyAnswer<KeyFilter[]>>
  /** `GET <base>/v1/filters/:id`. */
  getFilter(id: string): Promise<KeyAnswer<KeyFilter>>
  /** `POST <base>/v1/filters`; ответ 201. */
  createFilter(input: KeyFilterInput): Promise<KeyAnswer<KeyFilter>>
  /** `PATCH <base>/v1/filters/:id`. */
  updateFilter(id: string, change: KeyFilterChange): Promise<KeyAnswer<KeyFilter>>
  /** `DELETE <base>/v1/filters/:id`; ответ 204 без тела. */
  deleteFilter(id: string): Promise<KeyAnswer<null>>
  /** Одна страница `GET <base>/v1/<сущность>?<query>` (например `filter_id`, `limit`, `cursor`). */
  page(entity: FilterEntity, query: Record<string, string>): Promise<KeyAnswer<KeyPage<KeyRecord>>>
  /**
   * Все записи `GET <base>/v1/<сущность>?<query>` по курсору, как цикл «Loop Over Items» n8n;
   * ответ не 200 — ошибка теста с телом ответа.
   */
  all(entity: FilterEntity, query: Record<string, string>): Promise<KeyRecord[]>
}

/**
 * Автоматизация с секретом ключа `secret`, шлёт на `base` — адрес, под которым API отвечает на
 * `/v1/…`: сам API (`http://127.0.0.1:<порт>`) или стенд за прокси (`http://127.0.0.1:<порт>/api`).
 */
export function filterAutomation(base: string, secret: string): FilterAutomation {
  /** Запрос `method` с телом JSON (`undefined` — без тела); ответ без тела (204) — `null`. */
  async function send<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<KeyAnswer<T>> {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${secret}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    return { status: res.status, body: (text === '' ? null : JSON.parse(text)) as T }
  }
  const page = (entity: FilterEntity, query: Record<string, string>) =>
    send<KeyPage<KeyRecord>>('GET', `/v1/${entity}?${new URLSearchParams(query)}`)
  return {
    listFilters: (type) => send('GET', `/v1/filters?type=${type}`),
    getFilter: (id) => send('GET', `/v1/filters/${id}`),
    createFilter: (input) => send('POST', '/v1/filters', input),
    updateFilter: (id, change) => send('PATCH', `/v1/filters/${id}`, change),
    deleteFilter: (id) => send('DELETE', `/v1/filters/${id}`),
    page,
    async all(entity, query) {
      const items: KeyRecord[] = []
      let cursor: string | null = null
      do {
        const answer = await page(entity, {
          limit: '200',
          ...query,
          ...(cursor === null ? {} : { cursor }),
        })
        if (answer.status !== 200) {
          throw new Error(`GET /v1/${entity}: ${answer.status} ${JSON.stringify(answer.body)}`)
        }
        const body = answer.body as KeyPage<KeyRecord>
        items.push(...body.data)
        cursor = body.next_cursor
      } while (cursor !== null)
      return items
    },
  }
}
