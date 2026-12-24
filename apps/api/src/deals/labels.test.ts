import { randomUUID } from 'node:crypto'
import { type DealLabelSummary, fullPermissions, type RolePermissions } from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'
import type { BoardDeal } from './board.ts'
import type { DealHistoryEntry } from './deals.ts'
import type { DealView } from './store.ts'

// Метки на сделке (тикет crm-pipedrive-look/42): `labelIds` в ответах сделки, списка и канбана,
// `labelIds` при создании, `PUT` и `DELETE /v1/deals/{id}/labels/{labelId}` сессией и ключом
// API, история изменений, права, охват и изоляция проектов — на настоящем PostgreSQL, API ходит
// ролью приложения (образец — deals/api-key.test.ts). Справочник меток — тикет 41. Названия и
// имена — выдуманные.

/** Полные права, кроме того, что меняет `change`. */
function permissions(change: (p: RolePermissions) => void = () => {}): RolePermissions {
  const p = fullPermissions()
  change(p)
  return p
}

/** Подменённый «Час оновлення»: заведомо раньше любого now() теста. */
const OLD = '2020-01-01T00:00:00.000Z'

interface Pipeline {
  id: string
  stage: string
}

describe('метки на сделке', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let manager: SignedInUser
  let projectA: string
  let projectB: string
  let main: Pipeline
  let pipelineB: Pipeline
  /** Ключи проекта A: все права; только смотреть; охват «свои». Ключ проекта B. */
  let full: KeyClient
  let viewOnly: KeyClient
  let own: KeyClient
  /** Ключ проекта A: смотрит все сделки, меняет только свои (у ключа «своих» нет). */
  let readAllWriteOwn: KeyClient
  let keyB: KeyClient
  let counter = 0

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  async function createPipeline(projectId: string): Promise<Pipeline> {
    const n = ++counter
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectId, code: `lb${n}`, name: `Воронка ${n}`, position: n })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: projectId, pipeline_id: id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { id, stage: stage.id }
  }

  async function createContact(projectId: string): Promise<string> {
    const { id } = await h.owner
      .insertInto('contact')
      .values({ project_id: projectId, first_name: `Клієнт ${++counter}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  /** Сделка в обход API: по умолчанию — проекта A в main, в общей очереди, открытая. */
  async function seedDeal(
    options: {
      projectId?: string
      pipeline?: Pipeline
      owner?: string | null
      status?: 'open' | 'won'
      archived?: boolean
      deleted?: boolean
    } = {},
  ): Promise<string> {
    const projectId = options.projectId ?? projectA
    const pipeline = options.pipeline ?? main
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: projectId,
        title: `Угода ${++counter}`,
        pipeline_id: pipeline.id,
        stage_id: pipeline.stage,
        primary_contact_id: await createContact(projectId),
        owner_id: options.owner ?? null,
        status: options.status ?? 'open',
        won_at: options.status === 'won' ? new Date() : null,
        archived_at: options.archived ? new Date() : null,
        deleted_at: options.deleted ? new Date() : null,
        updated_at: OLD,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function createLabel(projectId: string, name: string): Promise<string> {
    const label = await json<DealLabelSummary>(
      await admin.api('POST', '/v1/deal-labels', {
        project: projectId,
        body: { name, color: 'green' },
      }),
      201,
    )
    return label.id
  }

  /** `count` меток в обход API, в конце справочника; id — по порядку. */
  async function seedLabels(projectId: string, name: string, count: number): Promise<string[]> {
    const rows = await h.owner
      .insertInto('deal_label')
      .values(
        Array.from({ length: count }, (_, i) => ({
          project_id: projectId,
          name: `${name} ${i + 1}`,
          color: 'green' as const,
          position: 1000 + i,
        })),
      )
      .returning(['id', 'position'])
      .execute()
    return rows.sort((a, b) => a.position - b.position).map((row) => row.id)
  }

  const put = (client: KeyClient, deal: string, label: string) =>
    client.api('PUT', `/v1/deals/${deal}/labels/${label}`)
  const remove = (client: KeyClient, deal: string, label: string) =>
    client.api('DELETE', `/v1/deals/${deal}/labels/${label}`)
  const asUser = (user: SignedInUser, method: 'PUT' | 'DELETE', deal: string, label: string) =>
    user.api(method, `/v1/deals/${deal}/labels/${label}`, { project: projectA })

  /** Строки истории сделки про метки — служебным подключением. */
  const labelHistory = (dealId: string) =>
    h.owner
      .selectFrom('change_log')
      .select(['before', 'after', 'actor_id', 'actor_api_key_id'])
      .where('entity_type', '=', 'deal')
      .where('entity_id', '=', dealId)
      .where('field', '=', 'labels')
      .orderBy('occurred_at')
      .orderBy('id')
      .execute()

  /** Метки на сделке в базе — служебным подключением, без порядка. */
  const links = async (dealId: string) =>
    (
      await h.owner
        .selectFrom('deal_label_link')
        .select('label_id')
        .where('deal_id', '=', dealId)
        .execute()
    )
      .map((row) => row.label_id)
      .sort()

  const updatedAt = async (dealId: string) =>
    new Date(
      (
        await h.owner
          .selectFrom('deal')
          .select('updated_at')
          .where('id', '=', dealId)
          .executeTakeFirstOrThrow()
      ).updated_at,
    ).toISOString()

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_deal_labels_on_deal')
    admin = await h.signIn('owner')
    manager = await h.signIn()
    projectA = (await h.createProject(admin, 'Мітки на угоді А')).id
    projectB = (await h.createProject(admin, 'Мітки на угоді Б')).id
    await h.addMember(projectA, manager.id)
    main = await createPipeline(projectA)
    pipelineB = await createPipeline(projectB)

    const key = async (projectId: string, p: RolePermissions) =>
      createApiKey(h, admin, projectId, await createRole(h, projectId, p))
    full = await key(projectA, permissions())
    viewOnly = await key(
      projectA,
      permissions((p) => {
        p.actions.deals = ['view']
      }),
    )
    own = await key(
      projectA,
      permissions((p) => {
        p.scopes.deals = { read: 'own', write: 'own' }
      }),
    )
    readAllWriteOwn = await key(
      projectA,
      permissions((p) => {
        p.scopes.deals = { read: 'all', write: 'own' }
      }),
    )
    keyB = await key(projectB, permissions())
  })

  afterAll(async () => {
    await h?.stop()
  })

  describe('поставить и снять по одной', () => {
    it('ключ ставит A, менеджер ставит B, ключ снимает A — у сделки остаётся B; повтор ничего не пишет', async () => {
      const a = await createLabel(projectA, 'Зустріч призначена')
      const b = await createLabel(projectA, 'Після зустрічі')
      const deal = await seedDeal()

      const afterA = await json<DealView>(await put(full, deal, a))
      expect(afterA.labelIds).toEqual([a])
      const afterB = await json<DealView>(await asUser(manager, 'PUT', deal, b))
      expect(afterB.labelIds).toEqual([a, b])
      const afterRemove = await json<DealView>(await remove(full, deal, a))
      expect(afterRemove.labelIds).toEqual([b])
      expect(await links(deal)).toEqual([b])

      const history = await labelHistory(deal)
      expect(history).toEqual([
        { before: [], after: [a], actor_id: null, actor_api_key_id: full.id },
        { before: [a], after: [a, b], actor_id: manager.id, actor_api_key_id: null },
        { before: [a, b], after: [b], actor_id: null, actor_api_key_id: full.id },
      ])

      // Повторная постановка стоящей и снятие не стоящей — тот же ответ, без записи и без
      // сдвига «Часу оновлення».
      await h.owner.updateTable('deal').set({ updated_at: OLD }).where('id', '=', deal).execute()
      const again = await json<DealView>(await put(full, deal, b))
      expect(again.labelIds).toEqual([b])
      expect(again.updatedAt).toBe(OLD)
      const absent = await json<DealView>(await remove(full, deal, a))
      expect(absent.labelIds).toEqual([b])
      expect(absent.updatedAt).toBe(OLD)
      expect(await labelHistory(deal)).toHaveLength(3)
      expect(await updatedAt(deal)).toBe(OLD)
    })

    it('изменение меток сдвигает «Час оновлення»; закрытая и архивная сделка — как правка полей', async () => {
      const label = await createLabel(projectA, 'Оновлення')
      const deal = await seedDeal()
      const set = await json<DealView>(await put(full, deal, label))
      expect(set.updatedAt).not.toBe(OLD)
      expect(await updatedAt(deal)).toBe(set.updatedAt)

      await h.owner.updateTable('deal').set({ updated_at: OLD }).where('id', '=', deal).execute()
      const unset = await json<DealView>(await remove(full, deal, label))
      expect(unset.updatedAt).not.toBe(OLD)

      const closed = await seedDeal({ status: 'won', archived: true })
      expect((await json<DealView>(await put(full, closed, label))).labelIds).toEqual([label])
      expect((await json<DealView>(await remove(full, closed, label))).labelIds).toEqual([])
    })

    it('labelIds — в порядке справочника, а не постановки', async () => {
      const first = await createLabel(projectA, 'Перша за порядком')
      const second = await createLabel(projectA, 'Друга за порядком')
      const deal = await seedDeal()
      await json(await put(full, deal, second))
      const view = await json<DealView>(await put(full, deal, first))
      const all = await json<DealLabelSummary[]>(
        await admin.api('GET', '/v1/deal-labels', { project: projectA }),
      )
      const order = all.map((l) => l.id).filter((id) => id === first || id === second)
      expect(view.labelIds).toEqual(order)
      expect(order).toEqual([first, second])
    })

    it('сотая метка ставится, 101-я — 422 DEAL_LABEL_LIMIT_REACHED; уже стоящая из ста — 200', async () => {
      const labels = await seedLabels(projectA, 'Ліміт', 101)
      const deal = await seedDeal()
      await h.owner
        .insertInto('deal_label_link')
        .values(
          labels.slice(0, 99).map((label_id) => ({
            project_id: projectA,
            deal_id: deal,
            label_id,
            created_by: admin.id,
          })),
        )
        .execute()
      const hundredth = await json<DealView>(await put(full, deal, labels[99] ?? ''))
      expect(hundredth.labelIds).toEqual(labels.slice(0, 100))
      const over = await put(full, deal, labels[100] ?? '')
      expect(over.status).toBe(422)
      expect(await problemOf(over)).toEqual({ code: 'DEAL_LABEL_LIMIT_REACHED' })
      expect(await links(deal)).toHaveLength(100)
      expect((await json<DealView>(await put(full, deal, labels[0] ?? ''))).labelIds).toHaveLength(
        100,
      )
    })

    it('две постановки одновременно у сделки с 99 метками — одна 200, другая 422, меток сто', async () => {
      const labels = await seedLabels(projectA, 'Разом', 101)
      const deal = await seedDeal()
      await h.owner
        .insertInto('deal_label_link')
        .values(
          labels.slice(0, 99).map((label_id) => ({
            project_id: projectA,
            deal_id: deal,
            label_id,
            created_by: admin.id,
          })),
        )
        .execute()
      // Сделку держит служебная транзакция, пока на ней не встанут оба запроса: без блокировки
      // сделки в маршруте оба прочли бы 99 меток и поставили бы 101.
      let requests: Array<Promise<Response>> = []
      await h.owner.transaction().execute(async (trx) => {
        await sql`select id from deal where id = ${deal} for no key update`.execute(trx)
        requests = [put(full, deal, labels[99] ?? ''), put(full, deal, labels[100] ?? '')]
        for (let i = 0; ; i++) {
          const { rows } = await sql<{ n: number }>`
            select count(*)::int as n from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
          `.execute(h.owner)
          if ((rows[0]?.n ?? 0) >= 2) break
          if (i === 250) throw new Error('оба запроса не встали на блокировку сделки')
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
      })
      const answers = await Promise.all(requests)
      expect(answers.map((res) => res.status).sort()).toEqual([200, 422])
      const refused = answers.find((res) => res.status === 422) as Response
      expect(await problemOf(refused)).toEqual({ code: 'DEAL_LABEL_LIMIT_REACHED' })
      expect(await links(deal)).toHaveLength(100)
    })

    it('сделка в корзине и неизвестная сделка — 404 DEAL_NOT_FOUND', async () => {
      const label = await createLabel(projectA, 'Кошик')
      const trashed = await seedDeal({ deleted: true })
      for (const res of [
        await put(full, trashed, label),
        await put(full, '00000000-0000-4000-8000-000000000000', label),
        await put(full, 'не-uuid', label),
      ]) {
        expect(res.status).toBe(404)
        expect(await problemOf(res)).toEqual({ code: 'DEAL_NOT_FOUND' })
      }
      expect(await links(trashed)).toEqual([])
    })
  })

  describe('labelIds в ответах', () => {
    it('GET /v1/deals/{id}, строка GET /v1/deals и выдача канбана несут labelIds', async () => {
      const pipeline = await createPipeline(projectA)
      const a = await createLabel(projectA, 'У відповідях А')
      const b = await createLabel(projectA, 'У відповідях Б')
      const deal = await seedDeal({ pipeline })
      const bare = await seedDeal({ pipeline })
      await json(await put(full, deal, a))
      await json(await put(full, deal, b))

      expect((await json<DealView>(await full.api('GET', `/v1/deals/${deal}`))).labelIds).toEqual([
        a,
        b,
      ])
      expect((await json<DealView>(await full.api('GET', `/v1/deals/${bare}`))).labelIds).toEqual(
        [],
      )
      const list = await json<{ data: BoardDeal[] }>(
        await full.api('GET', `/v1/deals?pipeline=${pipeline.id}`),
      )
      const kanban = await json<{ data: BoardDeal[] }>(
        await admin.api('GET', `/v1/deals?pipeline=${pipeline.id}&view=kanban`, {
          project: projectA,
        }),
      )
      for (const page of [list, kanban]) {
        const byId = new Map(page.data.map((row) => [row.id, row.labelIds]))
        expect(byId.get(deal)).toEqual([a, b])
        expect(byId.get(bare)).toEqual([])
      }
    })

    it('POST /v1/deals с labelIds создаёт сделку с метками, без строки истории меток', async () => {
      const a = await createLabel(projectA, 'При створенні А')
      const b = await createLabel(projectA, 'При створенні Б')
      const created = await json<DealView>(
        await full.api('POST', '/v1/deals', {
          body: {
            title: 'З мітками',
            pipelineId: main.id,
            contactId: await createContact(projectA),
            labelIds: [b, a, b],
          },
        }),
        201,
      )
      expect(created.labelIds).toEqual([a, b])
      expect(await links(created.id)).toEqual([a, b].sort())
      expect(await labelHistory(created.id)).toEqual([])
      const author = await h.owner
        .selectFrom('deal_label_link')
        .select(['created_by', 'created_by_api_key_id'])
        .where('deal_id', '=', created.id)
        .execute()
      expect(author).toEqual([
        { created_by: null, created_by_api_key_id: full.id },
        { created_by: null, created_by_api_key_id: full.id },
      ])

      const bySession = await json<DealView>(
        await admin.api('POST', '/v1/deals', {
          project: projectA,
          body: {
            title: 'Сесією з міткою',
            pipelineId: main.id,
            contactId: await createContact(projectA),
            labelIds: [a],
          },
        }),
        201,
      )
      expect(bySession.labelIds).toEqual([a])
    })

    it('POST /v1/deals: чужая метка — 404 LABEL_NOT_FOUND без новой сделки и контакта; сто — создаётся, больше — 422; не uuid — 400', async () => {
      const labelB = await createLabel(projectB, 'Чужа при створенні')
      const title = `Не створена ${++counter}`
      const foreign = await full.api('POST', '/v1/deals', {
        body: {
          title,
          pipelineId: main.id,
          contact: { firstName: `Не створений ${counter}` },
          labelIds: [labelB],
        },
      })
      expect(foreign.status).toBe(404)
      expect(await problemOf(foreign)).toEqual({ code: 'LABEL_NOT_FOUND' })
      const left = await h.owner
        .selectFrom('deal')
        .select('id')
        .where('title', '=', title)
        .execute()
      expect(left).toEqual([])
      const contacts = await h.owner
        .selectFrom('contact')
        .select('id')
        .where('first_name', '=', `Не створений ${counter}`)
        .execute()
      expect(contacts).toEqual([])

      const hundred = await seedLabels(projectA, 'Сто при створенні', 100)
      const withHundred = await json<DealView>(
        await full.api('POST', '/v1/deals', {
          body: {
            title: 'Сто міток',
            pipelineId: main.id,
            contactId: await createContact(projectA),
            labelIds: hundred,
          },
        }),
        201,
      )
      expect(withHundred.labelIds).toEqual(hundred)

      const many = Array.from({ length: 101 }, () => randomUUID())
      const tooMany = await full.api('POST', '/v1/deals', {
        body: {
          title: 'Забагато',
          pipelineId: main.id,
          contactId: await createContact(projectA),
          labelIds: many,
        },
      })
      expect(tooMany.status).toBe(422)
      expect(await problemOf(tooMany)).toEqual({ code: 'DEAL_LABEL_LIMIT_REACHED' })

      const invalid = await full.api('POST', '/v1/deals', {
        body: {
          title: 'Не uuid',
          pipelineId: main.id,
          contactId: await createContact(projectA),
          labelIds: ['мітка'],
        },
      })
      expect(invalid.status).toBe(400)
      expect(await problemOf(invalid)).toMatchObject({
        code: 'INVALID_DEAL',
        details: { path: 'labelIds.0' },
      })
    })
  })

  describe('права и охват', () => {
    it('ключ без «сделки: изменять» — 403; меток на сделке не меняет', async () => {
      const label = await createLabel(projectA, 'Без права')
      const deal = await seedDeal()
      for (const res of [await put(viewOnly, deal, label), await remove(viewOnly, deal, label)]) {
        expect(res.status).toBe(403)
        expect(await problemOf(res)).toEqual({ code: 'PERMISSION_DENIED' })
      }
      expect(await links(deal)).toEqual([])
    })

    it('ключ с охватом чтения «все», изменения «свои» на сделке менеджера — 403 PERMISSION_DENIED', async () => {
      const label = await createLabel(projectA, 'Поза охватом зміни')
      const deal = await seedDeal({ owner: manager.id })
      await h.owner
        .insertInto('deal_label_link')
        .values({ project_id: projectA, deal_id: deal, label_id: label, created_by: admin.id })
        .execute()
      const other = await createLabel(projectA, 'Поза охватом зміни, друга')
      for (const res of [
        await put(readAllWriteOwn, deal, other),
        await remove(readAllWriteOwn, deal, label),
      ]) {
        expect(res.status).toBe(403)
        expect(await problemOf(res)).toEqual({ code: 'PERMISSION_DENIED' })
      }
      expect(await links(deal)).toEqual([label])
      expect(await labelHistory(deal)).toEqual([])
    })

    it('ключ с охватом «свои» на сделке менеджера — 404, как несуществующая', async () => {
      const label = await createLabel(projectA, 'Чужа угода')
      const deal = await seedDeal({ owner: manager.id })
      for (const res of [await put(own, deal, label), await remove(own, deal, label)]) {
        expect(res.status).toBe(404)
        expect(await problemOf(res)).toEqual({ code: 'DEAL_NOT_FOUND' })
      }
      expect(await links(deal)).toEqual([])
    })

    it('менеджер (охват «свои») на сделке администратора — 404, как несуществующая', async () => {
      const label = await createLabel(projectA, 'Угода адміністратора')
      const deal = await seedDeal({ owner: admin.id })
      const res = await asUser(manager, 'PUT', deal, label)
      expect(res.status).toBe(404)
      expect(await problemOf(res)).toEqual({ code: 'DEAL_NOT_FOUND' })
      expect(await links(deal)).toEqual([])
    })

    it('метка другого проекта, неизвестная и не uuid — 404 LABEL_NOT_FOUND', async () => {
      const labelB = await createLabel(projectB, 'Мітка проєкту Б')
      const deal = await seedDeal()
      for (const label of [labelB, '00000000-0000-4000-8000-000000000000', 'не-uuid']) {
        for (const res of [await put(full, deal, label), await remove(full, deal, label)]) {
          expect([label, res.status]).toEqual([label, 404])
          expect(await problemOf(res)).toEqual({ code: 'LABEL_NOT_FOUND' })
        }
      }
      expect(await links(deal)).toEqual([])
      expect(await labelHistory(deal)).toEqual([])
    })
  })

  describe('изоляция проектов', () => {
    it('ключ проекта B не ставит и не снимает метку на сделке проекта A и не видит её labelIds', async () => {
      const labelA = await createLabel(projectA, 'Ізоляція А')
      const labelB = await createLabel(projectB, 'Ізоляція Б')
      const dealA = await seedDeal()
      await json(await put(full, dealA, labelA))

      for (const label of [labelA, labelB]) {
        for (const res of [await put(keyB, dealA, label), await remove(keyB, dealA, label)]) {
          expect(res.status).toBe(404)
          expect(await problemOf(res)).toEqual({ code: 'DEAL_NOT_FOUND' })
        }
      }
      expect(await links(dealA)).toEqual([labelA])

      expect((await keyB.api('GET', `/v1/deals/${dealA}`)).status).toBe(404)
      const page = await json<{ data: BoardDeal[] }>(
        await keyB.api('GET', '/v1/deals?status=any&archived=any&limit=200'),
      )
      expect(page.data.map((row) => row.id)).not.toContain(dealA)
      expect(page.data.flatMap((row) => row.labelIds)).not.toContain(labelA)

      // Своя сделка B с меткой A — тоже 404 по метке: метки A в контексте B нет.
      const dealB = await seedDeal({ projectId: projectB, pipeline: pipelineB })
      const cross = await put(keyB, dealB, labelA)
      expect(cross.status).toBe(404)
      expect(await problemOf(cross)).toEqual({ code: 'LABEL_NOT_FOUND' })
    })
  })

  describe('история', () => {
    it('изменение меток видно в GET /v1/deals/{id}/history с автором-ключом', async () => {
      const label = await createLabel(projectA, 'В історії')
      const deal = await seedDeal()
      await json(await put(full, deal, label))
      await json(await remove(full, deal, label))
      const history = await json<DealHistoryEntry[]>(
        await admin.api('GET', `/v1/deals/${deal}/history`, { project: projectA }),
      )
      const labels = history.filter((entry) => entry.field === 'labels')
      expect(labels).toEqual([
        expect.objectContaining({
          before: [label],
          after: [],
          actorId: null,
          actorName: null,
          actorApiKeyId: full.id,
        }),
        expect.objectContaining({
          before: [],
          after: [label],
          actorId: null,
          actorApiKeyId: full.id,
        }),
      ])
    })
  })

  describe('описание OpenAPI', () => {
    type Schema = {
      properties?: Record<string, { description?: string; type?: string }>
      $ref?: string
    }
    type Operation = {
      description?: string
      parameters?: { name: string; in: string }[]
      requestBody?: { content: Record<string, { schema: Schema }> }
      responses: Record<string, { content?: Record<string, { schema: Schema; example?: unknown }> }>
    }
    async function document() {
      const app = createApp({ auth: h.auth, db: h.appDb })
      return json<{
        paths: Record<string, Record<string, Operation>>
        components: { schemas: Record<string, Schema> }
      }>(await app.request('http://localhost/v1/openapi.json'))
    }

    it('описывает PUT и DELETE /deals/{id}/labels/{labelId}, labelIds в ответах и в POST /deals', async () => {
      const doc = await document()
      const path = doc.paths['/deals/{id}/labels/{labelId}']
      expect(Object.keys(path ?? {}).sort()).toEqual(['delete', 'put'])
      for (const method of ['put', 'delete'] as const) {
        const operation = path?.[method]
        expect(operation?.parameters?.map((p) => p.name).sort()).toEqual(['id', 'labelId'])
        const success = operation?.responses['200']?.content?.['application/json']
        expect(success?.schema.$ref).toBe('#/components/schemas/Deal')
        expect(success?.example).toMatchObject({ labelIds: [expect.any(String)] })
        expect(operation?.description).toContain('LABEL_NOT_FOUND')
      }
      expect(path?.put?.description).toContain('DEAL_LABEL_LIMIT_REACHED')
      expect(doc.components.schemas.Deal?.properties?.labelIds).toBeDefined()
      expect(doc.components.schemas.DealListItem?.properties?.labelIds).toBeDefined()
      const create = doc.paths['/deals']?.post?.requestBody?.content['application/json']?.schema
      expect(create?.properties?.labelIds?.description).toContain('DEAL_LABEL_LIMIT_REACHED')
    })
  })
})
