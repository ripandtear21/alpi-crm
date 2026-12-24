import { randomInt } from 'node:crypto'
import type { IntakeSourceWithKey, RegistrationAccepted, WebinarViewAccepted } from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { lockContactKeys } from '../contacts/contacts.ts'
import type { RegistrationView } from '../registrations/registrations.ts'
import {
  type ApiHarness,
  ORIGIN,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { handleRegistration } from './journal.ts'

// Заявка принимается всегда (тикет crm-intake/15; решение владельца 2026-12-24, spec.md MVP,
// 13.0.5): неполный и иностранный номер, только имя, пустая заявка; выбор контакта, когда номер
// есть у нескольких; одновременные заявки. Имена, телефоны и email — выдуманные.

const SOURCE = 'Лендінг зими'
const WEBINAR = 'Вебінар зими'
let counter = 0
const eventId = () => `every-${++counter}-${randomInt(1e9)}`
/** 9 цифр украинского мобильного без нуля: `67…`. */
const mobile = () => `67${randomInt(1_000_000, 9_999_999)}`
const fakeEmail = () => `every-${++counter}-${randomInt(1e9)}@example.com`

describe('заявка принимается всегда', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string
  let pipelineId: string
  let source: IntakeSourceWithKey

  const post = (path: string, body: unknown, key = source.key) =>
    h.app.request(`${ORIGIN}/intake/${path}`, {
      method: 'POST',
      headers: { origin: ORIGIN, authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    })

  async function json<T>(res: Response, status: number): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  /** Принятая заявка: у неё есть контакт и сделка. */
  async function register(body: Record<string, unknown>) {
    const answer = await json<RegistrationAccepted>(
      await post('registrations', { event_id: eventId(), ...body }),
      201,
    )
    const { registration_id, contact_id, deal_id } = answer
    if (!registration_id || !contact_id || !deal_id) throw new Error('у заявки нет id')
    return { ...answer, registration_id, contact_id, deal_id }
  }

  async function createContact(body: Record<string, unknown>): Promise<string> {
    const res = await admin.api('POST', '/v1/contacts', {
      project,
      body: { firstName: `Клієнт ${++counter}`, ...body },
    })
    return (await json<{ id: string }>(res, 201)).id
  }

  /** Контакты с одним номером, изменённые в моменты `times`, в том же порядке. */
  async function sharing(
    phone: string,
    times: string[],
    fields: (i: number) => Record<string, unknown> = () => ({}),
  ): Promise<string[]> {
    const ids: string[] = []
    for (const [i, time] of times.entries()) {
      const id = await createContact({ phones: [phone], ...fields(i) })
      await touch(id, time)
      ids.push(id)
    }
    return ids
  }

  const touch = (id: string, time: string) =>
    h.owner
      .updateTable('contact')
      .set({ updated_at: new Date(time) })
      .where('id', '=', id)
      .execute()

  const contactOf = async (id: string) => {
    const row = await h.owner
      .selectFrom('contact')
      .select(['first_name', 'possible_duplicate', 'possible_duplicate_of'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    const phones = await h.owner
      .selectFrom('contact_phone')
      .select('phone')
      .where('contact_id', '=', id)
      .orderBy('is_primary', 'desc')
      .orderBy('phone')
      .execute()
    return {
      name: row.first_name,
      phones: phones.map((r) => r.phone),
      duplicateOf: row.possible_duplicate ? row.possible_duplicate_of : null,
    }
  }

  const titleOf = async (id: string) =>
    (
      await h.owner
        .selectFrom('deal')
        .select('title')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    ).title

  const registrationView = async (id: string) =>
    json<RegistrationView>(await admin.api('GET', `/v1/registrations/${id}`, { project }), 200)

  const journalWarnings = async (registrationId: string) =>
    (
      await h.owner
        .selectFrom('inbound_request')
        .select('warnings')
        .where(sql<string>`result ->> 'registration_id'`, '=', registrationId)
        .executeTakeFirstOrThrow()
    ).warnings

  /** Ждёт, пока `count` запросов к базе встанут в ожидание блокировки. */
  async function waitForLockWait(count = 1) {
    for (let i = 0; i < 400; i++) {
      const { rows } = await sql<{ n: number }>`
        select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock'
      `.execute(h.owner)
      if ((rows[0]?.n ?? 0) >= count) return
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error('запрос не дошёл до ожидания блокировки')
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_intake_accept_every')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Кожна заявка')).id
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: project, code: 'every', name: 'Заявки', position: 100 })
      .returning('id')
      .executeTakeFirstOrThrow()
    pipelineId = pipeline.id
    await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: pipelineId, name: 'Нова', position: 1 })
      .execute()
    source = await json<IntakeSourceWithKey>(
      await admin.api('POST', '/v1/intake-sources', {
        project,
        body: { name: SOURCE, pipelineId },
      }),
      201,
    )
  })

  afterAll(async () => {
    await h?.stop()
  })

  describe('приём', () => {
    const long = `067 ${'1'.repeat(100)}`
    const cases: {
      what: string
      body: Record<string, unknown>
      warnings: string[]
      /** Пометки у самой заявки; по умолчанию — те же. */
      marks?: string[]
      name: string
      phones: string[]
      title: string
      e164?: string
    }[] = [
      {
        what: 'неполный номер без email',
        body: { phone: '067-12', name: 'Петро' },
        warnings: ['PHONE_INVALID'],
        name: 'Петро',
        phones: ['067-12'],
        title: `Петро · ${SOURCE}`,
      },
      {
        what: 'неполный номер без имени: в название сделки номер не идёт',
        body: { phone: '067-13' },
        warnings: ['PHONE_INVALID'],
        name: '067-13',
        phones: ['067-13'],
        title: `Без імені · ${SOURCE}`,
      },
      {
        what: 'иностранный номер без кода страны — не украинский',
        body: { phone: '612 345 678', name: 'Емма' },
        warnings: ['PHONE_INVALID'],
        name: 'Емма',
        phones: ['612 345 678'],
        title: `Емма · ${SOURCE}`,
      },
      {
        what: 'номер с dial_code — международный',
        body: { phone: '612 345 679', dial_code: '+34', name: 'Емма' },
        warnings: [],
        name: 'Емма',
        phones: ['+34612345679'],
        title: `Емма · ${SOURCE}`,
        e164: '+34612345679',
      },
      {
        what: 'украинский номер без кода — контакту как прислан',
        body: { phone: '067 000 11 22', name: 'Олена' },
        warnings: [],
        name: 'Олена',
        phones: ['067 000 11 22'],
        title: `Олена · ${SOURCE}`,
        e164: '+380670001122',
      },
      {
        what: 'верный номер длиннее 15 цифр: столбец заявки его не примет, заявка не теряется',
        body: { phone: '+49 30123456789012', name: 'Ганс' },
        warnings: ['PHONE_INVALID'],
        name: 'Ганс',
        phones: ['+49 30123456789012'],
        title: `Ганс · ${SOURCE}`,
      },
      {
        what: 'номер без цифр',
        body: { phone: 'немає', name: 'Ірина' },
        warnings: ['PHONE_INVALID', 'CONTACT_KEYS_MISSING'],
        name: 'Ірина',
        phones: [],
        title: `Ірина · ${SOURCE}`,
      },
      {
        what: 'номер длиннее 100 знаков',
        body: { phone: long, name: 'Ірина' },
        warnings: ['PHONE_INVALID', 'CONTACT_KEYS_MISSING'],
        name: 'Ірина',
        phones: [],
        title: `Ірина · ${SOURCE}`,
      },
      {
        what: 'только имя',
        body: { name: 'Марія' },
        warnings: ['CONTACT_KEYS_MISSING'],
        name: 'Марія',
        phones: [],
        title: `Марія · ${SOURCE}`,
      },
      {
        what: 'email с опечаткой и без телефона',
        body: { name: 'Марія', email: 'maria@example,com' },
        warnings: ['CONTACT_KEYS_MISSING', 'EMAIL_INVALID'],
        marks: ['CONTACT_KEYS_MISSING'],
        name: 'Марія',
        phones: [],
        title: `Марія · ${SOURCE}`,
      },
      {
        what: 'пустая заявка',
        body: {},
        warnings: ['CONTACT_KEYS_MISSING'],
        name: 'Без імені',
        phones: [],
        title: `Без імені · ${SOURCE}`,
      },
    ]

    it.each(cases)('$what', async ({ body, warnings, marks, name, phones, title, e164 }) => {
      const answer = await register(body)
      expect([answer.contact_created, answer.deal_created]).toEqual([true, true])
      expect(answer.warnings).toEqual(warnings)
      expect(await journalWarnings(answer.registration_id)).toEqual(warnings)
      expect(await contactOf(answer.contact_id)).toEqual({ name, phones, duplicateOf: null })
      expect(await titleOf(answer.deal_id)).toBe(title)
      const view = await registrationView(answer.registration_id)
      expect(view.warnings).toEqual(marks ?? warnings)
      expect([view.phone, view.phoneRaw, view.email]).toEqual([
        e164 ?? null,
        body.phone ?? null,
        body.email ?? null,
      ])
    })

    it('по имени контакт не ищется: две заявки с одним именем без контактов — два контакта', async () => {
      const one = await register({ name: 'Спільне Ім’я' })
      const two = await register({ name: 'Спільне Ім’я' })
      expect(two.contact_id).not.toBe(one.contact_id)
      expect(two.contact_created).toBe(true)
    })

    it('«Без імені» считается пустым именем: следующая заявка с именем его заполняет', async () => {
      const phone = `+380${mobile()}`
      const id = await createContact({ firstName: 'Без імені', phones: [phone] })
      expect((await register({ phone, name: 'Олена' })).contact_id).toBe(id)
      expect((await contactOf(id)).name).toBe('Олена')
    })

    it('имя, поставленное из номера, остаётся «из номера», когда номер записали иначе; имя с номером внутри — имя человека', async () => {
      const digits = mobile()
      const first = await register({ phone: `0${digits}` })
      const id = first.contact_id
      expect((await contactOf(id)).name).toBe(`0${digits}`)
      await json(
        await admin.api('PATCH', `/v1/contacts/${id}`, {
          project,
          body: { phones: [`+380 ${digits}`] },
        }),
        200,
      )
      expect((await register({ phone: `0${digits}`, name: 'Олена' })).contact_id).toBe(id)
      expect((await contactOf(id)).name).toBe('Олена')

      const other = `0${mobile()}`
      const typed = await createContact({ firstName: `Мама ${other}`, phones: [other] })
      await register({ phone: other, name: 'Олена' })
      expect((await contactOf(typed)).name).toBe(`Мама ${other}`)
    })

    it('эмодзи на границе обрезки — в имени, в названии сделки и в поле — заявку не теряет', async () => {
      // Сто первый знак имени — вторая половина эмодзи: jsonb истории такую строку не примет.
      const name = `${'о'.repeat(99)}😀 та ще`
      const phone = `+380${mobile()}`
      const nameless = await createContact({ firstName: 'Без імені', phones: [phone] })
      expect((await register({ phone, name })).contact_id).toBe(nameless)
      expect((await contactOf(nameless)).name).toBe('о'.repeat(99))
      expect((await contactOf((await register({ name })).contact_id)).name).toBe('о'.repeat(99))

      // «Ім’я · » — 7 знаков, название сделки — до 200.
      const deal = await register({ name: 'Анна', form: `${'ф'.repeat(192)}😀` })
      expect(await titleOf(deal.deal_id)).toBe(`Анна · ${'ф'.repeat(192)}`)

      const field = await register({ name: 'Анна', form: `${'ф'.repeat(1999)}😀` })
      expect((await registrationView(field.registration_id)).form).toBe('ф'.repeat(1999))
    })

    it('пустая заявка: повтор event_id, в том числе одновременный, второго контакта и сделки не создаёт', async () => {
      const body = { event_id: eventId() }
      const answers = await Promise.all([post('registrations', body), post('registrations', body)])
      expect(answers.map((res) => res.status).sort()).toEqual([200, 201])
      const third = await post('registrations', body)
      const ids = await Promise.all(
        [...answers, third].map(async (res) => {
          const { registration_id, contact_id, deal_id } =
            (await res.json()) as RegistrationAccepted
          return `${registration_id} ${contact_id} ${deal_id}`
        }),
      )
      expect(new Set(ids).size).toBe(1)
    })

    it('заявка, отклонённая до этого тикета, принимается при повторном проведении строки журнала', async () => {
      const event = eventId()
      const raw = JSON.stringify({ event_id: event, name: 'Стара заявка' })
      const { id } = await h.owner
        .insertInto('inbound_request')
        .values({
          project_id: project,
          channel: 'intake.registration',
          intake_source_id: source.source.id,
          status_code: 400,
          outcome: 'error',
          error_code: 'CONTACT_KEYS_REQUIRED',
          event_id: event,
          body: raw,
          result: null,
          warnings: [],
          replay_of: null,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const intake = { id: source.source.id, projectId: project, pipelineId }
      const answer = await handleRegistration(h.appDb, intake, raw, { replayOf: id })
      expect([answer.status, answer.outcome]).toEqual([201, 'accepted'])
      const again = await handleRegistration(h.appDb, intake, raw, { replayOf: id })
      expect([again.status, again.outcome]).toEqual([200, 'repeat'])
    })
  })

  describe('сделка без контакта (тикет crm-deals/20)', () => {
    const removeContact = async (id: string) =>
      expect((await admin.api('DELETE', `/v1/contacts/${id}?deals=keep`, { project })).status).toBe(
        204,
      )

    it('контакт сняли со сделки: заявка в неё не ложится — новая сделка; вернули — ложится в неё', async () => {
      const phone = `+380${mobile()}`
      const first = await register({ phone })
      const put = async (primaryContactId: string | null) =>
        json(
          await admin.api('PUT', `/v1/deals/${first.deal_id}`, {
            project,
            body: { primaryContactId },
          }),
          200,
        )
      await put(null)
      const second = await register({ phone })
      expect([second.contact_id, second.contact_created]).toEqual([first.contact_id, false])
      expect(second.deal_created).toBe(true)
      expect(second.deal_id).not.toBe(first.deal_id)
      // Последняя изменённая из двух открытых.
      await put(first.contact_id)
      const third = await register({ phone })
      expect([third.deal_id, third.deal_created]).toEqual([first.deal_id, false])
    })

    it('контакт в корзине, сделка осталась: заявка — новый клиент и новая сделка; после восстановления — в прежнюю', async () => {
      const phone = `+380${mobile()}`
      const first = await register({ phone })
      await removeContact(first.contact_id)
      const second = await register({ phone })
      expect([second.contact_created, second.deal_created]).toEqual([true, true])
      await removeContact(second.contact_id)
      await json(
        await admin.api('POST', `/v1/contacts/${first.contact_id}/restore`, { project }),
        200,
      )
      const third = await register({ phone })
      expect([third.contact_id, third.deal_id]).toEqual([first.contact_id, first.deal_id])
    })
  })

  describe('короткий номер контакта не находит, но записывается', () => {
    it('email знакомый — тот же контакт, номер добавлен один раз и попал в историю', async () => {
      const email = fakeEmail()
      const main = `+380${mobile()}`
      const id = await createContact({ phones: [main], emails: [email] })
      for (const phone of ['044-15', '04415']) {
        const answer = await register({ phone, email })
        expect([answer.contact_id, answer.contact_created]).toEqual([id, false])
        expect(answer.warnings).toEqual(['PHONE_INVALID'])
      }
      // Основной номер остаётся основным.
      expect((await contactOf(id)).phones).toEqual([main, '044-15'])
      const history = await h.owner
        .selectFrom('change_log')
        .select(['before', 'after', 'actor_intake_source_id'])
        .where('entity_id', '=', id)
        .where('field', '=', 'phones')
        .execute()
      expect(history).toEqual([
        {
          before: [main],
          after: [main, '044-15'],
          actor_intake_source_id: source.source.id,
        },
      ])
    })

    it('без email — каждый раз новый контакт: короткий номер у двух людей совпадает случайно', async () => {
      const one = await register({ phone: '7-31' })
      const two = await register({ phone: '7-31' })
      expect(two.contact_id).not.toBe(one.contact_id)
      expect(two.warnings).toEqual(['PHONE_INVALID'])
    })
  })

  describe('номер есть у нескольких контактов', () => {
    const [OLD, MIDDLE, LAST] = [
      '2026-12-01T10:00:00Z',
      '2026-12-02T10:00:00Z',
      '2026-12-03T10:00:00Z',
    ]

    it('номер у одного — он, без пометки, как бы ни был записан', async () => {
      const digits = mobile()
      const id = await createContact({ phones: [`+380${digits}`] })
      const answer = await register({ phone: `0${digits}` })
      expect([answer.contact_id, answer.warnings]).toEqual([id, []])
      expect((await contactOf(id)).phones).toEqual([`+380${digits}`])
      expect((await registrationView(answer.registration_id)).warnings).toEqual([])
    })

    it('один контакт с номером в двух записях — не несколько', async () => {
      const digits = mobile()
      const id = await createContact({ phones: [`+380${digits}`, `0${digits}`] })
      const answer = await register({ phone: `+380 ${digits}` })
      expect([answer.contact_id, answer.warnings]).toEqual([id, []])
      expect((await registrationView(answer.registration_id)).warnings).toEqual([])
    })

    it('у одного из троих совпал и email — он, хотя изменён раньше всех; пометка есть', async () => {
      const phone = `+380${mobile()}`
      const email = fakeEmail()
      const ids = await sharing(phone, [MIDDLE, OLD, LAST], (i) =>
        i === 1 ? { emails: [email] } : { emails: [fakeEmail()] },
      )
      const answer = await register({ phone, email })
      expect([answer.contact_id, answer.contact_created]).toEqual([ids[1], false])
      expect(answer.warnings).toEqual(['PHONE_SHARED'])
      expect(await journalWarnings(answer.registration_id)).toEqual(['PHONE_SHARED'])
      expect((await registrationView(answer.registration_id)).warnings).toEqual(['PHONE_SHARED'])
    })

    it('email ни у кого из них — последний изменённый; имя и открытая сделка на выбор не влияют', async () => {
      for (const times of [
        [LAST, MIDDLE, OLD],
        [MIDDLE, LAST, OLD],
        [OLD, MIDDLE, LAST],
      ]) {
        const phone = `+380${mobile()}`
        const ids = await sharing(phone, times, (i) => ({ firstName: `Ім’я${i}` }))
        const oldest = ids[times.indexOf(OLD)] ?? ''
        const deal = await admin.api('POST', '/v1/deals', {
          project,
          body: { title: 'Відкрита угода', pipelineId, contactId: oldest },
        })
        expect(deal.status).toBe(201)
        const answer = await register({ phone, name: `Ім’я${times.indexOf(OLD)}` })
        expect(answer.contact_id).toBe(ids[times.indexOf(LAST)])
        expect([answer.contact_created, answer.warnings]).toEqual([false, ['PHONE_SHARED']])
      }
    })

    it('email — у клиента без этого номера: последний изменённый из тех, у кого номер, «возможный дубль» со ссылкой', async () => {
      const phone = `+380${mobile()}`
      const email = fakeEmail()
      const other = await createContact({ emails: [email] })
      const ids = await sharing(phone, [LAST, OLD])
      const answer = await register({ phone, email })
      expect(answer.contact_id).toBe(ids[0])
      expect((await contactOf(answer.contact_id)).duplicateOf).toBe(other)
    })

    it('время изменения равное — контакт с большим id, и следующая заявка — к нему же', async () => {
      const phone = `+380${mobile()}`
      const ids = await sharing(phone, [OLD, OLD, OLD, OLD])
      const expected = [...ids].sort().at(-1)
      expect((await register({ phone })).contact_id).toBe(expected)
      expect((await register({ phone })).contact_id).toBe(expected)
    })

    it('совпали только последние 9 цифр — новый контакт, «возможный дубль» последнего изменённого', async () => {
      const digits = mobile()
      const [older, latest] = await sharing(`+48${digits}`, [OLD, LAST])
      const answer = await register({ phone: `+380${digits}` })
      expect(answer.contact_created).toBe(true)
      expect([older, latest]).not.toContain(answer.contact_id)
      expect((await contactOf(answer.contact_id)).duplicateOf).toBe(latest)
      expect(answer.warnings).toEqual([])
    })

    it('в корзине — не считается: ни в выборе, ни в пометке', async () => {
      const phone = `+380${mobile()}`
      const [trashed, live] = await sharing(phone, [LAST, OLD])
      const answer = await register({ phone })
      expect(answer.contact_id).toBe(trashed)
      await h.owner
        .updateTable('contact')
        .set({ deleted_at: sql`now()` })
        .where('id', '=', trashed ?? '')
        .execute()
      const next = await register({ phone })
      expect([next.contact_id, next.warnings]).toEqual([live, []])
      expect((await registrationView(next.registration_id)).warnings).toEqual([])
    })

    it('клиент другого проекта с этим номером — не в счёт: ни в выборе, ни в пометке, ни как «возможный дубль»', async () => {
      const other = (await h.createProject(admin, `Інший проєкт ${++counter}`)).id
      const digits = mobile()
      for (const phone of [`+380${digits}`, `+48${digits}`]) {
        const res = await admin.api('POST', '/v1/contacts', {
          project: other,
          body: { firstName: 'Чужий', phones: [phone] },
        })
        expect(res.status).toBe(201)
      }
      const created = await register({ phone: `+380${digits}` })
      expect([created.contact_created, created.warnings]).toEqual([true, []])
      expect((await contactOf(created.contact_id)).duplicateOf).toBeNull()
      expect((await registrationView(created.registration_id)).warnings).toEqual([])
    })

    it('просмотр вебинара — в заявку этого вебинара, хотя последним с тех пор изменили другого', async () => {
      const phone = `+380${mobile()}`
      const ids = await sharing(phone, [LAST, OLD])
      const registered = await register({ phone, webinar: WEBINAR })
      expect(registered.contact_id).toBe(ids[0])
      await touch(ids[1] ?? '', '2026-12-20T10:00:00Z')
      await touch(ids[0] ?? '', OLD)
      const view = await json<WebinarViewAccepted>(
        await post('webinar-views', { event_id: eventId(), phone, webinar: WEBINAR, minutes: 5 }),
        200,
      )
      expect(view).toEqual({ registration_id: registered.registration_id, matched: true })
    })

    it('просмотр вебинара по номеру без кода страны находит заявку с тем же номером; короткий номер — 400, как и без номера', async () => {
      const phone = `61${randomInt(1_000_000, 9_999_999)}`
      const registered = await register({ phone, webinar: WEBINAR })
      const view = await json<WebinarViewAccepted>(
        await post('webinar-views', { event_id: eventId(), phone, webinar: WEBINAR }),
        200,
      )
      expect(view.registration_id).toBe(registered.registration_id)
      for (const keys of [{}, { phone: '067-12' }, { phone: 'немає' }]) {
        const refused = await post('webinar-views', {
          event_id: eventId(),
          webinar: WEBINAR,
          ...keys,
        })
        const body = await json<{ code: string }>(refused, 400)
        expect(body.code).toBe('CONTACT_KEYS_REQUIRED')
      }
    })
  })

  describe('просмотр вебинара: код страны есть только у заявки или только у просмотра', () => {
    const watch = async (body: Record<string, unknown>) =>
      json<WebinarViewAccepted>(
        await post('webinar-views', { event_id: eventId(), webinar: WEBINAR, ...body }),
        200,
      )
    const none = { registration_id: null, matched: false }
    /** Девять случайных цифр: первые две — `start`. */
    const nine = (start: string) => `${start}${randomInt(1_000_000, 9_999_999)}`

    it.each([
      ['671234567', '67', ''],
      ['0441234567', '44', '0'],
      ['0701234567', '70', '0'],
    ])('заявка с dial_code, просмотр «%s» без него — в эту заявку', async (_, start, zero) => {
      const digits = nine(start)
      const registered = await register({
        phone: digits,
        dial_code: '+380',
        webinar: WEBINAR,
      })
      const matched = { registration_id: registered.registration_id, matched: true }
      expect(await watch({ phone: `${zero}${digits}` })).toEqual(matched)
      // Тот же код у просмотра — по ключу номера.
      expect(await watch({ phone: `${zero}${digits}`, dial_code: '380' })).toEqual(matched)
    })

    it('заявка без кода, просмотр с кодом — в эту заявку', async () => {
      const digits = nine('44')
      const registered = await register({ phone: digits, webinar: WEBINAR })
      const matched = { registration_id: registered.registration_id, matched: true }
      expect(await watch({ phone: digits, dial_code: '+380' })).toEqual(matched)
      expect(await watch({ phone: `+380${digits}` })).toEqual(matched)
    })

    it('двое с такими цифрами на этом вебинаре — не угадывается: matched false; на другом вебинаре второй не мешает', async () => {
      const digits = nine('67')
      const one = await register({ phone: digits, dial_code: '+380', webinar: WEBINAR })
      await register({ phone: digits, dial_code: '+34', webinar: 'Інший вебінар' })
      expect(await watch({ phone: digits })).toEqual({
        registration_id: one.registration_id,
        matched: true,
      })
      await register({ phone: digits, dial_code: '+34', webinar: WEBINAR })
      expect(await watch({ phone: digits })).toEqual(none)
    })

    it('нет заявки на этот вебинар, клиент в корзине или страна у обоих названа и разная — matched false', async () => {
      const digits = nine('67')
      const registered = await register({ phone: digits, dial_code: '+34', webinar: WEBINAR })
      expect(await watch({ phone: digits, webinar: 'Інший вебінар' })).toEqual(none)
      expect(await watch({ phone: `+380${digits}` })).toEqual(none)
      expect(await watch({ phone: digits, dial_code: '+380' })).toEqual(none)
      await h.owner
        .updateTable('contact')
        .set({ deleted_at: sql`now()` })
        .where('id', '=', registered.contact_id)
        .execute()
      expect(await watch({ phone: digits })).toEqual(none)
    })

    it('по email найден прежний контакт без заявки на этот вебинар — просмотр в заявку второго, с кодом страны', async () => {
      const email = fakeEmail()
      const digits = nine('67')
      const old = await createContact({ emails: [email] })
      const registered = await register({
        phone: digits,
        dial_code: '+380',
        email,
        webinar: WEBINAR,
      })
      expect([registered.contact_created, registered.contact_id === old]).toEqual([true, false])
      expect(await watch({ phone: digits, email })).toEqual({
        registration_id: registered.registration_id,
        matched: true,
      })
    })

    it('по номеру без кода найден контакт без заявки на этот вебинар — просмотр в заявку контакта с кодом; двое с заявкой — не угадывается', async () => {
      const digits = nine('67')
      const bare = await createContact({ phones: [digits] })
      const full = await register({ phone: digits, dial_code: '+380', webinar: WEBINAR })
      expect(full.contact_id).not.toBe(bare)
      expect(await watch({ phone: digits })).toEqual({
        registration_id: full.registration_id,
        matched: true,
      })
      await register({ phone: digits, dial_code: '+34', webinar: WEBINAR })
      expect(await watch({ phone: digits })).toEqual(none)
    })

    // «Найденный» — контакт без заявки на этот вебинар, «другой» — с заявкой. N — номер без кода
    // страны, +N — он же с «+380», «—» — номера нет. Email — тот, что в просмотре.
    describe('найденный без заявки, другой с заявкой: решает номер, а email — между теми, у кого он есть', () => {
      type Phone = 'N' | '+N' | '—'
      const cases: [
        found: { phone: Phone; email: boolean },
        other: { phone: Phone; email: boolean },
        view: { phone: Phone; email: boolean },
        matched: boolean,
      ][] = [
        // Найден по номеру; email просмотра у другого, ни у кого, не прислан.
        [
          { phone: '+N', email: false },
          { phone: '+N', email: true },
          { phone: '+N', email: true },
          true,
        ],
        [
          { phone: '+N', email: false },
          { phone: '+N', email: false },
          { phone: '+N', email: true },
          true,
        ],
        [
          { phone: '+N', email: false },
          { phone: '+N', email: false },
          { phone: '+N', email: false },
          true,
        ],
        [
          { phone: 'N', email: false },
          { phone: '+N', email: true },
          { phone: 'N', email: true },
          true,
        ],
        [
          { phone: 'N', email: false },
          { phone: '+N', email: false },
          { phone: 'N', email: true },
          true,
        ],
        [
          { phone: 'N', email: false },
          { phone: '+N', email: false },
          { phone: 'N', email: false },
          true,
        ],
        // Найден только по email: номера просмотра у него нет.
        [
          { phone: '—', email: true },
          { phone: '+N', email: true },
          { phone: '+N', email: true },
          true,
        ],
        [
          { phone: '—', email: true },
          { phone: '+N', email: false },
          { phone: '+N', email: true },
          true,
        ],
        [
          { phone: '—', email: true },
          { phone: '+N', email: true },
          { phone: 'N', email: true },
          true,
        ],
        [
          { phone: '—', email: true },
          { phone: '+N', email: false },
          { phone: 'N', email: true },
          true,
        ],
        // По обоим; у другого тот же email — это запись того же человека.
        [
          { phone: '+N', email: true },
          { phone: '+N', email: true },
          { phone: '+N', email: true },
          true,
        ],
        [
          { phone: 'N', email: true },
          { phone: '+N', email: true },
          { phone: 'N', email: true },
          true,
        ],
        // Жена и муж: email просмотра — у найденного, у другого его нет. Запись номера не важна.
        [
          { phone: '+N', email: true },
          { phone: '+N', email: false },
          { phone: '+N', email: true },
          false,
        ],
        [
          { phone: 'N', email: true },
          { phone: 'N', email: false },
          { phone: 'N', email: true },
          false,
        ],
        [
          { phone: 'N', email: true },
          { phone: '+N', email: false },
          { phone: 'N', email: true },
          false,
        ],
        [
          { phone: '+N', email: true },
          { phone: 'N', email: false },
          { phone: 'N', email: true },
          false,
        ],
        [
          { phone: '+N', email: true },
          { phone: '+N', email: false },
          { phone: 'N', email: true },
          false,
        ],
        [
          { phone: 'N', email: true },
          { phone: 'N', email: false },
          { phone: '+N', email: true },
          false,
        ],
        [
          { phone: '+N', email: true },
          { phone: 'N', email: false },
          { phone: '+N', email: true },
          false,
        ],
        [
          { phone: 'N', email: true },
          { phone: '+N', email: false },
          { phone: '+N', email: true },
          false,
        ],
      ]

      it.each(cases)(
        'найденный %j, другой %j, просмотр %j — в заявку другого: %s',
        async (found, other, view, matched) => {
          const digits = nine('67')
          const email = fakeEmail()
          const keys = (who: { phone: Phone; email: boolean }) => ({
            ...(who.phone === '—'
              ? {}
              : { phone: who.phone.replace('+', '+380').replace('N', digits) }),
            ...(who.email ? { email } : {}),
          })
          // Другой заводится первым, найденный — последним изменённый.
          const registered = await register({ ...keys(other), webinar: WEBINAR })
          const { phone, email: own } = keys(found)
          await createContact({ phones: phone ? [phone] : [], emails: own ? [own] : [] })
          expect(await watch({ ...keys(view), minutes: 7 })).toEqual(
            matched ? { registration_id: registered.registration_id, matched: true } : none,
          )
          const { view_minutes } = await h.owner
            .selectFrom('registration')
            .select('view_minutes')
            .where('id', '=', registered.registration_id)
            .executeTakeFirstOrThrow()
          expect(view_minutes).toBe(matched ? 7 : null)
        },
      )
    })

    it('заявки есть у жены и у мужа — просмотр в заявку того, чей email, хотя номер в просмотре записан как у другого', async () => {
      const digits = nine('67')
      const email = fakeEmail()
      const wife = await register({ phone: `+380${digits}`, email, webinar: WEBINAR })
      const husband = await register({ phone: digits, email: fakeEmail(), webinar: WEBINAR })
      expect(husband.contact_id).not.toBe(wife.contact_id)
      expect((await watch({ phone: digits, email })).registration_id).toBe(wife.registration_id)
      expect((await watch({ phone: digits })).registration_id).toBe(husband.registration_id)
    })

    it('слитый контакт — не в счёт: ни вторым, ни единственным', async () => {
      const digits = nine('67')
      const live = await register({ phone: digits, dial_code: '+380', webinar: WEBINAR })
      const second = await register({ phone: digits, dial_code: '+34', webinar: WEBINAR })
      const survivor = await createContact({})
      const merge = (id: string) =>
        h.owner
          .updateTable('contact')
          .set({ merged_into_id: survivor, merged_at: new Date() })
          .where('id', '=', id)
          .execute()
      await merge(second.contact_id)
      expect((await watch({ phone: digits })).registration_id).toBe(live.registration_id)
      await merge(live.contact_id)
      expect(await watch({ phone: digits })).toEqual(none)
    })

    it('заявка другого проекта с такими цифрами на вебинар с тем же названием — не в счёт', async () => {
      const other = (await h.createProject(admin, `Інший проєкт ${++counter}`)).id
      const { id: otherPipeline } = await h.owner
        .insertInto('pipeline')
        .values({ project_id: other, code: 'every', name: 'Заявки', position: 100 })
        .returning('id')
        .executeTakeFirstOrThrow()
      await h.owner
        .insertInto('stage')
        .values({ project_id: other, pipeline_id: otherPipeline, name: 'Нова', position: 1 })
        .execute()
      const { key } = await json<IntakeSourceWithKey>(
        await admin.api('POST', '/v1/intake-sources', {
          project: other,
          body: { name: SOURCE, pipelineId: otherPipeline },
        }),
        201,
      )
      const digits = nine('67')
      const foreign = { event_id: eventId(), phone: digits, dial_code: '+380', webinar: WEBINAR }
      await json(await post('registrations', foreign, key), 201)
      expect(await watch({ phone: digits })).toEqual(none)
      const own = await register({ phone: digits, dial_code: '+34', webinar: WEBINAR })
      expect((await watch({ phone: digits })).registration_id).toBe(own.registration_id)
    })

    it('пока просмотр ждёт второй контакт, первый он не держит: со слиянием этих двух не сцепится', async () => {
      const digits = nine('67')
      const bare = await createContact({ phones: [digits] })
      const full = await register({ phone: digits, dial_code: '+380', webinar: WEBINAR })
      const { view } = await h.owner.transaction().execute(async (trx) => {
        const lock = (id: string) =>
          trx.selectFrom('contact').select('id').where('id', '=', id).forUpdate()
        await lock(full.contact_id).execute()
        const waiting = watch({ phone: digits })
        await waitForLockWait()
        await lock(bare).noWait().execute()
        return { view: waiting }
      })
      expect((await view).registration_id).toBe(full.registration_id)
    })
  })

  describe('одновременные заявки', () => {
    const contactsWithTail = async (digits: string) =>
      (
        await h.owner
          .selectFrom('contact_phone')
          .select('contact_id')
          .where('phone_tail', '=', digits)
          .execute()
      ).map((row) => row.contact_id)

    it('«067…» и «+38067…» нового человека: вторая ждёт первую — один контакт и одна сделка', async () => {
      for (const flip of [false, true]) {
        const digits = mobile()
        const phones = [`0${digits}`, `+380${digits}`]
        if (flip) phones.reverse()
        let pending: ReturnType<typeof register>[] = []
        // Первая уже создала контакт и стоит перед вставкой сделки.
        await h.owner.transaction().execute(async (trx) => {
          await sql`lock table deal in share mode`.execute(trx)
          const one = register({ phone: phones[0] })
          await waitForLockWait(1)
          pending = [one, register({ phone: phones[1] })]
          await waitForLockWait(2)
        })
        const [a, b] = await Promise.all(pending)
        expect([a?.contact_created, b?.contact_created]).toEqual([true, false])
        expect([b?.contact_id, b?.deal_id]).toEqual([a?.contact_id, a?.deal_id])
        expect(await contactsWithTail(digits)).toEqual([a?.contact_id])
      }
    })

    it('ключи накрест (телефон и email двух общих клиентов) — все приняты, контактов не больше, чем номеров', async () => {
      for (let round = 0; round < 5; round++) {
        const digits = [mobile(), mobile()]
        const emails = [fakeEmail(), fakeEmail()]
        await Promise.all([
          register({ phone: `0${digits[0]}`, email: emails[1] }),
          register({ phone: `+380${digits[1]}`, email: emails[0] }),
          register({ phone: `+380${digits[0]}`, email: emails[0] }),
          register({ phone: `0${digits[1]}`, email: emails[1] }),
        ])
        for (const own of digits) expect(await contactsWithTail(own)).toHaveLength(1)
      }
    })

    it('две заявки отмечают «возможный дубль» друг на друга — вторая не ждёт первую: взаимной блокировки нет', async () => {
      const phones = [`+380${mobile()}`, `+380${mobile()}`]
      const emails = [fakeEmail(), fakeEmail()]
      const [a, b] = [
        await createContact({ phones: [phones[0]], emails: [emails[0]] }),
        await createContact({ phones: [phones[1]], emails: [emails[1]] }),
      ]
      let pending: ReturnType<typeof register>[] = []
      let atDeal: number | undefined
      await h.owner.transaction().execute(async (trx) => {
        await sql`lock table deal in share mode`.execute(trx)
        const one = register({ phone: phones[0], email: emails[1] })
        await waitForLockWait(1)
        pending = [one, register({ phone: phones[1], email: emails[0] })]
        await waitForLockWait(2)
        const { rows } = await sql<{ n: number }>`
          select count(*)::int as n from pg_locks
          where not granted and relation = 'deal'::regclass
        `.execute(h.owner)
        atDeal = rows[0]?.n
      })
      const answers = await Promise.all(pending)
      expect(answers.map((answer) => answer.contact_id)).toEqual([a, b])
      // Обе дошли до вставки сделки: ни одна не стояла на контакте другой.
      expect(atDeal).toBe(2)
      expect([(await contactOf(a)).duplicateOf, (await contactOf(b)).duplicateOf]).toEqual([b, a])
    })

    it('база откатила заявку из-за взаимной блокировки с чужой записью — заявка проводится ещё раз, а не теряется', async () => {
      const [phone, email] = [`+380${mobile()}`, fakeEmail()]
      const a = await createContact({ phones: [phone] })
      const b = await createContact({ emails: [email] })
      const event = eventId()
      let pending: ReturnType<typeof register> | undefined
      await h.owner.transaction().execute(async (trx) => {
        // Жертва — заявка: эта транзакция ищет взаимную блокировку позже неё.
        await sql`set local deadlock_timeout = '30s'`.execute(trx)
        await sql`select id from contact where id = ${b} for update`.execute(trx)
        // Держит А и ждёт ссылку на Б.
        pending = register({ event_id: event, phone, email })
        await waitForLockWait()
        await sql`select id from contact where id = ${a} for update`.execute(trx)
      })
      const answer = await pending
      expect([answer?.contact_id, answer?.contact_created]).toEqual([a, false])
      const rows = await h.owner
        .selectFrom('inbound_request')
        .select('outcome')
        .where('event_id', '=', event)
        .execute()
      expect(rows).toEqual([{ outcome: 'accepted' }])
    })

    it('заявка ждёт ключ номера, а в это время изменили другого клиента с ним — заявка у него', async () => {
      const phone = `+380${mobile()}`
      const ids = await sharing(phone, ['2026-12-02T10:00:00Z', '2026-12-01T10:00:00Z'])
      let pending: ReturnType<typeof register> | undefined
      await h.owner.transaction().execute(async (trx) => {
        await lockContactKeys({ db: trx, projectId: project }, [phone], [])
        pending = register({ phone })
        await waitForLockWait()
        await trx
          .updateTable('contact')
          .set({ updated_at: new Date('2026-12-03T10:00:00Z') })
          .where('id', '=', ids[1] ?? '')
          .execute()
      })
      expect((await pending)?.contact_id).toBe(ids[1])
    })

    it('заявка ждёт строку выбранного клиента, а в это время изменили другого — заявка у него', async () => {
      const phone = `+380${mobile()}`
      const ids = await sharing(phone, ['2026-12-02T10:00:00Z', '2026-12-01T10:00:00Z'])
      let pending: ReturnType<typeof register> | undefined
      await h.owner.transaction().execute(async (trx) => {
        await sql`select id from contact where id = ${ids[0]} for update`.execute(trx)
        pending = register({ phone })
        await waitForLockWait()
        await trx
          .updateTable('contact')
          .set({ updated_at: new Date('2026-12-03T10:00:00Z') })
          .where('id', '=', ids[1] ?? '')
          .execute()
      })
      const answer = await pending
      expect([answer?.contact_id, answer?.warnings]).toEqual([ids[1], ['PHONE_SHARED']])
    })
  })
})
