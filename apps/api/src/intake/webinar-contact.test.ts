import { randomInt } from 'node:crypto'
import { withProject } from '@alpi/db'
import {
  fullPermissions,
  type IntakeSourceWithKey,
  type Page,
  type RegistrationAccepted,
  type RolePermissions,
  type UnlinkedViewItem,
  type WebinarViewAccepted,
} from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { down, up } from '../../../../packages/db/migrations/0083_webinar_views_of_contact.ts'
import { purgeInbound } from '../jobs/inbound-purge.ts'
import {
  type ApiHarness,
  type Method,
  ORIGIN,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'
import type { TimelineItem } from '../timeline/timeline.ts'
import { waitingViews } from './webinar-link.ts'

// Просмотры вебинара у клиента (тикет crm-intake/17) на настоящем PostgreSQL: просмотр хранится
// всегда, привязывается к клиенту — сразу или когда тот появится, — показан в лентах, переживает
// слияние и корзину, уходит с контактом и через год. API ходит ролью приложения. Имена, телефоны и
// email — выдуманные. Загрузка из Pipedrive — pipedrive-sync/contacts.test.ts.

const fakePhone = () => `+38067${randomInt(1_000_000, 9_999_999)}`
let counter = 0
const unique = (prefix: string) => `${prefix}-${++counter}-${randomInt(1e9)}`
const fakeEmail = () => `${unique('viewer')}@example.com`
const webinarName = () => `Продажі ${++counter}`

describe('просмотры вебинара у клиента', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string
  let other: string
  let source: IntakeSourceWithKey
  let sourceB: IntakeSourceWithKey

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return text === '' ? (undefined as T) : (JSON.parse(text) as T)
  }

  function send(path: string, key: string, body: unknown) {
    const headers = {
      origin: ORIGIN,
      'content-type': 'application/json',
      authorization: `Bearer ${key}`,
    }
    return h.app.request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
  }

  const call = (method: Method, path: string, body?: unknown, user = admin, at = project) =>
    user.api(method, `/v1${path}`, { project: at, ...(body === undefined ? {} : { body }) })

  /** Просмотр; возвращает код события. */
  async function watch(
    body: Record<string, unknown>,
    expected: { registration_id: string | null } = { registration_id: null },
    key = source.key,
  ): Promise<string> {
    const event_id = unique('view')
    const answer = await json<WebinarViewAccepted>(
      await send('/intake/webinar-views', key, { event_id, ...body }),
    )
    expect(answer).toEqual({
      registration_id: expected.registration_id,
      matched: expected.registration_id !== null,
    })
    return event_id
  }

  const register = async (body: Record<string, unknown>, key = source.key) =>
    json<RegistrationAccepted & { registration_id: string; contact_id: string; deal_id: string }>(
      await send('/intake/registrations', key, { event_id: unique('reg'), ...body }),
      201,
    )

  const createContact = async (body: Record<string, unknown>) =>
    (
      await json<{ id: string }>(
        await call('POST', '/contacts', { firstName: 'Вигаданий', ...body }),
        201,
      )
    ).id

  const viewRow = (eventId: string) =>
    h.owner
      .selectFrom('webinar_view')
      .selectAll()
      .where('event_id', '=', eventId)
      .executeTakeFirst()

  /** Чей просмотр: контакт и регистрация. */
  async function ownerOf(eventId: string) {
    const row = await viewRow(eventId)
    return row && { contact: row.contact_id, registration: row.registration_id }
  }

  const eventsOf = async (viewId: string | undefined) =>
    (
      await h.owner
        .selectFrom('webhook_event')
        .select(['type', 'entity_type', 'actor_type', 'actor_id', 'body'])
        .where('entity_id', '=', viewId ?? '')
        .execute()
    ).map((row) => ({ ...row, body: (row.body as { data: unknown }).data }))

  const timeline = async (
    entity: 'contacts' | 'deals' | 'organizations',
    id: string,
    user = admin,
  ) =>
    (
      await json<{ data: TimelineItem[] }>(
        await call('GET', `/${entity}/${id}/timeline?type=webinar_view`, undefined, user),
      )
    ).data

  const unlinked = async (id = source.source.id, query = '') =>
    json<Page<UnlinkedViewItem>>(await call('GET', `/intake-sources/${id}/unlinked-views${query}`))

  /** Участник проекта с ролью из прав `change(полные права)`. */
  async function memberWith(change: (permissions: RolePermissions) => void) {
    const permissions = fullPermissions()
    change(permissions)
    const user = await h.signIn()
    await h.addMember(project, user.id, 'manager')
    const role = await createRole(h, project, permissions)
    await h.owner
      .updateTable('project_member')
      .set({ role_id: role })
      .where('project_id', '=', project)
      .where('user_id', '=', user.id)
      .execute()
    return user
  }

  async function createSource(at: string) {
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({
        project_id: at,
        code: unique('p').slice(0, 20),
        name: unique('Воронка'),
        position: 100 + ++counter,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await h.owner
      .insertInto('stage')
      .values({ project_id: at, pipeline_id: id, name: 'Новий', position: 1 })
      .execute()
    return json<IntakeSourceWithKey>(
      await call('POST', '/intake-sources', { name: unique('Джерело'), pipelineId: id }, admin, at),
      201,
    )
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_webinar_contact')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Глядачі А')).id
    other = (await h.createProject(admin, 'Глядачі Б')).id
    source = await createSource(project)
    sourceB = await createSource(other)
  })

  afterAll(async () => {
    await h?.stop()
  })

  describe('приём', () => {
    it('регистрация найдена с другим регистром, лишними и неразрывными пробелами; просмотр — у контакта, название как пришло', async () => {
      const phone = fakePhone()
      const n = ++counter
      const reg = await register({ phone, webinar: `Продажі  2027 Частина ${n}` })
      const sent = `ПРОДАЖІ 2027  частина ${n}`
      const event = await watch({ phone, webinar: sent, minutes: 40 }, reg)
      expect(await viewRow(event)).toMatchObject({
        contact_id: reg.contact_id,
        registration_id: reg.registration_id,
        webinar: sent,
        minutes: 40,
        phone: null,
        phone_key: null,
      })
      // Другое название — другой вебинар.
      const strange = await watch({ phone, webinar: `Продажі 2027 частина ${n}0` })
      expect(await ownerOf(strange)).toEqual({ contact: reg.contact_id, registration: null })
    })

    it('клиент есть, заявки на вебинар нет — просмотр у клиента: по номеру в другой записи с тем же ключом и по email', async () => {
      const phone = fakePhone()
      const email = fakeEmail()
      const byPhone = await createContact({ phones: [phone] })
      const byEmail = await createContact({ emails: [email] })
      const webinar = webinarName()
      const first = await watch({ phone: `${phone.slice(0, 6)} ${phone.slice(6)}`, webinar })
      const second = await watch({ email: email.toUpperCase(), webinar })
      expect(await ownerOf(first)).toEqual({ contact: byPhone, registration: null })
      expect(await ownerOf(second)).toEqual({ contact: byEmail, registration: null })
    })

    it('клиент неизвестен — контакт не создаётся, просмотр ждёт с телефоном и email как пришли', async () => {
      const contacts = async () =>
        (await h.owner.selectFrom('contact').select('id').execute()).length
      const before = await contacts()
      const event = await watch({
        phone: '067 111-22 33',
        dial_code: '+380',
        email: 'Nova.Hliadachka@Example.com',
        webinar: 'Новий  вебінар',
        started_at: '2026-12-01T10:00:00Z',
        finished_at: '2026-12-01T11:00:00Z',
        minutes: 58,
        percent: 91,
      })
      expect(await contacts()).toBe(before)
      expect((await unlinked()).data.find((item) => item.eventId === event)).toEqual({
        id: expect.any(String),
        eventId: event,
        receivedAt: expect.any(String),
        webinar: 'Новий  вебінар',
        startedAt: '2026-12-01T10:00:00.000Z',
        finishedAt: '2026-12-01T11:00:00.000Z',
        minutes: 58,
        phone: '067 111-22 33',
        dialCode: '+380',
        email: 'Nova.Hliadachka@Example.com',
      })
    })

    it('номер у двоих — просмотр ничей, даже если email в нём незнакомый; email одного из них — его', async () => {
      const phone = fakePhone()
      const email = fakeEmail()
      await createContact({ phones: [phone] })
      const wife = await createContact({ phones: [phone], emails: [email] })
      const webinar = webinarName()
      const nobody = await watch({ phone, webinar })
      const stranger = await watch({ phone, email: fakeEmail(), webinar })
      const hers = await watch({ phone, email, webinar })
      expect(await ownerOf(nobody)).toEqual({ contact: null, registration: null })
      expect(await ownerOf(stranger)).toEqual({ contact: null, registration: null })
      expect(await ownerOf(hers)).toEqual({ contact: wife, registration: null })
    })

    it('номера в просмотре нет, email у двоих — просмотр ничей', async () => {
      const email = fakeEmail()
      await createContact({ emails: [email] })
      await createContact({ emails: [email] })
      const event = await watch({ email, webinar: webinarName() })
      expect(await ownerOf(event)).toEqual({ contact: null, registration: null })
    })

    it('номер похож на чей-то последними 9 цифрами, а email — у другого: просмотр ждёт', async () => {
      const phone = fakePhone()
      const email = fakeEmail()
      await createContact({ phones: [phone] })
      await createContact({ emails: [email] })
      const event = await watch({ phone: phone.slice(4), email, webinar: webinarName() })
      expect(await ownerOf(event)).toEqual({ contact: null, registration: null })
      // Email — у того же клиента, что похожий номер: просмотр его.
      const own = fakeEmail()
      const second = fakePhone()
      const contact = await createContact({ phones: [second], emails: [own] })
      const his = await watch({ phone: second.slice(4), email: own, webinar: webinarName() })
      expect(await ownerOf(his)).toEqual({ contact, registration: null })
    })

    it('совпали только последние 9 цифр — без заявки и общего email не угадывается; номер одного, email другого — решает номер', async () => {
      const phone = fakePhone()
      const email = fakeEmail()
      const byPhone = await createContact({ phones: [phone] })
      await createContact({ emails: [email] })
      const webinar = webinarName()
      const local = await watch({ phone: phone.slice(4), webinar })
      expect(await ownerOf(local)).toEqual({ contact: null, registration: null })
      const both = await watch({ phone, email, webinar })
      expect(await ownerOf(both)).toEqual({ contact: byPhone, registration: null })
    })

    it('повтор события — тот же ответ, второго просмотра и события нет', async () => {
      const phone = fakePhone()
      const body = { event_id: unique('view'), phone, webinar: webinarName(), minutes: 5 }
      for (let i = 0; i < 2; i++) {
        await json(await send('/intake/webinar-views', source.key, body))
      }
      // И два одновременных запроса с новым кодом события.
      const twin = { ...body, event_id: unique('view') }
      await Promise.all(
        [1, 2, 3].map(async () => json(await send('/intake/webinar-views', source.key, twin))),
      )
      for (const { event_id } of [body, twin]) {
        const rows = await h.owner
          .selectFrom('webinar_view')
          .select('id')
          .where('event_id', '=', event_id)
          .execute()
        expect(rows).toHaveLength(1)
        expect(await eventsOf(rows[0]?.id)).toHaveLength(1)
      }
    })
  })

  describe('событие webinar.viewed', () => {
    it('одно на просмотр: с регистрацией и сделкой или без клиента; привязка второго не пишет; телефона, email и лишних полей в нём нет', async () => {
      const phone = fakePhone()
      const email = fakeEmail()
      const webinar = webinarName()
      const reg = await register({ phone, webinar })
      const known = await viewRow(
        await watch(
          { phone, webinar, started_at: '2026-12-01T10:00:00Z', minutes: 12, secret: 'x' },
          reg,
        ),
      )
      expect(await eventsOf(known?.id)).toEqual([
        {
          type: 'webinar.viewed',
          entity_type: 'webinar_view',
          actor_type: 'intake_source',
          actor_id: source.source.id,
          body: {
            event_id: expect.stringMatching(/^evt_/),
            project_id: project,
            actor: { type: 'intake_source', id: source.source.id },
            webinar_view_id: known?.id,
            contact_id: reg.contact_id,
            registration_id: reg.registration_id,
            deal_id: reg.deal_id,
            source_id: source.source.id,
            webinar,
            started_at: '2026-12-01T10:00:00.000Z',
            finished_at: null,
            minutes: 12,
          },
        },
      ])
      const event = await watch({ email, webinar })
      const id = (await viewRow(event))?.id
      const contact = await createContact({ emails: [email] })
      expect((await ownerOf(event))?.contact).toBe(contact)
      const events = await eventsOf(id)
      expect(events).toHaveLength(1)
      expect(events[0]?.body).toMatchObject({ contact_id: null, registration_id: null })
      expect(JSON.stringify(events)).not.toContain(email)
    })
  })

  describe('клиент появился', () => {
    const cleared = {
      phone: null,
      dial_code: null,
      email: null,
      phone_key: null,
      email_key: null,
    }

    it('создан вручную, ключом API, заявкой; телефон просмотра стёрт, незнакомый email остался, время прихода прежнее', async () => {
      const key = await createApiKey(
        h,
        admin,
        project,
        await createRole(h, project, fullPermissions()),
      )
      const ways: ((phone: string) => Promise<string>)[] = [
        (phone) => createContact({ phones: [phone] }),
        async (phone) =>
          (
            await json<{ id: string }>(
              await key.api('POST', '/v1/contacts', {
                body: { firstName: 'Вигаданий', phones: [phone] },
              }),
              201,
            )
          ).id,
        async (phone) => (await register({ phone, webinar: webinarName() })).contact_id,
      ]
      for (const appear of ways) {
        const phone = fakePhone()
        const event = await watch({ phone, email: fakeEmail(), webinar: webinarName() })
        const before = await viewRow(event)
        expect(before?.contact_id).toBeNull()
        const contact = await appear(phone)
        expect(await viewRow(event)).toEqual({
          ...before,
          ...cleared,
          email: before?.email,
          contact_id: contact,
        })
        expect((await unlinked()).data.map((item) => item.eventId)).not.toContain(event)
      }
    })

    it('номер или email добавили в карточку; чужой номер не привязывает', async () => {
      const phone = fakePhone()
      const email = fakeEmail()
      const webinar = webinarName()
      const byPhone = await watch({ phone, webinar })
      const byEmail = await watch({ email, webinar })
      const contact = await createContact({ phones: [fakePhone()] })
      expect((await ownerOf(byPhone))?.contact).toBeNull()
      await json(await call('PATCH', `/contacts/${contact}`, { phones: [fakePhone(), phone] }))
      expect(await ownerOf(byPhone)).toEqual({ contact, registration: null })
      expect((await ownerOf(byEmail))?.contact).toBeNull()
      await json(await call('PATCH', `/contacts/${contact}`, { emails: [email] }))
      expect(await ownerOf(byEmail)).toEqual({ contact, registration: null })
      // Номер убрали — просмотр остаётся у клиента.
      await json(await call('PATCH', `/contacts/${contact}`, { phones: [] }))
      expect((await ownerOf(byPhone))?.contact).toBe(contact)
    })

    it('его заявка на вебинар пришла раньше просмотра — просмотр записан в неё с историей источника; более новый просмотр старым не заменяется; заявка позже просмотра — не к нему', async () => {
      const webinar = webinarName()
      const phone = fakePhone()
      const email = fakeEmail()
      const reg = await register({ email, webinar })
      const lost = await watch({ phone, webinar: webinar.toUpperCase(), minutes: 33, percent: 5 })
      await json(await call('PATCH', `/contacts/${reg.contact_id}`, { phones: [phone] }))
      expect(await ownerOf(lost)).toEqual({
        contact: reg.contact_id,
        registration: reg.registration_id,
      })
      const registration = () =>
        h.owner
          .selectFrom('registration')
          .select(['view_minutes', 'view_extra', 'view_updated_at'])
          .where('id', '=', reg.registration_id)
          .executeTakeFirstOrThrow()
      expect(await registration()).toEqual({
        view_minutes: 33,
        view_extra: { percent: 5 },
        view_updated_at: (await viewRow(lost))?.created_at,
      })
      const history = await h.owner
        .selectFrom('change_log')
        .select(['field', 'after', 'actor_id', 'actor_intake_source_id'])
        .where('entity_id', '=', reg.registration_id)
        .where('field', '=', 'viewMinutes')
        .execute()
      expect(history).toEqual([
        {
          field: 'viewMinutes',
          after: 33,
          actor_id: null,
          actor_intake_source_id: source.source.id,
        },
      ])

      // Второй ждущий просмотр старше того, что уже записан.
      const second = fakePhone()
      const old = await watch({ phone: second, webinar, minutes: 1 })
      await watch({ phone, webinar, minutes: 77 }, reg)
      await json(await call('PATCH', `/contacts/${reg.contact_id}`, { phones: [phone, second] }))
      expect((await ownerOf(old))?.registration).toBe(reg.registration_id)
      expect((await registration()).view_minutes).toBe(77)

      const early = fakePhone()
      const before = await watch({ phone: early, webinar, minutes: 9 })
      const later = await register({ phone: early, webinar })
      expect(await ownerOf(before)).toEqual({ contact: later.contact_id, registration: null })
      // Заявка — по email, номер добавили после неё: просмотр всё равно был раньше.
      const added = fakePhone()
      const waiting = await watch({ phone: added, webinar, minutes: 9 })
      const byEmail = await register({ email: fakeEmail(), webinar })
      await json(await call('PATCH', `/contacts/${byEmail.contact_id}`, { phones: [added] }))
      expect(await ownerOf(waiting)).toEqual({ contact: byEmail.contact_id, registration: null })
    })

    it('чего у клиента нет — телефон или email просмотра — остаётся у просмотра и видно под остальными полями; что есть — стёрто', async () => {
      const [phone, second] = [fakePhone(), fakePhone()]
      const [email, stranger] = [fakeEmail(), `Neznaiomyi.${fakeEmail()}`]
      const webinar = webinarName()
      const keys = async (event: string) => {
        const row = await viewRow(event)
        return [row?.phone, row?.dial_code, row?.email, row?.phone_key, row?.email_key]
      }
      const contact = await createContact({ phones: [phone], emails: [email] })
      const local = second.slice(4)
      // Сразу при приёме: по номеру и по email; телефон, который не разобрать, — тоже.
      const byPhone = await watch({ phone, email: stranger, webinar })
      const byEmail = await watch({ phone: '12', dial_code: '+380', email, webinar })
      const known = await watch({ phone, email: email.toUpperCase(), webinar })
      expect((await ownerOf(byPhone))?.contact).toBe(contact)
      expect(await keys(byPhone)).toEqual([null, null, stranger, null, null])
      expect((await ownerOf(byEmail))?.contact).toBe(contact)
      expect(await keys(byEmail)).toEqual(['12', '+380', null, null, null])
      expect(await keys(known)).toEqual([null, null, null, null, null])
      // И при поздней привязке, и у просмотра с заявкой.
      const lateEmail = fakeEmail()
      const late = await watch({ phone: local, dial_code: '+380', email: lateEmail, webinar })
      const added = await createContact({ emails: [lateEmail] })
      expect((await ownerOf(late))?.contact).toBe(added)
      expect(await keys(late)).toEqual([local, '+380', null, null, null])
      const reg = await register({ phone: second, webinar })
      const registered = await watch({ phone: second, email: stranger, webinar }, reg)
      expect(await keys(registered)).toEqual([null, null, stranger, null, null])

      expect((await timeline('contacts', added))[0]?.webinarView).toMatchObject({
        phone: local,
        dialCode: '+380',
        email: null,
      })
      expect((await timeline('contacts', contact)).map((i) => i.webinarView?.email)).toEqual([
        null,
        null,
        stranger,
      ])
      // Лента сделки: без доступа к контакту остатка не видно.
      const noContacts = await memberWith((p) => {
        p.actions.contacts = []
      })
      expect((await timeline('deals', reg.deal_id))[0]?.webinarView?.email).toBe(stranger)
      expect((await timeline('deals', reg.deal_id, noContacts))[0]?.webinarView).toMatchObject({
        phone: null,
        dialCode: null,
        email: null,
        extra: null,
      })
      expect((await call('DELETE', `/contacts/${contact}`)).status).toBe(204)
      expect((await call('DELETE', `/contacts/${contact}/permanent`)).status).toBe(204)
      expect(await viewRow(byPhone)).toBeUndefined()
    })

    it('ждущие просмотры клиента ищутся по обоим индексам, а не чтением всех', async () => {
      const contact = await createContact({ phones: [fakePhone()], emails: [fakeEmail()] })
      await sql`
        insert into webinar_view (project_id, intake_source_id, webinar, phone_key, email_key)
        select ${project}, ${source.source.id}, 'Замір', '+38050' || n, 'plan-' || n || '@example.com'
        from generate_series(1000000, 1020000) n
      `.execute(h.owner)
      await sql`analyze webinar_view, contact_phone, contact_email`.execute(h.owner)
      const plan = await withProject(h.appDb, project, (trx) =>
        waitingViews(trx, contact).explain('json'),
      )
      await sql`delete from webinar_view where webinar = 'Замір'`.execute(h.owner)
      const text = JSON.stringify(plan)
      expect(text).toContain('webinar_view_unlinked_phone_idx')
      expect(text).toContain('webinar_view_unlinked_email_idx')
    })

    it('общий номер — остаётся ничьим; дубли слили — просмотр у оставшегося', async () => {
      const phone = fakePhone()
      const a = await createContact({ phones: [phone] })
      const b = await createContact({ phones: [phone] })
      const event = await watch({ phone, webinar: webinarName() })
      await json(await call('PATCH', `/contacts/${a}`, { phones: [phone], emails: [fakeEmail()] }))
      expect((await ownerOf(event))?.contact).toBeNull()
      const merge = await json<{ merge: { id: string } }>(
        await call('POST', `/contacts/${a}/merge`, { merge_contact_id: b }),
      )
      expect((await ownerOf(event))?.contact).toBe(a)
      // Отмена слияния привязанное после него не отвязывает.
      await json(await call('POST', `/merges/${merge.merge.id}/undo`))
      expect((await ownerOf(event))?.contact).toBe(a)
    })

    it('просмотр и клиент приходят одновременно — просмотр всегда у клиента', async () => {
      for (let i = 0; i < 8; i++) {
        const phone = fakePhone()
        const event_id = unique('view')
        const [, contact] = await Promise.all([
          send('/intake/webinar-views', source.key, { event_id, phone, webinar: 'Гонка' }),
          i % 2 === 0
            ? createContact({ phones: [phone] })
            : register({ phone }).then((reg) => reg.contact_id),
        ])
        expect((await ownerOf(event_id))?.contact).toBe(contact)
      }
    })
  })

  describe('слияние, корзина, удаление', () => {
    it('слияние переносит просмотры, отмена возвращает', async () => {
      const phone = fakePhone()
      const survivor = await createContact({ phones: [fakePhone()] })
      const merged = await createContact({ phones: [phone] })
      const event = await watch({ phone, webinar: webinarName() })
      const { merge } = await json<{ merge: { id: string } }>(
        await call('POST', `/contacts/${survivor}/merge`, { merge_contact_id: merged }),
      )
      expect((await ownerOf(event))?.contact).toBe(survivor)
      expect(await timeline('contacts', survivor)).toHaveLength(1)
      await json(await call('POST', `/merges/${merge.id}/undo`))
      expect((await ownerOf(event))?.contact).toBe(merged)
      expect(await timeline('contacts', survivor)).toEqual([])
    })

    it('слияния до миграции 0083: отмена возвращает и просмотр заявки, по шагам цепочки; отменённое слияние и слияние сделок строк не получают', async () => {
      const merge = async (survivor: string, merged: string) =>
        (
          await json<{ merge: { id: string } }>(
            await call('POST', `/contacts/${survivor}/merge`, { merge_contact_id: merged }),
          )
        ).merge.id
      const items = async () =>
        (
          await sql<{ merge_id: string; event_id: string | null }>`
            select i.merge_id, v.event_id from merge_moved_item i
            left join webinar_view v on v.id = i.item_id
            where i.kind = 'webinar_view'
          `.execute(h.owner)
        ).rows
      const webinar = webinarName()
      const viewer = async () => {
        const phone = fakePhone()
        const reg = await register({ phone, webinar })
        return { reg, event: await watch({ phone, webinar }, reg) }
      }
      const { reg, event } = await viewer()
      const [a, b] = [await createContact({}), await createContact({})]
      const first = await merge(b, reg.contact_id)
      const second = await merge(a, b)
      const undone = await viewer()
      const cancelled = await merge(a, undone.reg.contact_id)
      await json(await call('POST', `/merges/${cancelled}/undo`))
      // Слияние сделок тоже переносит заявку, но просмотр — запись контакта.
      const spare = await register({ phone: fakePhone(), webinar: webinarName() })
      await json(
        await call('POST', `/deals/${spare.deal_id}/merge`, { merge_deal_id: undone.reg.deal_id }),
      )

      // База, какой её видит миграция: слияния есть, просмотров и строк о них ещё нет.
      const left = await h.owner.transaction().execute(async (trx) => {
        await down(trx as unknown as Kysely<unknown>)
        const found = await trx
          .selectFrom('merge_moved_item')
          .select('id')
          .where('kind', '=', 'webinar_view')
          .execute()
        await up(trx as unknown as Kysely<unknown>)
        return found
      })
      expect(left).toEqual([])
      const rows = await items()
      expect(rows.filter((row) => row.event_id === undone.event)).toEqual([])
      expect(new Set(rows.filter((r) => r.event_id === event).map((r) => r.merge_id))).toEqual(
        new Set([first, second]),
      )

      expect((await ownerOf(event))?.contact).toBe(a)
      await json(await call('POST', `/merges/${second}/undo`))
      expect((await ownerOf(event))?.contact).toBe(b)
      await json(await call('POST', `/merges/${first}/undo`))
      expect(await ownerOf(event)).toEqual({
        contact: reg.contact_id,
        registration: reg.registration_id,
      })
    })

    it('в корзине просмотры остаются у контакта; новый просмотр ждёт и привязывается при восстановлении', async () => {
      const phone = fakePhone()
      const contact = await createContact({ phones: [phone] })
      const before = await watch({ phone, webinar: webinarName() })
      expect((await call('DELETE', `/contacts/${contact}`)).status).toBe(204)
      expect((await ownerOf(before))?.contact).toBe(contact)
      const during = await watch({ phone, webinar: webinarName() })
      expect((await ownerOf(during))?.contact).toBeNull()
      await json(await call('POST', `/contacts/${contact}/restore`))
      expect((await ownerOf(during))?.contact).toBe(contact)
      expect(await timeline('contacts', contact)).toHaveLength(2)
    })

    it('удалён окончательно — просмотров нет, и ждущих с его номером тоже; у другого клиента и в другом проекте — на месте', async () => {
      const phone = fakePhone()
      const webinar = webinarName()
      const reg = await register({ phone, webinar })
      const own = [
        await watch({ phone, webinar }, reg),
        await watch({ phone, webinar: webinarName() }),
      ]
      expect(
        (await call('DELETE', `/contacts/${reg.contact_id}?confirm=${reg.deal_id}`)).status,
      ).toBe(204)
      const waiting = await watch({ phone, webinar })
      const neighbour = await watch({ phone: fakePhone(), webinar })
      const foreign = await watch({ phone, webinar }, undefined, sourceB.key)
      expect((await call('DELETE', `/contacts/${reg.contact_id}/permanent`)).status).toBe(204)
      for (const event of [...own, waiting]) expect(await viewRow(event)).toBeUndefined()
      for (const event of [neighbour, foreign]) expect(await viewRow(event)).toBeDefined()
    })

    it('ночная очистка: просмотр без клиента старше года удалён, младше года и просмотры клиентов — на месте', async () => {
      const phone = fakePhone()
      await createContact({ phones: [phone] })
      const webinar = webinarName()
      const old = await watch({ phone: fakePhone(), webinar })
      const recent = await watch({ phone: fakePhone(), webinar })
      const linked = await watch({ phone, webinar })
      const age = (event: string, days: number) =>
        sql`
          update webinar_view set created_at = now() - make_interval(days => ${days})
          where event_id = ${event}
        `.execute(h.owner)
      await age(old, 366)
      await age(recent, 364)
      await age(linked, 800)
      expect((await purgeInbound(h.appDb)).views).toBe(1)
      expect(await viewRow(old)).toBeUndefined()
      expect(await viewRow(recent)).toBeDefined()
      expect(await viewRow(linked)).toBeDefined()
    })
  })

  describe('лента', () => {
    it('контакт — все его просмотры; сделка — свои заявки и просмотры клиента без заявки; у другой сделки чужой заявки нет', async () => {
      const phone = fakePhone()
      const webinar = webinarName()
      const reg = await register({ phone, webinar, name: 'Вигадана Глядачка' })
      const secondSource = await createSource(project)
      const second = await register({ phone, webinar: webinarName() }, secondSource.key)
      expect(second.contact_id).toBe(reg.contact_id)
      expect(second.deal_id).not.toBe(reg.deal_id)
      const plain = webinarName()
      await watch(
        {
          phone,
          webinar,
          started_at: '2026-12-01T10:00:00Z',
          finished_at: '2026-12-01T11:00:00Z',
          minutes: 60,
          percent: 80,
        },
        reg,
      )
      await watch({ phone, webinar: plain })
      const items = await timeline('contacts', reg.contact_id)
      expect(items).toEqual([
        {
          kind: 'webinar_view',
          id: expect.any(String),
          occurredAt: expect.any(String),
          actorId: null,
          actorApiKeyId: null,
          actorName: source.source.name,
          webinarView: {
            webinar: plain,
            startedAt: null,
            finishedAt: null,
            minutes: null,
            registered: false,
            extra: {},
            phone: null,
            dialCode: null,
            email: null,
          },
        },
        {
          kind: 'webinar_view',
          id: expect.any(String),
          occurredAt: expect.any(String),
          actorId: null,
          actorApiKeyId: null,
          actorName: source.source.name,
          webinarView: {
            webinar,
            startedAt: '2026-12-01T10:00:00.000Z',
            finishedAt: '2026-12-01T11:00:00.000Z',
            minutes: 60,
            registered: true,
            extra: { percent: 80 },
            phone: null,
            dialCode: null,
            email: null,
          },
        },
      ])
      expect(await timeline('deals', reg.deal_id)).toEqual(items)
      expect((await timeline('deals', second.deal_id)).map((i) => i.webinarView?.webinar)).toEqual([
        plain,
      ])
      // В общей ленте — вместе с остальным, и страницы не теряют строк.
      const all: string[] = []
      let cursor: string | null = null
      do {
        const query: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
        const page: Page<TimelineItem> = await json(
          await call('GET', `/contacts/${reg.contact_id}/timeline?limit=1${query}`),
        )
        all.push(...page.data.map((item) => `${item.kind}/${item.id}`))
        cursor = page.next_cursor
      } while (cursor)
      expect(new Set(all).size).toBe(all.length)
      expect(all.filter((key) => key.startsWith('webinar_view/'))).toHaveLength(2)
    })

    it('организация — просмотров людей в её ленте нет', async () => {
      const { id } = await json<{ id: string }>(
        await call('POST', '/organizations', { name: 'Вигадана організація' }),
        201,
      )
      const phone = fakePhone()
      await createContact({ phones: [phone], organizationId: id })
      await watch({ phone, webinar: webinarName() })
      expect(await timeline('organizations', id)).toEqual([])
    })

    it('права: без доступа к сделке просмотр заявки в ленте контакта не виден; без доступа к контакту в ленте сделки нет его просмотров и лишних полей', async () => {
      const phone = fakePhone()
      const webinar = webinarName()
      const plain = webinarName()
      const reg = await register({ phone, webinar })
      await watch({ phone, webinar, percent: 1 }, reg)
      await watch({ phone, webinar: plain, percent: 2 })
      const titles = async (entity: 'contacts' | 'deals', id: string, user: SignedInUser) =>
        (await timeline(entity, id, user)).map((item) => [
          item.webinarView?.webinar,
          item.webinarView?.extra,
        ])
      const both = [
        [plain, { percent: 2 }],
        [webinar, { percent: 1 }],
      ]
      expect(await titles('contacts', reg.contact_id, admin)).toEqual(both)

      const noDeals = await memberWith((p) => {
        p.actions.deals = []
      })
      expect(await titles('contacts', reg.contact_id, noDeals)).toEqual([both[0]])
      // Сделка без ответственного — в общей очереди, её видят все; чужая — нет.
      await h.owner
        .updateTable('deal')
        .set({ owner_id: admin.id })
        .where('id', '=', reg.deal_id)
        .execute()
      const ownDeals = await memberWith((p) => {
        p.scopes.deals = { read: 'own', write: 'own' }
      })
      expect(await titles('contacts', reg.contact_id, ownDeals)).toEqual([both[0]])

      const hidden = [[webinar, null]]
      const noContacts = await memberWith((p) => {
        p.actions.contacts = []
      })
      expect(await titles('deals', reg.deal_id, noContacts)).toEqual(hidden)
      const ownContacts = await memberWith((p) => {
        p.scopes.contacts = { read: 'own', write: 'own' }
      })
      expect(await titles('deals', reg.deal_id, ownContacts)).toEqual(hidden)
      // Сделка в корзине — её заявки в ленте контакта не видны никому, кроме корзины.
      expect((await call('DELETE', `/deals/${reg.deal_id}`)).status).toBe(204)
      expect(await titles('contacts', reg.contact_id, admin)).toEqual([both[0]])
    })
  })

  describe('просмотры без клиента: права и изоляция', () => {
    it('курсор ведёт по всем, новые сверху; неверный курсор — 400', async () => {
      const own = await createSource(project)
      const events: string[] = []
      for (let i = 0; i < 3; i++) {
        events.unshift(
          await watch({ phone: fakePhone(), webinar: webinarName() }, undefined, own.key),
        )
      }
      const first = await unlinked(own.source.id, '?limit=2')
      const second = await unlinked(
        own.source.id,
        `?limit=2&cursor=${encodeURIComponent(first.next_cursor ?? '')}`,
      )
      expect([...first.data, ...second.data].map((item) => item.eventId)).toEqual(events)
      expect(second.next_cursor).toBeNull()
      const bad = await call('GET', `/intake-sources/${own.source.id}/unlinked-views?cursor=x`)
      expect(bad.status).toBe(400)
    })

    it('без «интеграции: смотреть» — 403; из другого проекта — 404; ключ API — 403', async () => {
      const path = `/intake-sources/${source.source.id}/unlinked-views`
      const user = await memberWith((p) => {
        p.actions.integrations = []
      })
      const refused = await call('GET', path, undefined, user)
      expect(refused.status).toBe(403)
      expect((await problemOf(refused)).code).toBe('PERMISSION_DENIED')
      expect((await call('GET', path, undefined, admin, other)).status).toBe(404)
      const key = await createApiKey(
        h,
        admin,
        project,
        await createRole(h, project, fullPermissions()),
      )
      expect((await key.api('GET', `/v1${path}`)).status).toBe(403)
    })

    it('клиент другого проекта с тем же номером просмотр не получает', async () => {
      const phone = fakePhone()
      const event = await watch({ phone, webinar: webinarName() })
      await json(
        await call('POST', '/contacts', { firstName: 'Чужий', phones: [phone] }, admin, other),
        201,
      )
      await register({ phone }, sourceB.key)
      expect(await ownerOf(event)).toEqual({ contact: null, registration: null })
      const seen = await withProject(h.appDb, other, (trx) =>
        trx.selectFrom('webinar_view').select('id').where('event_id', '=', event).execute(),
      )
      expect(seen).toEqual([])
    })
  })
})
