import { randomInt } from 'node:crypto'
import { withProject } from '@alpi/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ContactRemoval, ContactView, RestoredContactView } from '../contacts/contacts.ts'
import type { DealMergeResult } from '../merge/deal-core.ts'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import { purgeProjectTrash } from '../trash/purge.ts'
import { TRASH_PURGERS } from '../trash/purgers.ts'
import type { TrashPage } from '../trash/routes.ts'
import type { DealsPage } from './board.ts'
import type { DealView } from './store.ts'

// Сделка без контакта (тикет crm-deals/20) на настоящем PostgreSQL, API ходит ролью приложения:
// создание и правка, допродажа, удаление контакта с выбором, что станет со сделками, и его
// восстановление, корзина, охват, список с фильтрами и выгрузкой, события, изоляция проектов.
// Имена и телефоны — выдуманные.

const fakePhone = () => `+38067${randomInt(1_000_000, 9_999_999)}`
const DAY_MS = 86_400_000

describe('сделка без контакта (тикет crm-deals/20)', () => {
  let h: ApiHarness
  let admin: SignedInUser
  /** «Менеджер»: сделки и контакты — свои, удалять нельзя. */
  let manager: SignedInUser
  let other: SignedInUser
  /** Своё: удаляет контакты, сделки меняет, но не удаляет. */
  let keeper: SignedInUser
  /** Своё: удаляет контакты и сделки, но сделки не меняет. */
  let trasher: SignedInUser
  let project: string
  let foreign: string
  let pipeline: { id: string; stages: string[] }
  let upsell: { id: string; stages: string[] }
  let foreignPipeline: { id: string; stages: string[] }
  let counter = 0

  async function createPipeline(projectId: string, isUpsell = false) {
    counter += 1
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({
        project_id: projectId,
        code: `wc${counter}`,
        name: `Воронка ${counter}`,
        is_upsell: isUpsell,
        position: counter,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stages: string[] = []
    for (const name of ['Новий', 'Розмова']) {
      const stage = await h.owner
        .insertInto('stage')
        .values({ project_id: projectId, pipeline_id: id, name, position: stages.length + 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      stages.push(stage.id)
    }
    return { id, stages }
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_deal_without_contact_api')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Без контакту А')).id
    foreign = (await h.createProject(admin, 'Без контакту Б')).id
    pipeline = await createPipeline(project)
    upsell = await createPipeline(project, true)
    foreignPipeline = await createPipeline(foreign)
    manager = await h.signIn()
    other = await h.signIn()
    keeper = await h.signIn()
    trasher = await h.signIn()
    await h.addMember(project, manager.id, 'manager')
    await h.addMember(project, other.id, 'manager')
    const own = async (user: SignedInUser, deals: string[]) => {
      const roleId = await createRole(h, project, {
        actions: {
          deals,
          contacts: ['view', 'create', 'edit', 'delete'],
          trash: ['view', 'edit', 'delete'],
        },
      } as never)
      await h.owner
        .insertInto('project_member')
        .values({ project_id: project, user_id: user.id, role_id: roleId })
        .execute()
    }
    await own(keeper, ['view', 'create', 'edit'])
    await own(trasher, ['view', 'create', 'delete'])
  })

  afterAll(async () => {
    await h?.stop()
  })

  const call = (user: SignedInUser, method: Method, path: string, body?: unknown, at = project) =>
    user.api(method, path, { project: at, ...(body === undefined ? {} : { body }) })

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return (text === '' ? null : JSON.parse(text)) as T
  }

  /** Отказ `status` с телом `problem`. */
  async function refused(res: Response, status: number, problem: unknown) {
    expect(res.status, await res.clone().text()).toBe(status)
    expect(await problemOf(res)).toEqual(problem)
  }

  async function createContact(user = admin, at = project): Promise<ContactView> {
    counter += 1
    const body = { firstName: `Олена ${counter}`, lastName: 'Вигадана', phones: [fakePhone()] }
    return json<ContactView>(await call(user, 'POST', '/v1/contacts', body, at), 201)
  }

  async function createDeal(body: Record<string, unknown> = {}, user = admin, at = project) {
    counter += 1
    const place = at === project ? pipeline.id : foreignPipeline.id
    return json<DealView>(
      await call(
        user,
        'POST',
        '/v1/deals',
        { title: `Угода ${counter}`, pipelineId: place, ...body },
        at,
      ),
      201,
    )
  }

  const organization = async (name: string) =>
    (await json<{ id: string }>(await call(admin, 'POST', '/v1/organizations', { name }), 201)).id

  const getDeal = async (id: string) => json<DealView>(await call(admin, 'GET', `/v1/deals/${id}`))

  /** Сделка мимо API: основной контакт, запомненный контакт, в корзине ли. */
  async function stored(id: string) {
    const row = await h.owner
      .selectFrom('deal')
      .select(['primary_contact_id', 'trashed_contact_id', 'deleted_at'])
      .where('id', '=', id)
      .executeTakeFirst()
    if (!row) return null
    return {
      primary: row.primary_contact_id,
      remembered: row.trashed_contact_id,
      trashed: row.deleted_at !== null,
    }
  }

  /** Основной контакт сделки в истории: «было → стало» по порядку. */
  async function contactHistory(id: string) {
    const rows = await h.owner
      .selectFrom('change_log')
      .select(['before', 'after'])
      .where('entity_id', '=', id)
      .where('field', '=', 'primaryContactId')
      .orderBy('occurred_at')
      .orderBy('id')
      .execute()
    return rows.map((r) => [r.before, r.after])
  }

  const remove = (id: string, query = '', user = admin) =>
    call(user, 'DELETE', `/v1/contacts/${id}${query}`)
  const restore = (id: string, user = admin) => call(user, 'POST', `/v1/contacts/${id}/restore`)

  /** Контакт вернула из корзины синхронизация с Pipedrive: мимо API, память сделок остаётся. */
  const reviveBySync = (id: string) =>
    h.owner
      .updateTable('contact')
      .set({ deleted_at: null, deleted_by: null })
      .where('id', '=', id)
      .execute()

  const inTrash = async (id: string, user: SignedInUser) =>
    (await json<TrashPage>(await call(user, 'GET', '/v1/trash?type=contact&limit=200'))).data.some(
      (item) => item.id === id,
    )

  describe('создание и правка', () => {
    it('только с названием, только с организацией, contactId: null — контакта нет', async () => {
      const org = await organization('ТОВ Вигадка')
      expect(await createDeal({ title: 'Лише назва' })).toMatchObject({
        title: 'Лише назва',
        primaryContactId: null,
        organizationId: null,
      })
      expect(await createDeal({ organizationId: org })).toMatchObject({
        primaryContactId: null,
        organizationId: org,
      })
      expect((await createDeal({ contactId: null })).primaryContactId).toBeNull()
    })

    it('пустое название — отказ; contactId и contact сразу — отказ', async () => {
      for (const title of ['', '  ']) {
        await refused(
          await call(admin, 'POST', '/v1/deals', { title, pipelineId: pipeline.id }),
          400,
          pathError('INVALID_DEAL', 'title'),
        )
      }
      const both = {
        title: 'Обидва',
        pipelineId: pipeline.id,
        contactId: (await createContact()).id,
        contact: { firstName: 'Другий' },
      }
      await refused(
        await call(admin, 'POST', '/v1/deals', both),
        400,
        pathError('INVALID_DEAL', 'contactId'),
      )
    })

    it('контакт снимается и возвращается (PUT и PATCH), история хранит прежнее значение', async () => {
      const contact = await createContact()
      const deal = await createDeal({ contactId: contact.id })
      for (const method of ['PUT', 'PATCH'] as const) {
        const path = `/v1/deals/${deal.id}`
        const none = await json<DealView>(
          await call(admin, method, path, { primaryContactId: null }),
        )
        expect(none.primaryContactId).toBeNull()
        const back = await json<DealView>(
          await call(admin, method, path, { primaryContactId: contact.id }),
        )
        expect(back.primaryContactId).toBe(contact.id)
      }
      const off = [contact.id, null]
      const on = [null, contact.id]
      expect(await contactHistory(deal.id)).toEqual([off, on, off, on])
      // Снятый контакт сам не тронут.
      await json(await call(admin, 'GET', `/v1/contacts/${contact.id}`))
    })

    it('участник добавляется и без основного контакта; поставить участника основным нельзя', async () => {
      const deal = await createDeal()
      const person = await createContact()
      await json(
        await call(admin, 'POST', `/v1/deals/${deal.id}/participants`, { contactId: person.id }),
        201,
      )
      expect(await getDeal(deal.id)).toMatchObject({
        primaryContactId: null,
        participants: [{ contactId: person.id }],
      })
      await refused(
        await call(admin, 'PUT', `/v1/deals/${deal.id}`, { primaryContactId: person.id }),
        409,
        { code: 'CONTACT_IS_PARTICIPANT' },
      )
    })

    it('чужой контакт менеджер в сделку без контакта не ставит', async () => {
      const deal = await createDeal({}, manager)
      const hidden = await createContact(other)
      const res = await call(manager, 'PATCH', `/v1/deals/${deal.id}`, {
        primaryContactId: hidden.id,
      })
      expect([403, 404]).toContain(res.status)
      expect((await stored(deal.id))?.primary).toBeNull()
    })

    it('этап, выигрыш, корзина и восстановление — как у сделки с контактом', async () => {
      const deal = await createDeal()
      await json(
        await call(admin, 'POST', `/v1/deals/${deal.id}/stage`, { stageId: pipeline.stages[1] }),
      )
      await json(await call(admin, 'POST', `/v1/deals/${deal.id}/win`, {}))
      await json(await call(admin, 'DELETE', `/v1/deals/${deal.id}`), 204)
      const back = await json<DealView>(
        await call(admin, 'POST', `/v1/deals/${deal.id}/restore`, {}),
      )
      expect(back).toMatchObject({ status: 'won', primaryContactId: null })
    })
  })

  it('допродажа без контакта: название — из организации, без неё (или она в корзине) — из сделки', async () => {
    const [live, gone] = [await organization('ТОВ Літак'), await organization('ТОВ Кошик')]
    const upsellOf = async (body: Record<string, unknown>) => {
      const source = await createDeal(body)
      await json(await call(admin, 'POST', `/v1/deals/${source.id}/win`, {}))
      if (body.organizationId === gone) {
        await json(await call(admin, 'DELETE', `/v1/organizations/${gone}`), 204)
      }
      return json<DealView>(await call(admin, 'POST', `/v1/deals/${source.id}/upsell`, {}), 201)
    }
    expect(await upsellOf({ organizationId: live })).toMatchObject({
      title: 'ТОВ Літак — допродаж',
      pipelineId: upsell.id,
      primaryContactId: null,
      organizationId: live,
    })
    expect((await upsellOf({ title: 'Курс пілота' })).title).toBe('Курс пілота — допродаж')
    // Телефон и email в название не попадают и отсюда.
    expect((await upsellOf({ title: 'Дзвінок +380671112233' })).title).not.toContain('38067')
  })

  describe('удаление контакта', () => {
    it('без указания варианта — отказ со сделками и обоими вариантами, ничего не меняется; неизвестный вариант — 400', async () => {
      const contact = await createContact()
      const deal = await createDeal({ contactId: contact.id })
      const question = {
        code: 'CONTACT_HAS_DEALS',
        details: { deals: [{ id: deal.id, title: deal.title }], choices: ['keep', 'trash'] },
      }
      await refused(await remove(contact.id), 409, question)
      // «Вместе» требует список сделок, который видел человек.
      await refused(await remove(contact.id, '?deals=trash'), 409, question)
      await refused(
        await remove(contact.id, '?deals=all'),
        400,
        pathError('INVALID_CONTACT', 'deals'),
      )
      expect(await stored(deal.id)).toEqual({
        primary: contact.id,
        remembered: null,
        trashed: false,
      })
      // Нынешнее окно удаления шлёт один `confirm`: «вместе со сделками».
      expect((await remove(contact.id, `?confirm=${deal.id}`)).status).toBe(204)
      expect(await stored(deal.id)).toEqual({
        primary: contact.id,
        remembered: null,
        trashed: true,
      })
      expect((await json<RestoredContactView>(await restore(contact.id))).returnedDeals).toBe(0)
      expect((await stored(deal.id))?.trashed).toBe(false)
    })

    it('оставить: открытая, закрытая и архивная сделки живут без контакта; восстановление возвращает его', async () => {
      const contact = await createContact()
      const deals = [
        await createDeal({ contactId: contact.id }),
        await createDeal({ contactId: contact.id }),
        await createDeal({ contactId: contact.id }),
      ]
      const [open, won, archived] = deals.map((d) => d.id) as [string, string, string]
      await json(await call(admin, 'POST', `/v1/deals/${won}/win`, {}))
      await json(await call(admin, 'POST', `/v1/deals/${archived}/archive`, {}))

      expect((await remove(contact.id, '?deals=keep')).status).toBe(204)
      for (const id of [open, won, archived]) {
        expect(await stored(id)).toEqual({ primary: null, remembered: contact.id, trashed: false })
        expect(await contactHistory(id)).toEqual([[contact.id, null]])
      }
      expect(await getDeal(won)).toMatchObject({ status: 'won', primaryContactId: null })

      const back = await json<RestoredContactView>(await restore(contact.id))
      expect(back).toMatchObject({ id: contact.id, returnedDeals: 3 })
      for (const id of [open, won, archived]) {
        expect(await stored(id)).toEqual({ primary: contact.id, remembered: null, trashed: false })
        expect((await contactHistory(id)).at(-1)).toEqual([null, contact.id])
      }
    })

    it('восстановление: другой контакт или решение «без контакта» — остаются, контакт возвращается остальным', async () => {
      const [contact, replacement] = [await createContact(), await createContact()]
      const ids: string[] = []
      for (let i = 0; i < 3; i++) ids.push((await createDeal({ contactId: contact.id })).id)
      const [replaced, cleared, waiting] = ids as [string, string, string]
      expect((await remove(contact.id, '?deals=keep')).status).toBe(204)
      const put = async (id: string, primaryContactId: string | null) =>
        json(await call(admin, 'PUT', `/v1/deals/${id}`, { primaryContactId }))
      await put(replaced, replacement.id)
      // Поставили и сняли: сделка осталась без контакта решением человека.
      await put(cleared, replacement.id)
      await put(cleared, null)

      expect((await json<RestoredContactView>(await restore(contact.id))).returnedDeals).toBe(1)
      expect((await stored(replaced))?.primary).toBe(replacement.id)
      expect((await stored(cleared))?.primary).toBeNull()
      expect(await stored(waiting)).toEqual({
        primary: contact.id,
        remembered: null,
        trashed: false,
      })
    })

    it('восстановление: контакт стал участником сделки (слили с другой) — основным не становится', async () => {
      const contact = await createContact()
      const deal = await createDeal({ contactId: contact.id })
      const second = await createDeal()
      const person = { contactId: contact.id }
      await json(await call(admin, 'POST', `/v1/deals/${second.id}/participants`, person), 201)
      expect((await remove(contact.id, '?deals=keep')).status).toBe(204)
      await json(
        await call(admin, 'POST', `/v1/deals/${deal.id}/merge`, { merge_deal_id: second.id }),
      )
      expect((await json<RestoredContactView>(await restore(contact.id))).returnedDeals).toBe(0)
      expect(await stored(deal.id)).toEqual({ primary: null, remembered: null, trashed: false })
      expect((await getDeal(deal.id)).participants.map((p) => p.contactId)).toEqual([contact.id])
    })

    it('восстановление: контакт пришёл слиянием из другой сделки — остаётся он', async () => {
      const [contact, other] = [await createContact(), await createContact()]
      const deal = await createDeal({ contactId: contact.id })
      const second = await createDeal({ contactId: other.id })
      expect((await remove(contact.id, '?deals=keep')).status).toBe(204)
      await json(
        await call(admin, 'POST', `/v1/deals/${deal.id}/merge`, { merge_deal_id: second.id }),
      )
      expect((await json<RestoredContactView>(await restore(contact.id))).returnedDeals).toBe(0)
      expect((await stored(deal.id))?.primary).toBe(other.id)
    })

    it('восстановление: слитая сделка скрыта — в счёт не идёт, контакт вернётся с ней при откате', async () => {
      const contact = await createContact()
      const kept = await createDeal({ contactId: contact.id })
      const hidden = await createDeal({ contactId: contact.id })
      const survivor = await createDeal({ contactId: (await createContact()).id })
      expect((await remove(contact.id, '?deals=keep')).status).toBe(204)
      const { merge } = await json<DealMergeResult>(
        await call(admin, 'POST', `/v1/deals/${survivor.id}/merge`, { merge_deal_id: hidden.id }),
      )
      expect((await json<RestoredContactView>(await restore(contact.id))).returnedDeals).toBe(1)
      expect((await stored(kept.id))?.primary).toBe(contact.id)
      await json(await call(admin, 'POST', `/v1/merges/${merge.id}/undo`))
      expect((await getDeal(hidden.id)).primaryContactId).toBe(contact.id)
    })

    it('восстановление: слитая сделка вне доступа ему не мешает', async () => {
      const contact = await createContact(keeper)
      const mine = await createDeal({ contactId: contact.id }, keeper)
      const passed = await createDeal({ contactId: contact.id }, keeper)
      expect((await remove(contact.id, '?deals=keep', keeper)).status).toBe(204)
      await json(await call(admin, 'PUT', `/v1/deals/${passed.id}`, { ownerId: other.id }))
      const survivor = await createDeal({ ownerId: other.id })
      await json(
        await call(admin, 'POST', `/v1/deals/${survivor.id}/merge`, { merge_deal_id: passed.id }),
      )
      const back = await json<RestoredContactView>(await restore(contact.id, keeper))
      expect(back.returnedDeals).toBe(1)
      expect((await stored(mine.id))?.primary).toBe(contact.id)
    })

    it('восстановление: сделка, удалённая отдельно, остаётся в корзине, даже если помнит контакт', async () => {
      const contact = await createContact()
      const deal = await createDeal({ contactId: contact.id })
      expect((await remove(contact.id, '?deals=keep')).status).toBe(204)
      await reviveBySync(contact.id)
      // Контакт снова пришёл в сделку слиянием: он основной, и сделка его ещё помнит.
      const second = await createDeal({ contactId: contact.id })
      await json(
        await call(admin, 'POST', `/v1/deals/${deal.id}/merge`, { merge_deal_id: second.id }),
      )
      expect((await call(admin, 'DELETE', `/v1/deals/${deal.id}`)).status).toBe(204)
      expect((await remove(contact.id)).status).toBe(204)
      expect((await json<RestoredContactView>(await restore(contact.id))).returnedDeals).toBe(0)
      expect(await stored(deal.id)).toEqual({
        primary: contact.id,
        remembered: null,
        trashed: true,
      })
    })

    it('восстановление: оставленная сделка, удалённая потом отдельно, в счёт не идёт — контакт ей возвращается молча', async () => {
      const contact = await createContact()
      const kept = await createDeal({ contactId: contact.id })
      const removed = await createDeal({ contactId: contact.id })
      expect((await remove(contact.id, '?deals=keep')).status).toBe(204)
      expect((await call(admin, 'DELETE', `/v1/deals/${removed.id}`)).status).toBe(204)
      expect((await json<RestoredContactView>(await restore(contact.id))).returnedDeals).toBe(1)
      expect(await stored(kept.id)).toEqual({
        primary: contact.id,
        remembered: null,
        trashed: false,
      })
      expect(await stored(removed.id)).toEqual({
        primary: contact.id,
        remembered: null,
        trashed: true,
      })
    })

    it('право: вариант — тот, что пользователь сделал бы со сделкой сам; иначе 403', async () => {
      const cases = [
        { user: keeper, allowed: 'keep', denied: 'trash' },
        { user: trasher, allowed: 'trash', denied: 'keep' },
      ] as const
      for (const { user, allowed, denied } of cases) {
        const contact = await createContact(user)
        const deal = await createDeal({ contactId: contact.id }, user)
        const query = (deals: string) => `?deals=${deals}&confirm=${deal.id}`
        await refused(await remove(contact.id, '', user), 409, {
          code: 'CONTACT_HAS_DEALS',
          details: { deals: [{ id: deal.id, title: deal.title }], choices: [allowed] },
        })
        await refused(await remove(contact.id, query(denied), user), 403, {
          code: 'PERMISSION_DENIED',
        })
        expect((await remove(contact.id, query(allowed), user)).status).toBe(204)
      }
    })

    it('сделка вне доступа: 403 при любом варианте, её id и название не раскрываются, ничего не меняется', async () => {
      const contact = await createContact(keeper)
      await createDeal({ contactId: contact.id }, keeper)
      const secret = await createDeal({
        contactId: contact.id,
        title: 'Таємна угода',
        ownerId: other.id,
      })
      for (const query of ['', '?deals=keep', `?deals=trash&confirm=${secret.id}`]) {
        const res = await remove(contact.id, query, keeper)
        expect(res.status).toBe(403)
        const text = await res.text()
        expect(text).not.toContain(secret.id)
        expect(text).not.toContain('Таємна')
      }
      const ask = await call(keeper, 'GET', `/v1/contacts/${contact.id}/removal`)
      expect(ask.status).toBe(403)
      expect(await ask.text()).not.toContain('Таємна')
      expect((await stored(secret.id))?.primary).toBe(contact.id)
    })

    it('контакт без сделок удаляется без вопроса, с любым вариантом', async () => {
      for (const query of ['', '?deals=keep', '?deals=trash', '?confirm=']) {
        expect((await remove((await createContact()).id, query)).status).toBe(204)
      }
    })

    it('до удаления сервер отдаёт сделки, варианты и число заявок; в корзине — число заявок', async () => {
      const contact = await createContact()
      const deal = await createDeal({ contactId: contact.id })
      await addRegistrations(contact.id, deal.id, 2)
      expect(
        await json<ContactRemoval>(await call(admin, 'GET', `/v1/contacts/${contact.id}/removal`)),
      ).toEqual({
        deals: [{ id: deal.id, title: deal.title }],
        choices: ['keep', 'trash'],
        registrations: 2,
        registrationsHidden: false,
      })
      await refused(await call(manager, 'GET', `/v1/contacts/${contact.id}/removal`), 403, {
        code: 'PERMISSION_DENIED',
      })
      expect((await remove(contact.id, '?deals=keep')).status).toBe(204)
      const { data } = await json<TrashPage>(
        await call(admin, 'GET', '/v1/trash?type=contact&limit=200'),
      )
      expect(data.find((item) => item.id === contact.id)?.registrations).toBe(2)
    })

    it('окончательное удаление: сделка и её история целы, связь пуста, заявки стёрты', async () => {
      const contact = await createContact()
      const kept = await createDeal({ contactId: contact.id })
      await addRegistrations(contact.id, kept.id, 1)
      expect((await remove(contact.id, '?deals=keep')).status).toBe(204)
      expect((await call(admin, 'DELETE', `/v1/contacts/${contact.id}/permanent`)).status).toBe(204)
      expect(await stored(kept.id)).toEqual({ primary: null, remembered: null, trashed: false })
      expect(await contactHistory(kept.id)).toEqual([[contact.id, null]])
      const registrations = await h.owner
        .selectFrom('registration')
        .select('id')
        .where('contact_id', '=', contact.id)
        .execute()
      expect(registrations).toEqual([])
    })

    it('окончательное удаление: со сделок снимаются и слитые в контакт — основной и участник, с записью в истории', async () => {
      const [survivor, merged] = [await createContact(keeper), await createContact(keeper)]
      const main = await createDeal({ contactId: (await createContact(keeper)).id }, keeper)
      const joined = await createDeal({}, keeper)
      await mergeContacts(survivor.id, merged.id, main.id, joined.id)
      expect((await remove(survivor.id, '', keeper)).status).toBe(204)
      const purge = () => call(keeper, 'DELETE', `/v1/contacts/${survivor.id}/permanent`)

      // Сделка слитого контакта вне доступа — отказ без изменений, как у сделки самого контакта.
      await json(await call(admin, 'PUT', `/v1/deals/${main.id}`, { ownerId: other.id }))
      await refused(await purge(), 403, { code: 'PERMISSION_DENIED' })
      expect((await stored(main.id))?.primary).toBe(merged.id)
      await json(await call(admin, 'PUT', `/v1/deals/${main.id}`, { ownerId: keeper.id }))

      expect((await purge()).status).toBe(204)
      expect(await stored(main.id)).toEqual({ primary: null, remembered: null, trashed: false })
      expect((await contactHistory(main.id)).at(-1)).toEqual([merged.id, null])
      const participants = await h.owner
        .selectFrom('change_log')
        .select(['before', 'after'])
        .where('entity_id', '=', joined.id)
        .where('field', '=', 'participants')
        .execute()
      expect(participants).toEqual([{ before: [{ contactId: merged.id, role: null }], after: [] }])
    })

    it('очистка корзины не ждёт сделок: контакт стёрт, живая сделка и сделка, удалённая позже, остались без него', async () => {
      const own = (await h.createProject(admin, 'Без контакту В')).id
      const place = (await createPipeline(own)).id
      const contact = await createContact(admin, own)
      const deals = [
        await createDeal({ contactId: contact.id, pipelineId: place }, admin, own),
        await createDeal({ contactId: contact.id, pipelineId: place }, admin, own),
      ]
      const [kept, later] = deals.map((d) => d.id) as [string, string]
      const path = `/v1/contacts/${contact.id}?deals=trash&confirm=${kept},${later}`
      await json(await call(admin, 'DELETE', path, undefined, own), 204)
      const days = (n: number) => new Date(Date.now() - n * DAY_MS)
      await h.owner
        .updateTable('contact')
        .set({ deleted_at: days(40) })
        .where('id', '=', contact.id)
        .execute()
      await h.owner
        .updateTable('deal')
        .set({ deleted_at: null, primary_contact_id: null, trashed_contact_id: contact.id })
        .where('id', '=', kept)
        .execute()
      await h.owner
        .updateTable('deal')
        .set({ deleted_at: days(5) })
        .where('id', '=', later)
        .execute()
      expect(await purgeProjectTrash(h.appDb, own, TRASH_PURGERS)).toMatchObject({
        contact: 1,
        deal: 0,
      })
      expect(await stored(kept)).toEqual({ primary: null, remembered: null, trashed: false })
      expect(await stored(later)).toEqual({ primary: null, remembered: null, trashed: true })
    })
  })

  /**
   * `merged` слит в `survivor`, но остаётся основным в сделке `main` и участником `joined` — как
   * запись, сделанная в обход переноса сделок слиянием.
   */
  async function mergeContacts(survivor: string, merged: string, main: string, joined: string) {
    await json(
      await call(admin, 'POST', `/v1/contacts/${survivor}/merge`, { merge_contact_id: merged }),
    )
    await h.owner
      .updateTable('deal')
      .set({ primary_contact_id: merged })
      .where('id', '=', main)
      .execute()
    await h.owner
      .insertInto('deal_participant')
      .values({ project_id: project, deal_id: joined, contact_id: merged })
      .execute()
  }

  let source: string | undefined
  /** `count` заявок контакта, привязанных к сделке. */
  async function addRegistrations(contactId: string, dealId: string, count: number) {
    source ??= (
      await h.owner
        .insertInto('intake_source')
        .values({
          project_id: project,
          name: 'Вебінари',
          pipeline_id: pipeline.id,
          key_hash: 'd'.repeat(64),
          key_prefix: 'alpi_src_d20',
          created_by: admin.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    for (let i = 0; i < count; i++) {
      counter += 1
      await h.owner
        .insertInto('registration')
        .values({
          project_id: project,
          intake_source_id: source,
          event_id: `podiya-wc-${counter}`,
          contact_id: contactId,
          deal_id: dealId,
          registered_at: '2026-12-01T10:00:00Z',
        })
        .execute()
    }
  }

  describe('видимость', () => {
    it('сделку без контакта видит ответственный, чужой менеджер — нет: карточка, список, счётчик', async () => {
      const mark = `Видимість ${counter}`
      const mine = await createDeal({ title: `${mark} моя` }, manager)
      const queue = await createDeal({ title: `${mark} черга`, ownerId: null })
      const seen = async (user: SignedInUser) => {
        const filter = q({ and: [{ field: 'title', op: 'contains', value: mark }] })
        const page = await json<DealsPage>(await call(user, 'GET', `/v1/deals?filter=${filter}`))
        const { count } = await json<{ count: number }>(
          await call(user, 'GET', `/v1/deals/count?filter=${filter}`),
        )
        expect(count).toBe(page.data.length)
        return page.data.map((d) => d.id).sort()
      }
      expect(await seen(manager)).toEqual([mine.id, queue.id].sort())
      expect(await seen(other)).toEqual([queue.id])
      await json(await call(manager, 'GET', `/v1/deals/${mine.id}`))
      expect((await call(other, 'GET', `/v1/deals/${mine.id}`)).status).toBe(404)
    })

    it('оставленная без контакта сделка живого контакта не открывает; контакт в корзине видит её ответственный', async () => {
      const contact = await createContact()
      const deal = await createDeal({ contactId: contact.id, ownerId: keeper.id })
      await json(await call(keeper, 'GET', `/v1/contacts/${contact.id}`))
      // Контакт снят, а не удалён: сделка его больше не открывает.
      await json(await call(admin, 'PUT', `/v1/deals/${deal.id}`, { primaryContactId: null }))
      expect((await call(keeper, 'GET', `/v1/contacts/${contact.id}`)).status).toBe(404)

      await json(await call(admin, 'PUT', `/v1/deals/${deal.id}`, { primaryContactId: contact.id }))
      expect((await remove(contact.id, '?deals=keep', keeper)).status).toBe(204)
      expect(await inTrash(contact.id, keeper)).toBe(true)
      expect(await inTrash(contact.id, trasher)).toBe(false)
      // Кто удалил, тот и вернёт.
      expect(
        (await json<RestoredContactView>(await restore(contact.id, keeper))).returnedDeals,
      ).toBe(1)
    })

    it('контакт вернула в работу синхронизация: сделка, которая его помнит, его не открывает', async () => {
      const contact = await createContact()
      await createDeal({ contactId: contact.id, ownerId: keeper.id })
      expect((await remove(contact.id, '?deals=keep')).status).toBe(204)
      await reviveBySync(contact.id)
      expect((await call(keeper, 'GET', `/v1/contacts/${contact.id}`)).status).toBe(404)
    })

    it('у сделки уже другой контакт: прежний в корзине её ответственный больше не видит', async () => {
      const contact = await createContact()
      const deal = await createDeal({ contactId: contact.id, ownerId: keeper.id })
      const second = await createDeal({ contactId: (await createContact()).id })
      expect((await remove(contact.id, '?deals=keep')).status).toBe(204)
      expect(await inTrash(contact.id, keeper)).toBe(true)
      // Слияние ставит контакт, а память о прежнем не стирает.
      await json(
        await call(admin, 'POST', `/v1/deals/${deal.id}/merge`, { merge_deal_id: second.id }),
      )
      expect((await stored(deal.id))?.remembered).toBe(contact.id)
      expect(await inTrash(contact.id, keeper)).toBe(false)
    })

    it('восстановить контакт нельзя, если он вернётся и чужой сделке', async () => {
      const contact = await createContact(keeper)
      const deal = await createDeal({ contactId: contact.id }, keeper)
      expect((await remove(contact.id, '?deals=keep', keeper)).status).toBe(204)
      await json(await call(admin, 'PUT', `/v1/deals/${deal.id}`, { ownerId: other.id }))
      await refused(await restore(contact.id, keeper), 403, { code: 'PERMISSION_DENIED' })
      expect((await stored(deal.id))?.remembered).toBe(contact.id)
    })
  })

  const q = (filter: unknown) => encodeURIComponent(JSON.stringify(filter))

  describe('список, канбан, фильтры, выгрузка', () => {
    let place: string
    let stage: string
    /** Семь сделок: контакты «Анна», «Богдан», «Вікторія» и четыре без контакта. */
    let withContact: { deal: string; contact: string }[]
    let without: string[]

    beforeAll(async () => {
      const own = await createPipeline(project)
      place = own.id
      stage = own.stages[0] as string
      withContact = []
      without = []
      const named = async (firstName: string) => {
        const body = {
          firstName,
          lastName: 'Вигадана',
          emails: [`p${++counter}@example.com`],
          language: firstName === 'Анна' ? 'uk' : null,
        }
        const contact = await json<ContactView>(
          await call(admin, 'POST', '/v1/contacts', body),
          201,
        )
        const deal = await createDeal({ pipelineId: place, contactId: contact.id })
        withContact.push({ deal: deal.id, contact: contact.id })
      }
      // Вперемешку: пустые — не подряд и не последние по времени создания.
      const empty = async () => {
        without.push((await createDeal({ pipelineId: place })).id)
      }
      await empty()
      await named('Богдан')
      await empty()
      await named('Анна')
      await empty()
      await named('Вікторія')
      await empty()
    })

    async function pages(params: string): Promise<DealsPage[]> {
      const out: DealsPage[] = []
      let cursor: string | null = null
      do {
        const next: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
        const page: DealsPage = await json(
          await call(admin, 'GET', `/v1/deals?limit=3&${params}${next}`),
        )
        out.push(page)
        cursor = page.next_cursor
        expect(out.length).toBeLessThan(10)
      } while (cursor)
      return out
    }

    it('три страницы списка и колонки канбана, сортировка по контакту в обе стороны: пустые в конце, без пропусков и повторов', async () => {
      const [bohdan, anna, viktoria] = withContact.map((x) => x.deal)
      for (const where of [`pipeline=${place}`, `pipeline=${place}&stage=${stage}`]) {
        for (const direction of ['asc', 'desc']) {
          const got = await pages(`${where}&sort=contact:${direction}`)
          expect(got.map((p) => p.data.length)).toEqual([3, 3, 1])
          const ids = got.flatMap((p) => p.data.map((d) => d.id))
          const people = [anna, bohdan, viktoria]
          expect(ids.slice(0, 3)).toEqual(direction === 'asc' ? people : people.toReversed())
          expect(ids.slice(3).toSorted()).toEqual(without.toSorted())
        }
        // И без сортировки по контакту: сделки без контакта на своих местах.
        const ids = (await pages(where)).flatMap((p) => p.data.map((d) => d.id))
        expect(ids.toSorted()).toEqual([...without, ...withContact.map((x) => x.deal)].toSorted())
      }
    })

    it('строка без контакта: id и имя пусты, include=contact и колонки контакта — тоже', async () => {
      const page = await json<DealsPage>(
        await call(
          admin,
          'GET',
          `/v1/deals?pipeline=${place}&include=contact&columns=title,contact.phone,contact.email`,
        ),
      )
      expect(page.data).toHaveLength(7)
      const row = page.data.find((d) => d.id === without[0])
      expect(row).toMatchObject({ primaryContactId: null, contactName: null, contact: null })
      expect(row?.contactPhone ?? null).toBeNull()
    })

    it('фильтр по контакту: «пусто», «не пусто», «равно», «не равно» — выдача, счётчик и итоги этапов', async () => {
      const anna = withContact[1] as { deal: string; contact: string }
      const people = withContact.map((x) => x.deal)
      const others = people.filter((id) => id !== anna.deal)
      const cases: [unknown[], string[]][] = [
        [[{ field: 'contact', op: 'empty' }], without],
        [[{ field: 'contact', op: 'not_empty' }], people],
        [[{ field: 'contact', op: 'eq', value: anna.contact }], [anna.deal]],
        [[{ field: 'contact', op: 'neq', value: anna.contact }], [...others, ...without]],
        // Поле самого контакта: у сделки без контакта значения нет.
        [[{ field: 'contact.language', op: 'empty' }], [...others, ...without]],
        [[{ field: 'contact.language', op: 'not_empty' }], [anna.deal]],
      ]
      for (const [conditions, expected] of cases) {
        const filter = q({ and: conditions })
        const label = JSON.stringify(conditions)
        const got = await pages(`pipeline=${place}&filter=${filter}`)
        const ids = got.flatMap((p) => p.data.map((d) => d.id))
        expect(ids.toSorted(), label).toEqual(expected.toSorted())
        const { count } = await json<{ count: number }>(
          await call(admin, 'GET', `/v1/deals/count?pipeline=${place}&filter=${filter}`),
        )
        expect(count, label).toBe(expected.length)
        const { stages } = await json<{ stages: { count: number }[] }>(
          await call(admin, 'GET', `/v1/pipelines/${place}/aggregates?filter=${filter}`),
        )
        expect(
          stages.reduce((sum, s) => sum + s.count, 0),
          label,
        ).toBe(expected.length)
      }
    })

    it('«порожньо» по полю контакта не раскрывает контакт вне доступа', async () => {
      // У менеджера сделка с контактом, но прав смотреть контакты нет: по полю контакта — ничего.
      const blind = await h.signIn()
      const roleId = await createRole(h, project, {
        actions: { deals: ['view'] },
        scopes: { deals: { read: 'all', write: 'own' } },
      } as never)
      await h.owner
        .insertInto('project_member')
        .values({ project_id: project, user_id: blind.id, role_id: roleId })
        .execute()
      const filter = q({ and: [{ field: 'contact.language', op: 'empty' }] })
      const page = await json<DealsPage>(
        await call(blind, 'GET', `/v1/deals?pipeline=${place}&filter=${filter}`),
      )
      expect(page.data).toEqual([])
    })

    it('выгрузка: сделка без контакта — строка с пустыми ячейками контакта', async () => {
      const res = await call(
        admin,
        'GET',
        `/v1/deals/export.csv?pipeline=${place}&sort=contact:asc&columns=contact,organization,status`,
      )
      const text = await res.text()
      expect(res.status, text).toBe(200)
      const lines = text.replace('﻿', '').trim().split('\r\n').slice(1)
      expect(lines).toHaveLength(7)
      expect(lines.slice(0, 3).map((l) => l.split(',')[0])).toEqual([
        'Анна Вигадана',
        'Богдан Вигадана',
        'Вікторія Вигадана',
      ])
      for (const line of lines.slice(3)) expect(line).toMatch(/^,,[^,]+$/)
    })
  })

  it('событие deal.created у сделки без контакта: contact_id — null', async () => {
    const deal = await createDeal()
    const event = await h.owner
      .selectFrom('webhook_event')
      .select('body')
      .where('entity_id', '=', deal.id)
      .where('type', '=', 'deal.created')
      .executeTakeFirstOrThrow()
    expect(event.body).toMatchObject({ data: { deal_id: deal.id, contact_id: null } })
  })

  it('ключ API: создаёт сделку без контакта и сам ставит его потом; удаляет контакт, оставив сделку', async () => {
    const roleId = await createRole(h, project, {
      actions: {
        deals: ['view', 'create', 'edit'],
        contacts: ['view', 'create', 'edit', 'delete'],
      },
      scopes: {
        deals: { read: 'all', write: 'all' },
        contacts: { read: 'all', write: 'all' },
      },
    } as never)
    const key = await createApiKey(h, admin, project, roleId)
    const body = { title: 'Від ключа', pipelineId: pipeline.id }
    const deal = await json<DealView>(await key.call(h.app, 'POST', '/v1/deals', { body }), 201)
    expect(deal.primaryContactId).toBeNull()
    const contact = await createContact()
    const patched = await json<DealView>(
      await key.call(h.app, 'PATCH', `/v1/deals/${deal.id}`, {
        body: { primaryContactId: contact.id },
      }),
    )
    expect(patched.primaryContactId).toBe(contact.id)
    const url = `/v1/contacts/${contact.id}`
    const removal = await json(await key.call(h.app, 'GET', `${url}/removal`, {}))
    expect(removal).toEqual({
      deals: [{ id: deal.id, title: deal.title }],
      choices: ['keep'],
      registrations: 0,
      registrationsHidden: false,
    })
    // Сделку в корзину — нельзя: права «сделки: удалять» у роли ключа нет.
    const trash = `${url}?deals=trash&confirm=${deal.id}`
    expect((await key.call(h.app, 'DELETE', trash, {})).status).toBe(403)
    expect((await key.call(h.app, 'DELETE', `${url}?deals=keep`, {})).status).toBe(204)
    expect(await stored(deal.id)).toEqual({
      primary: null,
      remembered: contact.id,
      trashed: false,
    })
  })

  describe('изоляция проектов', () => {
    it('сделка без контакта и запомненный контакт из другого проекта не видны и не меняются', async () => {
      const contact = await createContact(admin, foreign)
      const deal = await createDeal({ contactId: contact.id }, admin, foreign)
      await json(
        await call(admin, 'DELETE', `/v1/contacts/${contact.id}?deals=keep`, undefined, foreign),
        204,
      )
      expect((await call(admin, 'GET', `/v1/deals/${deal.id}`)).status).toBe(404)
      expect((await restore(contact.id)).status).toBe(404)
      expect(
        await withProject(h.appDb, project, (trx) =>
          trx
            .selectFrom('deal')
            .select('id')
            .where('trashed_contact_id', '=', contact.id)
            .execute(),
        ),
      ).toEqual([])
      expect(await stored(deal.id)).toEqual({
        primary: null,
        remembered: contact.id,
        trashed: false,
      })
      // Контакт чужого проекта в сделку своего не поставить.
      const mine = await createDeal()
      await refused(
        await call(admin, 'PUT', `/v1/deals/${mine.id}`, { primaryContactId: contact.id }),
        404,
        { code: 'CONTACT_NOT_FOUND' },
      )
    })
  })
})
