import type { FilterGroup, ListCount, SavedFilterResponse } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { BulkAction } from '../bulk/registry.ts'
import type { BulkJobSummary } from '../bulk/routes.ts'
import type { DealsPage, DealTotals, PipelineAggregates } from '../deals/board.ts'
import { archiveDeals, DEAL_BULK_REGISTRY } from '../deals/bulk.ts'
import type { SignedInUser } from '../testing/api-harness.ts'
import { bulkOperations } from '../testing/bulk.ts'
import { type DealList, startDealList } from '../testing/deal-list-seed.ts'

// Условия по телефону и email контакта, вебинару, UTM Content и UTM Term заявки (тикет
// crm-filters/43) на настоящем PostgreSQL, API ходит ролью приложения. Главное — утечки: контакт
// вне охвата читателя не отвечает ни одному условию по телефону и email ни в списке, ни в канбане,
// ни в счётчике, ни в итогах, ни в массовом действии, ни в выгрузке. Вебинар и метки заявки видит
// каждый, кто видит сделку. Номера, адреса и имена выдуманные.

const q = (value: unknown) => encodeURIComponent(JSON.stringify(value))

/** Сделки сида: чей контакт. Все сделки видят все четыре читателя. */
const DEALS = ['mine', 'foreign', 'mates', 'trashed', 'bare'] as const
type Deal = (typeof DEALS)[number]

type Reader = 'admin' | 'own' | 'team' | 'blind'

describe('условия по телефону, email и заявке', () => {
  let s: DealList
  let operations: ReturnType<typeof bulkOperations>
  const ids = {} as Record<Deal, string>
  const contacts = {} as Record<Deal, string>
  /** Записи, до которых дошло массовое действие; самих сделок проба не меняет. */
  let touched: string[] = []
  const probe: BulkAction = {
    ...archiveDeals,
    apply: async (_trx, id) => {
      touched.push(id)
    },
  }

  const user = (reader: Reader): SignedInUser => s[reader]
  const nameOf = (id: string) => DEALS.find((deal) => ids[deal] === id) ?? id
  const names = (list: readonly string[]) => list.map(nameOf).sort()

  beforeAll(async () => {
    s = await startDealList('alpi_test_contact_keys')
    operations = bulkOperations(s.h, [...DEAL_BULK_REGISTRY, ['deals.archive', probe]], s.project)
    const seeds: Record<Deal, Parameters<DealList['contact']>[0]> = {
      mine: {
        createdBy: s.own.id,
        phones: ['+380670001101', '+38 (050) 000-22-02', '067 000 77 07 доб. 12'],
        emails: ['olena@example.com', 'olena.druga@example.org'],
      },
      foreign: {
        createdBy: s.admin.id,
        phones: ['+380670003303', '+380500004404', '8 (067) 000-88-08'],
        emails: ['taras@example.com', 'taras.druhyi@example.org'],
      },
      mates: { createdBy: s.mate.id, phones: ['+380670005505'], emails: ['mate@example.com'] },
      trashed: {
        createdBy: s.own.id,
        phones: ['+380670006606', '067 000 99 09 доб. 3'],
        emails: ['trash@example.com'],
      },
      bare: { createdBy: s.own.id },
    }
    for (const deal of DEALS) {
      contacts[deal] = await s.contact(seeds[deal])
      ids[deal] = await s.deal({
        title: `Угода ${deal}`,
        owner: deal === 'mates' ? s.mate.id : s.admin.id,
        contact: contacts[deal],
        registrations:
          deal === 'bare'
            ? []
            : [
                {
                  webinar: `Вебінар ${deal}`,
                  utmContent: `banner-${deal}`,
                  utmTerm: `kurs-${deal}`,
                },
                // Условие смотрит любую заявку сделки, а не только последнюю.
                { webinar: 'Повторний' },
              ],
      })
    }
    // Живая сделка с контактом в корзине — так её оставляет перенос из Pipedrive.
    await s.h.owner
      .updateTable('contact')
      .set({ deleted_at: new Date() })
      .where('id', '=', contacts.trashed)
      .execute()
    // Такие же номер, адрес и вебинар в другом проекте: ни один читатель их не видит.
    await s.deal({
      title: 'Угода іншого проєкту',
      owner: s.admin.id,
      projectId: s.otherProject,
      contact: await s.contact({
        createdBy: s.admin.id,
        projectId: s.otherProject,
        phones: ['+380670001101'],
        emails: ['olena@example.com'],
      }),
      registrations: [{ webinar: 'Вебінар mine', utmContent: 'banner-mine', utmTerm: 'kurs-mine' }],
    })
  }, 180_000)

  afterAll(async () => {
    await s?.h.stop()
  })

  /** Сделки, которые отдают условию все пути чтения; расхождение между путями — ошибка. */
  async function found(reader: Reader, condition: object): Promise<Deal[]> {
    const who = user(reader)
    const label = `${reader} ${JSON.stringify(condition)}`
    const filter = { and: [condition] }
    const query = `status=any&archived=any&filter=${q(filter)}`

    const list = await s.json<DealsPage>(who, `/deals?${query}&limit=100`)
    const listed = names(list.data.map((deal) => deal.id))

    const kanban = await s.json<DealsPage>(
      who,
      `/deals?${query}&view=kanban&pipeline=${s.pipeline}&limit=100`,
    )
    expect(names(kanban.data.map((deal) => deal.id)), `${label}: канбан`).toEqual(listed)

    const count = await s.json<ListCount>(who, `/deals/count?${query}`)
    expect(count.count, `${label}: счётчик`).toBe(listed.length)

    const totals = await s.json<DealTotals>(who, `/deals/totals?${query}`)
    expect(totals.count, `${label}: итог`).toBe(listed.length)
    expect(totals.sums.EUR ?? 0, `${label}: сумма`).toBe(listed.length * 100)

    const aggregates = await s.json<PipelineAggregates>(
      who,
      `/pipelines/${s.pipeline}/aggregates?${query}`,
    )
    expect(
      aggregates.stages.reduce((sum, stage) => sum + stage.count, 0),
      `${label}: колонки канбана`,
    ).toBe(listed.length)

    const csv = await s.text(who, `/deals/export.csv?${query}&columns=title`)
    expect(csv.trimEnd().split('\r\n').slice(1).sort(), `${label}: выгрузка`).toEqual(
      listed.map((deal) => `Угода ${deal}`).sort(),
    )

    touched = []
    // Тот же запрос, что шлёт общее окно массовых действий (bulk-window.tsx) для «всех по фильтру».
    const started = await who.call(operations.app, 'POST', '/v1/bulk-jobs', {
      project: s.project,
      body: { action: 'deals.archive', selection: { filter } },
    })
    const job = JSON.parse(await started.text()) as BulkJobSummary
    expect(started.status, `${label}: ${JSON.stringify(job)}`).toBe(202)
    await operations.run(job.id)
    expect(names(touched), `${label}: массовое действие`).toEqual(listed)
    // Ход и журнал ошибок в окне: чужой контакт не виден и там — ни числом, ни названием записи.
    expect(await operations.details(who, job.id), `${label}: окно операции`).toMatchObject({
      status: 'done',
      total: listed.length,
      processed: listed.length,
      failed: 0,
      errors: [],
    })
    return listed as Deal[]
  }

  const phone = (value: string) => ({ field: 'contact.phone', op: 'contains', value })
  const email = (op: string, value: string) => ({ field: 'contact.email', op, value })

  it('телефон: цифры любого номера контакта, без пробелов, скобок и «+»', async () => {
    for (const [value, expected] of [
      ['+380670001101', ['mine']],
      ['380 (67) 000-11', ['mine']],
      ['067 000 11', ['mine']],
      ['1101', ['mine']],
      // Второй номер, записан со скобками и дефисами.
      ['0500002202', ['mine']],
      ['(050) 000', ['foreign', 'mine']],
      // Полный номер с лишним нулём — как в быстром поиске (phoneQuery).
      ['+380 (067) 000-11-01', ['mine']],
      // Номер с добавочным и номер с восьмёркой хранятся без кода страны.
      ['067 000 77 07', ['mine']],
      ['067 000 88 08', ['foreign']],
      ['999999', []],
    ] as [string, Deal[]][]) {
      expect(await found('admin', phone(value)), value).toEqual(expected)
    }
  }, 120_000)

  it('email: часть любого адреса и адрес целиком, без учёта регистра; знаки LIKE — буквально', async () => {
    for (const [condition, expected] of [
      [email('contains', 'OLENA'), ['mine']],
      [email('contains', 'druga@'), ['mine']],
      [email('contains', '@example.org'), ['foreign', 'mine']],
      [email('eq', 'olena.druga@example.org'), ['mine']],
      [email('eq', 'olena@example'), []],
      [email('contains', 'o%a'), []],
      [email('contains', '_lena'), []],
    ] as [object, Deal[]][]) {
      expect(await found('admin', condition), JSON.stringify(condition)).toEqual(expected)
    }
  }, 120_000)

  it('«є» и «немає»: хотя бы один номер или адрес', async () => {
    for (const field of ['contact.phone', 'contact.email']) {
      expect(await found('admin', { field, op: 'not_empty' })).toEqual(['foreign', 'mates', 'mine'])
      expect(await found('admin', { field, op: 'empty' })).toEqual(['bare'])
    }
  }, 120_000)

  it('вебинар, UTM Content и UTM Term: любая заявка сделки, те же операторы, что у UTM Campaign', async () => {
    for (const [field, value] of [
      ['webinar', 'вебінар mine'],
      ['utmContent', 'BANNER-mine'],
      ['utmTerm', 'kurs-mine'],
    ]) {
      const of = (op: string, v?: string) => ({ field: `registration.${field}`, op, value: v })
      expect(await found('admin', of('contains', value))).toEqual(['mine'])
      expect(await found('admin', of('eq', value))).toEqual(['mine'])
      expect(await found('admin', of('not_empty'))).toEqual(['foreign', 'mates', 'mine', 'trashed'])
    }
    expect(
      await found('admin', { field: 'registration.webinar', op: 'eq', value: 'Повторний' }),
    ).toEqual(['foreign', 'mates', 'mine', 'trashed'])
  }, 120_000)

  describe('утечки: чужой контакт не находится ни одним путём', () => {
    /** Условие, которому отвечает только контакт сделки `deal`. */
    const conditionsOf = {
      foreign: [
        phone('380670003303'),
        phone('0500004404'),
        // Полный номер ищется двумя вариантами цифр: чужой контакт не отвечает ни одному.
        phone('+380 (067) 000-33-03'),
        phone('067 000 88 08'),
        email('contains', 'taras'),
        email('eq', 'taras.druhyi@example.org'),
      ],
      mates: [phone('380670005505'), email('eq', 'mate@example.com')],
      trashed: [
        phone('380670006606'),
        phone('+380 (067) 000-66-06'),
        phone('067 000 99 09'),
        email('eq', 'trash@example.com'),
      ],
      mine: [phone('380670001101'), email('eq', 'olena@example.com')],
    } satisfies Partial<Record<Deal, object[]>>
    const sees: Record<Reader, Deal[]> = {
      admin: ['foreign', 'mates', 'mine'],
      own: ['mine'],
      team: ['mates'],
      blind: [],
    }

    it.each(['admin', 'own', 'team', 'blind'] as const)(
      '%s',
      async (reader) => {
        // Сделки видны все: пустой ответ ниже — из-за контакта, а не из-за сделки.
        const all = await s.json<DealsPage>(user(reader), '/deals?status=any&limit=100')
        expect(names(all.data.map((deal) => deal.id))).toEqual([...DEALS].sort())
        for (const [deal, conditions] of Object.entries(conditionsOf)) {
          const expected = sees[reader].includes(deal as Deal) ? [deal] : []
          for (const condition of conditions) {
            expect(await found(reader, condition), JSON.stringify(condition)).toEqual(expected)
          }
        }
      },
      240_000,
    )

    it('«немає» не выдаёт чужой контакт: у него не видно, есть ли номер', async () => {
      for (const field of ['contact.phone', 'contact.email']) {
        expect(await found('own', { field, op: 'empty' })).toEqual(['bare'])
        expect(await found('own', { field, op: 'not_empty' })).toEqual(['mine'])
        expect(await found('team', { field, op: 'empty' })).toEqual([])
        expect(await found('blind', { field, op: 'empty' })).toEqual([])
      }
    }, 120_000)

    it('вебинар и метки видит каждый, кто видит сделку; телефон и email того же контакта — нет', async () => {
      const conditions = (deal: Deal) => [
        { field: 'registration.webinar', op: 'contains', value: deal },
        { field: 'registration.utmContent', op: 'eq', value: `banner-${deal}` },
        { field: 'registration.utmTerm', op: 'eq', value: `kurs-${deal}` },
      ]
      for (const reader of ['admin', 'own', 'team', 'blind'] as const) {
        for (const deal of ['foreign', 'trashed'] as const) {
          for (const condition of conditions(deal)) {
            expect(await found(reader, condition), JSON.stringify(condition)).toEqual([deal])
          }
        }
        expect(await found(reader, { field: 'registration.utmTerm', op: 'empty' })).toEqual([
          'bare',
        ])
      }
      // Условия складываются: заявка сделку показала, номер её контакта — по-прежнему скрыт.
      const both = async (reader: Reader, value: string) => {
        const filter = { and: [...conditions('foreign'), phone(value)] }
        return (
          await s.json<ListCount>(user(reader), `/deals/count?status=any&filter=${q(filter)}`)
        ).count
      }
      expect(await both('admin', '380670003303')).toBe(1)
      for (const reader of ['own', 'team', 'blind'] as const) {
        expect(await both(reader, '380670003303'), reader).toBe(0)
      }
    }, 240_000)

    it('общий сохранённый фильтр по телефону показывает каждому только его контакты', async () => {
      const res = await s.admin.api('POST', '/v1/filters', {
        project: s.project,
        body: {
          type: 'deals',
          name: 'Номери 067',
          visibility: 'project',
          conditions: { and: [phone('380670')] },
        },
      })
      const saved = JSON.parse(await res.text()) as SavedFilterResponse
      expect(res.status, JSON.stringify(saved)).toBe(201)
      for (const reader of ['admin', 'own', 'team', 'blind'] as const) {
        const path = `status=any&filter_id=${saved.id}`
        const list = await s.json<DealsPage>(user(reader), `/deals?${path}`)
        expect(names(list.data.map((deal) => deal.id)), reader).toEqual(sees[reader])
        const count = await s.json<ListCount>(user(reader), `/deals/count?${path}`)
        expect(count.count, reader).toBe(sees[reader].length)
      }
    })

    it('список контактов: свой охват списка; без права — 403', async () => {
      const list = async (reader: Reader, condition: object) => {
        const path = `filter=${q({ and: [condition] })}`
        const page = await s.json<{ data: { id: string }[] }>(
          user(reader),
          `/contacts/list?${path}`,
        )
        const count = await s.json<ListCount>(user(reader), `/contacts/count?${path}`)
        expect(count.count).toBe(page.data.length)
        return page.data.map((c) => DEALS.find((deal) => contacts[deal] === c.id)).sort()
      }
      const any = { field: 'phone', op: 'contains', value: '067 000' }
      expect(await list('admin', any)).toEqual(['foreign', 'mates', 'mine'])
      expect(await list('own', any)).toEqual(['mine'])
      expect(await list('team', any)).toEqual(['mates'])
      expect(await list('own', { field: 'email', op: 'eq', value: 'taras@example.com' })).toEqual(
        [],
      )
      expect(await list('admin', { field: 'email', op: 'empty' })).toEqual(['bare'])
      await s.text(s.blind, `/contacts/list?filter=${q({ and: [any] })}`, 403)
    })

    it('организации и задачи: условие по телефону контакта — тоже только в охвате', async () => {
      const organization = await s.h.owner
        .insertInto('organization')
        .values({ project_id: s.project, name: 'ТОВ «Вигадка»' })
        .returning('id')
        .executeTakeFirstOrThrow()
      await s.h.owner
        .updateTable('contact')
        .set({ organization_id: organization.id })
        .where('id', '=', contacts.foreign)
        .execute()
      const filter: FilterGroup = {
        and: [{ field: 'contact.phone', op: 'contains', value: '380670003303' }],
      }
      const total = async (who: SignedInUser) =>
        (await s.json<{ data: unknown[] }>(who, `/organizations/list?filter=${q(filter)}`)).data
          .length
      expect(await total(s.admin)).toBe(1)
      expect(await total(s.own)).toBe(0)
      expect(await total(s.blind)).toBe(0)
    })
  })

  it('телефон без цифр и незнакомый оператор — 400, а не «все сделки»', async () => {
    for (const condition of [
      phone('+'),
      phone('олена'),
      { field: 'contact.phone', op: 'eq', value: '067' },
      { field: 'contact.email', op: 'starts_with', value: 'a' },
    ]) {
      await s.text(s.admin, `/deals?filter=${q({ and: [condition] })}`, 400)
    }
  })
})
