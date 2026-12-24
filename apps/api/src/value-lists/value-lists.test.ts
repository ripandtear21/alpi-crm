import {
  fullPermissions,
  IDEMPOTENCY_KEY_HEADER,
  type ListValue,
  STARTER_VALUES,
  VALUE_LIST_KEYS,
  VALUE_LIST_PATHS,
  type ValueListKey,
} from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ContactView } from '../contacts/contacts.ts'
import type { TaskView } from '../tasks/store.ts'
import {
  type ApiHarness,
  type Method,
  type RequestOptions,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import { VALUE_LISTS } from './value-lists.ts'

// Справочники «результаты задач» и «языки контакта» (тикет crm-tasks/19) на настоящем PostgreSQL, API
// ходит ролью приложения. Правила у справочников одни, поэтому тесты идут по обоим. Отмена изменений
// ключа — history/key-undo/directories.test.ts, миграция — packages/db/src/value-lists.test.ts.
// Имена — выдуманные.

describe('справочники результатов задач и языков контакта', () => {
  let h: ApiHarness
  let admin: SignedInUser
  /** Роль видит записи, но настроек проекта не меняет. */
  let viewer: SignedInUser
  /** Роль не видит ни задач, ни контактов. */
  let blind: SignedInUser
  let projectA: string
  let projectB: string
  let typeId: string
  let counter = 0

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_value_lists_api')
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Довідники А')).id
    projectB = (await h.createProject(admin, 'Довідники Б')).id
    const plain = fullPermissions()
    plain.standalone = []
    viewer = await member(plain)
    const none = fullPermissions()
    none.actions.tasks = []
    none.actions.contacts = []
    blind = await member(none)
    const types = await json<{ id: string }[]>(await call(admin, 'GET', '/task-types'))
    typeId = types[0]?.id ?? ''
  })

  afterAll(async () => {
    await h?.stop()
  })

  async function member(permissions: ReturnType<typeof fullPermissions>): Promise<SignedInUser> {
    const user = await h.signIn()
    await h.owner
      .insertInto('project_member')
      .values({
        project_id: projectA,
        user_id: user.id,
        role_id: await createRole(h, projectA, permissions),
      })
      .execute()
    return user
  }

  const call = (
    who: SignedInUser,
    method: Method,
    path: string,
    body?: unknown,
    options: RequestOptions = {},
  ) =>
    who.api(method, `/v1${path}`, {
      project: projectA,
      ...(body === undefined ? {} : { body }),
      ...options,
    })

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  /** Отказ: статус и код (и поле). */
  async function refused(res: Response, status: number, expected: object) {
    expect(res.status).toBe(status)
    expect(await problemOf(res)).toEqual(expected)
  }

  const base = (list: ValueListKey) => `/${VALUE_LIST_PATHS[list]}`
  const all = async (list: ValueListKey, project = projectA) =>
    json<ListValue[]>(
      await call(admin, 'GET', `${base(list)}?archived=true`, undefined, { project }),
    )
  const active = async (list: ValueListKey) =>
    json<ListValue[]>(await call(admin, 'GET', base(list)))
  const create = async (list: ValueListKey, nameUk = `Значення ${++counter}`) =>
    json<ListValue>(await call(admin, 'POST', base(list), { nameUk }), 201)
  const change = async (list: ValueListKey, id: string, body: object) =>
    json<ListValue>(await call(admin, 'PUT', `${base(list)}/${id}`, body))

  const newContact = async (language: string | null = null) =>
    json<ContactView>(
      await call(admin, 'POST', '/contacts', { firstName: `Клієнт ${++counter}`, language }),
      201,
    )
  const newTask = async () =>
    json<TaskView>(
      await call(admin, 'POST', '/tasks', {
        typeId,
        subject: `Задача ${++counter}`,
        startDate: '2026-12-10',
      }),
      201,
    )
  const complete = (id: string, result: string | null) =>
    call(admin, 'POST', `/tasks/${id}/complete`, { result })

  /** Ставит значение `code` новой записи: ответ API. */
  const use: Record<ValueListKey, (code: string) => Promise<Response>> = {
    taskResults: async (code) => complete((await newTask()).id, code),
    contactLanguages: (code) =>
      call(admin, 'POST', '/contacts', { firstName: `Клієнт ${++counter}`, language: code }),
  }
  const ARCHIVED = {
    taskResults: pathError('TASK_RESULT_ARCHIVED', 'result'),
    contactLanguages: pathError('CONTACT_LANGUAGE_ARCHIVED', 'language'),
  }
  const UNKNOWN = {
    taskResults: pathError('INVALID_TASK', 'result'),
    contactLanguages: pathError('INVALID_CONTACT', 'language'),
  }
  const filterOf = (list: ValueListKey, code: string) => {
    const field = list === 'taskResults' ? 'result' : 'language'
    return encodeURIComponent(JSON.stringify({ and: [{ field, op: 'eq', value: code }] }))
  }
  /** id записей отбора по значению `code`. */
  async function filtered(list: ValueListKey, code: string): Promise<string[]> {
    const path = list === 'taskResults' ? '/tasks' : '/contacts/list'
    const page = await json<{ data: { id: string }[] }>(
      await call(admin, 'GET', `${path}?filter=${filterOf(list, code)}`),
    )
    return page.data.map((row) => row.id)
  }

  /** Ждёт, пока запрос API не встанет на блокировку: иначе порядок двух транзакций не доказан. */
  async function waitForLock(): Promise<void> {
    for (let i = 0; i < 250; i++) {
      const { rows } = await sql<{ n: number }>`
        select count(*)::int as n from pg_stat_activity
        where wait_event_type = 'Lock' and datname = current_database()
      `.execute(h.owner)
      if ((rows[0]?.n ?? 0) > 0) return
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw new Error('запрос не встал на блокировку')
  }

  /**
   * Первая транзакция выполняет `first` и не фиксируется; в это время уходит запрос `second` и ждёт
   * её. Ответ запроса — после фиксации.
   */
  async function whileOpen(
    first: (trx: ApiHarness['owner']) => Promise<unknown>,
    second: () => Promise<Response>,
  ): Promise<Response> {
    const { answer } = await h.owner.transaction().execute(async (trx) => {
      await first(trx)
      const sent = { answer: second() }
      await waitForLock()
      return sent
    })
    return answer
  }

  /** Новая запись без значения: таблица и id. Задача — выполненная: результат бывает только у неё. */
  async function blank(list: ValueListKey) {
    if (list === 'contactLanguages') return { table: 'contact', id: (await newContact()).id }
    const { id } = await newTask()
    await json(await complete(id, null))
    return { table: 'task', id }
  }

  describe.each(VALUE_LIST_KEYS)('%s', (list) => {
    it('начальный список — прежние значения с прежними кодами, у каждого проекта свой', async () => {
      const values = await all(list)
      expect(values.map(({ code, nameUk, nameRu }) => ({ code, nameUk, nameRu }))).toEqual(
        STARTER_VALUES[list],
      )
      expect(values.map((value) => value.position)).toEqual(values.map((_, i) => i + 1))
      expect(values.every((value) => value.archivedAt === null)).toBe(true)
      const ids = new Set(values.map((value) => value.id))
      const other = await all(list, projectB)
      expect(other).toHaveLength(values.length)
      expect(other.some((value) => ids.has(value.id))).toBe(false)
    })

    it('добавить, переименовать, в архив и вернуть: код прежний, всё в журнале', async () => {
      const created = await create(list, '  Передзвонити завтра ')
      expect(created).toMatchObject({
        code: 'peredzvonyty_zavtra',
        nameUk: 'Передзвонити завтра',
        nameRu: null,
        archivedAt: null,
        used: false,
      })
      expect((await all(list)).at(-1)).toEqual(created)
      const renamed = await change(list, created.id, { nameUk: 'Інша назва', nameRu: 'Другое' })
      expect(renamed).toEqual({ ...created, nameUk: 'Інша назва', nameRu: 'Другое' })
      const archived = await change(list, created.id, { archived: true })
      expect(archived.archivedAt).toEqual(expect.any(String))
      expect((await active(list)).some((value) => value.id === created.id)).toBe(false)
      expect(await change(list, created.id, { archived: false })).toEqual(renamed)

      const { table } = VALUE_LISTS[list]
      const log = await h.owner
        .selectFrom('audit_log')
        .select(['action', 'actor_id'])
        .where('entity_type', '=', table)
        .where('entity_id', '=', created.id)
        .orderBy('occurred_at')
        .execute()
      expect(log).toEqual(
        ['created', 'updated', 'updated', 'updated'].map((verb) => ({
          action: `${table}.${verb}`,
          actor_id: admin.id,
        })),
      )
    })

    it('одинаковые названия — разные коды; пустое, длинное и чужие поля — 400', async () => {
      const first = await create(list, 'Однакова назва')
      const second = await create(list, 'Однакова назва')
      expect([first.code, second.code]).toEqual(['odnakova_nazva', 'odnakova_nazva_2'])
      for (const [body, path] of [
        [{ nameUk: ' ' }, 'nameUk'],
        [{ nameUk: 'н'.repeat(101) }, 'nameUk'],
        [{}, 'nameUk'],
      ] as const) {
        const res = await call(admin, 'POST', base(list), body)
        await refused(res, 400, pathError('INVALID_INPUT', path))
      }
      for (const body of [{ code: 'inshyi' }, { archived: 'так' }]) {
        expect((await call(admin, 'PUT', `${base(list)}/${first.id}`, body)).status).toBe(400)
      }
      expect((await all(list)).find((value) => value.id === first.id)).toEqual(first)
    })

    it('порядок — все значения вместе с архивными; не все или чужие — 400', async () => {
      const before = await all(list)
      const ids = before.map((value) => value.id).reverse()
      const res = await call(admin, 'PUT', `${base(list)}/order`, { ids })
      const saved = await json<ListValue[]>(res)
      expect(saved.map((value) => value.id)).toEqual(ids)
      expect(saved.map((value) => value.position)).toEqual(ids.map((_, i) => i + 1))
      expect(await all(list)).toEqual(saved)
      const foreign = (await all(list, projectB))[0]?.id ?? ''
      for (const wrong of [ids.slice(1), [...ids.slice(1), foreign]]) {
        const partial = await call(admin, 'PUT', `${base(list)}/order`, { ids: wrong })
        await refused(partial, 400, { code: 'INVALID_ORDER' })
      }
      await json(await call(admin, 'PUT', `${base(list)}/order`, { ids: [...ids].reverse() }))
    })

    it('неиспользованное удаляется; использованное — 409, даже если у записи его уже сменили', async () => {
      const spare = await create(list)
      expect((await call(admin, 'DELETE', `${base(list)}/${spare.id}`)).status).toBe(204)
      expect((await all(list)).some((value) => value.id === spare.id)).toBe(false)
      await refused(await call(admin, 'DELETE', `${base(list)}/${spare.id}`), 404, {
        code: 'NOT_FOUND',
      })

      const taken = await create(list)
      const record = (await (await use[list](taken.code)).json()) as { id: string }
      await (list === 'taskResults'
        ? json(await complete(record.id, 'completed'))
        : json(await call(admin, 'PATCH', `/contacts/${record.id}`, { language: null })))
      await refused(await call(admin, 'DELETE', `${base(list)}/${taken.id}`), 409, {
        code: 'VALUE_IN_USE',
      })
      expect((await all(list)).find((value) => value.id === taken.id)).toEqual({
        ...taken,
        used: true,
      })
    })

    it('две транзакции: значение ставят, пока его удаляют или убирают в архив', async () => {
      const column = sql.ref(list === 'taskResults' ? 'result' : 'language')
      const put =
        (record: { table: string; id: string }, code: string) => (trx: ApiHarness['owner']) =>
          sql`update ${sql.table(record.table)} set ${column} = ${code} where id = ${record.id}`.execute(
            trx,
          )
      const stored = async (record: { table: string; id: string }) => {
        const { rows } = await sql<{ code: string | null }>`
          select ${column} as code from ${sql.table(record.table)} where id = ${record.id}
        `.execute(h.owner)
        return rows[0]?.code
      }

      const taken = await create(list)
      const record = await blank(list)
      await refused(
        await whileOpen(put(record, taken.code), () =>
          call(admin, 'DELETE', `${base(list)}/${taken.id}`),
        ),
        409,
        { code: 'VALUE_IN_USE' },
      )
      expect(await stored(record)).toBe(taken.code)
      expect((await all(list)).find((value) => value.id === taken.id)?.used).toBe(true)

      // Архив ждёт запись и проходит: значение у неё остаётся.
      const later = await create(list)
      const other = await blank(list)
      const archived = await json<ListValue>(
        await whileOpen(put(other, later.code), () =>
          call(admin, 'PUT', `${base(list)}/${later.id}`, { archived: true }),
        ),
      )
      expect(archived.archivedAt).not.toBeNull()
      expect(archived.used).toBe(true)
      expect(await stored(other)).toBe(later.code)
    })

    it('две транзакции: значение убирают в архив, пока его ставят, — запись отказана', async () => {
      const value = await create(list)
      const { id } = await blank(list)
      const table = sql.table(VALUE_LISTS[list].table)
      const res = await whileOpen(
        async (trx) => {
          // Как в API (lockValue): сначала строка под FOR UPDATE, потом правка.
          await sql`select id from ${table} where id = ${value.id} for update`.execute(trx)
          await sql`update ${table} set archived_at = now() where id = ${value.id}`.execute(trx)
        },
        () =>
          list === 'taskResults'
            ? complete(id, value.code)
            : call(admin, 'PATCH', `/contacts/${id}`, { language: value.code }),
      )
      await refused(res, 422, ARCHIVED[list])
      expect((await all(list)).find((item) => item.id === value.id)?.used).toBe(false)
    })

    it('архивное: у записи остаётся, отбор его находит, новой записи — 422; неизвестное — 400', async () => {
      const value = await create(list)
      const res = await use[list](value.code)
      const record = (await res.json()) as { id: string }
      expect(res.status).toBeLessThan(300)
      await change(list, value.id, { archived: true })
      expect(await filtered(list, value.code)).toEqual([record.id])
      await refused(await use[list](value.code), 422, ARCHIVED[list])
      await refused(await use[list]('no_such_value'), 400, UNKNOWN[list])
      // Запись с архивным значением сохраняется с ним же.
      await (list === 'taskResults'
        ? json(await complete(record.id, value.code))
        : json(await call(admin, 'PATCH', `/contacts/${record.id}`, { language: value.code })))
      // Кода нет в справочнике: отбор не падает, а пуст.
      expect(await filtered(list, 'no_such_value')).toEqual([])
    })

    it('читает тот, кто видит записи; меняет только право «настройки проекта»', async () => {
      const [value] = await all(list)
      expect((await call(viewer, 'GET', base(list))).status).toBe(200)
      expect((await call(blind, 'GET', base(list))).status).toBe(403)
      for (const [method, path, body] of [
        ['POST', '', { nameUk: 'Без права' }],
        ['PUT', `/${value?.id}`, { nameUk: 'Без права' }],
        ['PUT', '/order', { ids: [value?.id] }],
        ['DELETE', `/${value?.id}`, undefined],
      ] as const) {
        const res = await call(viewer, method, `${base(list)}${path}`, body)
        expect(res.status, `${method} ${path}`).toBe(403)
      }
      expect((await all(list))[0]).toEqual(value)
    })

    it('из другого проекта значение не видно и не меняется', async () => {
      const value = await create(list)
      const from = { project: projectB }
      expect((await all(list, projectB)).some(({ id }) => id === value.id)).toBe(false)
      for (const [method, body] of [
        ['PUT', { nameUk: 'Захоплено' }],
        ['DELETE', undefined],
      ] as const) {
        const res = await call(admin, method, `${base(list)}/${value.id}`, body, from)
        await refused(res, 404, { code: 'NOT_FOUND' })
      }
      // Код чужого проекта записи не ставится.
      if (list === 'contactLanguages') {
        const body = { firstName: 'Б', language: value.code }
        const res = await call(admin, 'POST', '/contacts', body, from)
        await refused(res, 400, UNKNOWN[list])
      }
      expect((await all(list)).find(({ id }) => id === value.id)).toEqual(value)
    })

    it('ключ API: чтение, создание и правка; порядок и удаление — 403; повтор создания не двоится', async () => {
      const key = await createApiKey(
        h,
        admin,
        projectA,
        await createRole(h, projectA, fullPermissions()),
      )
      const send = (method: Method, path: string, options: RequestOptions = {}) =>
        key.api(method, `/v1${base(list)}${path}`, options)
      const once = {
        body: { nameUk: `Від ключа ${++counter}` },
        headers: { [IDEMPOTENCY_KEY_HEADER]: `values-${list}-${counter}` },
      }
      const created = await json<ListValue>(await send('POST', '', once), 201)
      expect(await json<ListValue>(await send('POST', '', once), 201)).toEqual(created)
      const same = (await json<ListValue[]>(await send('GET', ''))).filter(
        (value) => value.nameUk === created.nameUk,
      )
      expect(same).toEqual([created])
      const renamed = await json<ListValue>(
        await send('PUT', `/${created.id}`, { body: { nameUk: 'Ключ перейменував' } }),
      )
      expect(renamed).toEqual({ ...created, nameUk: 'Ключ перейменував' })
      for (const [method, path, options] of [
        ['PUT', '/order', { body: { ids: [created.id] } }],
        ['DELETE', `/${created.id}`, {}],
      ] as const) {
        await refused(await send(method, path, options), 403, { code: 'API_KEY_NOT_ALLOWED' })
      }

      const plain = fullPermissions()
      plain.standalone = []
      const reader = await createApiKey(h, admin, projectA, await createRole(h, projectA, plain))
      expect((await reader.api('GET', `/v1${base(list)}`)).status).toBe(200)
      const denied = await reader.api('POST', `/v1${base(list)}`, { body: { nameUk: 'Ні' } })
      expect(denied.status).toBe(403)
    })
  })

  describe('прежние запросы со старыми кодами', () => {
    it('каждый код пишется, читается и отбирается, и после переименования и архива', async () => {
      for (const list of VALUE_LIST_KEYS) {
        for (const { code } of STARTER_VALUES[list]) {
          const res = await use[list](code)
          const record = (await res.json()) as { id: string }
          expect(res.status, code).toBeLessThan(300)
          expect(record, code).toMatchObject(
            list === 'taskResults' ? { result: code } : { language: code },
          )
          const before = await filtered(list, code)
          expect(before, code).toContain(record.id)
          const value = (await all(list)).find((item) => item.code === code)
          await change(list, value?.id ?? '', { nameUk: `Нова ${code}`, archived: true })
          expect(await filtered(list, code), code).toEqual(before)
          await change(list, value?.id ?? '', {
            nameUk: value?.nameUk,
            nameRu: value?.nameRu,
            archived: false,
          })
        }
      }
    })

    it('сохранённый фильтр со старым кодом открывается и даёт те же записи', async () => {
      const task = await newTask()
      await json(await complete(task.id, 'voicemail'))
      const saved = await json<{ id: string }>(
        await call(admin, 'POST', '/filters', {
          type: 'tasks',
          name: 'Голосові',
          visibility: 'personal',
          conditions: { and: [{ field: 'result', op: 'eq', value: 'voicemail' }] },
        }),
        201,
      )
      const page = await json<{ data: { id: string }[] }>(
        await call(admin, 'GET', `/tasks?filter_id=${saved.id}`),
      )
      expect(page.data.map((row) => row.id)).toEqual(await filtered('taskResults', 'voicemail'))
      expect(page.data.map((row) => row.id)).toContain(task.id)
    })

    it('выгрузка контактов: прежние названия языков; переименованный — новым, архивный — своим', async () => {
      const polish = await create('contactLanguages', 'Польська')
      for (const code of ['uk', 'ru', polish.code]) await newContact(code)
      const cells = async (code: string, lang: 'uk' | 'ru') => {
        const res = await call(
          admin,
          'GET',
          `/contacts/export.csv?columns=language&lang=${lang}&filter=${filterOf('contactLanguages', code)}`,
        )
        expect(res.status).toBe(200)
        const lines = (await res.text()).trim().split(/\r?\n/).slice(1)
        return [...new Set(lines)]
      }
      expect([await cells('uk', 'uk'), await cells('uk', 'ru')]).toEqual([
        ['Українська'],
        ['Украинский'],
      ])
      expect([await cells('ru', 'uk'), await cells('ru', 'ru')]).toEqual([
        ['Російська'],
        ['Русский'],
      ])
      await change('contactLanguages', polish.id, { nameUk: 'Польська мова', archived: true })
      expect(await cells(polish.code, 'ru')).toEqual(['Польська мова'])
    })
  })

  it('описание OpenAPI: справочники — список, создание и правка; поля записей — строка, а не перечисление', async () => {
    const doc = await json<{
      paths: Record<string, Record<string, unknown>>
      components: { schemas: Record<string, { properties: Record<string, object> }> }
    }>(await h.request('GET', '/v1/openapi.json'))
    for (const list of VALUE_LIST_KEYS) {
      expect(Object.keys(doc.paths[base(list)] ?? {}).sort()).toEqual(['get', 'post'])
      expect(Object.keys(doc.paths[`${base(list)}/{id}`] ?? {})).toEqual(['put'])
      expect(doc.paths[`${base(list)}/order`]).toBeUndefined()
      const [schema, field] =
        list === 'taskResults' ? (['Task', 'result'] as const) : (['Contact', 'language'] as const)
      const property = JSON.stringify(doc.components.schemas[schema]?.properties[field])
      expect(property).toContain('Список может пополняться')
      expect(property).not.toContain('"enum"')
    }
  })
})
