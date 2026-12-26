import { sql } from 'kysely'
import { describe, expect, it } from 'vitest'
import { createPipedriveClient } from '../pipedrive-filters/client.ts'
import { hasList } from './archive.ts'
import { loadFailures, loadReviews, loadSummary, renderLoadReport } from './load.ts'
import { AMOUNT_OUTSIDE } from './load-check.ts'
import { CITY_KEY, deal, LOAD_TOKEN } from './load-fake.ts'
import { runPoll } from './poll.ts'
import { runReconcile } from './reconcile.ts'
import { lead } from './sync-fake.ts'
import {
  type Base,
  load,
  loadBench,
  NOW,
  openBase,
  setSettings,
  syncOptions,
} from './testing/load-bench.ts'

// Загрузка находит или называет всё, что могла бы потерять молча (тикет crm-pipedrive-sync/49):
// записи, которые пропали из списков, пока их читали, и суммы, которых CRM не хранит. Настоящий
// PostgreSQL против поддельного Pipedrive, данные выдуманные.

loadBench()

/** Время изменения, сделанного во время чтения списков: загрузка началась в NOW. */
const DURING = '2026-12-14T09:00:30Z'
const LEADS = [1, 2, 3, 4, 5].map((n) => `5f1d2c3b-0a1b-4c2d-8e3f-00000000001${n}`)
const LIMIT = 999_999_999_999.99

/**
 * Клиент, у которого списки v1 идут страницами по `size`, а `before` меняет Pipedrive перед ответом:
 * получает путь и который это запрос по нему.
 */
function changing(base: Base, before: (path: string, n: number) => void, size = 500) {
  const asked = new Map<string, number>()
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const n = (asked.get(url.pathname) ?? 0) + 1
    asked.set(url.pathname, n)
    before(url.pathname, n)
    const res = await base.fake.fetch(input, init)
    if (!['/v1/notes', '/v1/leads'].includes(url.pathname) || !res.ok) return res
    const { data } = (await res.json()) as { data: unknown[] }
    const start = Number(url.searchParams.get('start'))
    const more = start + size < data.length
    return Response.json({
      success: true,
      data: data.slice(start, start + size),
      additional_data: { pagination: { more_items_in_collection: more, next_start: start + size } },
    })
  }) as typeof globalThis.fetch
  const now = () => NOW.getTime()
  return createPipedriveClient({ token: LOAD_TOKEN, fetch, sleep: async () => {}, now })
}

const loaded = async (base: Base, extra?: Parameters<typeof load>[1]) => {
  const result = await load(base, extra)
  if (!result) throw new Error('загрузка не закончилась')
  return result
}

/** id Pipedrive живых записей CRM со ссылкой `type`. */
async function alive(base: Base, type: 'deal' | 'lead' | 'note'): Promise<string[]> {
  const table = type === 'note' ? 'note' : 'deal'
  const { rows } = await sql<{ id: string }>`
    select l.external_id as id from external_link l
    join ${sql.table(table)} t on t.id = l.entity_id::uuid
    where l.entity_type = ${type} and t.deleted_at is null order by 1
  `.execute(base.owner)
  return rows.map((row) => row.id)
}

const checkOf = (result: Awaited<ReturnType<typeof loaded>>, list: string) =>
  result.checks.find((c) => c.list === list)

describe('записи, которые пропали бы из списков во время чтения', () => {
  it('заметку удалили на прочитанной странице: остальные заметки в CRM все', async () => {
    const base = await openBase('lost_note', () => {})
    const { notes } = base.fake.state
    const [first = 0, ...rest] = [...notes.keys()]
    const client = changing(
      base,
      (path, n) => {
        if (path === '/v1/notes' && n === 2) notes.delete(first)
      },
      4,
    )
    const result = await loaded(base, { client })
    expect(loadFailures(result)).toEqual([])
    // Удалённую успели прочитать: она была в Pipedrive, когда загрузка началась.
    expect(await alive(base, 'note')).toEqual([first, ...rest].map(String).sort())
    expect(checkOf(result, 'notes')).toMatchObject({ records: rest.length + 1, repeated: 0 })
  })

  it('лид удалили на прочитанной странице: остальные лиды в CRM все', async () => {
    const base = await openBase('lost_lead', ({ leads }) => {
      for (const id of LEADS) leads.set(id, lead(id))
    })
    const [first = '', ...rest] = LEADS
    const client = changing(
      base,
      (path, n) => {
        if (path === '/v1/leads' && n === 2) base.fake.state.leads.delete(first)
      },
      2,
    )
    expect(loadFailures(await loaded(base, { client }))).toEqual([])
    expect(await alive(base, 'lead')).toEqual([first, ...rest])
  })

  it('сделку вернули из архива между чтениями: она в CRM; ушла в архив — один раз, повтор посчитан', async () => {
    const base = await openBase('unarchived', ({ deals }) => {
      deals.set(1070, deal(70, { person_id: 901, products_count: 0, is_archived: true }))
      deals.set(1071, deal(71, { person_id: 901, products_count: 0 }))
    })
    const { deals } = base.fake.state
    const client = changing(base, (path, n) => {
      if (path !== '/api/v2/deals/archived' || n !== 1) return
      deals.set(1070, { ...deals.get(1070), is_archived: false, update_time: DURING })
      deals.set(1071, {
        ...deals.get(1071),
        is_archived: true,
        archive_time: DURING,
        update_time: DURING,
      })
    })
    const result = await loaded(base, { client })
    expect([loadFailures(result), loadReviews(result)]).toEqual([[], []])
    const ids = await alive(base, 'deal')
    expect(ids.filter((id) => ['1070', '1071'].includes(id))).toEqual(['1070', '1071'])
    expect(checkOf(result, 'deals')).toMatchObject({ records: 53, written: 52, repeated: 1 })
  })

  it('лид вернули из архива — после архивных и после своего места среди активных: он в CRM; ушёл в архив — не переносится', async () => {
    const [between = '', behind = '', left = '', ...others] = LEADS
    const base = await openBase('unarchived_lead', ({ leads }) => {
      for (const id of [between, behind]) leads.set(id, lead(id, { is_archived: true }))
      for (const id of [left, ...others]) leads.set(id, lead(id))
    })
    const { leads } = base.fake.state
    const set = (id: string, archived: boolean) =>
      leads.set(id, { ...leads.get(id), is_archived: archived, update_time: DURING })
    const client = changing(base, (path, n) => {
      if (path === '/v1/leads' && n === 1) {
        set(between, false)
        set(left, true)
      }
      // Второй запрос — уже за изменёнными с начала загрузки.
      if (path === '/v1/leads' && n === 2) set(behind, false)
    })
    const result = await loaded(base, { client })
    expect([loadFailures(result), loadReviews(result)]).toEqual([[], []])
    expect(await alive(base, 'lead')).toEqual([between, behind, ...others])
  })

  it('лид вернули из архива без нового времени изменения, и он в обоих списках: в CRM жив, а не в корзине', async () => {
    const [returned = '', ...others] = LEADS
    const base = await openBase('same_version_lead', ({ leads }) => {
      leads.set(returned, lead(returned, { is_archived: true }))
      for (const id of others) leads.set(id, lead(id))
    })
    const { leads } = base.fake.state
    const client = changing(base, (path, n) => {
      if (path !== '/v1/leads' || n !== 1) return
      leads.set(returned, { ...leads.get(returned), is_archived: false })
    })
    const result = await loaded(base, { client })
    expect([loadFailures(result), loadReviews(result)]).toEqual([[], []])
    expect(await alive(base, 'lead')).toEqual([returned, ...others])
    expect(checkOf(result, 'archived_leads')).toMatchObject({ records: 1, repeated: 1 })
    expect(loadFailures(await loaded(base))).toEqual([])
    expect(await alive(base, 'lead')).toEqual([returned, ...others])
  })

  it('архивная запись лида новее активной: лид ушёл в архив и не переносится, потерей не назван', async () => {
    const [left = '', ...others] = LEADS
    const base = await openBase('left_lead', ({ leads }) => {
      for (const id of LEADS) leads.set(id, lead(id))
    })
    const { leads } = base.fake.state
    const before = leads.get(left) ?? {}
    // Так выглядит архив прежней версии: активные выгружены раньше архивных.
    const client = changing(base, (path, n) => {
      if (path === '/v1/leads/archived' && n === 1) {
        leads.set(left, { ...before, is_archived: true, update_time: DURING })
      }
      if (path === '/v1/leads' && n === 1) leads.set(left, before)
    })
    const result = await loaded(base, { client })
    expect([loadFailures(result), loadReviews(result)]).toEqual([[], []])
    expect(await alive(base, 'lead')).toEqual(others)
    expect(checkOf(result, 'leads')).toMatchObject({ records: 5, written: 4, repeated: 1 })
  })

  it('активных лидов выгрузила короткая проверка, потом лид вернули из архива: загрузка читает их снова, и после обрыва тоже', async () => {
    const [returned = '', ...others] = LEADS
    const base = await openBase('lead_after_check', ({ leads }) => {
      leads.set(returned, lead(returned, { is_archived: true }))
      for (const id of others) leads.set(id, lead(id))
    })
    const { leads } = base.fake.state
    const { run } = await loaded(base, {
      dryRun: true,
      entities: ['user', 'dictionary', 'field'],
    })
    leads.set(returned, { ...leads.get(returned), is_archived: false })
    // Архивные уже выгружены, а на активных связь пропала.
    const torn = changing(base, (path, n) => {
      if (path === '/v1/leads' && n === 1) throw new TypeError('обрыв теста')
    })
    await expect(load(base, { client: torn, fromArchive: run })).rejects.toThrow(
      'Pipedrive недоступен',
    )
    const result = await loaded(base, { fromArchive: run })
    expect([loadFailures(result), loadReviews(result)]).toEqual([[], []])
    expect(await alive(base, 'lead')).toEqual([returned, ...others])
  })

  it('аккаунт не проверен, нет связи: активные лиды прежнего архива не стёрты', async () => {
    const base = await openBase('lead_offline', ({ leads }) => {
      for (const id of LEADS) leads.set(id, lead(id))
    })
    // С `contact` в архиве есть всё, что читается раньше лидов: первая проверка аккаунта — на них.
    const { run } = await loaded(base, {
      dryRun: true,
      entities: ['user', 'dictionary', 'field', 'contact'],
    })
    const offline = changing(base, (path) => {
      if (path === '/v1/users/me') throw new TypeError('обрыв теста')
    })
    await expect(load(base, { client: offline, fromArchive: run })).rejects.toThrow(
      'Pipedrive недоступен',
    )
    expect(await hasList(base.archive, run, 'leads')).toBe(true)
  })

  it('заметку поправили во время чтения, и она перешла в начало списка: она в CRM', async () => {
    const base = await openBase('moved_note', () => {})
    const { notes } = base.fake.state
    const all = [...notes.keys()]
    const last = all.at(-1) ?? 0
    const client = changing(
      base,
      (path, n) => {
        if (path !== '/v1/notes' || n !== 2) return
        const others = [...notes].filter(([id]) => id !== last)
        const moved = { ...notes.get(last), update_time: '2026-12-14 09:00:30' }
        notes.clear()
        for (const [id, note] of [[last, moved] as const, ...others]) notes.set(id, note)
      },
      4,
    )
    const result = await loaded(base, { client })
    expect(loadFailures(result)).toEqual([])
    expect(await alive(base, 'note')).toEqual(all.map(String).sort())
    expect(checkOf(result, 'notes')).toMatchObject({ records: all.length, repeated: 0 })
  })

  it.each([
    ['за один запуск', 'edited_deals', null, '2026-12-14T08:55:00.000Z'],
    ['с обрывом', 'edited_torn', '2026-12-15T09:00:00Z', '2026-12-13T23:55:00.000Z'],
  ])('сделку правят, пока читаются списки, %s: верна новая', async (_, name, next, cursor) => {
    const base = await openBase(name, ({ deals }) => {
      deals.set(1007, { ...deals.get(1007), value: -150 })
    })
    const { fake } = base
    const client = changing(base, (path, n) => {
      if (n !== 1) return
      if (path === '/api/v2/deals/archived') {
        fake.change('deals', 1007, { value: 150, update_time: DURING })
        fake.change('deals', 1008, { value: -20, update_time: DURING })
        fake.state.participants.set(1010, [910, 912])
        fake.change('deals', 1010, { update_time: DURING })
      }
      // Сделки прочитаны оба раза; эта правка раньше самой новой прочитанной записи.
      if (path === '/v1/leads/archived') {
        fake.change('deals', 1009, { title: 'Після списків', update_time: '2026-12-14T09:00:10Z' })
      }
      if (path === '/v1/notes' && next) throw new TypeError('обрыв теста')
    })
    if (next) await expect(load(base, { client })).rejects.toThrow('Pipedrive недоступен')
    const result = await loaded(base, next ? { now: () => new Date(next) } : { client })
    expect(loadFailures(result)).toEqual([])
    expect(checkOf(result, 'deals')).toMatchObject({ records: 53, written: 50, repeated: 3 })
    // Сумму 1007 исправили, у 1008 испортили: судит последняя запись.
    expect(loadReviews(result)).toEqual([
      expect.stringContaining(`deals: ${AMOUNT_OUTSIDE} — 1 (id 1008: -20 UAH). `),
    ])
    const { rows } = await sql<{ id: string; amount: string }>`
      select l.external_id as id, d.amount from external_link l
      join deal d on d.id = l.entity_id::uuid
      where l.entity_type = 'deal' and l.external_id in ('1007', '1008') order by 1
    `.execute(base.owner)
    expect(rows.map((row) => Number(row.amount))).toEqual([150, 0])
    // Второй участник появился в новой версии: спрошены и они.
    expect(fake.paths()).toContain('/v1/deals/1010/participants')

    const { rows: cursors } = await sql<{ at: Date }>`
      select last_update_time as at from pipedrive_cursor where entity = 'deal'
    `.execute(base.owner)
    expect(cursors.map(({ at }) => new Date(at).toISOString())).toEqual([cursor])
    expect((await runPoll(syncOptions(base))).status).toBe('done')
    const { rows: titles } = await sql<{ title: string }>`
      select d.title from external_link l join deal d on d.id = l.entity_id::uuid
      where l.entity_type = 'deal' and l.external_id = '1009'
    `.execute(base.owner)
    expect(titles).toEqual([{ title: 'Після списків' }])
  })

  it('сделку, лид и заметку перенесли в другой проект, пока списки читались: в прежнем следов нет', async () => {
    const [moved = ''] = LEADS
    const base = await openBase('moved_deal', ({ deals, leads }) => {
      // У контакта 922 это единственная сделка, а «Місто» во «Франче» заполнено только у неё.
      deals.set(1022, { ...deals.get(1022), custom_fields: { [CITY_KEY]: 'Львів' } })
      // У контакта 926 во «Франче» остаётся вторая сделка: прежней версии 1026 есть куда
      // записаться, и осталась бы она там в корзине.
      deals.set(1076, deal(76, { person_id: 926, products_count: 0 }))
      // Контакт 924 — «Франча»; лиды — в ALPI.
      leads.set(moved, lead(moved, { person_id: 924 }))
    })
    const { fake } = base
    const { leads } = fake.state
    const client = changing(base, (path, n) => {
      if (path === '/api/v2/deals/archived' && n === 1) {
        for (const id of [1022, 1026]) {
          fake.change('deals', id, { pipeline_id: 1, stage_id: 11, update_time: DURING })
        }
      }
      if (path === '/v1/leads' && n === 2) {
        leads.set(moved, { ...leads.get(moved), person_id: 911, update_time: DURING })
      }
      // Сделка 1003 — ALPI, 1004 — «Франч».
      if (path === '/v1/notes' && n === 2) {
        fake.change('notes', 4003, { deal_id: 1004, update_time: '2026-12-14 09:00:30' })
      }
    })
    const result = await loaded(base, { client })
    expect([loadFailures(result), loadReviews(result)]).toEqual([[], []])
    // Со ссылками записей из корзины: и там её быть не должно.
    const { rows } = await sql<{ type: string; code: string }>`
      select l.entity_type as type, p.code from external_link l
      join project p on p.id = l.project_id
      where (l.entity_type, l.external_id) in (('deal', '1022'), ('deal', '1026'),
        ('contact', '922'), ('contact', '924'), ('field', ${CITY_KEY}), ('note', '4003'))
      order by 1, 2
    `.execute(base.owner)
    expect(rows).toEqual([
      { type: 'contact', code: 'alpi' },
      { type: 'contact', code: 'franch' },
      { type: 'deal', code: 'alpi' },
      { type: 'deal', code: 'alpi' },
      { type: 'field', code: 'alpi' },
      { type: 'note', code: 'franch' },
    ])
  })

  it('сделку перенесли из воронки «не переносить», пока списки читались: её заметка в CRM', async () => {
    const base = await openBase('unskipped_deal', () => {})
    await setSettings(base, { routes: { 1: ['alpi'] }, skipped: [2] })
    const { fake } = base
    const client = changing(base, (path, n) => {
      if (path !== '/api/v2/deals/archived' || n !== 1) return
      fake.change('deals', 1002, { pipeline_id: 1, stage_id: 11, update_time: DURING })
    })
    const result = await loaded(base, { client })
    expect(loadFailures(result)).toEqual([])
    expect(await alive(base, 'deal')).toContain('1002')
    expect(await alive(base, 'note')).toContain('4002')
    expect(await alive(base, 'note')).not.toContain('4004')
  })

  it('сделка вышла из воронки «не переносить», но не записалась: её заметка ждёт, а не пропущена', async () => {
    const base = await openBase('unskipped_blocked', () => {})
    await setSettings(base, { routes: { 1: ['alpi'] }, skipped: [2] })
    const { fake } = base
    // Контакта 999 нет и в Pipedrive.
    const patch = { pipeline_id: 1, stage_id: 11, person_id: 999, update_time: DURING }
    const client = changing(base, (path, n) => {
      if (path === '/api/v2/deals/archived' && n === 1) fake.change('deals', 1002, patch)
    })
    await loaded(base, { client })
    expect(await alive(base, 'deal')).not.toContain('1002')
    const { rows } = await sql<{ code: string }>`
      select code from pipedrive_issue
      where entity = 'note' and pipedrive_id = '4002' and resolved_at is null
    `.execute(base.owner)
    expect(rows).toEqual([{ code: 'PENDING_LINK' }])
  })

  it('итог советует повторить загрузку, если в Pipedrive работали: это справка, при --dry-run её нет', async () => {
    const base = await openBase('repeat_advice', () => {})
    const advice = /^.*во время загрузки в Pipedrive что-то меняли.*$/gm
    const said = (result: Awaited<ReturnType<typeof loaded>>) => [
      loadSummary(result).join('\n').match(advice) ?? [],
      renderLoadReport(result).match(advice) ?? [],
    ]
    expect(said(await loaded(base, { dryRun: true }))).toEqual([[], []])
    const result = await loaded(base)
    const [[line = '', ...more] = [], report] = said(result)
    expect([more, report]).toEqual([[], [line]])
    expect(line).toContain('на стенде — pnpm stand load, на сервере — ')
    const args = base.projects.map((p) => `--project ${p.code}=${p.id}`).join(' ')
    expect(line).toContain(`pnpm --filter @alpi/api pipedrive-sync load ${args}`)
    expect([loadFailures(result), loadReviews(result)]).toEqual([[], []])
  })

  it('выгрузку оборвали на второй странице, а список тем временем сдвинулся: новый запуск читает его с начала', async () => {
    const base = await openBase('torn_notes', () => {})
    const { notes } = base.fake.state
    const [first = 0, ...rest] = [...notes.keys()]
    const torn = changing(
      base,
      (path, n) => {
        if (path === '/v1/notes' && n === 2) throw new TypeError('обрыв теста')
      },
      4,
    )
    await expect(load(base, { client: torn })).rejects.toThrow('Pipedrive недоступен')
    notes.delete(first)
    const result = await loaded(base, { client: changing(base, () => {}, 4) })
    expect(result.resumed).toBe(true)
    expect(loadFailures(result)).toEqual([])
    expect(await alive(base, 'note')).toEqual(rest.map(String).sort())
  })

  it('ночная сверка находит возвращённую сделку; опрос второго чтения не делает', async () => {
    const base = await openBase('unarchived_night', () => {})
    const { deals } = base.fake.state
    await loaded(base)
    deals.set(1072, deal(72, { person_id: 901, products_count: 0, is_archived: true }))
    const client = changing(base, (path, n) => {
      if (path !== '/api/v2/deals/archived' || n !== 1) return
      deals.set(1072, { ...deals.get(1072), is_archived: false, update_time: DURING })
    })
    expect((await runReconcile({ ...syncOptions(base), client })).status).toBe('done')
    expect(await alive(base, 'deal')).toContain('1072')

    base.fake.mark()
    expect((await runPoll(syncOptions(base))).status).toBe('done')
    const lists = base.fake.paths().filter((path) => /\/(deals|leads)(\/archived)?$/.test(path))
    expect(lists.sort()).toEqual(['/api/v2/deals', '/api/v2/deals/archived', '/v1/leads'])
  })
})

describe('сумма вне пределов CRM', () => {
  const amountOf = async (base: Base, type: 'deal' | 'lead', id: string) => {
    const { rows } = await sql<{ amount: string }>`
      select d.amount from external_link l join deal d on d.id = l.entity_id::uuid
      where l.entity_type = ${type} and l.external_id = ${id}
    `.execute(base.owner)
    return rows.map((row) => Number(row.amount))
  }

  it('сделка и лид: в CRM 0, в отчёте и выводе — номер и исходная сумма, код — «для человека»; 0 и предел — нет', async () => {
    const [below = '', above = '', limit = '', zero = ''] = LEADS
    const base = await openBase('amounts', ({ deals, leads }) => {
      const money = (id: number, value: number) => deals.set(id, { ...deals.get(id), value })
      money(1001, -150)
      money(1002, LIMIT + 1)
      money(1003, LIMIT)
      money(1004, 0)
      // Округляется до 0 копеек: это не отрицательная сумма.
      money(1005, -0.001)
      const value = (amount: number) => ({ value: { amount, currency: 'EUR' } })
      leads.set(below, lead(below, value(-20.5)))
      leads.set(above, lead(above, value(LIMIT + 1)))
      leads.set(limit, lead(limit, value(LIMIT)))
      leads.set(zero, lead(zero, value(0)))
    })
    const first = await loaded(base)
    expect(await amountOf(base, 'deal', '1001')).toEqual([0])
    expect(await amountOf(base, 'deal', '1003')).toEqual([LIMIT])
    const said = (result: typeof first) => {
      expect(loadFailures(result)).toEqual([])
      const report = renderLoadReport(result)
      const reviews = loadReviews(result)
      expect(reviews).toHaveLength(2)
      expect(reviews[0]).toContain(
        `deals: ${AMOUNT_OUTSIDE} — 2 (id 1001: -150 UAH, 1002: 1000000000000.99 UAH). `,
      )
      expect(reviews[1]).toContain(
        `leads: ${AMOUNT_OUTSIDE} — 2 (id ${below}: -20.5 EUR, ${above}: 1000000000000.99 EUR). `,
      )
      expect(report).toContain(`| deals | ${AMOUNT_OUTSIDE} | решает человек | 2 | 1001, 1002 |`)
      expect(report.split('\n').filter((line) => / (UAH|EUR) \|$/.test(line))).toEqual([
        '| deals | 1001 | -150 UAH |',
        '| deals | 1002 | 1000000000000.99 UAH |',
        `| leads | ${below} | -20.5 EUR |`,
        `| leads | ${above} | 1000000000000.99 EUR |`,
      ])
    }
    said(first)
    // Повторная загрузка сделок не переписывает, а говорит то же.
    said(await loaded(base))

    // Сделку поправили в Pipedrive, лиду вписали сумму в CRM: осталось то, что не исправлено.
    base.fake.change('deals', 1001, { value: 150, update_time: DURING })
    await sql`
      update deal set amount = 20.5 where id = (
        select entity_id::uuid from external_link
        where entity_type = 'lead' and external_id = ${below})
    `.execute(base.owner)
    const last = await loaded(base)
    expect(await amountOf(base, 'deal', '1001')).toEqual([150])
    expect(loadReviews(last).map((line) => line.replace(/\)\. .*/, ''))).toEqual([
      `Для человека, deals: ${AMOUNT_OUTSIDE} — 1 (id 1002: 1000000000000.99 UAH`,
      `Для человека, leads: ${AMOUNT_OUTSIDE} — 1 (id ${above}: 1000000000000.99 EUR`,
    ])
  })

  it('больше двадцати: в отчёте — все, в выводе — двадцать и где остальные', async () => {
    const base = await openBase('many_amounts', ({ deals }) => {
      for (const [id, raw] of deals) if (id <= 1025) deals.set(id, { ...raw, value: -id })
    })
    const result = await loaded(base)
    expect(loadFailures(result)).toEqual([])
    const [line = '', ...more] = loadReviews(result)
    expect(more).toEqual([])
    expect(line).toContain(`${AMOUNT_OUTSIDE} — 25 (id 1001: -1001 UAH, `)
    expect(line).toContain(' и ещё 5, все — в файле итога, раздел «Что проверить»). ')
    expect(line).not.toContain('1021: ')
    const rows = renderLoadReport(result).match(/^\| deals \| \d+ \| -\d+ (UAH|EUR) \|$/gm) ?? []
    expect(rows).toHaveLength(25)
    expect(rows.at(-1)).toMatch(/^\| deals \| 1025 \| -1025 /)
  })
})
