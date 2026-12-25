import { randomInt } from 'node:crypto'
import { withProject } from '@alpi/db'
import {
  fullPermissions,
  type IntakeDealMode,
  type IntakeSourceWithKey,
  parseRegistration,
  type RegistrationAccepted,
  type RolePermissions,
} from '@alpi/shared'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { NotificationsPage } from '../notifications/routes.ts'
import {
  type ApiHarness,
  ORIGIN,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createRole } from '../testing/api-key.ts'
import { processRegistration } from './process.ts'

// Уведомление «повторная заявка» (тикет crm-intake/17) на настоящем PostgreSQL: заявка легла в
// открытую сделку — её ответственному одно уведомление; что в нём видно, решают права читающего.
// Заявка создала новую сделку — ответственным открытых сделок клиента (тикет crm-intake/18); легла в
// одну из нескольких — ответственному каждой (тикет crm-build/41).
// Имена, телефоны и email — выдуманные.

const fakePhone = () => `+38050${randomInt(1_000_000, 9_999_999)}`
let counter = 0
const eventId = () => `repeat-${++counter}-${randomInt(1e9)}`

describe('уведомление о повторной заявке', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let owner: SignedInUser
  let project: string
  let pipeline: string
  let source: IntakeSourceWithKey

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return text === '' ? (undefined as T) : (JSON.parse(text) as T)
  }

  async function register(body: Record<string, unknown>, status = 201, key = source.key) {
    const headers = {
      origin: ORIGIN,
      'content-type': 'application/json',
      authorization: `Bearer ${key}`,
    }
    const res = await h.app.request(`${ORIGIN}/intake/registrations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ event_id: eventId(), ...body }),
    })
    return json<
      RegistrationAccepted & { registration_id: string; contact_id: string; deal_id: string }
    >(res, status)
  }

  const createSource = async (dealMode: IntakeDealMode = 'open_deal', pipelineId = pipeline) =>
    json<IntakeSourceWithKey>(
      await admin.api('POST', '/v1/intake-sources', {
        project,
        body: { name: `Лендінг ${++counter}`, pipelineId, dealMode },
      }),
      201,
    )

  /** Воронка с одним этапом. */
  async function createPipeline() {
    const n = ++counter
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({ project_id: project, code: `repeat${n}`, name: `Повторні ${n}`, position: 100 + n })
      .returning('id')
      .executeTakeFirstOrThrow()
    await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: id, name: 'Новий', position: 1 })
      .execute()
    return id
  }

  const unread = async (user: SignedInUser) =>
    (
      await json<{ count: number }>(
        await user.api('GET', '/v1/notifications/unread-count', { project }),
      )
    ).count

  const markAllRead = async (user: SignedInUser) =>
    (
      await json<{ updated: number }>(
        await user.api('POST', '/v1/notifications/read', { project, body: {} }),
      )
    ).updated

  const setOwner = (dealId: string, userId: string | null) =>
    h.owner.updateTable('deal').set({ owner_id: userId }).where('id', '=', dealId).execute()

  const list = async (user: SignedInUser) =>
    (await json<NotificationsPage>(await user.api('GET', '/v1/notifications', { project }))).data

  /** Уведомления о заявках сделки `dealId` — из базы, кому бы ни пришли. */
  const stored = (registrationIds: string[]) =>
    h.owner
      .selectFrom('notification')
      .select(['user_id', 'kind', 'registration_id'])
      .where('registration_id', 'in', registrationIds)
      .execute()

  const setRole = async (user: SignedInUser, change: (permissions: RolePermissions) => void) => {
    const permissions = fullPermissions()
    change(permissions)
    await h.owner
      .updateTable('project_member')
      .set({ role_id: await createRole(h, project, permissions) })
      .where('project_id', '=', project)
      .where('user_id', '=', user.id)
      .execute()
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_repeat_registration')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Повторні заявки')).id
    pipeline = await createPipeline()
    source = await createSource()
  })

  beforeEach(async () => {
    owner = await h.signIn()
    await h.addMember(project, owner.id, 'manager')
  })

  afterAll(async () => {
    await h?.stop()
  })

  it('заявка легла в открытую сделку — ответственному одно уведомление со сделкой и формой, без имени и телефона; другим — ничего', async () => {
    const phone = fakePhone()
    const first = await register({ phone, name: 'Олена Вигадана', form: 'Вебінар' })
    await setOwner(first.deal_id, owner.id)
    const again = await register({ phone, name: 'Олена Вигадана', form: 'Безкоштовний урок' })
    expect(again).toMatchObject({ deal_id: first.deal_id, deal_created: false })
    expect(await list(owner)).toEqual([
      {
        id: expect.any(String),
        kind: 'repeat_registration',
        count: 1,
        deal: { id: first.deal_id, title: 'Олена Вигадана · Вебінар' },
        form: 'Безкоштовний урок',
        task: null,
        taskStartAt: null,
        taskDay: null,
        actor: null,
        createdAt: expect.any(String),
        readAt: null,
      },
    ])
    expect(await stored([first.registration_id, again.registration_id])).toEqual([
      {
        user_id: owner.id,
        kind: 'repeat_registration',
        registration_id: again.registration_id,
      },
    ])
    expect(await unread(owner)).toBe(1)
  })

  it('повтор event_id, в том числе одновременный, второго уведомления не даёт', async () => {
    const phone = fakePhone()
    const first = await register({ phone })
    await setOwner(first.deal_id, owner.id)
    const body = { event_id: eventId(), phone }
    await register(body)
    await register(body, 200)
    const twin = { event_id: eventId(), phone }
    const headers = {
      origin: ORIGIN,
      'content-type': 'application/json',
      authorization: `Bearer ${source.key}`,
    }
    const answers = await Promise.all(
      [1, 2, 3].map(() =>
        h.app.request(`${ORIGIN}/intake/registrations`, {
          method: 'POST',
          headers,
          body: JSON.stringify(twin),
        }),
      ),
    )
    expect(answers.map((res) => res.status).sort()).toEqual([200, 200, 201])
    expect(await list(owner)).toHaveLength(2)
  })

  it('сделка без ответственного, новый клиент, закрытая, архивная и удалённая сделка — уведомления нет', async () => {
    const phone = fakePhone()
    const first = await register({ phone })
    expect((await register({ phone })).deal_id).toBe(first.deal_id)
    // Без ответственного — и когда создаётся новая: говорить некому.
    const always = await createSource('new_deal')
    expect((await register({ phone }, 201, always.key)).deal_created).toBe(true)
    // Новая сделка нового клиента с ответственным из заявки — не повторная.
    const { email } = await h.owner
      .selectFrom('user')
      .select('email')
      .where('id', '=', owner.id)
      .executeTakeFirstOrThrow()
    const created = await register({ phone: fakePhone(), owner_email: email })
    expect(created.deal_created).toBe(true)
    const set = (values: Record<string, unknown>) =>
      h.owner
        .updateTable('deal')
        .set({
          owner_id: owner.id,
          status: 'open',
          won_at: null,
          archived_at: null,
          deleted_at: null,
          ...values,
        } as never)
        .where('primary_contact_id', '=', first.contact_id)
        .execute()
    for (const gone of [
      { status: 'won', won_at: new Date() },
      { archived_at: new Date() },
      { deleted_at: new Date() },
    ]) {
      await set(gone)
      expect((await register({ phone })).deal_created).toBe(true)
    }
    expect(await list(owner)).toEqual([])
    expect(
      await h.owner
        .selectFrom('notification')
        .select('id')
        .where('user_id', '=', owner.id)
        .execute(),
    ).toEqual([])
  })

  it('ответственный отключён — заявка принята, уведомления нет', async () => {
    const phone = fakePhone()
    const first = await register({ phone })
    await setOwner(first.deal_id, owner.id)
    await h.owner
      .updateTable('project_member')
      .set({ disabled_at: new Date() })
      .where('project_id', '=', project)
      .where('user_id', '=', owner.id)
      .execute()
    const again = await register({ phone })
    expect(again.deal_id).toBe(first.deal_id)
    expect(await stored([again.registration_id])).toEqual([])
  })

  it('получатель без доступа — уведомление есть, а сделки и формы в нём нет: нет права, чужая сделка, корзина', async () => {
    const phone = fakePhone()
    const first = await register({ phone, form: 'Таємна форма' })
    await setOwner(first.deal_id, owner.id)
    await register({ phone, form: 'Таємна форма' })
    const seen = async () => {
      const [item, ...rest] = await list(owner)
      expect(rest).toEqual([])
      return { deal: item?.deal?.id ?? null, form: item?.form }
    }
    const visible = { deal: first.deal_id, form: 'Таємна форма' }
    const hidden = { deal: null, form: null }
    expect(await seen()).toEqual(visible)

    await setRole(owner, (p) => {
      p.actions.deals = []
    })
    expect(await seen()).toEqual(hidden)
    // «Свои сделки»: сделку передали другому.
    await setRole(owner, (p) => {
      p.scopes.deals = { read: 'own', write: 'own' }
    })
    expect(await seen()).toEqual(visible)
    await setOwner(first.deal_id, admin.id)
    expect(await seen()).toEqual(hidden)
    await setOwner(first.deal_id, owner.id)
    const trashed = await admin.api('DELETE', `/v1/deals/${first.deal_id}`, { project })
    expect(trashed.status).toBe(204)
    expect(await seen()).toEqual(hidden)
  })

  it('сделку слили с другой — уведомление ведёт в оставшуюся', async () => {
    const phone = fakePhone()
    const first = await register({ phone })
    await setOwner(first.deal_id, owner.id)
    await register({ phone })
    const always = await createSource('new_deal')
    const second = await register({ phone }, 201, always.key)
    await setOwner(second.deal_id, owner.id)
    await json(
      await admin.api('POST', `/v1/deals/${second.deal_id}/merge`, {
        project,
        body: { merge_deal_id: first.deal_id },
      }),
    )
    // Повторная в старой сделке и новая сделка — обе в оставшейся.
    expect((await list(owner)).map((item) => item.deal?.id)).toEqual([
      second.deal_id,
      second.deal_id,
    ])
  })

  describe('заявка создала новую сделку, а у клиента есть открытая (тикет crm-intake/18)', () => {
    /** Открытая сделка ответственного `owner` и новая сделка того же клиента. */
    async function openAndNew({
      form = 'Нова форма',
      key,
      body = {},
    }: {
      form?: string
      key?: string
      body?: Record<string, unknown>
    } = {}) {
      const phone = fakePhone()
      const open = await register({ phone, form: 'Стара форма' })
      await setOwner(open.deal_id, owner.id)
      const always = key ?? (await createSource('new_deal')).key
      const event_id = eventId()
      const sent = { event_id, phone, form, ...body }
      const created = await register(sent, 201, always)
      expect(created.deal_created).toBe(true)
      return { open, created, repeat: () => register(sent, 200, always) }
    }

    it('другая воронка и «завжди нова угода»: одно уведомление со ссылкой на новую сделку; повтор заявки второго не даёт', async () => {
      const elsewhere = await createSource('open_deal', await createPipeline())
      for (const key of [elsewhere.key, undefined]) {
        const before = (await list(owner)).length
        const { created, repeat } = await openAndNew({ ...(key && { key }) })
        await repeat()
        const [item, ...rest] = await list(owner)
        expect(rest).toHaveLength(before)
        expect(item).toMatchObject({
          kind: 'repeat_registration',
          deal: { id: created.deal_id },
          form: 'Нова форма',
        })
        expect(await stored([created.registration_id])).toHaveLength(1)
      }
    })

    it('новую сделку видеть не может — ссылка на свою, без формы и без названия новой', async () => {
      await setRole(owner, (p) => {
        p.scopes.deals = { read: 'own', write: 'own' }
      })
      const { email } = await h.owner
        .selectFrom('user')
        .select('email')
        .where('id', '=', admin.id)
        .executeTakeFirstOrThrow()
      const { open, created } = await openAndNew({
        form: 'Таємна форма',
        body: { name: 'Таємне Ім’я', owner_email: email },
      })
      const [item] = await list(owner)
      expect(item).toMatchObject({ deal: { id: open.deal_id }, form: null })
      expect(JSON.stringify(item)).not.toMatch(/Таємн/)
      expect(JSON.stringify(item)).not.toContain(created.deal_id)
      // Новую передали ему — теперь видна она.
      await setOwner(created.deal_id, owner.id)
      expect((await list(owner))[0]).toMatchObject({
        deal: { id: created.deal_id },
        form: 'Таємна форма',
      })
      // Не видно ни одной — уведомление без сделки.
      await setOwner(created.deal_id, admin.id)
      await setOwner(open.deal_id, admin.id)
      expect((await list(owner))[0]).toMatchObject({ deal: null, form: null })
    })

    it('воронка новой закрыта роли: уведомление о своей сделке остаётся в списке, числе и отметке; закрыты обе — его нет', async () => {
      const [closed, third] = [await createPipeline(), await createPipeline()]
      const { open } = await openAndNew({ key: (await createSource('open_deal', closed)).key })
      await setRole(owner, (p) => {
        p.pipelines = [pipeline]
      })
      expect((await list(owner)).map(({ deal, form }) => [deal?.id, form])).toEqual([
        [open.deal_id, null],
      ])
      expect(await unread(owner)).toBe(1)
      await setRole(owner, (p) => {
        p.pipelines = [third]
      })
      expect(await list(owner)).toEqual([])
      expect(await unread(owner)).toBe(0)
      expect(await markAllRead(owner)).toBe(0)
      await setRole(owner, (p) => {
        p.pipelines = [pipeline]
      })
      expect(await markAllRead(owner)).toBe(1)
      // Свою убрали в корзину: говорить о закрытой новой нечего.
      expect((await admin.api('DELETE', `/v1/deals/${open.deal_id}`, { project })).status).toBe(204)
      expect(await list(owner)).toEqual([])
    })

    it('свою сделку слили — ссылка на оставшуюся, и по цепочке', async () => {
      await setRole(owner, (p) => {
        p.pipelines = [pipeline]
      })
      const closed = await createSource('open_deal', await createPipeline())
      const { open } = await openAndNew({ key: closed.key })
      const targets = [
        await register({ phone: fakePhone() }),
        await register({ phone: fakePhone() }),
      ]
      let current = open.deal_id
      for (const { deal_id } of targets) {
        await json(
          await admin.api('POST', `/v1/deals/${deal_id}/merge`, {
            project,
            body: { merge_deal_id: current },
          }),
        )
        await setOwner(deal_id, owner.id)
        current = deal_id
      }
      expect((await list(owner)).map(({ deal }) => deal?.id)).toEqual([current])
    })

    it('ответственный обеих — одно; у двух открытых сделок разные ответственные — каждому по одному; отключённому — ничего', async () => {
      const { email } = await h.owner
        .selectFrom('user')
        .select('email')
        .where('id', '=', owner.id)
        .executeTakeFirstOrThrow()
      const both = await openAndNew({ body: { owner_email: email } })
      expect(await stored([both.created.registration_id])).toEqual([
        expect.objectContaining({ user_id: owner.id }),
      ])

      const [colleague, gone] = [await h.signIn(), await h.signIn()]
      for (const user of [colleague, gone]) await h.addMember(project, user.id, 'manager')
      await h.owner
        .updateTable('project_member')
        .set({ disabled_at: new Date() })
        .where('project_id', '=', project)
        .where('user_id', '=', gone.id)
        .execute()
      const phone = fakePhone()
      const always = await createSource('new_deal')
      for (const user of [owner, owner, colleague, gone]) {
        const { deal_id } = await register({ phone }, 201, always.key)
        await setOwner(deal_id, user.id)
      }
      const { registration_id } = await register({ phone }, 201, always.key)
      expect((await stored([registration_id])).map((row) => row.user_id).sort()).toEqual(
        [owner.id, colleague.id].sort(),
      )
    })
  })

  describe('заявка легла в открытую сделку, а у клиента их несколько (тикет crm-build/41)', () => {
    let colleague: SignedInUser

    beforeEach(async () => {
      colleague = await h.signIn()
      await h.addMember(project, colleague.id, 'manager')
      await setRole(colleague, () => {})
    })

    /** Открытая сделка клиента `phone` в своей новой воронке; ответственный — `user`. */
    async function dealElsewhere(phone: string, user: SignedInUser | null) {
      const pipelineId = await createPipeline()
      const { key } = await createSource('open_deal', pipelineId)
      const { deal_id, deal_created } = await register({ phone, form: 'Інша форма' }, 201, key)
      expect(deal_created).toBe(true)
      await setOwner(deal_id, user?.id ?? null)
      return { id: deal_id, pipelineId }
    }

    /** Сделка клиента в воронке `source`: в неё ляжет следующая заявка. */
    async function landing(user: SignedInUser) {
      const phone = fakePhone()
      const { deal_id } = await register({ phone, form: 'Стара форма' })
      await setOwner(deal_id, user.id)
      return { phone, id: deal_id }
    }

    const recipients = async (registrationId: string) =>
      (await stored([registrationId])).map((row) => row.user_id).sort()

    const dealsOf = async (user: SignedInUser) => (await list(user)).map(({ deal }) => deal?.id)

    it('каждому ответственному — одно, со ссылкой на его сделку; повтор заявки второго не даёт', async () => {
      const { phone, id } = await landing(owner)
      await dealElsewhere(phone, colleague)
      const last = await dealElsewhere(phone, colleague)
      await dealElsewhere(phone, owner)
      for (const user of [owner, colleague]) await markAllRead(user)

      const body = { event_id: eventId(), phone, name: 'Таємне Ім’я', form: 'Таємна форма' }
      const again = await register(body)
      expect(again).toMatchObject({ deal_id: id, deal_created: false })
      expect((await register(body, 200)).registration_id).toBe(again.registration_id)

      const both = [owner.id, colleague.id].sort()
      expect(await recipients(again.registration_id)).toEqual(both)
      for (const user of [owner, colleague]) expect(await unread(user)).toBe(1)
      expect((await list(owner))[0]).toMatchObject({ deal: { id }, form: 'Таємна форма' })
      // Коллега видит обе, но ведут его в свою — последнюю изменённую; о чужой не сказано ничего.
      const [item] = await list(colleague)
      expect(item).toMatchObject({ deal: { id: last.id }, form: null })
      expect(JSON.stringify(item)).not.toContain(id)
    })

    it('закрытая, архивная, удалённая и ничья сделка, отключённый и тот, кто своей не видит, — никому', async () => {
      const { phone } = await landing(owner)
      const gone = [
        { status: 'won', won_at: new Date() },
        { archived_at: new Date() },
        { deleted_at: new Date() },
      ]
      for (const values of gone) {
        const { id } = await dealElsewhere(phone, colleague)
        await h.owner
          .updateTable('deal')
          .set(values as never)
          .where('id', '=', id)
          .execute()
      }
      await dealElsewhere(phone, null)
      const [disabled, blind, outside] = [await h.signIn(), await h.signIn(), await h.signIn()]
      for (const user of [disabled, blind, outside]) {
        await h.addMember(project, user.id, 'manager')
        await dealElsewhere(phone, user)
      }
      await h.owner
        .updateTable('project_member')
        .set({ disabled_at: new Date() })
        .where('project_id', '=', project)
        .where('user_id', '=', disabled.id)
        .execute()
      await setRole(blind, (p) => {
        p.actions.deals = []
      })
      await setRole(outside, (p) => {
        p.pipelines = [pipeline]
      })
      const { registration_id } = await register({ phone })
      expect(await recipients(registration_id)).toEqual([owner.id])
    })

    it('из своих сделок — та, чья воронка открыта роли, хотя закрытую меняли позже', async () => {
      const { phone, id } = await landing(owner)
      const open = await dealElsewhere(phone, colleague)
      await dealElsewhere(phone, colleague)
      const mine = await dealElsewhere(phone, owner)
      await setRole(colleague, (p) => {
        p.pipelines = [pipeline, open.pipelineId]
      })
      // Сама сделка заявки её ответственному закрыта, а другая его — нет.
      await setRole(owner, (p) => {
        p.pipelines = [mine.pipelineId]
      })
      for (const user of [owner, colleague]) await markAllRead(user)
      expect((await register({ phone })).deal_id).toBe(id)
      expect((await dealsOf(colleague))[0]).toBe(open.id)
      expect((await dealsOf(owner))[0]).toBe(mine.id)
      for (const user of [owner, colleague]) expect(await unread(user)).toBe(1)
    })

    it('воронку своей сделки закрыли потом — уведомления нет, хотя сделка заявки видна; открыли — вернулось', async () => {
      const { phone, id } = await landing(owner)
      const mine = await dealElsewhere(phone, colleague)
      await markAllRead(colleague)
      expect((await register({ phone })).deal_id).toBe(id)
      await setRole(colleague, (p) => {
        p.pipelines = [pipeline]
      })
      expect(await dealsOf(colleague)).toEqual([])
      expect(await unread(colleague)).toBe(0)
      expect(await markAllRead(colleague)).toBe(0)
      await setRole(colleague, () => {})
      expect((await dealsOf(colleague))[0]).toBe(mine.id)
      expect(await unread(colleague)).toBe(1)
      // Свою убрали в корзину — чужая вместо неё не подставляется.
      expect((await admin.api('DELETE', `/v1/deals/${mine.id}`, { project })).status).toBe(204)
      expect((await list(colleague))[0]).toMatchObject({ deal: null, form: null })
    })

    it('чужую сделку заявки слили в созданную позже — о ней по-прежнему ни слова; в свою — форма видна', async () => {
      const { phone, id } = await landing(owner)
      const mine = await dealElsewhere(phone, colleague)
      expect((await register({ phone, form: 'Таємна форма' })).deal_id).toBe(id)
      const later = (await register({ phone: fakePhone() })).deal_id
      const merge = (survivor: string, merged: string) =>
        admin.api('POST', `/v1/deals/${survivor}/merge`, {
          project,
          body: { merge_deal_id: merged },
        })
      await json(await merge(later, id))
      expect((await list(colleague))[0]).toMatchObject({ deal: { id: mine.id }, form: null })
      await json(await merge(mine.id, later))
      expect((await list(colleague))[0]).toMatchObject({
        deal: { id: mine.id },
        form: 'Таємна форма',
      })
    })

    it('новую сделку слили в прежнюю сделку получателя — ссылка на неё, форма на месте', async () => {
      const phone = fakePhone()
      const mine = (await register({ phone })).deal_id
      await setOwner(mine, colleague.id)
      const always = await createSource('new_deal')
      const created = await register({ phone, form: 'Нова форма' }, 201, always.key)
      await json(
        await admin.api('POST', `/v1/deals/${mine}/merge`, {
          project,
          body: { merge_deal_id: created.deal_id },
        }),
      )
      expect((await list(colleague))[0]).toMatchObject({ deal: { id: mine }, form: 'Нова форма' })

      // Новую слили в прежнюю сделку другого клиента: это всё ещё сделка, которую завела заявка.
      const older = (await register({ phone: fakePhone() })).deal_id
      const next = await register({ phone, form: 'Друга форма' }, 201, always.key)
      await json(
        await admin.api('POST', `/v1/deals/${older}/merge`, {
          project,
          body: { merge_deal_id: next.deal_id },
        }),
      )
      expect((await list(colleague))[0]).toMatchObject({ deal: { id: older }, form: 'Друга форма' })
    })

    it('запросов к базе столько же, сколько бы сделок и ответственных ни было', async () => {
      let queries = 0
      const counting = h.appDb.withPlugin({
        transformQuery: (args) => {
          queries += 1
          return args.node
        },
        transformResult: async (args) => args.result,
      })
      const countFor = async (others: number) => {
        const { phone } = await landing(owner)
        for (let i = 0; i < others; i++) {
          const user = await h.signIn()
          await h.addMember(project, user.id, 'manager')
          await dealElsewhere(phone, user)
        }
        const parsed = parseRegistration({ event_id: eventId(), phone })
        if (!parsed.ok) throw new Error('заявка не разобрана')
        queries = 0
        const done = await withProject(counting, project, (trx) =>
          processRegistration(trx, { id: source.source.id, projectId: project }, parsed.value),
        )
        const spent = queries
        if (!done.ok) throw new Error(done.code)
        expect(await recipients(done.body.registration_id ?? '')).toHaveLength(others + 1)
        return spent
      }
      expect(await countFor(4)).toBe(await countFor(1))
    })
  })
})
