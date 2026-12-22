import {
  formatPhone,
  type IntakeSourceWithKey,
  normalizePhone,
  type RegistrationAccepted,
} from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  type ApiHarness,
  ORIGIN,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'

// Название новой сделки приёма заявок (тикет crm-integrations-api/18): телефон и email в него не
// попадают, имя контакта при этом не меняется. Источник шлёт запрос своим ключом, строки читает
// служебное подключение. Имена, телефоны и email — выдуманные.

const FORM = 'Вебінар з продажів'
const SOURCE = 'Лендінг осені'

describe('название новой сделки приёма заявок', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string
  let key: string
  let counter = 0

  /** Новый человек: телефон и email, которых в базе ещё нет. */
  function person() {
    const n = ++counter
    return { phone: `+38067${1_000_000 + n}`, email: `person-${n}@example.com` }
  }

  /** Заявка создаёт сделку; ответ — её название и имя контакта. */
  async function register(body: Record<string, unknown>) {
    const res = await h.app.request(`${ORIGIN}/intake/registrations`, {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ event_id: `title-${++counter}`, ...body }),
    })
    const text = await res.text()
    expect(res.status, text).toBe(201)
    const answer = JSON.parse(text) as RegistrationAccepted
    expect(answer.deal_created).toBe(true)
    const deal = await h.owner
      .selectFrom('deal')
      .select('title')
      .where('id', '=', answer.deal_id ?? '')
      .executeTakeFirstOrThrow()
    const contact = await h.owner
      .selectFrom('contact')
      .select(['id', 'first_name'])
      .where('id', '=', answer.contact_id ?? '')
      .executeTakeFirstOrThrow()
    return { title: deal.title, contactId: contact.id, firstName: contact.first_name }
  }

  /** Контакт, который завели до заявки. */
  async function createContact(body: Record<string, unknown>): Promise<string> {
    const res = await admin.api('POST', '/v1/contacts', { project, body })
    const text = await res.text()
    expect(res.status, text).toBe(201)
    return (JSON.parse(text) as { id: string }).id
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_intake_deal_title')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Назви угод')).id
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: project, code: 'titles', name: 'Заявки', position: 100 })
      .returning('id')
      .executeTakeFirstOrThrow()
    await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: pipeline.id, name: 'Нова', position: 1 })
      .execute()
    const res = await admin.api('POST', '/v1/intake-sources', {
      project,
      body: { name: SOURCE, pipelineId: pipeline.id },
    })
    expect(res.status).toBe(201)
    key = ((await res.json()) as IntakeSourceWithKey).key
  })

  afterAll(async () => {
    await h?.stop()
  })

  describe('новый контакт', () => {
    it('без имени, с телефоном и email — «Без імені · <форма>»; имя контакта — телефон', async () => {
      const { phone, email } = person()
      const made = await register({ phone, email, form: FORM })
      expect(made.title).toBe(`Без імені · ${FORM}`)
      expect(made.firstName).toBe(formatPhone(phone))
    })

    it('только email — «Без імені · <форма>»; имя контакта — email', async () => {
      const { email } = person()
      const made = await register({ email, form: FORM })
      expect(made.title).toBe(`Без імені · ${FORM}`)
      expect(made.firstName).toBe(email)
    })

    it('email длиннее имени контакта: обрезанный до 100 знаков, в название он тоже не попадает', async () => {
      // Обрезка приходится на середину домена, до первой точки: на email остаток уже не похож.
      const email = `${'a'.repeat(60)}@${'b'.repeat(60)}.example.com`
      const made = await register({ email, form: FORM })
      expect(made.firstName).toBe(email.slice(0, 100))
      expect(made.title).toBe(`Без імені · ${FORM}`)

      // Тот же email человек вписал и в поле имени.
      const twice = `z${email}`
      const typed = await register({ email: twice, name: twice, form: FORM })
      expect(typed.firstName).toBe(twice.slice(0, 100))
      expect(typed.title).toBe(`Без імені · ${FORM}`)
    })

    it('без имени и без формы — «Без імені · <источник>»', async () => {
      const { phone } = person()
      expect((await register({ phone })).title).toBe(`Без імені · ${SOURCE}`)
    })

    it('с именем — «<имя> · <форма>»', async () => {
      const made = await register({ ...person(), name: 'Олена Вигадана', form: FORM })
      expect(made.title).toBe(`Олена Вигадана · ${FORM}`)
    })
  })

  describe('телефон или email в поле имени формы', () => {
    it.each([
      '067 765 43 21',
      '0677654321',
      '+38 (067) 765-43-21',
      '380677654321',
      '48 601 234 567',
      '+371 2123 4567',
      '+290 12345',
      '67 765 43 21',
      'Olena.Vyhadana@Example.com',
      '<olena@example.com>',
      'olena@example.com, 067 765 43 21',
      // Рядом с настоящим именем: название всё равно «Без імені», имя видно у контакта.
      'Олена Вигадана 067 765 43 21',
      'Олена olena@example.com Вигадана',
      'Група 22.12.2026 10:30, 067 765 43 21',
      '067 765 43 21 2026-12-22',
    ])('«%s» — «Без імені»; в имени контакта — как прислано', async (name) => {
      const made = await register({ ...person(), name, form: FORM })
      expect(made.title).toBe(`Без імені · ${FORM}`)
      expect(made.firstName).toBe(name)
    })

    it('любой разделитель, который принимает normalizePhone, — «Без імені»', async () => {
      // Все такие знаки, коды Unicode: дефисы, тире, минус, точки, «/», пробелы, скобки, волнистые тире.
      const codes =
        '20 28 29 2d 2e 2f 5b 5d a0 ad 200b 2010 2011 2012 2013 2014 2015 2053 2060 2212 223c 3000 30fc ff08 ff09 ff0d ff0e ff0f ff3b ff3d'
      const leaked: string[] = []
      for (const code of codes.split(' ')) {
        const s = String.fromCharCode(Number.parseInt(code, 16))
        const name = `067${s}765${s}43${s}21`
        expect(normalizePhone(name), code).toBe('+380677654321')
        const { title } = await register({ ...person(), name, form: FORM })
        if (title !== `Без імені · ${FORM}`) leaked.push(code)
      }
      expect(leaked).toEqual([])
    })

    it('email или телефон на границе 100 знаков имени контакта — «Без імені», обрезка его не прячет', async () => {
      for (const [length, tail] of [
        [85, 'olena@example.com'],
        [88, 'olena@example.com'],
        [92, '067 765 43 21'],
      ] as const) {
        const { phone, email } = person()
        const name = `${'я'.repeat(length)} ${tail}`
        const made = await register({ phone, email, name, form: FORM })
        expect(made.title, `${length} ${tail}`).toBe(`Без імені · ${FORM}`)
        expect(made.firstName).toBe(name.slice(0, 100))
      }
    })

    it('длинное имя без телефона и email обрезается до 100 знаков, как у контакта', async () => {
      const made = await register({ ...person(), name: 'я'.repeat(150), form: FORM })
      expect(made.title).toBe(`${'я'.repeat(100)} · ${FORM}`)
    })

    it('имя предельной длины из любых знаков не задерживает приём', async () => {
      // Кубический перебор занимал на первой строке около 6 с, линейный — доли миллисекунды.
      // Порог щедрый: заявка целиком идёт десятки миллисекунд и на занятой машине.
      const names = [
        `${'0'.repeat(100)}${'@'.repeat(1900)}`,
        ...[
          '@',
          '.',
          '0',
          ' ',
          '+',
          '(',
          ')',
          '-',
          'a',
          'a@',
          'a.',
          '@.',
          '0 ',
          '+0',
          '(0',
          '0@.',
          '+ ',
        ].map((part) => `z${part.repeat(2000)}`.slice(0, 1999).concat('z')),
      ]
      for (const name of names) {
        const started = performance.now()
        await register({ ...person(), name, form: FORM })
        expect(performance.now() - started, `${name.slice(0, 6)}…`).toBeLessThan(2000)
      }
    }, 60_000)
  })

  it.each([
    'Іван 2',
    'Олена 1985',
    'Група 22.12.2026',
    'Група 22.12.2026 10:30',
    'Група 5 22.12.2026 10.30-12.30',
    'Іван 2026-12-22 18:00',
    'Потік 01.12.2026 - 22.12.2026',
    'ТОВ 12345678',
    'M@ria',
    "О'Коннор-Мар’яненко (мол.)  +1",
    '★ Zoë ★',
    '—',
  ])('обычное имя с цифрами или знаками «%s» не меняется', async (name) => {
    expect((await register({ ...person(), name, form: FORM })).title).toBe(`${name} · ${FORM}`)
  })

  describe('найденный контакт', () => {
    it('вместо имени телефон или email — «Без імені»; имя контакта прежнее', async () => {
      const byPhone = person()
      const phoneName = formatPhone(byPhone.phone)
      const first = await createContact({ firstName: phoneName, phones: [byPhone.phone] })
      const made = await register({ phone: byPhone.phone, form: FORM })
      expect(made).toEqual({
        title: `Без імені · ${FORM}`,
        contactId: first,
        firstName: phoneName,
      })

      const { email } = person()
      const second = await createContact({ firstName: email, emails: [email] })
      expect(await register({ email, form: FORM })).toEqual({
        title: `Без імені · ${FORM}`,
        contactId: second,
        firstName: email,
      })
    })

    it('вместо имени прежний телефон или email, у контакта уже другие — тоже «Без імені»', async () => {
      for (const old of [formatPhone(person().phone), person().email]) {
        const { phone } = person()
        const id = await createContact({ firstName: old, phones: [phone] })
        expect(await register({ phone, form: FORM })).toEqual({
          title: `Без імені · ${FORM}`,
          contactId: id,
          firstName: old,
        })
      }
    })

    it('вместо имени прежний телефон, а в заявке есть имя — в названии имя из заявки', async () => {
      const { phone } = person()
      const old = formatPhone(person().phone)
      await createContact({ firstName: old, phones: [phone] })
      const made = await register({ phone, name: 'Олена', form: FORM })
      expect(made.title).toBe(`Олена · ${FORM}`)
      expect(made.firstName).toBe(old)
    })

    it('вместо имени телефон, но есть фамилия — в названии фамилия', async () => {
      const { phone } = person()
      await createContact({ firstName: formatPhone(phone), lastName: 'Вигадана', phones: [phone] })
      expect((await register({ phone, form: FORM })).title).toBe(`Вигадана · ${FORM}`)
    })

    it('то же, а в заявке вместо имени тот же телефон — в названии фамилия', async () => {
      const { phone } = person()
      const name = formatPhone(phone)
      await createContact({ firstName: name, lastName: 'Вигадана', phones: [phone] })
      expect((await register({ phone, name, form: FORM })).title).toBe(`Вигадана · ${FORM}`)
    })

    it('прежний телефон поделён между именем и фамилией — «Без імені»', async () => {
      const { phone } = person()
      await createContact({ firstName: '+380', lastName: '67 765 43 21', phones: [phone] })
      expect((await register({ phone, form: FORM })).title).toBe(`Без імені · ${FORM}`)
    })

    it('с именем — его имя, а не имя из заявки', async () => {
      const { phone } = person()
      await createContact({ firstName: 'Олена', lastName: 'Вигадана', phones: [phone] })
      const made = await register({ phone, name: 'Інше Ім’я', form: FORM })
      expect(made.title).toBe(`Олена Вигадана · ${FORM}`)
    })
  })
})
