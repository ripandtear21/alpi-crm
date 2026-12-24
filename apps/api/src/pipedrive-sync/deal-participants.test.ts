import { sql } from 'kysely'
import { describe, expect, it } from 'vitest'
import { askParticipants, participantsAsk, participantsSeconds } from './deal-participants.ts'
import { loadFailures, loadReviews, loadSummary, renderLoadReport } from './load.ts'
import { NO_PARTICIPANTS } from './load-check.ts'
import { deal, person } from './load-fake.ts'
import { runPoll } from './poll.ts'
import { runReconcile } from './reconcile.ts'
import { dbContent } from './testing/db-content.ts'
import {
  type Base,
  load,
  loadBench,
  openBase,
  type State,
  stopAt,
  syncOptions,
} from './testing/load-bench.ts'
import { openIssueLines } from './testing/record-sets.ts'

// Участники сделок (тикет crm-pipedrive-sync/36): загрузка, опрос и сверка на настоящем PostgreSQL
// против поддельного Pipedrive. Нечётные сделки — ALPI, чётные — «Франч»; у сделки 1000+n (до 1030)
// основной контакт — персона 900+n. Данные выдуманные.

const T4 = '2026-01-10T10:00:00Z'
const T5 = '2026-01-11T10:00:00Z'

loadBench()

const loaded = async (base: Base, extra?: Parameters<typeof load>[1]) => {
  const result = await load(base, extra)
  if (!result) throw new Error('загрузка не закончилась')
  return result
}
/** Сделки, за участниками которых ходили в Pipedrive с отметки `mark`. */
const asked = (base: Base) =>
  base.fake
    .paths()
    .flatMap((path) => /^\/v1\/deals\/(\d+)\/participants$/.exec(path)?.[1] ?? [])
    .map(Number)
const project = (base: Base, code: string) => base.projects.find((p) => p.code === code)?.id ?? ''

/** Участники сделки `pd` в CRM: номера персон (или имя контакта без номера). */
async function participants(base: Base, pd: number): Promise<string[]> {
  const { rows } = await sql<{ who: string }>`
    select coalesce((
      select string_agg(c.external_id, '+' order by c.external_id) from external_link c
      where c.entity_type = 'contact' and c.entity_id = p.contact_id::text
    ), 'ручной') as who
    from deal_participant p
    join external_link d on d.entity_type = 'deal' and d.entity_id = p.deal_id::text
    where d.external_id = ${String(pd)} and p.role is null
    order by who
  `.execute(base.owner)
  return rows.map((row) => row.who)
}
async function links(base: Base): Promise<string[]> {
  const rows = await base.owner
    .selectFrom('external_link')
    .select('external_id')
    .where('entity_type', '=', 'deal_participant')
    .orderBy('external_id')
    .execute()
  return rows.map((row) => row.external_id)
}
async function idOf(base: Base, type: string, pd: number, code = 'alpi'): Promise<string> {
  const { entity_id } = await base.owner
    .selectFrom('external_link')
    .select('entity_id')
    .where('entity_type', '=', type)
    .where('external_id', '=', String(pd))
    .where('project_id', '=', project(base, code))
    .executeTakeFirstOrThrow()
  return entity_id
}
const issues = async (base: Base) =>
  (await openIssueLines(base.owner)).filter((line) => line.startsWith('deal_participant'))
const changeDeal = (base: Base, id: number, time: string, extra = {}) =>
  base.fake.change('deals', id, { ...extra, update_time: time })

describe('участники сделок', () => {
  it('спрашиваются только сделки, где участников больше одного или их число неизвестно; ответ — только номера', async () => {
    const routes = new Map([[1, 'alpi']])
    const row = (extra?: Record<string, unknown>) => participantsAsk(deal(1, extra), routes)
    const ask = (extra: Record<string, unknown>) => row(extra)?.asked
    expect(ask({ participants_count: 1 })).toBe(false)
    expect(ask({ participants_count: 3 })).toBe(true)
    expect(ask({ participants_count: undefined })).toBe(true)
    expect(ask({ participants_count: 0 })).toBe(false)
    // Единственный участник сделки без основного контакта — не он.
    expect(ask({ participants_count: 1, person_id: null })).toBe(true)
    expect(row({ is_deleted: true })).toBeNull()
    expect(participantsAsk({ id: 'x' }, routes)).toBeNull()
    // Воронка без маршрута: сделки в CRM нет, её участники не нужны.
    expect(row({ pipeline_id: 2, participants_count: 3 })).toBeNull()

    const record = row({ participants_count: 3 }) ?? expect.fail('сделка')
    const answer = (items: unknown) => askParticipants({ get: async () => items }, record)
    const own = { id: 1001, person_id: 901, pipeline_id: 1, asked: true }
    const item = (value: number, active = true) => ({
      person_id: { value, name: 'Вигадана', active_flag: active },
    })
    expect(await answer([item(901), item(905), item(905), item(906, false)])).toEqual({
      ...own,
      participants: [901, 905],
    })
    expect(await answer([{ person_id: { name: 'без номера' } }])).toEqual({
      ...own,
      participants: [null],
    })
    // Расход и время всей базы — для документа: 220 тысяч сделок, запрос на сделку, 10 в секунду.
    expect(participantsSeconds(220_000) / 3600).toBeCloseTo(6.1, 1)
  })

  const people = (state: State) => {
    // 1003: контакты двух проектов; 904 — только во «Франче».
    state.participants.set(1003, [903, 901, 904])
    state.deals.set(1005, deal(5, { participants_count: undefined }))
    // Персоны 990 в Pipedrive нет, остальные участники пишутся.
    state.participants.set(1007, [907, 990, 901])
    // Основной контакт первым не стоит, удалённой персоны в ответе нет.
    state.participants.set(1002, [901, 902])
  }

  it('загрузка: трое, счётчика нет, участник не записан; повтор и опрос ничего не меняют', async () => {
    const base = await openBase('people', people)
    base.fake.mark()
    const first = await loaded(base)
    expect(asked(base).sort()).toEqual([1002, 1003, 1005, 1007])
    expect(await participants(base, 1003)).toEqual(['901', '904'])
    expect(await participants(base, 1002)).toEqual(['901'])
    expect(await participants(base, 1005)).toEqual([])
    expect(await participants(base, 1007)).toEqual(['901'])
    expect(await links(base)).toEqual(['1002:901', '1003:901', '1003:904', '1007:901'])
    expect(await issues(base)).toEqual(['deal_participant 1007 PENDING_LINK блокирует'])

    // Итог: списка без следа нет, ждущая сделка названа, расход и время — числами.
    expect(loadFailures(first)).toEqual([])
    expect(loadReviews(first).join('\n')).toContain('deal_participants: PENDING_LINK — 1 (id 1007)')
    const check = first.checks.find((c) => c.list === 'deal_participants')
    expect(check).toMatchObject({ records: 50, written: 2, missing: 0 })
    expect(check?.skipped).toEqual({ [NO_PARTICIPANTS]: 47, PENDING_LINK: 1 })
    const summary =
      'Участники сделок: спрошено сделок 4 — 40 единиц лимита (0 % дневных 2700000); в этом запуске 4 за 0 с. У остальных участник один — основной контакт'
    expect(loadSummary(first)).toContain(summary)
    expect(renderLoadReport(first)).toContain(`## Участники сделок\n\n- ${summary}.`)

    // Ни событий, ни журнала, время сделки — из Pipedrive.
    expect(await base.owner.selectFrom('webhook_event').select('id').execute()).toEqual([])
    expect(await base.owner.selectFrom('change_log').select('id').execute()).toEqual([])
    const crm = await base.owner
      .selectFrom('deal')
      .select('updated_at')
      .where('id', '=', await idOf(base, 'deal', 1003))
      .executeTakeFirstOrThrow()
    expect(new Date(crm.updated_at)).toEqual(new Date(deal(3).update_time))

    // Та же версия ещё раз: новая загрузка, опрос и сверка — та же база.
    const content = () => dbContent(base.owner, new Date(8.64e15))
    const before = await content()
    const again = await loaded(base)
    expect(again.entities.find((e) => e.name === 'deal_participant')?.result.outcomes).toEqual({
      unchanged: 4,
      pending: 1,
    })
    expect((await runPoll(syncOptions(base))).status).toBe('done')
    expect((await runReconcile(syncOptions(base))).status).toBe('done')
    const after = await content()
    for (const table of ['deal_participant', 'deal', 'contact', 'external_link']) {
      expect(after[table], table).toEqual(before[table])
    }

    // Персона появилась: ночная сверка дописывает участника, проблема закрыта.
    base.fake.state.persons.set(990, person(990))
    await runReconcile(syncOptions(base))
    expect(await participants(base, 1007)).toEqual(['901', '990'])
    expect(await issues(base)).toEqual([])
  })

  it('опрос: убран в Pipedrive — уходит, добавлен в CRM — остаётся, убран в CRM — не возвращается', async () => {
    const base = await openBase('poll', (state) => {
      state.participants.set(1003, [903, 901, 904])
      state.participants.set(1005, [905, 909, 911])
    })
    await loaded(base)
    const dealId = await idOf(base, 'deal', 1003)
    const manual = await base.owner
      .insertInto('contact')
      .values({ project_id: project(base, 'alpi'), first_name: 'Ручний' })
      .returning('id')
      .executeTakeFirstOrThrow()
    await base.owner
      .insertInto('deal_participant')
      .values([
        { project_id: project(base, 'alpi'), deal_id: dealId, contact_id: manual.id },
        // Персона Pipedrive, но добавил её человек.
        {
          project_id: project(base, 'alpi'),
          deal_id: dealId,
          contact_id: await idOf(base, 'contact', 907),
        },
      ])
      .execute()

    // 904 убрали, 902 (контакт «Франча») добавили; 907 побывал участником и пропал.
    base.fake.mark()
    base.fake.state.participants.set(1003, [903, 901, 902, 907])
    changeDeal(base, 1003, T4)
    await runPoll(syncOptions(base))
    // Время курсора — тоже «изменённые»: у выдуманных сделок оно одно на всех, поэтому и 1005.
    expect(asked(base)).toEqual([1003, 1005])
    expect(await participants(base, 1003)).toEqual(['901', '902', '907', 'ручной'])
    base.fake.state.participants.set(1003, [903, 902])
    changeDeal(base, 1003, T5)
    await runPoll(syncOptions(base))
    expect(await participants(base, 1003)).toEqual(['902', '907', 'ручной'])

    // Человек убрал 909 из 1005: правка сделки в журнале, строки нет.
    const five = await idOf(base, 'deal', 1005)
    const gone = await idOf(base, 'contact', 909)
    const stays = await idOf(base, 'contact', 911)
    await base.owner
      .deleteFrom('deal_participant')
      .where('deal_id', '=', five)
      .where('contact_id', '=', gone)
      .execute()
    const entry = (contactId: string) => ({ contactId, role: null })
    await base.owner
      .insertInto('change_log')
      .values({
        project_id: project(base, 'alpi'),
        entity_type: 'deal',
        entity_id: five,
        field: 'participants',
        before: JSON.stringify([entry(gone), entry(stays)]),
        after: JSON.stringify([entry(stays)]),
      })
      .execute()
    changeDeal(base, 1005, T5)
    await runPoll(syncOptions(base))
    expect(await participants(base, 1005)).toEqual(['911'])
    const result = await loaded(base)
    expect(await participants(base, 1005)).toEqual(['911'])
    expect([loadFailures(result), loadReviews(result)]).toEqual([[], []])

    // Контакт участника убрали в корзину CRM: строка не возвращается и ничего не ждёт.
    await sql`update contact set deleted_at = now(), deleted_by = (select id from "user" limit 1)
      where id = ${stays}::uuid`.execute(base.owner)
    await sql`delete from deal_participant where contact_id = ${stays}::uuid`.execute(base.owner)
    changeDeal(base, 1005, '2026-01-12T10:00:00Z')
    await runPoll(syncOptions(base))
    expect(await participants(base, 1005)).toEqual([])
    expect(await issues(base)).toEqual([])
  })

  it('отказ Pipedrive по одной сделке опрос не останавливает: участников догоняет сверка', async () => {
    const base = await openBase('refused', () => {})
    await loaded(base)
    base.fake.state.participants.set(1003, [903, 901])
    base.fake.state.participants.set(1005, [905, 901])
    changeDeal(base, 1003, T4)
    changeDeal(base, 1005, T4)
    base.fake.failPath = '/v1/deals/1003/participants'
    const poll = await runPoll(syncOptions(base))
    expect(poll.failed).toEqual([{ entity: 'deal', id: 1003, code: 'HTTP_500' }])
    expect([await participants(base, 1003), await participants(base, 1005)]).toEqual([[], ['901']])
    expect(await issues(base)).toEqual(['deal_participant 1003 PENDING_LINK блокирует'])
    base.fake.failPath = null
    await runReconcile(syncOptions(base))
    expect(await participants(base, 1003)).toEqual(['901'])
    expect(await issues(base)).toEqual([])
  })

  it('сверка: участников сменили, не тронув время сделки; контакт — только в другом проекте; спрашиваются не все', async () => {
    const base = await openBase('night', (state) => {
      state.participants.set(1005, [905, 907])
    })
    await loaded(base)
    // 902 и его организация — только во «Франче».
    base.fake.change('persons', 902, { org_id: 802, update_time: T4 })
    await runPoll(syncOptions(base))
    base.fake.state.participants.set(1003, [903, 902])
    base.fake.mark()
    await runReconcile(syncOptions(base))
    expect(asked(base)).toEqual([1003])
    expect(await participants(base, 1003)).toEqual(['902'])
    expect(await participants(base, 1005)).toEqual(['907'])
    expect(await idOf(base, 'organization', 802)).toBeTruthy()
    base.fake.mark()
    await runReconcile(syncOptions(base))
    expect(asked(base)).toEqual([])
  })

  it('объединение персон: участник переходит к победителю, но не становится вторым и не равен основному', async () => {
    const base = await openBase('merge', (state) => {
      state.participants.set(1003, [903, 907, 909])
      state.participants.set(1005, [905, 907])
      state.participants.set(1009, [909, 907])
    })
    await loaded(base)
    base.fake.merge('persons', 907, 909)
    base.fake.state.participants.set(1003, [903, 909])
    base.fake.state.participants.set(1005, [905, 909])
    base.fake.state.participants.set(1009, [909])
    await runReconcile(syncOptions(base))
    expect(await participants(base, 1003)).toEqual(['907+909'])
    expect(await participants(base, 1005)).toEqual(['907+909'])
    expect(await participants(base, 1009)).toEqual([])
    await runReconcile(syncOptions(base))
    expect(await participants(base, 1005)).toEqual(['907+909'])
  })

  it('отказ по лимиту посреди участников: продолжение спрашивает только оставшихся', async () => {
    const base = await openBase('limit', (state) => {
      for (const n of [3, 5, 7, 9, 11]) state.participants.set(1000 + n, [900 + n, 901])
    })
    const { fetch } = base.fake
    let left = 3
    base.fake.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes('/participants') && left-- === 0) {
        return new Response('{}', { status: 429, headers: { 'retry-after': '40000' } })
      }
      return fetch(input, init)
    }) as typeof globalThis.fetch
    base.fake.mark()
    // Ни одной записи в архив до отказа: спрошенное сохраняет сам отказ.
    await expect(load(base, { placeStep: 500 })).rejects.toThrow(/дневной|лимит/i)
    expect(asked(base)).toEqual([1003, 1005, 1007])
    // Записи ещё не было: зеркало не включено.
    expect(await base.owner.selectFrom('deal').select('id').execute()).toEqual([])
    base.fake.fetch = fetch
    base.fake.mark()
    const lines: string[] = []
    const result = await loaded(base, { log: (line) => lines.push(line) })
    expect(asked(base)).toEqual([1009, 1011])
    expect(lines).toContain(
      'Выгрузка из Pipedrive: deal_participants — сделок с участниками 2, по запросу на сделку: 20 единиц лимита (0 % дневных 2700000), не меньше 1 с',
    )
    expect(result.participants).toMatchObject({ asked: 5, now: 2 })
    for (const n of [3, 5, 7, 9, 11]) expect(await participants(base, 1000 + n)).toEqual(['901'])
  })

  it('обрыв на участнике и загрузка по частям: те же участники, что у одной загрузки', async () => {
    const whole = await openBase('whole', people)
    await loaded(whole)
    const base = await openBase('cut', people)
    const resume = await stopAt(base, 'deal_participant', '1003:904')
    expect(await load(base)).toBeNull()
    await resume()
    base.fake.mark()
    await loaded(base)
    expect(asked(base)).toEqual([])
    expect(await links(base)).toEqual(await links(whole))

    // Контакты записаны без списка участников: копию в чужом проекте допишет досвязывание.
    const parts = await openBase('parts', people)
    await loaded(parts, { entities: ['contact'] })
    await loaded(parts)
    expect(await links(parts)).toEqual(await links(whole))
    expect(await issues(parts)).toEqual(await issues(whole))
  })

  it('дочитанная сделка воронки без маршрута: её участников не спрашивают и не ждут', async () => {
    const base = await openBase('unrouted', (state) => {
      state.byId.set('deals/1060', deal(61, { id: 1060, person_id: 901, pipeline_id: 77 }))
      state.participants.set(1060, [901, 903])
      state.notes.set(4060, { ...state.notes.get(4002), id: 4060, deal_id: 1060 })
    })
    base.fake.mark()
    await loaded(base)
    expect(base.fake.paths()).toContain('/api/v2/deals/1060')
    expect(asked(base)).toEqual([])
    expect(await issues(base)).toEqual([])
  })

  it('дочитанная сделка приходит с участниками; ответ не той формы — ошибка записи, а не всей загрузки', async () => {
    const base = await openBase('late', (state) => {
      state.byId.set('deals/1060', deal(61, { id: 1060, person_id: 901 }))
      state.participants.set(1060, [901, 903])
      state.notes.set(4060, { ...state.notes.get(4002), id: 4060, deal_id: 1060 })
      state.participants.set(1005, [905, 901])
    })
    const { fetch } = base.fake
    base.fake.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).includes('/1005/participants')) return fetch(input, init)
      return Response.json({ success: true, data: [{ person_id: { name: 'без номера' } }] })
    }) as typeof globalThis.fetch
    const result = await loaded(base)
    expect(await participants(base, 1060)).toEqual(['903'])
    expect(result.entities.find((e) => e.name === 'deal_participant')?.result.failed).toEqual([
      { id: 1005, code: 'FORMAT' },
    ])
    expect(result.checks.find((c) => c.list === 'deal_participants')).toMatchObject({
      failed: 1,
      missing: 0,
    })
  })

  it('сверка: сделку правил или убрал в корзину человек — её участников не спрашивают каждую ночь, проблем нет', async () => {
    const base = await openBase('human', (state) => {
      state.participants.set(1003, [903, 901])
      state.participants.set(1005, [905, 901])
      state.participants.set(1007, [907, 990])
    })
    await loaded(base)
    expect(await issues(base)).toEqual(['deal_participant 1007 PENDING_LINK блокирует'])
    await sql`update deal set updated_at = now() where id = ${await idOf(base, 'deal', 1003)}::uuid`.execute(
      base.owner,
    )
    for (const id of [1005, 1007]) {
      await sql`update deal set deleted_at = now(), deleted_by = (select id from "user" limit 1)
        where id = ${await idOf(base, 'deal', id)}::uuid`.execute(base.owner)
    }
    base.fake.mark()
    await runReconcile(syncOptions(base))
    // Открытая проблема — ещё один запрос, и она закрыта: в корзине ждать участников некому.
    expect(asked(base)).toEqual([1007])
    expect(await issues(base)).toEqual([])
    base.fake.mark()
    await runReconcile(syncOptions(base))
    expect(asked(base)).toEqual([])
    expect(await issues(base)).toEqual([])
    // Повтор загрузки проходит по всем сделкам: и он проблему не открывает.
    const again = await loaded(base)
    expect(await issues(base)).toEqual([])
    expect(loadFailures(again)).toEqual([])
    // Правка в Pipedrive новее — спрашивается.
    changeDeal(base, 1005, '2099-01-10T10:00:00Z')
    base.fake.mark()
    await runReconcile(syncOptions(base))
    expect(asked(base)).toEqual([1005])
  })

  it('сделку удалили, слили или её больше нет в Pipedrive — проблемы участников закрыты', async () => {
    const base = await openBase('gone', (state) => {
      for (const n of [3, 5, 7, 9]) state.participants.set(1000 + n, [900 + n, 990])
      // Этапа нет: сделка в CRM не записана, её проблема — без проекта.
      state.deals.set(1011, deal(11, { stage_id: 99_999 }))
      state.participants.set(1011, [911, 901])
      // Воронка без маршрута — проблема самой сделки, тоже без проекта.
      state.deals.set(1015, deal(15, { pipeline_id: 77 }))
    })
    await loaded(base)
    const unrouted = 'deal 1015 NO_ROUTE блокирует'
    expect(await openIssueLines(base.owner)).toContain(unrouted)
    const open = (id: number) => `deal_participant ${id} PENDING_LINK блокирует`
    expect(await issues(base)).toEqual([1003, 1005, 1007, 1009, 1011].map(open))
    // У 1009 и проблема без проекта: участников не удалось прочитать.
    base.fake.failPath = '/v1/deals/1009/participants'
    changeDeal(base, 1009, T4)
    await runPoll(syncOptions(base))
    base.fake.failPath = null
    expect((await issues(base)).filter((line) => line === open(1009))).toHaveLength(2)

    changeDeal(base, 1003, T5, { is_deleted: true, status: 'deleted' })
    await runPoll(syncOptions(base))
    expect(await issues(base)).not.toContain(open(1003))
    base.fake.merge('deals', 1005, 1013)
    base.fake.remove('deals', 1007)
    base.fake.remove('deals', 1009)
    base.fake.remove('deals', 1011)
    base.fake.remove('deals', 1015)
    await runReconcile(syncOptions(base))
    expect(await issues(base)).toEqual([])
    expect(await openIssueLines(base.owner)).not.toContain(unrouted)
  })

  it.each([
    ['сверка', runReconcile],
    ['опрос', runPoll],
  ])(
    'сделку убрала синхронизация, а она вернулась в Pipedrive: участники и товары снова есть (%s)',
    async (name, pass) => {
      const base = await openBase(name === 'опрос' ? 'back_poll' : 'back_night', (state) => {
        state.participants.set(1003, [903, 901, 904])
      })
      await loaded(base)
      const lines = async () => {
        const { rows } = await sql<{ pd: string; quantity: number; price: number }>`
        select l.external_id as pd, p.quantity::float8 as quantity, p.unit_price::float8 as price
        from deal_product p
        join external_link l on l.entity_type = 'deal_product' and l.entity_id = p.id::text
        where p.deal_id = ${await idOf(base, 'deal', 1003)}::uuid order by pd
      `.execute(base.owner)
        return rows
      }
      const trashed = async () => {
        const row = await base.owner
          .selectFrom('deal')
          .select(['deleted_at', 'deleted_by'])
          .where('id', '=', await idOf(base, 'deal', 1003))
          .executeTakeFirstOrThrow()
        return [row.deleted_at !== null, row.deleted_by]
      }
      const line = { pd: '7003', quantity: 1, price: 1000 }
      expect(await participants(base, 1003)).toEqual(['901', '904'])
      expect(await lines()).toEqual([line])

      const record = { ...base.fake.state.deals.get(1003) }
      base.fake.remove('deals', 1003)
      await runReconcile(syncOptions(base))
      expect(await trashed()).toEqual([true, null])

      // Пока сделки не было, 901 перестал быть участником, 905 им стал, добавилась строка товара.
      base.fake.state.deals.set(1003, {
        ...record,
        products_count: 2,
        update_time: '2026-12-15T10:00:00Z',
      })
      base.fake.state.participants.set(1003, [903, 904, 905])
      const [any] = base.fake.state.dealProducts.values()
      base.fake.state.dealProducts.set(7103, { ...any, id: 7103, deal_id: 1003, quantity: 2 })
      await pass(syncOptions(base))
      expect(await trashed()).toEqual([false, null])
      expect(await participants(base, 1003)).toEqual(['904', '905'])
      expect(await lines()).toEqual([line, { pd: '7103', quantity: 2, price: 1000 }])
      // Замечания о новых сотрудниках в этой базе есть всегда.
      const open = await openIssueLines(base.owner)
      expect(open.filter((issue) => issue.startsWith('deal'))).toEqual([])
    },
  )

  it('Pipedrive не знает участников сделки (404) — прежняя проблема закрыта', async () => {
    const base = await openBase('unknown', (state) => state.participants.set(1003, [903, 990]))
    await loaded(base)
    expect(await issues(base)).toHaveLength(1)
    const { fetch } = base.fake
    base.fake.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).includes('/1003/participants')
        ? new Response('{}', { status: 404 })
        : fetch(input, init)) as typeof globalThis.fetch
    await runReconcile(syncOptions(base))
    expect(await issues(base)).toEqual([])
  })
})
