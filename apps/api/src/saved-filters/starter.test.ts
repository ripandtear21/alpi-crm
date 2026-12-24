import { randomUUID } from 'node:crypto'
import {
  type BuiltinFilterKey,
  type FilterGroup,
  fullPermissions,
  type RolePermissions,
  type SavedFilterResponse,
} from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'

// Стартовые фильтры вместо встроенных (тикет crm-filters/29; .scratch/crm-filters/spec.md, «API»,
// «Стартовые фильтры») на настоящем PostgreSQL, API ходит ролью приложения. Четыре фильтра,
// которые проект получает при создании, — обычные общие фильтры: стартовый без автора меняют
// (название, условия, видимость) и удаляют пользователь с правом «общие фильтры», администратор
// и ключ API с «общими фильтрами» и охватом сделок «все»; остальным — 403. Новой видимости,
// которой нужен автор, автором становится тот, кто меняет. Название — хранимое, без перевода;
// список — по названию, стартовые не первыми; BUILTIN_FILTER_READONLY нет. Удалённый не
// возвращается. Проект B не видит и не меняет стартовые фильтры проекта A. Изменение и удаление
// пишутся в журнал. Имена — выдуманные.

const WON: FilterGroup = { and: [{ field: 'status', op: 'eq', value: 'won' }] }

function permissions(change: (p: RolePermissions) => void = () => {}): RolePermissions {
  const p = fullPermissions()
  change(p)
  return p
}

/** Проект со стартовым набором и участниками: id проекта, команда и стартовые фильтры по ключу. */
interface StarterProject {
  id: string
  teamId: string
  starters: Record<BuiltinFilterKey, string>
}

describe('стартовые фильтры: обычные общие фильтры проекта', () => {
  let h: ApiHarness
  let admin: SignedInUser
  /** Руководитель: «общие фильтры» и охват сделок «все». */
  let head: SignedInUser
  /** Тимлид: «общие фильтры», охват сделок «команда». */
  let teamlead: SignedInUser
  /** Менеджер команды тимлида: без «общих фильтров». */
  let manager: SignedInUser
  let counter = 0

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return text === '' ? (undefined as T) : (JSON.parse(text) as T)
  }

  /** Новый проект маршрутом POST /projects: у каждого теста — свой стартовый набор. */
  async function freshProject(): Promise<StarterProject> {
    counter += 1
    const id = (await h.createProject(admin, `Стартові ${counter}`)).id
    await h.addMember(id, head.id, 'head')
    await h.addMember(id, teamlead.id, 'teamlead')
    await h.addMember(id, manager.id, 'manager')
    const teamId = await h.owner.transaction().execute(async (trx) => {
      const team = await trx
        .insertInto('team')
        .values({ project_id: id, name: `Команда ${counter}`, lead_user_id: teamlead.id })
        .returning('id')
        .executeTakeFirstOrThrow()
      await trx
        .insertInto('team_member')
        .values(
          [teamlead.id, manager.id].map((userId) => ({
            project_id: id,
            team_id: team.id,
            user_id: userId,
          })),
        )
        .execute()
      return team.id
    })
    const rows = await h.owner
      .selectFrom('saved_filter')
      .select(['id', 'builtin_key'])
      .where('project_id', '=', id)
      .where('builtin_key', 'is not', null)
      .execute()
    const starters = Object.fromEntries(rows.map((r) => [r.builtin_key, r.id])) as Record<
      BuiltinFilterKey,
      string
    >
    expect(Object.keys(starters).sort()).toEqual([
      'lost',
      'older_than_3_months',
      'open_without_tasks',
      'stale',
    ])
    return { id, teamId, starters }
  }

  const patch = (
    who: Pick<SignedInUser, 'api'>,
    project: string,
    id: string,
    body: Record<string, unknown>,
  ) => who.api('PATCH', `/v1/filters/${id}`, { project, body })

  const remove = (who: Pick<SignedInUser, 'api'>, project: string, id: string) =>
    who.api('DELETE', `/v1/filters/${id}`, { project })

  const list = async (who: Pick<SignedInUser, 'api'>, project: string) =>
    json<SavedFilterResponse[]>(await who.api('GET', '/v1/filters?type=deals', { project }))

  const stored = (id: string) =>
    h.owner
      .selectFrom('saved_filter')
      .select(['name', 'visibility', 'team_id', 'owner_id', 'api_key_id', 'builtin_key', 'filter'])
      .where('id', '=', id)
      .executeTakeFirst()

  /** Ключ API проекта с правами `p`. */
  const keyOf = async (project: string, p: RolePermissions): Promise<KeyClient> =>
    createApiKey(h, admin, project, await createRole(h, project, p))

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_starter_filters')
    admin = await h.signIn('owner')
    head = await h.signIn()
    teamlead = await h.signIn()
    manager = await h.signIn()
  })

  afterAll(async () => {
    await h?.stop()
  })

  describe('права', () => {
    it('тимлид с «общими фильтрами» меняет название и условия стартового; автор не появляется', async () => {
      const p = await freshProject()
      const changed = await json<SavedFilterResponse>(
        await patch(teamlead, p.id, p.starters.open_without_tasks, {
          name: 'Відкриті без задач (тімлід)',
          conditions: WON,
        }),
      )
      expect(changed).toMatchObject({
        name: 'Відкриті без задач (тімлід)',
        conditions: WON,
        visibility: 'project',
        ownerId: null,
        apiKeyId: null,
        updatedBy: teamlead.id,
        canEdit: true,
      })
      expect(await stored(p.starters.open_without_tasks)).toMatchObject({
        name: 'Відкриті без задач (тімлід)',
        builtin_key: 'open_without_tasks',
        owner_id: null,
      })
    })

    it('тимлид сохраняет стартовый из формы — тело с прежней видимостью project проходит; свой личный в project — 403; менеджер — 403 (crm-filters/31)', async () => {
      const p = await freshProject()
      // Форма «Зберегти» шлёт видимость всегда: прежняя project — не изменение видимости.
      const changed = await json<SavedFilterResponse>(
        await patch(teamlead, p.id, p.starters.open_without_tasks, {
          name: 'Відкриті без задач (форма)',
          conditions: WON,
          visibility: 'project',
        }),
      )
      expect(changed).toMatchObject({
        name: 'Відкриті без задач (форма)',
        conditions: WON,
        visibility: 'project',
        teamId: null,
        ownerId: null,
        updatedBy: teamlead.id,
      })
      expect(await stored(p.starters.open_without_tasks)).toMatchObject({
        name: 'Відкриті без задач (форма)',
        visibility: 'project',
        owner_id: null,
      })

      // Смена видимости на project тимлиду по-прежнему закрыта.
      const own = await json<SavedFilterResponse>(
        await teamlead.api('POST', '/v1/filters', {
          project: p.id,
          body: { type: 'deals', name: 'Мій', visibility: 'personal', conditions: WON },
        }),
        201,
      )
      const widen = await patch(teamlead, p.id, own.id, { name: 'Мій', visibility: 'project' })
      expect(widen.status).toBe(403)
      expect(await problemOf(widen)).toEqual({ code: 'PERMISSION_DENIED' })
      expect((await stored(own.id))?.visibility).toBe('personal')

      // project с командой — не «прежняя видимость»: teamId у project — 400.
      const withTeam = await patch(teamlead, p.id, p.starters.stale, {
        visibility: 'project',
        teamId: p.teamId,
      })
      expect(withTeam.status).toBe(400)

      // Менеджер без «общих фильтров» — 403 и с прежней видимостью.
      const denied = await patch(manager, p.id, p.starters.lost, {
        name: 'Менеджер',
        visibility: 'project',
      })
      expect(denied.status).toBe(403)
      expect(await problemOf(denied)).toEqual({ code: 'PERMISSION_DENIED' })
      expect((await stored(p.starters.lost))?.name).toBe('Усі програні')
    })

    it('тимлид меняет название своего командного фильтра с прежними видимостью и командой', async () => {
      const p = await freshProject()
      const ofTeam = await json<SavedFilterResponse>(
        await teamlead.api('POST', '/v1/filters', {
          project: p.id,
          body: { type: 'deals', name: 'Команда', visibility: 'team', conditions: WON },
        }),
        201,
      )
      const renamed = await json<SavedFilterResponse>(
        await patch(teamlead, p.id, ofTeam.id, {
          name: 'Команда 2',
          visibility: 'team',
          teamId: p.teamId.toUpperCase(),
        }),
      )
      expect(renamed).toMatchObject({ name: 'Команда 2', visibility: 'team', teamId: p.teamId })
    })

    it('руководитель и администратор меняют и удаляют стартовый; менеджер без права — 403', async () => {
      const p = await freshProject()
      const seen = await list(manager, p.id)
      expect(seen.find((f) => f.id === p.starters.lost)?.canEdit).toBe(false)
      for (const res of [
        await patch(manager, p.id, p.starters.lost, { name: 'Менеджер' }),
        await remove(manager, p.id, p.starters.lost),
      ]) {
        expect(res.status).toBe(403)
        expect(await problemOf(res)).toEqual({ code: 'PERMISSION_DENIED' })
      }
      expect((await stored(p.starters.lost))?.name).toBe('Усі програні')

      expect((await patch(head, p.id, p.starters.lost, { conditions: WON })).status).toBe(200)
      expect((await patch(admin, p.id, p.starters.stale, { name: 'Застиглі' })).status).toBe(200)
      expect((await remove(head, p.id, p.starters.lost)).status).toBe(204)
      expect((await remove(admin, p.id, p.starters.stale)).status).toBe(204)
      expect(await stored(p.starters.lost)).toBeUndefined()
      expect(await stored(p.starters.stale)).toBeUndefined()
    })

    it('ключ API с «общими фильтрами» и охватом «все» меняет и удаляет; без права или с охватом «команда» — 403', async () => {
      const p = await freshProject()
      const full = await keyOf(p.id, permissions())
      const plain = await keyOf(
        p.id,
        permissions((x) => {
          x.standalone = x.standalone.filter((s) => s !== 'shared_filters')
        }),
      )
      const teamScope = await keyOf(
        p.id,
        permissions((x) => {
          x.scopes.deals = { read: 'team', write: 'team' }
        }),
      )
      for (const key of [plain, teamScope]) {
        const denied = await key.api('PATCH', `/v1/filters/${p.starters.lost}`, {
          body: { name: 'Ключ без права' },
        })
        expect(denied.status).toBe(403)
        expect(await problemOf(denied)).toEqual({ code: 'PERMISSION_DENIED' })
        expect((await key.api('DELETE', `/v1/filters/${p.starters.lost}`)).status).toBe(403)
      }
      const changed = await json<SavedFilterResponse>(
        await full.api('PATCH', `/v1/filters/${p.starters.lost}`, {
          body: { name: 'Програні (ключ)', conditions: WON },
        }),
      )
      expect(changed).toMatchObject({
        name: 'Програні (ключ)',
        conditions: WON,
        ownerId: null,
        apiKeyId: null,
        updatedByApiKeyId: full.id,
        canEdit: true,
      })
      expect((await full.api('DELETE', `/v1/filters/${p.starters.stale}`)).status).toBe(204)
      expect(await stored(p.starters.stale)).toBeUndefined()
    })
  })

  describe('видимость и автор', () => {
    it('«Тільки я»: автором становится тот, кто меняет, фильтр виден только ему', async () => {
      const p = await freshProject()
      // Снять видимость project может только администратор (тикет crm-filters/41).
      const denied = await patch(teamlead, p.id, p.starters.stale, { visibility: 'personal' })
      expect(denied.status).toBe(403)
      expect(await stored(p.starters.stale)).toMatchObject({
        visibility: 'project',
        owner_id: null,
      })
      const mine = await json<SavedFilterResponse>(
        await patch(admin, p.id, p.starters.stale, { visibility: 'personal' }),
      )
      expect(mine).toMatchObject({
        visibility: 'personal',
        teamId: null,
        ownerId: admin.id,
        apiKeyId: null,
        canEdit: true,
      })
      expect(await stored(p.starters.stale)).toMatchObject({
        owner_id: admin.id,
        visibility: 'personal',
        builtin_key: 'stale',
      })
      expect((await list(admin, p.id)).map((f) => f.id)).toContain(p.starters.stale)
      for (const user of [manager, head, teamlead]) {
        expect((await list(user, p.id)).map((f) => f.id)).not.toContain(p.starters.stale)
        const res = await user.api('GET', `/v1/filters/${p.starters.stale}`, { project: p.id })
        expect(res.status).toBe(404)
      }
      const key = await keyOf(p.id, permissions())
      expect((await key.api('GET', `/v1/filters/${p.starters.stale}`)).status).toBe(404)
      // Теперь это личный фильтр администратора: руководитель его не меняет (не видит).
      expect((await patch(head, p.id, p.starters.stale, { name: 'Чуже' })).status).toBe(404)
    })

    it('«Моя команда»: автор — тот, кто меняет; видит его команда, не видят другие', async () => {
      const p = await freshProject()
      // Тимлид стартовый командным не делает: это снятие видимости project (crm-filters/41).
      const denied = await patch(teamlead, p.id, p.starters.lost, { visibility: 'team' })
      expect(denied.status).toBe(403)
      const ofTeam = await json<SavedFilterResponse>(
        await patch(admin, p.id, p.starters.lost, { visibility: 'team', teamId: p.teamId }),
      )
      expect(ofTeam).toMatchObject({ visibility: 'team', teamId: p.teamId, ownerId: admin.id })
      expect((await list(manager, p.id)).map((f) => f.id)).toContain(p.starters.lost)
      expect((await list(head, p.id)).map((f) => f.id)).not.toContain(p.starters.lost)
    })

    it('ключ делает стартовый личным — автором становится ключ', async () => {
      const p = await freshProject()
      const key = await keyOf(p.id, permissions())
      const own = await json<SavedFilterResponse>(
        await key.api('PATCH', `/v1/filters/${p.starters.older_than_3_months}`, {
          body: { visibility: 'personal' },
        }),
      )
      expect(own).toMatchObject({ visibility: 'personal', ownerId: null, apiKeyId: key.id })
      expect((await list(admin, p.id)).map((f) => f.id)).not.toContain(
        p.starters.older_than_3_months,
      )
    })

    it('ключ ставит стартовому «Моя команда» — 422 NO_TEAM, автор не появляется (spec.md, «Ключ API и видимость»)', async () => {
      const p = await freshProject()
      const key = await keyOf(p.id, permissions())
      const res = await key.api('PATCH', `/v1/filters/${p.starters.lost}`, {
        body: { visibility: 'team', teamId: p.teamId },
      })
      expect(res.status).toBe(422)
      expect(await problemOf(res)).toMatchObject({ code: 'NO_TEAM' })
      expect(await stored(p.starters.lost)).toMatchObject({
        visibility: 'project',
        team_id: null,
        owner_id: null,
        api_key_id: null,
      })
    })

    it('менеджер без «общих фильтров» не делает стартовый своим личным — 403, автор не появляется', async () => {
      const p = await freshProject()
      const res = await patch(manager, p.id, p.starters.lost, { visibility: 'personal' })
      expect(res.status).toBe(403)
      expect(await stored(p.starters.lost)).toMatchObject({ visibility: 'project', owner_id: null })
    })

    it('стартовый с автором, снова сделанный общим, автора сохраняет', async () => {
      const p = await freshProject()
      await json(await patch(admin, p.id, p.starters.lost, { visibility: 'personal' }))
      const back = await json<SavedFilterResponse>(
        await patch(admin, p.id, p.starters.lost, { visibility: 'project' }),
      )
      expect(back).toMatchObject({ visibility: 'project', ownerId: admin.id })
    })
  })

  describe('список', () => {
    it('хранимое название без перевода; все видимые — по названию, стартовые не первыми', async () => {
      const p = await freshProject()
      const own = await json<SavedFilterResponse>(
        await admin.api('POST', '/v1/filters', {
          project: p.id,
          body: { type: 'deals', name: 'Б мій', visibility: 'personal', conditions: WON },
        }),
        201,
      )
      await json(await patch(admin, p.id, p.starters.lost, { name: 'А програні' }))
      const listed = await json<SavedFilterResponse[]>(
        await admin.api('GET', '/v1/filters?type=deals', {
          project: p.id,
          headers: { 'accept-language': 'ru' },
        }),
      )
      expect(listed.map((f) => f.name)).toEqual([
        'А програні',
        'Б мій',
        'Застояні',
        'Старші трьох місяців',
        'Усі відкриті без задач',
      ])
      expect(listed[1]?.id).toBe(own.id)
      for (const filter of listed) expect(filter).not.toHaveProperty('builtin')
    })

    it('BUILTIN_FILTER_READONLY и поля builtin нет в GET /v1/openapi.json', async () => {
      const text = await (await h.request('GET', '/v1/openapi.json')).text()
      expect(text).not.toContain('BUILTIN_FILTER_READONLY')
      const doc = JSON.parse(text) as {
        components: { schemas: Record<string, { properties?: Record<string, unknown> }> }
      }
      const withBuiltin = Object.entries(doc.components.schemas)
        .filter(([, schema]) => schema.properties && 'builtin' in schema.properties)
        .map(([name]) => name)
      expect(withBuiltin).toEqual([])
    })
  })

  describe('удалённый не возвращается', () => {
    it('после удаления стартового создание другого проекта его не возвращает', async () => {
      const p = await freshProject()
      expect((await remove(admin, p.id, p.starters.stale)).status).toBe(204)
      await freshProject()
      const names = (await list(admin, p.id)).map((f) => f.name)
      expect(names).not.toContain('Застояні')
      expect(names).toHaveLength(3)
    })
  })

  describe('изоляция проектов', () => {
    it('стартовые фильтры проекта A не видны и не меняются в контексте B', async () => {
      const a = await freshProject()
      const b = await freshProject()
      const ofA = Object.values(a.starters)
      expect((await list(admin, b.id)).map((f) => f.id).filter((id) => ofA.includes(id))).toEqual(
        [],
      )
      for (const id of ofA) {
        for (const method of ['GET', 'PATCH', 'DELETE'] as const) {
          const res = await admin.api(method, `/v1/filters/${id}`, {
            project: b.id,
            ...(method === 'PATCH' ? { body: { name: 'З проєкту Б' } } : {}),
          })
          expect(res.status, `${method} ${id}`).toBe(404)
        }
      }
      const keyB = await keyOf(b.id, permissions())
      expect(
        (await keyB.api('PATCH', `/v1/filters/${a.starters.lost}`, { body: { name: 'Б' } })).status,
      ).toBe(404)
      expect((await keyB.api('DELETE', `/v1/filters/${a.starters.lost}`)).status).toBe(404)
      expect((await stored(a.starters.lost))?.name).toBe('Усі програні')
      expect(
        (await admin.api('GET', `/v1/filters/${randomUUID()}`, { project: a.id })).status,
      ).toBe(404)
    })
  })

  describe('журнал', () => {
    it('изменение и удаление стартового пишутся в журнал проекта с автором', async () => {
      const p = await freshProject()
      await json(await patch(head, p.id, p.starters.lost, { name: 'Програні (журнал)' }))
      expect((await remove(head, p.id, p.starters.lost)).status).toBe(204)
      const rows = await h.owner
        .selectFrom('audit_log')
        .select(['action', 'actor_id', 'entity_id'])
        .where('entity_id', '=', p.starters.lost)
        .orderBy('occurred_at')
        .orderBy('id')
        .execute()
      expect(rows).toEqual([
        { action: 'saved_filter.updated', actor_id: head.id, entity_id: p.starters.lost },
        { action: 'saved_filter.deleted', actor_id: head.id, entity_id: p.starters.lost },
      ])
    })
  })
})
