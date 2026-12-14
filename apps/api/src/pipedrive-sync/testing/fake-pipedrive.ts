import { DEAL_FIELDS, type FakeRequest, PERSON_FIELDS } from '../load-fake.ts'
import { pdTime } from '../pd-schema.ts'
import { fakeSyncPipedrive, type SyncFake } from '../sync-fake.ts'

// Только для тестов и локального стенда: поддельный Pipedrive всего пути синхронизации (тикет
// crm-pipedrive-sync/23). Построен поверх поддельного Pipedrive опроса (sync-fake.ts — изменяемое
// состояние сделок, персон, организаций, задач, заметок, лидов, товаров; `updated_since`,
// удаление — 404, объединение — `merged_to_id`) и добавляет то, чего там нет:
// - описания полей в состоянии (`/api/v2/dealFields` и др.) — метки, бронь и пакеты, свои поля;
// - `/v1/users/me` и `/v1/userSettings` (настройки вида, тикет 26);
// - `/v1/deals/:id/changelog` (история сделок, тикет 19);
// - `/v1/files`, `/v1/recents?items=file`, `/v1/files/:id`, `/v1/files/:id/download` (файлы,
//   тикет 20);
// - функции «изменить запись», «удалить», «объединить»;
// - журнал всех адресов запросов: запрос не к хосту API Pipedrive — ошибка сети и запись в
//   журнале (адреса картинок из заметок никто не должен запрашивать).
// Эпик запуска добавит сюда «прислать событие вебхука» (тикеты 18 и 22). Данные — выдуманные.

type Raw = Record<string, unknown>

/** Хост API Pipedrive (client.ts, PIPEDRIVE_ORIGIN). */
export const FAKE_API_HOST = 'api.pipedrive.com'

/** Записи, которые можно изменить, удалить или объединить. */
export type FakeKind = 'deals' | 'persons' | 'organizations' | 'activities' | 'notes'
/** Записи, которые Pipedrive объединяет. */
export type MergeKind = 'deals' | 'persons' | 'organizations'

export interface FakeExtraState {
  /** Описания полей (`/api/v2/*Fields`): по умолчанию — из load-fake.ts. */
  dealFields: Raw[]
  personFields: Raw[]
  organizationFields: Raw[]
  /** Владелец токена (`/v1/users/me`); null — 404. */
  me: Raw | null
  /** Личные настройки владельца токена (`/v1/userSettings`). */
  userSettings: Raw
  /** Файлы `/v1/files` по id. */
  files: Map<number, Raw>
  /** Содержимое файлов по id (`/v1/files/:id/download`). */
  fileContents: Map<number, Uint8Array>
  /** Changelog сделки по id сделки Pipedrive (`/v1/deals/:id/changelog`). */
  changelogs: Map<number, Raw[]>
}

export interface FakePipedrive extends SyncFake {
  extra: FakeExtraState
  /** Все запрошенные адреса по порядку — и к API, и мимо него. */
  urls: URL[]
  /** Изменить запись: новые значения поверх прежних; время версии обязательно. */
  change(kind: FakeKind, id: number, patch: Raw & { update_time: string }): Raw
  /** Удалить запись: её нет ни в списках, ни по id (404). */
  remove(kind: FakeKind, id: number): void
  /**
   * Объединить `loserId` в `winnerId`, как Pipedrive: проигравшей нет в списках, по id она
   * отдаётся с `merged_to_id`; связанные записи переходят к победителю без смены их update_time.
   */
  merge(kind: MergeKind, loserId: number, winnerId: number): void
}

/** Поля связанных записей, которые ссылаются на объединяемую запись. */
const REFERENCES: Record<MergeKind, { key: string; in: FakeKind[] }> = {
  deals: { key: 'deal_id', in: ['activities', 'notes'] },
  persons: { key: 'person_id', in: ['deals', 'activities', 'notes'] },
  organizations: { key: 'org_id', in: ['deals', 'persons', 'activities', 'notes'] },
}

/** Время Pipedrive (v2 — RFC 3339, v1 — «ГГГГ-ММ-ДД ЧЧ:ММ:СС» UTC), мс; нет — NaN. */
const ms = (value: unknown) => pdTime(typeof value === 'string' ? value : null)?.getTime() ?? NaN

const json = (data: unknown, additional: unknown = null) =>
  new Response(JSON.stringify({ success: true, data, additional_data: additional }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
const notFound = () => new Response('{}', { status: 404 })

export function fakePipedrive(): FakePipedrive {
  const sync = fakeSyncPipedrive()
  const inner = sync.fetch
  const urls: URL[] = []
  const extra: FakeExtraState = {
    dealFields: DEAL_FIELDS.map((f) => ({ ...f })),
    personFields: PERSON_FIELDS.map((f) => ({ ...f })),
    organizationFields: [],
    me: null,
    userSettings: {},
    files: new Map(),
    fileContents: new Map(),
    changelogs: new Map(),
  }
  const maps = (): Record<FakeKind, Map<number, Raw>> => ({
    deals: sync.state.deals,
    persons: sync.state.persons,
    organizations: sync.state.organizations,
    activities: sync.state.activities,
    notes: sync.state.notes,
  })

  /** Файлы, как отдаёт Pipedrive: `sort=update_time DESC`, страницы `start`/`limit`. */
  function fileList(query: URLSearchParams): Response {
    const start = Number(query.get('start') ?? 0)
    const limit = Number(query.get('limit') ?? 100)
    const all = [...extra.files.values()]
      .filter((f) => f.active_flag !== false)
      .sort((a, b) => ms(b.update_time) - ms(a.update_time) || Number(b.id) - Number(a.id))
    const more = start + limit < all.length
    return json(all.slice(start, start + limit), {
      pagination: {
        start,
        limit,
        more_items_in_collection: more,
        ...(more ? { next_start: start + limit } : {}),
      },
    })
  }

  /** Ответ на путь, которого нет в sync-fake.ts; null — отвечает sync-fake.ts. */
  function answer(path: string, query: URLSearchParams): Response | null {
    const fields: Record<string, Raw[]> = {
      '/api/v2/dealFields': extra.dealFields,
      '/api/v2/personFields': extra.personFields,
      '/api/v2/organizationFields': extra.organizationFields,
    }
    const list = fields[path]
    if (list) return json(list, { next_cursor: null })
    if (path === '/v1/users/me') return extra.me ? json(extra.me) : notFound()
    if (path === '/v1/userSettings') return json(extra.userSettings)
    if (path === '/v1/files') return fileList(query)
    if (path === '/v1/recents') {
      const since = ms(query.get('since_timestamp'))
      const items = [...extra.files.values()]
        .filter((f) => ms(f.update_time) >= since)
        .map((f) => ({ item: 'file', id: f.id, data: f }))
      return json(items, { pagination: { more_items_in_collection: false } })
    }
    const download = /^\/v1\/files\/(\d+)\/download$/.exec(path)
    if (download) {
      const bytes = extra.fileContents.get(Number(download[1]))
      return bytes
        ? new Response(bytes, {
            status: 200,
            headers: { 'content-type': 'application/octet-stream' },
          })
        : notFound()
    }
    const file = /^\/v1\/files\/(\d+)$/.exec(path)
    if (file) {
      const found = extra.files.get(Number(file[1]))
      return found ? json(found) : notFound()
    }
    const changelog = /^\/v1\/deals\/(\d+)\/changelog$/.exec(path)
    if (changelog) {
      const items = extra.changelogs.get(Number(changelog[1])) ?? []
      const limit = Number(query.get('limit') ?? items.length)
      return json(items.slice(0, limit), { next_cursor: null })
    }
    return null
  }

  const fake = Object.assign(sync, {
    extra,
    urls,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      urls.push(url)
      if (url.hostname !== FAKE_API_HOST) {
        throw new TypeError(`поддельный Pipedrive: запрос не к API Pipedrive (${url.hostname})`)
      }
      const own = answer(url.pathname, url.searchParams)
      if (own === null) return inner(input, init)
      const request: FakeRequest = { path: url.pathname, query: url.searchParams }
      sync.requests.push(request)
      return own
    }) as typeof globalThis.fetch,
    change(kind: FakeKind, id: number, patch: Raw & { update_time: string }): Raw {
      const map = maps()[kind]
      const current = map.get(id)
      if (!current) throw new Error(`поддельный Pipedrive: нет записи ${kind}/${id}`)
      const next = { ...current, ...patch }
      map.set(id, next)
      return next
    },
    remove(kind: FakeKind, id: number): void {
      if (!maps()[kind].delete(id)) {
        throw new Error(`поддельный Pipedrive: нет записи ${kind}/${id}`)
      }
      sync.state.byId.delete(`${kind}/${id}`)
    },
    merge(kind: MergeKind, loserId: number, winnerId: number): void {
      const all = maps()
      const loser = all[kind].get(loserId)
      if (!loser || !all[kind].has(winnerId)) {
        throw new Error(`поддельный Pipedrive: нет записи ${kind}/${loserId} или ${winnerId}`)
      }
      all[kind].delete(loserId)
      sync.state.byId.set(`${kind}/${loserId}`, { ...loser, merged_to_id: winnerId })
      const { key, in: kinds } = REFERENCES[kind]
      for (const other of kinds) {
        for (const [id, record] of all[other]) {
          if (record[key] === loserId) all[other].set(id, { ...record, [key]: winnerId })
        }
      }
      if (kind === 'deals') {
        for (const [id, file] of extra.files) {
          if (file.deal_id === loserId) extra.files.set(id, { ...file, deal_id: winnerId })
        }
      }
    },
  })
  return fake
}
