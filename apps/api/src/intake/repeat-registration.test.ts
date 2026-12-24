import { randomInt } from 'node:crypto'
import {
  fullPermissions,
  type IntakeDealMode,
  type IntakeSourceWithKey,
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

// Уведомление «повторная заявка» (тикет crm-intake/17) на настоящем PostgreSQL: заявка легла в
// открытую сделку — её ответственному одно уведомление; что в нём видно, решают права читающего.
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

  const createSource = async (dealMode: IntakeDealMode = 'open_deal') =>
    json<IntakeSourceWithKey>(
      await admin.api('POST', '/v1/intake-sources', {
        project,
        body: { name: `Лендінг ${++counter}`, pipelineId: pipeline, dealMode },
      }),
      201,
    )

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
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({ project_id: project, code: 'repeat', name: 'Повторні', position: 100 })
      .returning('id')
      .executeTakeFirstOrThrow()
    pipeline = id
    await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: id, name: 'Новий', position: 1 })
      .execute()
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
    const unread = await json<{ count: number }>(
      await owner.api('GET', '/v1/notifications/unread-count', { project }),
    )
    expect(unread.count).toBe(1)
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

  it('сделка без ответственного, новая сделка, закрытая сделка и «завжди нова угода» — уведомления нет', async () => {
    const phone = fakePhone()
    const first = await register({ phone })
    expect((await register({ phone })).deal_id).toBe(first.deal_id)
    // Новая сделка с ответственным из заявки — не повторная.
    const { email } = await h.owner
      .selectFrom('user')
      .select('email')
      .where('id', '=', owner.id)
      .executeTakeFirstOrThrow()
    const created = await register({ phone: fakePhone(), owner_email: email })
    expect(created.deal_created).toBe(true)
    await setOwner(first.deal_id, owner.id)
    const always = await createSource('new_deal')
    expect((await register({ phone }, 201, always.key)).deal_created).toBe(true)
    await h.owner
      .updateTable('deal')
      .set({ status: 'won', won_at: new Date() } as never)
      .where('primary_contact_id', '=', first.contact_id)
      .execute()
    expect((await register({ phone })).deal_created).toBe(true)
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
    expect((await list(owner)).map((item) => item.deal?.id)).toEqual([second.deal_id])
  })
})
