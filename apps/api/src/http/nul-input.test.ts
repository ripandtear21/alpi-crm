import { randomUUID } from 'node:crypto'
import { type AddressInfo, connect } from 'node:net'
import { fullPermissions } from '@alpi/shared'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFileName } from '../files/files.ts'
import {
  type ApiHarness,
  type Method,
  ORIGIN,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import { rejectNul } from './nul-input.ts'

// Символ с кодом 0 в запросе (тикет crm-integrations-api/28): PostgreSQL не хранит его ни в text,
// ни в jsonb, и запрос с ним — 400 INVALID_INPUT с путём, а не ошибка базы (500). Имена, адреса и
// названия выдуманные.

const NUL = String.fromCharCode(0)

describe('rejectNul', () => {
  const app = new Hono()
    .use('*', rejectNul())
    // Тело читают двумя способами: из исходного запроса (Better Auth) и через Hono.
    .post('/raw', async (c) => c.text(await c.req.raw.text()))
    .post('/v1/deals/:id/files', async (c) =>
      c.json({ name: c.req.query('name'), size: (await c.req.arrayBuffer()).byteLength }),
    )
    .all('*', async (c) => c.text(await c.req.text()))

  const post = (path: string, body: string | Uint8Array<ArrayBuffer>, type = 'application/json') =>
    app.request(`${ORIGIN}${path}`, { method: 'POST', headers: { 'content-type': type }, body })

  it.each([
    ['значение', { name: `a${NUL}` }, 'name'],
    ['вложенное значение', { a: [{ b: 'ok' }, { b: `${NUL}x` }] }, 'a.1.b'],
    ['строка вместо объекта', NUL, ''],
    ['ключ объекта — путь объекта с этим ключом', { custom: { [`k${NUL}`]: 1 } }, 'custom'],
  ])('%s — 400 с путём', async (_name, body, path) => {
    const res = await post('/x', JSON.stringify(body))
    expect(res.status).toBe(400)
    expect(await problemOf(res)).toEqual(pathError('INVALID_INPUT', path))
  })

  it.each([
    ['обычное тело', '{"name":"Олена","n":0,"list":[null,true]}'],
    ['шесть знаков \\u0000 текстом', '{"name":"\\\\u0000"}'],
    ['%00 в тексте JSON', '{"name":"скидка 5%00"}'],
    ['не JSON: отказ маршрута остаётся прежним', '{"name":"\\u0000"'],
    ['пустое тело', ''],
  ])('%s — запрос проходит, тело то же', async (_name, body) => {
    for (const path of ['/x', '/raw']) {
      const res = await post(path, body)
      expect(res.status, path).toBe(200)
      expect(await res.text(), path).toBe(body)
    }
  })

  it('форма входа: символ 0 в разобранных полях — 400 с именем поля, прочее проходит', async () => {
    const login = '/auth/sign-in/email'
    for (const type of [
      'application/x-www-form-urlencoded',
      'Application/X-WWW-Form-Urlencoded; charset=utf-8',
    ]) {
      for (const [body, path] of [
        ['email=a%00b', 'email'],
        // Сырой байт 0, без записи %00.
        [`x=1&email=a${NUL}b`, 'email'],
        ['email%00=a', 'email\u0000'],
        // Верный JSON-текст в кавычках, а вход читает его как форму.
        ['"&email=a%00b&x="', 'email'],
        [`{"a":"&email=a%00b&x="}`, 'email'],
      ] as const) {
        const res = await post(login, body, type)
        expect(res.status, body).toBe(400)
        expect(await problemOf(res), body).toEqual(pathError('INVALID_INPUT', path))
      }
      const good = await post(login, 'email=a%2500b', type)
      expect([good.status, await good.text()]).toEqual([200, 'email=a%2500b'])
    }
    // Тот же текст в JSON — просто текст.
    expect((await post(login, '"&email=a%00b&x="')).status).toBe(200)
  })

  it('адрес: %00 в параметре, в его имени и в пути — 400, %2500 проходит', async () => {
    const get = (path: string) => app.request(`${ORIGIN}${path}`)
    const bad = await get('/x?a=1&q=%D0%9E%00')
    expect(bad.status).toBe(400)
    expect(await problemOf(bad)).toEqual(pathError('INVALID_INPUT', 'q'))
    expect((await get('/x?q%00=1')).status).toBe(400)
    const inPath = await get('/x/%00/y')
    expect(inPath.status).toBe(400)
    expect(await problemOf(inPath)).toEqual(pathError('INVALID_INPUT', ''))
    expect((await get('/x/%2500?q=5%2500')).status).toBe(200)
  })

  it('JSON с Content-Type формы (так шлёт curl без заголовка) проверяется как JSON', async () => {
    const form = 'application/x-www-form-urlencoded'
    expect((await post('/x', '{"name":"a\\u0000"}', form)).status).toBe(400)
    expect((await post('/x', '{"name":"5%00"}', form)).status).toBe(200)
  })

  it('на сервере Node: тело после проверки целое, с длиной и потоком', async () => {
    const guarded = new Hono().use('*', bodyLimit({ maxSize: 1000 })).route('/', app)
    const server = serve({ fetch: guarded.fetch, port: 0, hostname: '127.0.0.1' })
    try {
      await new Promise<void>((done) => {
        if (server.listening) done()
        else server.once('listening', () => done())
      })
      const { port } = server.address() as AddressInfo
      const send = async (path: string, body: string, stream: boolean) => {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: stream ? new Blob([body]).stream() : body,
          ...(stream ? { duplex: 'half' } : {}),
        } as RequestInit)
        return [res.status, res.status === 200 ? await res.text() : '']
      }
      for (const stream of [false, true]) {
        for (const path of ['/x', '/raw']) {
          expect(await send(path, '{"name":"Олена"}', stream)).toEqual([200, '{"name":"Олена"}'])
          expect(await send(path, '{"name":"\\u0000"}', stream)).toEqual([400, ''])
        }
      }
    } finally {
      await new Promise((done) => server.close(done))
    }
  })

  it('заголовок с сырым байтом 0 сервер Node отклоняет сам: 400, до приложения не доходит', async () => {
    let asked = 0
    const count = new Hono().all('*', (c) => {
      asked += 1
      return c.text('ok')
    })
    const server = serve({ fetch: count.fetch, port: 0, hostname: '127.0.0.1' })
    try {
      await new Promise<void>((done) => {
        if (server.listening) done()
        else server.once('listening', () => done())
      })
      const { port } = server.address() as AddressInfo
      const send = (value: string) =>
        new Promise<string>((done, failed) => {
          let answer = ''
          const lines = ['GET /x HTTP/1.1', 'Host: x', `X-Note: ${value}`, 'Connection: close']
          const socket = connect(port, '127.0.0.1', () => {
            socket.write(`${lines.join('\r\n')}\r\n\r\n`)
          })
          socket.on('data', (chunk) => {
            answer += chunk
          })
          socket.on('close', () => done(answer.split('\r\n')[0] ?? ''))
          socket.on('error', failed)
        })
      expect(await send('a')).toBe('HTTP/1.1 200 OK')
      expect(await send(`a${NUL}`)).toBe('HTTP/1.1 400 Bad Request')
      expect(asked).toBe(1)
    } finally {
      await new Promise((done) => server.close(done))
    }
  })

  it('имя загружаемого файла: символ 0 убирается, остальное имя остаётся', () => {
    expect(readFileName(`зв${NUL}іт.txt`)).toBe('звіт.txt')
    expect(readFileName(NUL)).toBeUndefined()
  })

  it('загрузка файла: байты 0 в содержимом и %00 в имени не проверяются', async () => {
    const res = await post(
      `/v1/deals/${randomUUID()}/files?name=a%00.bin`,
      new Uint8Array([0, 1, 0, 2]),
      'application/octet-stream',
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ name: `a${NUL}.bin`, size: 4 })
  })

  it('очень глубокое тело не роняет проверку', async () => {
    const depth = 45_000
    const wrap = (value: string) => `${'['.repeat(depth)}${value}${']'.repeat(depth)}`
    expect((await post('/x', wrap('"\\u0000"'))).status).toBe(400)
    expect((await post('/x', wrap('"\\\\u0000"'))).status).toBe(200)
  })
})

describe('символ с кодом 0 в маршрутах', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let key: KeyClient
  let project: string
  let ids: Record<'contact' | 'deal' | 'organization' | 'pipeline' | 'role' | 'taskType', string>
  let textField: string
  let userField: string

  async function created(path: string, body: unknown): Promise<string> {
    const res = await admin.api('POST', path, { project, body })
    const text = await res.text()
    expect(res.status, text).toBe(201)
    return (JSON.parse(text) as { id: string }).id
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_nul_input')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Символи')).id
    const pipeline = await created('/v1/pipelines', { code: 'main', name: 'Воронка' })
    await created(`/v1/pipelines/${pipeline}/stages`, { name: 'Новий лід' })
    const role = await createRole(h, project, fullPermissions())
    key = await createApiKey(h, admin, project, role)
    const group = await created('/v1/field-groups', { entity: 'deal', nameUk: 'Група' })
    const field = (code: string, type: string) =>
      created('/v1/fields', { groupId: group, nameUk: code, code, type })
    textField = await field('note', 'text')
    userField = await field('curator', 'user')
    const contact = await created('/v1/contacts', { firstName: 'Ірина', lastName: 'Вигадана' })
    ids = {
      pipeline,
      role,
      taskType: await created('/v1/task-types', { name: 'Дзвінок клієнту' }),
      contact,
      organization: await created('/v1/organizations', { name: 'Школа «Вигадана»' }),
      deal: await created('/v1/deals', {
        title: 'Угода',
        pipelineId: pipeline,
        contactId: contact,
        custom: { note: 'Перша' },
      }),
    }
  })

  afterAll(async () => {
    await h?.stop()
  })

  /** Запрос с текстом `text`: метод, путь и тело; `v` — тот же текст для адреса. */
  type Request = (text: string, v: string) => [method: Method, path: string, body?: unknown]

  /** Маршруты сессией: тот же запрос с обычным текстом проходит, с символом 0 — 400. */
  const SESSION: [name: string, request: Request][] = [
    // Адрес: поиск и параметры списков.
    ['поиск', (_t, v) => ['GET', `/v1/search?q=${v}`]],
    ['организации, поиск списка', (_t, v) => ['GET', `/v1/organizations?q=${v}`]],
    ['сделки, ответственный', (_t, v) => ['GET', `/v1/deals?owner=${v}`]],
    ['фильтры по названию', (_t, v) => ['GET', `/v1/filters?type=deals&q=${v}`]],
    ['участник в пути', (_t, v) => ['DELETE', `/v1/filter-favorites/users/${v}`]],
    // Тела записей.
    ['контакт', (t) => ['POST', '/v1/contacts', { firstName: t }]],
    ['контакт, правка', (t) => ['PUT', `/v1/contacts/${ids.contact}`, { firstName: t }]],
    ['организация', (t) => ['POST', '/v1/organizations', { name: t }]],
    [
      'организация, правка',
      (t) => ['PUT', `/v1/organizations/${ids.organization}`, { address: t }],
    ],
    [
      'сделка с новым контактом',
      (t) => [
        'POST',
        '/v1/deals',
        { title: t, pipelineId: ids.pipeline, contact: { firstName: t } },
      ],
    ],
    ['сделка, правка', (t) => ['PUT', `/v1/deals/${ids.deal}`, { title: t }]],
    ['своё поле сделки', (t) => ['PUT', `/v1/deals/${ids.deal}`, { custom: { note: t } }]],
    ['заметка', (t) => ['POST', `/v1/deals/${ids.deal}/notes`, { text: t }]],
    [
      'задача',
      (t) => ['POST', '/v1/tasks', { subject: t, typeId: ids.taskType, startDate: '2026-12-10' }],
    ],
    ['товар', (t) => ['POST', '/v1/products', { name: t, prices: { EUR: 1 } }]],
    // Настройки проекта.
    [
      'фильтр, название',
      (t) => [
        'POST',
        '/v1/filters',
        {
          type: 'deals',
          visibility: 'personal',
          name: t,
          conditions: { and: [{ field: 'title', op: 'contains', value: 'а' }] },
        },
      ],
    ],
    ['воронка', (t) => ['POST', '/v1/pipelines', { code: `p${counter++}`, name: t }]],
    ['этап', (t) => ['POST', `/v1/pipelines/${ids.pipeline}/stages`, { name: t }]],
    ['группа причин', (t) => ['POST', '/v1/lost-reasons/groups', { name: t }]],
    ['метка', (t) => ['POST', '/v1/deal-labels', { name: t, color: 'green' }]],
    ['тип задачи', (t) => ['POST', '/v1/task-types', { name: t }]],
    ['группа полей', (t) => ['POST', '/v1/field-groups', { entity: 'deal', nameUk: t }]],
    ['ключ API', (t) => ['POST', '/v1/api-keys', { name: t, roleId: ids.role }]],
    [
      'источник регистраций',
      (t) => ['POST', '/v1/intake-sources', { name: t, pipelineId: ids.pipeline }],
    ],
    ['команда', (t) => ['POST', '/teams', { name: t, leadUserId: admin.id }]],
    ['роль', (t) => ['POST', '/roles', { name: t, permissions: fullPermissions() }]],
    ['своё имя', (t) => ['PATCH', '/members/me', { name: t }]],
    // Вне проекта.
    ['проект', (t) => ['POST', '/projects', { code: `p${counter++}`, name: t }]],
  ]
  let counter = 1

  it.each(SESSION)('%s: символ 0 — 400, обычный текст — проходит', async (_name, request) => {
    const send = async (text: string) => {
      const [method, path, body] = request(text, encodeURIComponent(text))
      const res = await admin.api(method, path, { project, body })
      return { status: res.status, text: await res.text() }
    }
    const bad = await send(`Текст${NUL}`)
    expect(bad.status, bad.text).toBe(400)
    expect(JSON.parse(bad.text)).toMatchObject({ code: 'INVALID_INPUT' })
    const good = await send('Текст')
    expect(good.status, good.text).toBeLessThan(300)
  })

  /** Маршруты ключом API — те же правила. */
  const KEY: [name: string, request: Request][] = [
    ['контакты по email', (_t, v) => ['GET', `/v1/contacts?email=${v}@example.com`]],
    ['организации по названию', (_t, v) => ['GET', `/v1/organizations?name=${v}`]],
    ['сделка, правка', (t) => ['PATCH', `/v1/deals/${ids.deal}`, { title: t }]],
    ['контакт, правка', (t) => ['PATCH', `/v1/contacts/${ids.contact}`, { lastName: t }]],
  ]

  it.each(KEY)('ключом — %s: символ 0 — 400, обычный текст — 200', async (_name, request) => {
    const send = async (text: string) => {
      const [method, path, body] = request(text, encodeURIComponent(text))
      return (await key.api(method, path, { body })).status
    }
    expect([await send(`text${NUL}`), await send('text')]).toEqual([400, 200])
  })

  it('%00 в заголовках — просто текст: cookie сессии — 401, ключ повтора принят', async () => {
    const guest = h.browser()
    for (const name of ['better-auth.session_token', '__Secure-better-auth.session_token']) {
      const headers = { cookie: `${name}=a%00.b%00` }
      expect((await guest.api('GET', '/v1/deals', { project, headers })).status, name).toBe(401)
    }
    const res = await admin.api('POST', '/v1/contacts', {
      project,
      body: { firstName: 'Ірина' },
      headers: { 'idempotency-key': `k%00-${randomUUID()}` },
    })
    expect(res.status).toBe(201)
  })

  it('загрузка файла: %00 вместо id записи — 404', async () => {
    const path = '/v1/deals/%00/files?name=a.txt'
    expect((await admin.api('POST', path, { project, body: 'x' })).status).toBe(404)
  })

  it('код своего поля с символом 0 — 400 с путём custom', async () => {
    const res = await admin.api('PUT', `/v1/deals/${ids.deal}`, {
      project,
      body: { custom: { [`note${NUL}`]: 'x' } },
    })
    expect(res.status).toBe(400)
    expect(await problemOf(res)).toEqual(pathError('INVALID_INPUT', 'custom'))
  })

  it('вход: символ 0 в email — 400 в JSON и в форме; неверный email без него — 401', async () => {
    const statuses = async (email: string) => {
      const browser = h.browser()
      const json = await browser.api('POST', '/auth/sign-in/email', {
        body: { email, password: 'Vygadanyi-parol-1' },
      })
      const form = await h.app.request(`${ORIGIN}/auth/sign-in/email`, {
        method: 'POST',
        headers: {
          origin: ORIGIN,
          'x-forwarded-for': browser.ip,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ email, password: 'Vygadanyi-parol-1' }).toString(),
      })
      return [json.status, form.status]
    }
    expect(await statuses(`a${NUL}@example.com`)).toEqual([400, 400])
    expect(await statuses('a@example.com')).toEqual([401, 401])
  })

  it('вход: форма с сырым байтом 0 и форма, похожая на JSON, — 400, а не ошибка базы', async () => {
    const signIn = async (body: string, type = 'application/x-www-form-urlencoded') =>
      (
        await h.app.request(`${ORIGIN}/auth/sign-in/email`, {
          method: 'POST',
          headers: {
            origin: ORIGIN,
            'x-forwarded-for': h.browser().ip,
            'content-type': type,
          },
          body,
        })
      ).status
    const password = 'password=Vygadanyi-parol-1'
    expect(await signIn(`email=a${NUL}b@example.com&${password}`)).toBe(400)
    expect(await signIn(`"&email=a%00b@example.com&${password}&x="`)).toBe(400)
    expect(await signIn(`"&email=ab@example.com&${password}&x="`)).toBe(401)
  })

  it('без входа ответ прежний — 401, а не 400', async () => {
    const guest = h.browser()
    for (const path of ['/v1/search?q=%00', '/v1/search?q=a']) {
      expect((await guest.api('GET', path, { project })).status, path).toBe(401)
    }
  })

  it('текст \\u0000 шестью знаками сохраняется как есть', async () => {
    const title = 'код \\u0000 і 5%00'
    const res = await admin.api('PUT', `/v1/deals/${ids.deal}`, { project, body: { title } })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ title })
  })

  describe('текстовый курсор', () => {
    const cursor = (sort: string, v: string) =>
      Buffer.from(JSON.stringify({ s: sort, v, id: randomUUID() })).toString('base64url')

    it.each([
      ['организации по названию', () => '/v1/organizations?name=', () => 'name:asc'],
      ['список организаций', () => '/v1/organizations/list?sort=name:asc', () => 'name:asc'],
      ['список контактов', () => '/v1/contacts/list?sort=name:asc', () => 'name:asc'],
      ['сделки по названию', () => '/v1/deals?sort=title:asc', () => 'title:asc'],
      [
        'сделки по своему полю',
        () => `/v1/deals?sort=custom.${textField}:asc`,
        () => `custom.${textField}:asc`,
      ],
    ])('%s: символ 0 — 400, обычный текст — 200', async (_name, path, sort) => {
      const send = async (v: string) => {
        const url = path()
        const query = `${url.includes('?') ? '&' : '?'}cursor=${cursor(sort(), v)}`
        return (await admin.api('GET', `${url}${query}`, { project })).status
      }
      expect([await send(`Те${NUL}`), await send('Те')]).toEqual([400, 200])
    })
  })

  describe('условие фильтра', () => {
    const filter = (field: string, op: string, value: unknown) => ({ and: [{ field, op, value }] })
    const CASES: [name: string, list: string, condition: (text: string) => object][] = [
      ['текст', '/v1/deals', (t) => filter('title', 'contains', t)],
      ['пользователь', '/v1/deals', (t) => filter('owner', 'eq', t)],
      ['список пользователей', '/v1/deals', (t) => filter('owner', 'in', ['me', t])],
      ['своё текстовое поле', '/v1/deals', (t) => filter(`custom.${textField}`, 'eq', t)],
      ['своё поле «пользователь»', '/v1/deals', (t) => filter(`custom.${userField}`, 'eq', t)],
      ['контакты', '/v1/contacts/list', (t) => filter('name', 'contains', t)],
      ['организации', '/v1/organizations/list', (t) => filter('name', 'contains', t)],
      ['задачи', '/v1/tasks', (t) => filter('subject', 'contains', t)],
    ]

    it.each(CASES)('%s: символ 0 — 400 с путём условия, без него — 200', async (_n, list, of) => {
      const send = (text: string) =>
        admin.api('GET', `${list}?filter=${encodeURIComponent(JSON.stringify(of(text)))}`, {
          project,
        })
      const bad = await send(`Те${NUL}кст`)
      expect(bad.status).toBe(400)
      expect(await problemOf(bad)).toMatchObject({ details: { path: 'filter.and.0.value' } })
      expect((await send('Текст')).status).toBe(200)
    })
  })

  it('приём заявок: символ 0 по-прежнему убирается, заявка принята', async () => {
    const source = await admin.api('POST', '/v1/intake-sources', {
      project,
      body: { name: 'Вебінар', pipelineId: ids.pipeline },
    })
    const { key: secret } = (await source.json()) as { key: string }
    const res = await h.app.request(`${ORIGIN}/intake/registrations`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        event_id: `evt${NUL}-1`,
        email: 'iryna@example.com',
        name: `Іри${NUL}на`,
        [`extra${NUL}`]: NUL,
      }),
    })
    expect(res.status, await res.clone().text()).toBe(201)
    const { contact_id } = (await res.json()) as { contact_id: string }
    const contact = await h.owner
      .selectFrom('contact')
      .select('first_name')
      .where('id', '=', contact_id)
      .executeTakeFirstOrThrow()
    expect(contact.first_name).toBe('Ірина')
  })
})
