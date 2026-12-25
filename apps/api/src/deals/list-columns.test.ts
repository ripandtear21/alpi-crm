import { withProject } from '@alpi/db'
import {
  DEAL_REGISTRATION_COLUMNS,
  dealProductsText,
  dealRegistrationField,
  fullPermissions,
  LIST_COLUMNS,
} from '@alpi/shared'
import { type KyselyPlugin, PostgresQueryCompiler } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import type { SignedInUser } from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import { type DealList, startDealList } from '../testing/deal-list-seed.ts'
import { problemOf } from '../testing/problem.ts'
import { zonesOf } from '../time-zone/zones.ts'
import { type BoardDeal, type DealsPage, listDealsPage } from './board.ts'

// Колонки «дата закриття», «Час оновлення», товары и последняя заявка в списке сделок и выгрузка
// всех колонок списка (тикет crm-filters/43) на настоящем PostgreSQL, API ходит ролью приложения.
// Вебинар и метки видит каждый, кто видит сделку; телефон и email чужого контакта — нет. Данные
// выдуманные.

const REGISTRATIONS = DEAL_REGISTRATION_COLUMNS.join(',')

describe('колонки и выгрузка списка сделок', () => {
  let s: DealList
  let mine: string
  let foreign: string
  let plain: string

  beforeAll(async () => {
    s = await startDealList('alpi_test_deal_list_columns')
    const own = await s.contact({
      createdBy: s.own.id,
      phones: ['+380670001101'],
      emails: ['olena@example.com'],
    })
    const other = await s.contact({
      createdBy: s.admin.id,
      phones: ['+380670003303'],
      emails: ['taras@example.com'],
    })
    mine = await s.deal({
      title: 'Колонки 1',
      owner: s.admin.id,
      contact: own,
      expectedCloseDate: '2026-12-31',
      products: ['Курс Б', 'Курс А', 'Курс Б'],
      registrations: [
        {
          webinar: 'Перший вебінар',
          utmSource: 'google',
          utmTerm: 'kurs',
          createdAt: '2026-11-01T10:00:00Z',
        },
        {
          webinar: 'Другий вебінар',
          utmSource: 'facebook',
          utmMedium: 'cpc',
          utmCampaign: 'zyma',
          utmContent: '=banner',
          utmTerm: 'termin',
          createdAt: '2026-11-02T10:00:00Z',
        },
      ],
    })
    foreign = await s.deal({
      title: 'Колонки 2',
      owner: s.admin.id,
      contact: other,
      registrations: [
        // Более ранняя заявка другого контакта (сделку слили): в колонке — не она.
        {
          contact: own,
          webinar: 'Видимий',
          utmCampaign: 'persha',
          createdAt: '2026-11-01T10:00:00Z',
        },
        { webinar: 'Чужий вебінар', utmSource: 'chuzhe', createdAt: '2026-11-05T10:00:00Z' },
      ],
    })
    plain = await s.deal({ title: 'Колонки 3', owner: s.admin.id, contact: other })
  }, 180_000)

  afterAll(async () => {
    await s?.h.stop()
  })

  async function rows(user: SignedInUser, columns?: string): Promise<BoardDeal[]> {
    const path = `/deals?sort=title:asc${columns === undefined ? '' : `&columns=${columns}`}`
    return (await s.json<DealsPage>(user, path)).data
  }

  /** Строки файла без заголовка: ячейки по колонкам `columns`. */
  async function file(user: SignedInUser, columns: readonly string[]) {
    const text = await s.text(
      user,
      `/deals/export.csv?sort=title:asc&lang=uk&columns=${columns.join(',')}`,
    )
    const [header = [], ...lines] = text
      .trimEnd()
      .split('\r\n')
      .map((line) =>
        [...line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)].map(
          (cell) => cell[1]?.replaceAll('""', '"') ?? cell[2] ?? '',
        ),
      )
    return { text, header, lines }
  }

  it('без columns= товаров и заявки в ответе нет; ожидаемая дата закрытия есть всегда', async () => {
    const list = await rows(s.admin)
    expect(list.map((row) => row.expectedCloseDate)).toEqual(['2026-12-31', null, null])
    for (const row of list) {
      expect(row).not.toHaveProperty('productSummary')
      expect(row).not.toHaveProperty('lastRegistration')
    }
  })

  it('товары: названия без повторов по порядку строк и число строк', async () => {
    const list = await rows(s.admin, 'title,products')
    expect(list.map((row) => row.productSummary)).toEqual([
      { names: ['Курс Б', 'Курс А'], lines: 3 },
      { names: [], lines: 0 },
      { names: [], lines: 0 },
    ])
  })

  it('последняя заявка: только запрошенные поля самой новой', async () => {
    const list = await rows(s.admin, REGISTRATIONS)
    expect(list.map((row) => row.lastRegistration)).toEqual([
      {
        webinar: 'Другий вебінар',
        utmSource: 'facebook',
        utmMedium: 'cpc',
        utmCampaign: 'zyma',
        utmContent: '=banner',
        utmTerm: 'termin',
      },
      // У последней заявки кампании нет: значение прошлой не подставляется.
      expect.objectContaining({
        webinar: 'Чужий вебінар',
        utmSource: 'chuzhe',
        utmCampaign: null,
      }),
      null,
    ])
    expect((await rows(s.admin, 'registration.webinar'))[0]?.lastRegistration).toEqual({
      webinar: 'Другий вебінар',
    })
  })

  it('контакт вне охвата: вебинар и метки видны, телефон и email в той же строке и в файле пустые', async () => {
    const columns = ['title', 'contact.phone', 'contact.email', ...DEAL_REGISTRATION_COLUMNS]
    // В файле за телефоном и email идут остальные номера и адреса (тикет crm-filters/44).
    const inFile = columns.flatMap((column) =>
      column.startsWith('contact.') ? [column, `інші ${column}`] : [column],
    )
    const at = (column: string) => inFile.indexOf(column)
    for (const [user, ownPhone] of [
      [s.own, '+380670001101'],
      [s.team, null],
      [s.blind, null],
    ] as [SignedInUser, string | null][]) {
      const list = await rows(user, columns.join(','))
      expect(list.map((row) => row.id)).toEqual([mine, foreign, plain])
      expect(list.map((row) => row.lastRegistration?.webinar)).toEqual([
        'Другий вебінар',
        'Чужий вебінар',
        undefined,
      ])
      expect(list[1]).toMatchObject({
        contactPhone: null,
        contactEmail: null,
        lastRegistration: { webinar: 'Чужий вебінар', utmSource: 'chuzhe' },
      })
      expect(list[0]?.contactPhone).toBe(ownPhone)

      const { text, lines } = await file(user, columns)
      expect(lines[1]?.[at('registration.webinar')]).toBe('Чужий вебінар')
      expect(lines[1]?.[at('registration.utmSource')]).toBe('chuzhe')
      expect(lines[1]?.[at('contact.phone')]).toBe('')
      expect(lines[1]?.[at('contact.email')]).toBe('')
      expect(lines[0]?.[at('contact.phone')]).toBe(ownPhone ?? '')
      for (const secret of ['380670003303', 'taras@example.com']) {
        expect(JSON.stringify(list)).not.toContain(secret)
        expect(text).not.toContain(secret)
      }
    }
  })

  it('контакт в корзине: заявка видна, телефон и email пустые', async () => {
    const contact = await s.contact({
      createdBy: s.admin.id,
      phones: ['+380670007707'],
      emails: ['koshyk@example.com'],
    })
    const id = await s.deal({
      title: 'Кошик',
      owner: s.admin.id,
      contact,
      registrations: [{ webinar: 'Із кошика' }],
    })
    const row = async () =>
      (await rows(s.admin, 'contact.phone,contact.email,registration.webinar')).find(
        (deal) => deal.id === id,
      )
    expect(await row()).toMatchObject({
      contactPhone: '+380670007707',
      contactEmail: 'koshyk@example.com',
      lastRegistration: { webinar: 'Із кошика' },
    })
    await s.h.owner
      .updateTable('contact')
      .set({ deleted_at: new Date() })
      .where('id', '=', contact)
      .execute()
    expect(await row()).toMatchObject({
      contactPhone: null,
      contactEmail: null,
      lastRegistration: { webinar: 'Із кошика' },
    })
    await s.h.owner.deleteFrom('registration').where('deal_id', '=', id).execute()
    await s.h.owner.deleteFrom('deal').where('id', '=', id).execute()
  })

  it('у каждой колонки списка есть вывод в файле с тем же значением, что на экране', async () => {
    // Заполняем всё, чего сид не ставит, чтобы пустая ячейка означала потерянную колонку.
    const organization = await s.h.owner
      .insertInto('organization')
      .values({
        project_id: s.project,
        name: 'ТОВ «Вигадка»',
        address: 'Київ, вул. Вигадана, 1',
        website: 'https://vyhadka.example',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const label = await s.h.owner
      .insertInto('deal_label')
      .values({ project_id: s.project, name: 'Гарячий', color: 'red', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    await s.h.owner
      .insertInto('deal_label_link')
      .values({
        project_id: s.project,
        deal_id: mine,
        label_id: label.id,
        created_by: s.admin.id,
      })
      .execute()
    const at = '2026-11-10T08:00:00.000Z'
    await s.h.owner
      .updateTable('deal')
      .set({ organization_id: organization.id })
      .where('id', '=', mine)
      .execute()
    const columns = [...LIST_COLUMNS.deals]
    const path = `/deals?status=any&archived=any&sort=title:asc&columns=${columns.join(',')}`
    const row = (await s.json<DealsPage>(s.admin, path)).data[0]
    if (!row) throw new Error('нет сделки')
    const { header, lines } = await file(s.admin, columns)
    // Столбцы файла, которых в списке нет: за причиной проигрыша — комментарий к нему, за телефоном
    // и email — остальные номера и адреса (тикет crm-filters/44).
    const next = new Map([
      ['lostReason', 'Коментар до програшу'],
      ['contact.phone', 'Інші телефони (Контакт)'],
      ['contact.email', 'Інші email (Контакт)'],
    ])
    for (const [i, column] of columns.entries()) {
      const title = next.get(column)
      if (title === undefined) continue
      expect(header.splice(i + 1, 1)).toEqual([title])
      lines[0]?.splice(i + 1, 1)
    }
    const cells = Object.fromEntries(columns.map((column, i) => [column, lines[0]?.[i]]))

    expect(header).toHaveLength(columns.length)
    // Заголовок у каждой свой: ключа колонки или повтора в файле нет.
    expect(new Set(header).size).toBe(columns.length)
    for (const [i, column] of columns.entries()) expect(header[i], column).not.toBe(column)

    const { lastRegistration, productSummary } = row
    const shown: Record<(typeof columns)[number], unknown> = {
      title: row.title,
      pipeline: 'Продажі',
      stage: 'Новий лід',
      status: 'Відкрита',
      amount: row.amount,
      currency: row.currency,
      owner: row.ownerName,
      contact: row.contactName,
      organization: row.organizationName,
      createdAt: row.createdAt,
      stageChangedAt: row.stageChangedAt,
      wonAt: '',
      lostAt: '',
      lostReason: '',
      archivedAt: '',
      nextTask: 'немає задач',
      expectedCloseDate: '2026-12-31',
      updatedAt: row.updatedAt,
      products: productSummary && dealProductsText(productSummary),
      labels: 'Гарячий',
      'contact.phone': row.contactPhone,
      'contact.email': row.contactEmail,
      'organization.address': row.organizationAddress,
      'organization.website': row.organizationWebsite,
      'registration.webinar': lastRegistration?.webinar,
      'registration.utmSource': lastRegistration?.utmSource,
      'registration.utmMedium': lastRegistration?.utmMedium,
      'registration.utmCampaign': lastRegistration?.utmCampaign,
      // Похоже на формулу — в файле с апострофом.
      'registration.utmContent': `'${lastRegistration?.utmContent}`,
      'registration.utmTerm': lastRegistration?.utmTerm,
    }
    for (const column of columns) {
      expect(cells[column], column).toBe(String(shown[column]))
      // Экран это значение получил: undefined в `shown` — потерянная колонка списка.
      expect(shown[column], column).not.toBeUndefined()
      const field = dealRegistrationField(column)
      if (field) expect(lastRegistration?.[field], column).toBeTruthy()
    }
    expect(cells['contact.phone']).toBe('+380670001101')

    // Закрытая сделка: даты и причина — тоже на месте.
    await s.h.owner
      .updateTable('deal')
      .set({ status: 'lost', lost_at: at, lost_reason_text: 'Дорого', archived_at: at })
      .where('id', '=', plain)
      .execute()
    const lost = await s.text(
      s.admin,
      `/deals/export.csv?status=lost&archived=any&columns=status,lostAt,lostReason,archivedAt`,
    )
    expect(lost.trimEnd().split('\r\n')[1]).toMatch(new RegExp(`^Програна,${at},Дорого,.*,${at}$`))
  })

  describe('остальные номера и email контакта в файле (тикет crm-filters/44)', () => {
    const COLUMNS = ['title', 'contact.phone', 'contact.email']
    const FULL = [
      'Номери 1',
      '+380670004401 доб. 12',
      "'+38 (050) 000-44-02, +380.67.000.44.03",
      'persha@example.com',
      "'+druha@example.com",
    ]
    /** Все данные контакта сделки «Номери 1»: их нет там, где контакт закрыт. */
    const SECRETS = ['0004401', '000-44-02', '000.44.03', 'persha@', 'druha@']
    const deals: string[] = []
    let contact: string

    beforeAll(async () => {
      contact = await s.contact({
        createdBy: s.own.id,
        phones: ['+380670004401 доб. 12', '+380.67.000.44.03', '+38 (050) 000-44-02'],
        emails: ['persha@example.com', '+druha@example.com'],
      })
      const risky = await s.contact({
        createdBy: s.admin.id,
        phones: ['0670004501', '+380670004503;=1+1', '+380-67-000-45-02'],
      })
      for (const [title, id] of [
        ['Номери 1', contact],
        ['Номери 2', risky],
        ['Номери 3', risky],
      ] as const) {
        deals.push(await s.deal({ title, owner: s.admin.id, contact: id }))
      }
      await s.h.owner
        .updateTable('deal')
        .set({ primary_contact_id: null })
        .where('id', '=', deals[2] ?? '')
        .execute()
    }, 60_000)

    afterAll(async () => {
      await s.h.owner.deleteFrom('deal').where('id', 'in', deals).execute()
    })

    const ours = (lines: string[][]) => lines.filter((line) => line[0]?.startsWith('Номери'))

    it('три номера и два email; формула и номер-выражение — с апострофом; без контакта — пусто', async () => {
      const { header, lines } = await file(s.admin, COLUMNS)
      expect(header).toEqual([
        'Назва',
        'Телефон (Контакт)',
        'Інші телефони (Контакт)',
        'Email (Контакт)',
        'Інші email (Контакт)',
      ])
      expect(ours(lines)).toEqual([
        FULL,
        ['Номери 2', '0670004501', "'+380-67-000-45-02, '+380670004503;'=1+1", '', ''],
        ['Номери 3', '', '', '', ''],
      ])
      const ru = await s.text(s.admin, `/deals/export.csv?lang=ru&columns=${COLUMNS.join(',')}`)
      expect(ru.split('\r\n')[0]).toBe(
        'Название,Телефон (Контакт),Остальные телефоны (Контакт),Email (Контакт),Остальные email (Контакт)',
      )
    })

    it('не выбрана колонка телефона или email — нет и остальных', async () => {
      const phones = await file(s.admin, ['title', 'contact.phone'])
      expect(ours(phones.lines)[0]).toEqual(FULL.slice(0, 3))
      expect(phones.text).not.toContain('druha@')
      const emails = await file(s.admin, ['title', 'contact.email'])
      expect(ours(emails.lines)[0]).toEqual([FULL[0], ...FULL.slice(3)])
      expect(emails.text).not.toContain('44.03')
      const none = await file(s.admin, ['title', 'contact'])
      for (const secret of SECRETS) expect(none.text).not.toContain(secret)
    })

    it('контакт, закрытый для роли, — пусто: охват «свои», «команда», нет права на контакты', async () => {
      expect(ours((await file(s.own, COLUMNS)).lines)).toEqual([
        FULL,
        ['Номери 2', '', '', '', ''],
        ['Номери 3', '', '', '', ''],
      ])
      for (const user of [s.team, s.blind]) {
        const { text, lines } = await file(user, COLUMNS)
        expect(ours(lines)[0]).toEqual(['Номери 1', '', '', '', ''])
        for (const secret of SECRETS) expect(text).not.toContain(secret)
      }
    })

    it('основной номер и email сменили между чтением основной колонки и перечня — без повтора и пропажи', async () => {
      const main = async (phone: string, email: string) => {
        for (const is_primary of [false, true]) {
          let phones = s.h.owner
            .updateTable('contact_phone')
            .set({ is_primary })
            .where('contact_id', '=', contact)
          let emails = s.h.owner
            .updateTable('contact_email')
            .set({ is_primary })
            .where('contact_id', '=', contact)
          if (is_primary) {
            phones = phones.where('phone', '=', phone)
            emails = emails.where('email', '=', email)
          }
          await phones.execute()
          await emails.execute()
        }
      }
      const compiler = new PostgresQueryCompiler()
      const reads = new Set<string>()
      let changed = 0
      // Основную колонку читает запрос контактов с подзапросом номера: сразу после него — смена.
      const plugin: KyselyPlugin = {
        transformQuery({ node, queryId }) {
          const { sql } = compiler.compileQuery(node, queryId)
          if (/"contact_phone" x[\s\S]* from "contact"/.test(sql)) reads.add(queryId.queryId)
          return node
        },
        async transformResult({ queryId, result }) {
          if (reads.has(queryId.queryId) && changed++ === 0) {
            await main('+38 (050) 000-44-02', '+druha@example.com')
          }
          return result
        },
      }
      const app = createApp({ auth: s.h.auth, db: s.h.appDb.withPlugin(plugin) })
      try {
        const res = await s.admin.call(
          app,
          'GET',
          `/v1/deals/export.csv?sort=title:asc&columns=${COLUMNS.join(',')}`,
          { project: s.project },
        )
        const text = await res.text()
        expect(res.status, text).toBe(200)
        expect(changed).toBe(1)
        expect(text.split('\r\n')).toContain(
          `Номери 1,+380670004401 доб. 12,"'+38 (050) 000-44-02, +380.67.000.44.03",persha@example.com,'+druha@example.com`,
        )
      } finally {
        await main('+380670004401 доб. 12', 'persha@example.com')
      }
    })

    it('ключу API выгрузка закрыта при любой роли', async () => {
      const role = await createRole(s.h, s.project, fullPermissions())
      const key = await createApiKey(s.h, s.admin, s.project, role)
      const res = await key.api('GET', `/v1/deals/export.csv?columns=${COLUMNS.join(',')}`)
      expect(res.status).toBe(403)
      expect(await problemOf(res)).toEqual({ code: 'API_KEY_NOT_ALLOWED' })
    })

    it('контакт в корзине — пусто', async () => {
      const trash = (deleted_at: Date | null) =>
        s.h.owner.updateTable('contact').set({ deleted_at }).where('id', '=', contact).execute()
      await trash(new Date())
      const { text } = await file(s.admin, COLUMNS)
      await trash(null)
      expect(text).toContain('Номери 1,,,,')
      for (const secret of SECRETS) expect(text).not.toContain(secret)
    })

    it('выгрузка контактов: телефон с добавочным — без апострофа', async () => {
      const text = await s.text(s.own, '/contacts/export.csv?columns=phone')
      expect(text.split('\r\n')).toContain('+380670004401 доб. 12')
    })
  })

  it('незнакомая колонка — отказ с её названием, а не пустой столбец', async () => {
    for (const path of ['/deals', '/deals/export.csv']) {
      const res = await s.admin.api('GET', `/v1${path}?columns=title,vebinar`, {
        project: s.project,
      })
      expect(res.status, path).toBe(400)
      expect(await problemOf(res), path).toMatchObject({
        code: 'INVALID_DEAL',
        details: { path: 'columns', message: 'незнакомая колонка «vebinar»' },
      })
    }
  })

  it('товары и заявка — по одному запросу на страницу, сколько бы ни было строк', async () => {
    let queries = 0
    const counting = s.h.appDb.withPlugin({
      transformQuery: (args) => {
        queries += 1
        return args.node
      },
      transformResult: async (args) => args.result,
    })
    const run = (limit: number, columns: string[]) =>
      withProject(counting, s.project, async (trx) => {
        queries = 0
        const page = await listDealsPage(
          {
            db: trx,
            projectId: s.project,
            actorId: s.admin.id,
            permissions: fullPermissions(),
            scope: { read: 'all', write: 'all' },
            viewer: { userId: s.admin.id, teamUserIds: [], pipelines: 'all' },
          },
          { status: 'any', archived: 'any', custom: [], zones: zonesOf('Europe/Kyiv', null) },
          { limit, sort: { column: 'title', direction: 'asc' }, columns },
        )
        return { rows: page.data.length, queries }
      })
    const columns = ['products', ...DEAL_REGISTRATION_COLUMNS]
    const none = await run(3, ['title'])
    const one = await run(1, columns)
    const three = await run(3, columns)
    expect([one.rows, three.rows]).toEqual([1, 3])
    expect(three.queries).toBe(one.queries)
    expect(three.queries).toBe(none.queries + 2)
  })
})
