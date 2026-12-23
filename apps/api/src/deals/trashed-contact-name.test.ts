import { fullPermissions, hasPhoneOrEmail, NAMELESS } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import type { BoardDeal, DealsPage } from './board.ts'

// Имя и свои поля контакта в корзине в списке сделок (тикет crm-integrations-api/22): имя с
// телефоном или email — «Без імені», поля типов «телефон» и «email» пусты; сортировка по
// контакту и её курсор закрытое имя не выдают. Контакт удаляется и восстанавливается настоящими
// маршрутами, а сделка с ним остаётся живой, как после переноса из Pipedrive: основной контакт
// ставится служебным подключением. Телефоны и email — выдуманные.
//
// Порядок разных имён задаёт локаль базы, поэтому тесты сортировки его не ждут. Место «Без імені»
// показывает живой контакт с таким именем: закрытые стоят вместе с ним, между собой — по id.

type Client = (path: string) => Promise<Response>
type Direction = 'asc' | 'desc'

interface ContactSeed {
  first: string
  last?: string
  custom?: Record<string, string>
  trashed?: boolean
}

/** Значение и id из курсора страницы. */
const decoded = (cursor: string) =>
  JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { v: string | null; id: string }

const encoded = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')

describe('имя и свои поля контакта из корзины в списке сделок', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string
  let clients: [name: string, client: Client][]
  /** `contact.custom.<код>` полей: телефон, email, текст. */
  const CUSTOM = 'contact.custom.dod_tel,contact.custom.dod_email,contact.custom.misto'
  let counter = 0

  const session: Client = (path) => admin.api('GET', path, { project })

  async function read(res: Response, status = 200): Promise<string> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return text
  }

  /** Своя воронка со сделками общей очереди — по одной на контакт из `seeds`, «Угода 1», 2… */
  async function scenario(seeds: readonly ContactSeed[]) {
    const n = ++counter
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: project, code: `tcn${n}`, name: `Воронка ${n}`, position: 100 + n })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: pipeline.id, name: 'Етап', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const contacts: string[] = []
    const deals: string[] = []
    for (const [index, seed] of seeds.entries()) {
      const contact = await h.owner
        .insertInto('contact')
        .values({
          project_id: project,
          first_name: seed.first,
          last_name: seed.last ?? null,
          custom: JSON.stringify(seed.custom ?? {}),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      if (seed.trashed) {
        await read(await admin.api('DELETE', `/v1/contacts/${contact.id}`, { project }), 204)
      }
      const deal = await h.owner
        .insertInto('deal')
        .values({
          project_id: project,
          title: `Угода ${index + 1}`,
          pipeline_id: pipeline.id,
          stage_id: stage.id,
          primary_contact_id: contact.id,
          owner_id: null,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      contacts.push(contact.id)
      deals.push(deal.id)
    }
    return { pipeline: `pipeline=${pipeline.id}`, contacts, deals }
  }

  async function list(client: Client, query: string) {
    const text = await read(await client(`/v1/deals?${query}`))
    return { text, ...(JSON.parse(text) as DealsPage) }
  }

  /** Все страницы сортировки по контакту: строки, курсоры и тексты ответов. */
  async function pages(client: Client, pipeline: string, direction: Direction, limit: number) {
    const rows: BoardDeal[] = []
    const cursors: string[] = []
    let text = ''
    let next: string | null = null
    do {
      const cursor: string = next ? `&cursor=${encodeURIComponent(next)}` : ''
      const page = await list(
        client,
        `${pipeline}&sort=contact:${direction}&limit=${limit}${cursor}`,
      )
      rows.push(...page.data)
      text += page.text
      next = page.next_cursor
      if (next) cursors.push(next)
      expect(rows.length).toBeLessThan(200)
    } while (next)
    return { rows, cursors, text }
  }

  /**
   * Сортировка по контакту в обе стороны страницами по `limit`: каждая сделка из `deals` ровно
   * один раз, обратный порядок — зеркало прямого, значение курсора — имя, показанное у последней
   * строки страницы. При `limit` 1 так проверено значение сортировки каждой строки: последней
   * строке прямого порядка курсора нет, но в обратном она первая. Возвращает прямой порядок.
   */
  async function sorted(client: Client, pipeline: string, deals: readonly string[], limit = 1) {
    const asc = await pages(client, pipeline, 'asc', limit)
    const desc = await pages(client, pipeline, 'desc', limit)
    expect(asc.rows.map((row) => row.id).sort()).toEqual([...deals].sort())
    expect(desc.rows.map((row) => row.id)).toEqual(asc.rows.map((row) => row.id).reverse())
    for (const { rows, cursors } of [asc, desc]) {
      const lastRows = rows.filter((_, i) => (i + 1) % limit === 0 && i + 1 < rows.length)
      expect(cursors.map(decoded)).toEqual(
        lastRows.map((row) => expect.objectContaining({ v: row.contactName, id: row.id })),
      )
    }
    return { rows: asc.rows, text: asc.text + desc.text }
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_deals_trashed_contact_name')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Проєкт')).id
    const group = JSON.parse(
      await read(
        await admin.api('POST', '/v1/field-groups', {
          project,
          body: { entity: 'contact', nameUk: 'Про клієнта' },
        }),
        201,
      ),
    ) as { id: string }
    for (const [code, nameUk, type] of [
      ['dod_tel', 'Додатковий телефон', 'phone'],
      ['dod_email', 'Додатковий email', 'email'],
      ['misto', 'Місто', 'text'],
    ] as const) {
      const body = { groupId: group.id, nameUk, code, type }
      await read(await admin.api('POST', '/v1/fields', { project, body }), 201)
    }
    const full = await createApiKey(
      h,
      admin,
      project,
      await createRole(h, project, fullPermissions()),
    )
    // Охват контактов «свои»: контакты сделок общей очереди в него входят, и в корзине тоже.
    const own = fullPermissions()
    own.scopes.contacts = { read: 'own', write: 'own' }
    const ownContacts = await createApiKey(h, admin, project, await createRole(h, project, own))
    clients = [
      ['сессия, охват «все»', session],
      ['ключ, охват «все»', (path) => full.api('GET', path)],
      ['ключ, охват контактов «свои»', (path) => ownContacts.api('GET', path)],
    ]
  }, 180_000)

  afterAll(async () => {
    await h?.stop()
  })

  it('имя с телефоном или email — «Без імені» в списке, канбане и CSV; обычное и живое — на месте', async () => {
    const { pipeline } = await scenario([
      { first: '+380670000101', trashed: true },
      { first: 'klient102@example.com', trashed: true },
      // Номер виден только в имени целиком: половина в имени, половина в фамилии.
      { first: 'Іван +38067', last: '0000103', trashed: true },
      { first: 'Олена', last: 'Тестова', trashed: true },
      { first: '+380670000105' },
    ])
    const names = [NAMELESS, NAMELESS, NAMELESS, 'Олена Тестова', '+380670000105']
    const hidden = ['380670000101', 'klient102', '+38067 0000103', '0000103']
    for (const [name, client] of clients) {
      for (const view of ['', '&view=kanban', '&include=contact']) {
        const page = await list(client, `${pipeline}&sort=title:asc${view}`)
        expect(
          page.data.map((row) => row.contactName),
          `${name} ${view}`,
        ).toEqual(names)
        for (const value of hidden) expect(page.text, `${name} ${view}`).not.toContain(value)
      }
    }
    // Выгрузка ключу API закрыта (403), поэтому файл — только сессией.
    for (const sort of ['title', 'contact']) {
      const file = await read(
        await session(`/v1/deals/export.csv?${pipeline}&sort=${sort}:asc&columns=title,contact`),
      )
      expect(file.split(NAMELESS), sort).toHaveLength(4)
      for (const value of ['Олена Тестова', '380670000105']) expect(file, sort).toContain(value)
      for (const value of hidden) expect(file, sort).not.toContain(value)
    }
  })

  it('свои поля типов «телефон» и «email» пусты, поле другого типа и живой контакт — на месте', async () => {
    const values = (n: string) => ({
      dod_tel: `+380500000${n}`,
      dod_email: `dod${n}@example.com`,
      misto: 'Київ',
    })
    const { pipeline } = await scenario([
      { first: 'Олена', custom: values('201'), trashed: true },
      { first: 'Ірина', custom: values('202') },
    ])
    for (const [name, client] of clients) {
      for (const view of ['', '&view=kanban']) {
        const page = await list(client, `${pipeline}&sort=title:asc&columns=title,${CUSTOM}${view}`)
        expect(
          page.data.map((row) => row.contactCustom),
          `${name} ${view}`,
        ).toEqual([{ misto: 'Київ' }, values('202')])
        for (const value of ['+380500000201', 'dod201']) expect(page.text).not.toContain(value)
      }
    }
  })

  it('сортировка по контакту: закрытые имена вместе на месте «Без імені», курсор их не несёт, страницы без пропусков и повторов', async () => {
    const { pipeline, deals } = await scenario([
      { first: '+380670000301', trashed: true },
      { first: 'Анна' },
      { first: 'zahid302@example.com', trashed: true },
      { first: NAMELESS },
      { first: 'Віра', trashed: true },
      { first: 'Яна +380670000303', trashed: true },
      { first: 'Галина' },
    ])
    const nameless = [0, 2, 3, 5].map((index) => deals[index]).sort()
    for (const [name, client] of clients) {
      for (const limit of [1, 2, 50]) {
        const { rows, text } = await sorted(client, pipeline, deals, limit)
        const ids = rows.map((row) => row.id)
        const from = ids.findIndex((id) => nameless.includes(id))
        expect(ids.slice(from, from + nameless.length), `${name} ${limit}`).toEqual(nameless)
        // Девять цифр, а не 38067: пять подряд случайно попадаются в uuid строки.
        expect(text, `${name} ${limit}`).not.toMatch(/380670000|zahid302/)
      }
    }
  })

  it('курсор с любым значением не подбирает закрытое имя; прежний курсор с ним работает', async () => {
    const { pipeline, deals } = await scenario([
      { first: '+380670000401', trashed: true },
      { first: NAMELESS },
    ])
    const none = '00000000-0000-0000-0000-000000000000'
    // Перебор «имя больше значения?»: закрытое имя отвечает так же, как живое «Без імені», и
    // соседние номера не различает.
    const answers = new Map<string, number>()
    for (const v of ['+', '+380670000400', '+380670000401', '+380670000402', '5', 'А']) {
      const cursor = encoded({ s: 'contact:asc', v, id: none })
      const page = await list(session, `${pipeline}&sort=contact:asc&cursor=${cursor}`)
      expect([0, deals.length], v).toContain(page.data.length)
      answers.set(v, page.data.length)
    }
    expect(answers.get('+380670000402')).toBe(answers.get('+380670000400'))
  })

  it('всякое имя, которое закрывает hasPhoneOrEmail, закрыто и в курсоре сортировки', async () => {
    const names = [
      '+1234567',
      '＋１２３４５６７',
      '123456789',
      '٠٦٧١٢٣٤٥٦٧',
      '𝟎𝟔𝟕𝟏𝟐𝟑𝟒𝟓𝟔𝟕',
      '067ー000ー05ー01',
      '(067) 000-05-02',
      '0\n6\n7\n0\n0\n0\n5\n0\n3',
      'Олена, 12.05.2026, тел. 0670000504',
      'a@b.c',
      'Олена <olena505@example.com>',
      '@olena506@example.com',
      'олена@приклад.укр',
      '1@2@3.4',
    ]
    for (const name of names) expect(hasPhoneOrEmail(name), name).toBe(true)
    const { pipeline, deals } = await scenario(names.map((first) => ({ first, trashed: true })))
    const { rows } = await sorted(session, pipeline, deals)
    expect(rows.map((row) => row.contactName)).toEqual(names.map(() => NAMELESS))
  })

  it('обычное имя из корзины с цифрами стоит по самому себе', async () => {
    const names = ['ТОВ Вигадка 12345678', 'Анна @anna']
    const { pipeline, deals } = await scenario(names.map((first) => ({ first, trashed: true })))
    const { rows } = await sorted(session, pipeline, deals)
    expect(rows.map((row) => row.contactName).sort()).toEqual([...names].sort())
  })

  it('после восстановления контакта имя, свои поля и значение сортировки прежние', async () => {
    const custom = { dod_tel: '+380500000601', dod_email: 'dod601@example.com', misto: 'Львів' }
    const first = 'Яна +380670000601'
    const { pipeline, contacts, deals } = await scenario([
      { first, custom, trashed: true },
      { first: NAMELESS },
    ])
    const names = async () =>
      (await sorted(session, pipeline, deals)).rows.map((row) => row.contactName).sort()
    expect(await names()).toEqual([NAMELESS, NAMELESS])
    await read(await admin.api('POST', `/v1/contacts/${contacts[0]}/restore`, { project }))
    expect(await names()).toEqual([NAMELESS, first].sort())
    for (const [name, client] of clients) {
      const page = await list(client, `${pipeline}&sort=title:asc&columns=title,${CUSTOM}`)
      expect(page.data[0], name).toMatchObject({ contactName: first, contactCustom: custom })
    }
  })

  it('GET /v1/openapi.json называет корзину в описаниях contactName и contactCustom', async () => {
    const doc = JSON.parse(await read(await session('/v1/openapi.json'))) as {
      components: { schemas: Record<string, { properties?: Record<string, unknown> }> }
    }
    const properties = doc.components.schemas.DealListItem?.properties
    for (const name of ['contactName', 'contactCustom']) {
      expect(properties?.[name], name).toMatchObject({
        description: expect.stringMatching(/контакта? в корзине/),
      })
    }
  })
})
