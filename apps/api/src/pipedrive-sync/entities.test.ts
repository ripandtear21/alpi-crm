import type { Database } from '@alpi/db'
import type { Kysely } from 'kysely'
import { describe, expect, it } from 'vitest'
import { createPipedriveClient, PipedriveError } from '../pipedrive-filters/client.ts'
import {
  createLoadContext,
  ENTITIES,
  entityDef,
  guardRepeatedPages,
  LOAD_ENTITIES,
  maxUpdateTime,
} from './entities.ts'
import { recordErrorCode } from './issues.ts'

// Реестр сущностей первичной загрузки (тикет crm-pipedrive-sync/15): порядок зависимостей,
// защита от зацикливания курсора, разбор ошибок одной записи. Pipedrive — поддельный fetch.

const TOKEN = 'vygadanyi-entities-token-0123456789'

/** Клиент, у которого список `/api/v2/deals` отвечает страницами `pages` по курсорам c1, c2… */
function client(pages: unknown[][], requests: URL[] = []) {
  const fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input))
    requests.push(url)
    const cursor = url.searchParams.get('cursor')
    const index = cursor ? Number(cursor.slice(1)) : 0
    const next = index + 1 < pages.length ? `c${index + 1}` : null
    const body = { success: true, data: pages[index] ?? [], additional_data: { next_cursor: next } }
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
  }) as typeof globalThis.fetch
  let now = 0
  return createPipedriveClient({
    token: TOKEN,
    fetch,
    now: () => now,
    sleep: async (ms) => {
      now += ms
    },
  })
}

/** Проход начался в 09:00: со второго чтения — запас 5 минут на разницу часов. */
const STARTED = { startedAt: new Date('2026-12-14T09:00:00Z') }

async function readAll(c: ReturnType<typeof client>) {
  const items: unknown[] = []
  for await (const page of guardRepeatedPages(c).getAllCursor('/api/v2/deals')) items.push(...page)
  return items
}

describe('реестр сущностей', () => {
  it('порядок зависимостей: пользователи, справочники, поля, организации, контакты, сделки, лиды, товары и участники сделок, задачи, заметки', () => {
    expect(ENTITIES.map((e) => e.name)).toEqual([...LOAD_ENTITIES])
    expect(LOAD_ENTITIES).toEqual([
      'user',
      'dictionary',
      'field',
      'organization',
      'contact',
      'deal',
      'lead',
      'deal_product',
      'deal_participant',
      'task',
      'note',
    ])
    expect(entityDef('deal').linkTypes).toEqual(['deal'])
    expect(entityDef('contact').issueEntity).toBe('person')
    expect(entityDef('task').issueEntity).toBe('activity')
  })

  it('изменённые с updated_since: v2 — RFC 3339, заметки v1 — «ГГГГ-ММ-ДД ЧЧ:ММ:СС»', async () => {
    const since = new Date('2026-12-14T08:15:30.123Z')
    const requests: URL[] = []
    const c = client([[{ id: 1, update_time: '2026-12-14T09:00:00Z' }]], requests)
    const ctx = {} as never
    await entityDef('deal').fetchChanged(c, since, ctx)
    expect(requests[0]?.searchParams.get('updated_since')).toBe('2026-12-14T08:15:30Z')
    expect(requests[0]?.searchParams.get('include_fields')).toBe(
      'products_count,participants_count',
    )
    requests.length = 0
    await entityDef('note').fetchChanged(c, since, ctx)
    expect(requests[0]?.pathname).toBe('/v1/notes')
    expect(requests[0]?.searchParams.get('updated_since')).toBe('2026-12-14 08:15:30')
    // Лиды: только активные, updated_since — RFC 3339; архивные опрос не читает.
    requests.length = 0
    await entityDef('lead').fetchChanged(c, since, ctx)
    expect(requests.map((r) => r.pathname)).toEqual(['/v1/leads'])
    expect(requests[0]?.searchParams.get('updated_since')).toBe('2026-12-14T08:15:30Z')
  })

  it('лиды: после сделок, ссылка lead, оба списка в архив', async () => {
    const lead = entityDef('lead')
    expect(lead.linkTypes).toEqual(['lead'])
    // Архивные — первыми: лид, который вернули из архива, есть среди активных (тикет 49).
    expect(lead.lists).toEqual(['archived_leads', 'leads'])
    expect(lead.cursorList).toBe('leads')
    const requests: URL[] = []
    const lists = await lead.fetchAll(client([[{ id: 'a1' }]], requests), STARTED as never)
    expect(requests.map((r) => r.pathname)).toEqual([
      '/v1/leads/archived',
      '/v1/leads',
      '/v1/leads',
    ])
    expect(requests.map((r) => r.searchParams.get('updated_since'))).toEqual([
      null,
      null,
      '2026-12-14T08:55:00Z',
    ])
    expect(lists).toEqual({ leads: [{ id: 'a1' }], archived_leads: [{ id: 'a1' }] })
  })

  it('сделки целиком: обычные, архивные и обычные, изменённые с начала прохода; опрос третьего чтения не делает', async () => {
    const requests: URL[] = []
    const c = client([[{ id: 1 }]], requests)
    expect(await entityDef('deal').fetchAll(c, STARTED as never)).toEqual({
      deals: [{ id: 1 }, { id: 1 }],
    })
    const asked = () => requests.map((r) => [r.pathname, r.searchParams.get('updated_since')])
    expect(asked()).toEqual([
      ['/api/v2/deals', null],
      ['/api/v2/deals/archived', null],
      ['/api/v2/deals', '2026-12-14T08:55:00Z'],
    ])
    for (const { searchParams } of requests) {
      expect(searchParams.get('include_fields')).toBe('products_count,participants_count')
    }
    requests.length = 0
    await entityDef('deal').fetchChanged(c, STARTED.startedAt, STARTED as never)
    expect(asked()).toEqual([
      ['/api/v2/deals', '2026-12-14T09:00:00Z'],
      ['/api/v2/deals/archived', '2026-12-14T09:00:00Z'],
    ])
  })
})

describe('заметки целиком', () => {
  it('за ними — изменённые с начала прохода; опрос второго чтения не делает', async () => {
    const requests: URL[] = []
    const c = client([[{ id: 1 }]], requests)
    expect(await entityDef('note').fetchAll(c, STARTED as never)).toEqual({ notes: [{ id: 1 }] })
    const asked = () => requests.map((r) => [r.pathname, r.searchParams.get('updated_since')])
    expect(asked()).toEqual([
      ['/v1/notes', null],
      ['/v1/notes', '2026-12-14 08:55:00'],
    ])
    requests.length = 0
    await entityDef('note').fetchChanged(c, STARTED.startedAt, STARTED as never)
    expect(asked()).toEqual([['/v1/notes', '2026-12-14 09:00:00']])
  })
})

describe('guardRepeatedPages', () => {
  it('страницы с новыми записями проходят все', async () => {
    const items = await readAll(
      client([[{ id: 1 }, { id: 2 }], [{ id: 2 }, { id: 3 }], [{ id: 4 }]]),
    )
    expect(items).toHaveLength(5)
  })

  it('та же страница под другим курсором — остановка с понятной ошибкой, а не круг', async () => {
    const requests: URL[] = []
    const page = [{ id: 1 }, { id: 2 }]
    const pages = Array.from({ length: 50 }, () => page)
    const error = await readAll(client(pages, requests)).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(PipedriveError)
    expect((error as Error).message).toBe(
      'Pipedrive вернул ту же страницу ещё раз: GET /api/v2/deals — обход остановлен, чтобы не идти по кругу',
    )
    expect(requests).toHaveLength(2)
  })
})

describe('ошибка одной записи', () => {
  it('данные не той формы и отказ ограничения базы — код; остальное — null (остановка загрузки)', () => {
    expect(recordErrorCode(new Error('Pipedrive deal: запись не той формы (stage_id)'))).toBe(
      'FORMAT',
    )
    expect(recordErrorCode(new Error('Pipedrive deal 5: нет update_time'))).toBe('FORMAT')
    expect(recordErrorCode(Object.assign(new Error('x'), { code: '23505' }))).toBe('23505')
    expect(recordErrorCode(Object.assign(new Error('x'), { code: '22001' }))).toBe('22001')
    // Триггеры о данных одной записи: этап удалён, причина или товар в архиве.
    for (const code of ['DL001', 'DL002', 'DP001']) {
      expect(recordErrorCode(Object.assign(new Error('x'), { code }))).toBe(code)
    }
    // raise exception без своего кода (права, инварианты проекта) — не об одной записи.
    expect(recordErrorCode(Object.assign(new Error('x'), { code: 'P0001' }))).toBeNull()
    expect(recordErrorCode(Object.assign(new Error('x'), { code: '57P01' }))).toBeNull()
    expect(recordErrorCode(Object.assign(new Error('x'), { code: 'ECONNRESET' }))).toBeNull()
    expect(
      recordErrorCode(new PipedriveError('Pipedrive ответил 500 на GET /api/v2/deals')),
    ).toBeNull()
  })

  it('курсор опроса — наибольший update_time (v1 и v2)', () => {
    expect(
      maxUpdateTime([
        { update_time: '2025-03-01 08:00:00' },
        { update_time: '2025-05-03T10:45:00Z' },
        { update_time: null },
        {},
      ])?.toISOString(),
    ).toBe('2025-05-03T10:45:00.000Z')
    expect(maxUpdateTime([])).toBeNull()
  })
})

describe('контекст записи', () => {
  it('releaseExcept: отпущенный список читается из архива заново, оставленный — нет', async () => {
    const reads: string[] = []
    const ctx = createLoadContext({} as Kysely<Database>, new Set(), async (name) => {
      reads.push(name)
      return [{ id: reads.length }]
    })
    await ctx.list('deals')
    await ctx.list('notes')
    ctx.releaseExcept(new Set(['deals']))
    await ctx.list('deals')
    expect(await ctx.list('notes')).toEqual([{ id: 3 }])
    expect(reads).toEqual(['deals', 'notes', 'notes'])
  })
})
