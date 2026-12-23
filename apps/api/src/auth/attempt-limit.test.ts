import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { getIP } from 'better-auth/api'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../app.ts'
import { type ApiHarness, ORIGIN, startApiHarness } from '../testing/api-harness.ts'
import { totp } from '../testing/totp.ts'
import {
  CODE_RATE_LIMIT,
  SIGN_IN_ACCOUNT_IP_LIMIT,
  SIGN_IN_ACCOUNT_LIMIT,
  SIGN_IN_DEVICE_LIMIT,
  SIGN_IN_RATE_LIMIT,
} from './attempt-limit.ts'
import { ADDRESS_REQUEST_LIMIT, createAuth } from './auth.ts'
import { createAddressWatch } from './client-address.ts'

// Офис с одним адресом и подбор паролей и кодов (тикет crm-build/22). Время подменено (только
// Date): окна пределов проходят без ожидания.

const PEOPLE = 30
const DEVICE_COOKIE = 'known_device'

interface Person {
  email: string
  password: string
  secret: string
  backupCodes: string[]
}

let h: ApiHarness
const people: Person[] = []

/** Перевести часы API вперёд. */
const pass = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000)

const randomIp = () => `10.${[...randomBytes(3)].join('.')}`

/** Браузер: свои cookie, адрес — чей скажут (по умолчанию свой). */
function browser(ip = randomIp()) {
  const jar = new Map<string, string>()
  const state = { ip }
  async function request(method: 'GET' | 'POST', path: string, body?: unknown) {
    const headers = new Headers({ origin: ORIGIN, 'x-forwarded-for': state.ip })
    if (jar.size > 0) headers.set('cookie', [...jar].map((pair) => pair.join('=')).join('; '))
    if (body !== undefined) headers.set('content-type', 'application/json')
    const res = await h.app.request(`${ORIGIN}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    for (const cookie of res.headers.getSetCookie()) {
      const [pair = ''] = cookie.split(';')
      const eq = pair.indexOf('=')
      if (pair.slice(eq + 1) === '' || /max-age=0/i.test(cookie)) jar.delete(pair.slice(0, eq))
      else jar.set(pair.slice(0, eq), pair.slice(eq + 1))
    }
    return res
  }
  const post = (path: string, body: unknown = {}) => request('POST', `/auth${path}`, body)
  return {
    jar,
    state,
    post,
    session: () => request('GET', '/auth/get-session'),
    me: () => request('GET', '/me'),
    signIn: (email: string, password: string) => post('/sign-in/email', { email, password }),
    code: (code: string) => post('/two-factor/verify-totp', { code }),
    /** Cookie известного браузера: [имя, значение]. */
    device: () => [...jar].find(([name]) => name.includes(DEVICE_COOKIE)),
  }
}

async function newPerson(): Promise<Person> {
  const email = `${randomUUID()}@example.test`
  const password = randomBytes(18).toString('base64url')
  await h.auth.api.createUser({ body: { email, password, name: 'Вигаданий' } })
  const b = browser()
  expect((await b.signIn(email, password)).status).toBe(200)
  const enabled = await b.post('/two-factor/enable', { password })
  const { totpURI, backupCodes } = (await enabled.json()) as {
    totpURI: string
    backupCodes: string[]
  }
  const secret = new URL(totpURI).searchParams.get('secret') ?? ''
  expect((await b.code(totp(secret))).status).toBe(200)
  return { email, password, secret, backupCodes }
}

/** Вход с паролем и кодом; коды ответов обоих шагов. */
async function signInFully(b: ReturnType<typeof browser>, person: Person) {
  const password = await b.signIn(person.email, person.password)
  const code = await b.code(totp(person.secret))
  return [password.status, code.status]
}

const statuses = (responses: Response[]) => responses.map((res) => res.status)
const count = (list: number[], status: number) => list.filter((s) => s === status).length

/** Код, которого нет ни в текущем, ни в соседних 30-секундных окнах. */
function wrongCode(secret: string): string {
  const valid = new Set([-30_000, 0, 30_000].map((shift) => totp(secret, Date.now() + shift)))
  let code = 0
  while (valid.has(String(code).padStart(6, '0'))) code++
  return String(code).padStart(6, '0')
}

beforeAll(async () => {
  h = await startApiHarness('alpi_test_attempts')
  for (let i = 0; i < PEOPLE; i++) people.push(await newPerson())
}, 120_000)

afterAll(async () => {
  await h?.stop()
})

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() })
})

afterEach(() => {
  vi.useRealTimers()
})

function personAt(index: number): Person {
  const person = people[index]
  if (!person) throw new Error(`Нет сотрудника ${index}`)
  return person
}

describe('офис: один адрес, 30 человек', () => {
  it('входят с кодом 2FA за 5 минут, часть ошибается, дальше переходят между страницами — без 429', async () => {
    const office = randomIp()
    const browsers = people.map(() => browser(office))
    for (const [i, person] of people.entries()) {
      const b = browsers[i]
      if (!b) continue
      // Каждый пятый опечатался в пароле, каждый седьмой — в коде.
      if (i % 5 === 0) expect((await b.signIn(person.email, 'не той пароль')).status).toBe(401)
      expect((await b.signIn(person.email, person.password)).status).toBe(200)
      if (i % 7 === 0) expect((await b.code(wrongCode(person.secret))).status).toBe(401)
      expect((await b.code(totp(person.secret))).status).toBe(200)
      pass(10)
    }

    // Минута работы: каждый открывает страницу раз в 2 секунды.
    for (let second = 0; second < 30; second += 2) {
      const sessions = await Promise.all(browsers.map((b) => b.session()))
      expect(count(statuses(sessions), 200)).toBe(PEOPLE)
      expect(await sessions[0]?.json()).toMatchObject({ user: { email: people[0]?.email } })
      pass(2)
    }
  })

  it('все сразу: параллельные верные пароли и коды друг друга не вытесняют', async () => {
    const office = randomIp()
    const results = await Promise.all(people.map((person) => signInFully(browser(office), person)))
    expect(results).toEqual(people.map(() => [200, 200]))
  })

  it('первый вход: смена временного пароля и включение 2FA у десяти человек подряд', async () => {
    const office = randomIp()
    for (let i = 0; i < 10; i++) {
      const email = `${randomUUID()}@example.test`
      const temporary = randomBytes(18).toString('base64url')
      const password = randomBytes(18).toString('base64url')
      const { user } = await h.auth.api.createUser({
        body: { email, password: temporary, name: 'Новий' },
      })
      await h.owner
        .updateTable('user')
        .set({ must_change_password: true })
        .where('id', '=', user.id)
        .execute()
      const b = browser(office)
      expect((await b.signIn(email, temporary)).status).toBe(200)
      const changed = await b.post('/change-password', {
        currentPassword: temporary,
        newPassword: password,
      })
      expect(changed.status).toBe(200)
      expect((await b.post('/two-factor/enable', { password })).status).toBe(200)
      pass(1)
    }
  })
})

describe('чтение сессии', () => {
  it('без действующей сессии — общий предел адреса: нет cookie, поддельная, отозванная', async () => {
    const person = personAt(0)
    const revoked = browser()
    expect(await signInFully(revoked, person)).toEqual([200, 200])
    await h.owner.deleteFrom('session').where('ip_address', '=', revoked.state.ip).execute()
    const forged = browser()
    for (const [name] of revoked.jar) forged.jar.set(name, `${randomUUID()}.${'A'.repeat(43)}%3D`)
    for (const b of [browser(), forged, revoked]) {
      const answers: number[] = []
      for (let i = 0; i < ADDRESS_REQUEST_LIMIT.max + 1; i++) {
        answers.push((await b.session()).status)
      }
      expect(count(answers, 200)).toBe(ADDRESS_REQUEST_LIMIT.max)
      expect(answers.at(-1)).toBe(429)
    }
  })
})

describe('подбор пароля', () => {
  it('одна запись с одного адреса: не чаще 5 в минуту и не больше 10 за 15 минут', async () => {
    const person = personAt(1)
    const b = browser()
    const attack = async (tries: number) => {
      const answers: number[] = []
      for (let i = 0; i < tries; i++) answers.push((await b.signIn(person.email, `x${i}`)).status)
      return count(answers, 401)
    }
    expect(await attack(7)).toBe(SIGN_IN_RATE_LIMIT.max)
    const limited = await b.signIn(person.email, person.password)
    expect(limited.status).toBe(429)
    expect(Number(limited.headers.get('retry-after'))).toBe(SIGN_IN_RATE_LIMIT.window)

    pass(SIGN_IN_RATE_LIMIT.window - 1)
    expect(await attack(1)).toBe(0)
    pass(2)
    expect(await attack(7)).toBe(SIGN_IN_ACCOUNT_IP_LIMIT.max - SIGN_IN_RATE_LIMIT.max)
    pass(SIGN_IN_RATE_LIMIT.window + 1)
    expect(await attack(3)).toBe(0)
    // Соседи по офису от подбора чужого пароля не пострадали.
    expect((await browser(b.state.ip).signIn(personAt(2).email, personAt(2).password)).status).toBe(
      200,
    )
    pass(SIGN_IN_ACCOUNT_IP_LIMIT.window)
    expect((await b.signIn(person.email, person.password)).status).toBe(200)
  })

  it('окно скользит: на стыке минут предел не удваивается', async () => {
    const b = browser()
    const attempt = async () => (await b.signIn(`${randomUUID()}@example.test`, 'x')).status
    expect(await attempt()).toBe(401)
    pass(55)
    for (let i = 0; i < 4; i++) expect(await attempt()).toBe(401)
    pass(10)
    expect(await attempt()).toBe(401)
    expect(await attempt()).toBe(429)
  })

  it('параллельные неверные пароли сверх предела не проходят', async () => {
    const b = browser()
    const answers = statuses(
      await Promise.all(
        Array.from({ length: 20 }, () => browser(b.state.ip).signIn(personAt(3).email, 'x')),
      ),
    )
    expect(count(answers, 401)).toBe(SIGN_IN_RATE_LIMIT.max)
    expect(count(answers, 429)).toBe(20 - SIGN_IN_RATE_LIMIT.max)
  })

  it('API остановился посреди проверки: брошенные попытки — неудачи, их не ждут', async () => {
    const person = personAt(25)
    const b = browser()
    await h.owner
      .insertInto('sign_in_attempt')
      .values(
        Array.from({ length: SIGN_IN_RATE_LIMIT.max }, () => ({
          path: '/sign-in/email',
          ip: b.state.ip,
          at: Date.now() - 11_000,
        })),
      )
      .execute()
    const started = performance.now()
    const limited = await b.signIn(person.email, person.password)
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBe(String(SIGN_IN_RATE_LIMIT.window - 11))
    expect(performance.now() - started).toBeLessThan(2000)
    pass(SIGN_IN_RATE_LIMIT.window)
    expect((await b.signIn(person.email, person.password)).status).toBe(200)
  })

  it('перебор разных записей с одного адреса; свой удачный вход попыток не возвращает', async () => {
    const own = personAt(4)
    const ip = randomIp()
    for (let i = 0; i < SIGN_IN_RATE_LIMIT.max; i++) {
      const email = i % 2 ? personAt(5 + i).email : `${randomUUID()}@example.test`
      expect((await browser(ip).signIn(email, 'x')).status).toBe(401)
      if (i < SIGN_IN_RATE_LIMIT.max - 1) {
        expect((await browser(ip).signIn(own.email, own.password)).status).toBe(200)
      }
    }
    expect((await browser(ip).signIn(personAt(12).email, 'x')).status).toBe(429)
  })

  it('одна запись с многих адресов: предел общий, а сотрудник из своего браузера входит', async () => {
    const person = personAt(13)
    const own = browser()
    expect(await signInFully(own, person)).toEqual([200, 200])
    await own.post('/sign-out')
    expect(own.device()).toBeDefined()

    const missing = `${randomUUID()}@example.test`
    const attack = async (email: string) => {
      const answers: number[] = []
      for (let address = 0; address < 12; address++) {
        const ip = randomIp()
        for (let i = 0; i < SIGN_IN_RATE_LIMIT.max; i++) {
          answers.push((await browser(ip).signIn(email, 'x')).status)
        }
      }
      return answers
    }
    const answers = await attack(person.email)
    expect(count(answers, 401)).toBe(SIGN_IN_ACCOUNT_LIMIT.max)
    expect(count(answers, 429)).toBe(60 - SIGN_IN_ACCOUNT_LIMIT.max)
    // Несуществующая запись отвечает так же: по пределу не узнать, есть ли она.
    expect(await attack(missing)).toEqual(answers)
    const [real, absent] = await Promise.all(
      [person.email, missing].map((email) => browser().signIn(email, 'x')),
    )
    expect(real?.headers.get('retry-after')).toBe(absent?.headers.get('retry-after'))
    expect(await real?.json()).toEqual(await absent?.json())

    // Новый браузер ждёт, свой — нет, и с другого адреса тоже.
    expect((await browser().signIn(person.email, person.password)).status).toBe(429)
    own.state.ip = randomIp()
    expect(await signInFully(own, person)).toEqual([200, 200])
    // Предел отпускает сам.
    pass(SIGN_IN_ACCOUNT_LIMIT.window)
    expect((await browser().signIn(person.email, person.password)).status).toBe(200)
  })

  it('один посторонний адрес не закрывает запись остальным: он упирается в свой предел', async () => {
    const person = personAt(14)
    const stranger = browser()
    for (let minute = 0; minute < 15; minute++) {
      for (let i = 0; i < SIGN_IN_RATE_LIMIT.max; i++) await stranger.signIn(person.email, 'x')
      pass(61)
    }
    expect((await browser().signIn(person.email, person.password)).status).toBe(200)
  })

  it('свой браузер ограничен сам: 5 в минуту, 10 за 15 минут, и офис этим не задет', async () => {
    const person = personAt(15)
    const own = browser()
    expect(await signInFully(own, person)).toEqual([200, 200])
    let failed = 0
    for (let minute = 0; minute < 4; minute++) {
      const answers: number[] = []
      for (let i = 0; i < 7; i++) answers.push((await own.signIn(person.email, 'x')).status)
      expect(count(answers, 401)).toBeLessThanOrEqual(SIGN_IN_RATE_LIMIT.max)
      failed += count(answers, 401)
      const neighbour = browser(own.state.ip)
      expect((await neighbour.signIn(personAt(16).email, 'x')).status).toBe(401)
      pass(61)
    }
    expect(failed).toBe(SIGN_IN_DEVICE_LIMIT.max)
  })

  it('вошедший до появления этой cookie получает её при чтении сессии; без кода 2FA — нет', async () => {
    const person = personAt(24)
    const b = browser()
    expect(await signInFully(b, person)).toEqual([200, 200])
    const [name = '', value] = b.device() ?? []
    b.jar.delete(name)
    expect((await b.session()).status).toBe(200)
    const issued = b.device()?.[1]
    expect(issued).toBeDefined()
    expect(issued).not.toBe(value)
    // Уже есть — не выдаётся заново.
    expect((await b.session()).headers.getSetCookie().join()).not.toContain(DEVICE_COOKIE)

    const email = `${randomUUID()}@example.test`
    const password = randomBytes(18).toString('base64url')
    await h.auth.api.createUser({ body: { email, password, name: 'Без коду' } })
    const passwordOnly = browser()
    expect((await passwordOnly.signIn(email, password)).status).toBe(200)
    expect((await passwordOnly.session()).status).toBe(200)
    expect(passwordOnly.device()).toBeUndefined()
  })

  it('своя cookie не даёт к той же записи с того же адреса больше попыток в минуту, чем без неё', async () => {
    const person = personAt(26)
    const own = browser()
    expect(await signInFully(own, person)).toEqual([200, 200])
    const answers = statuses(
      await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          (i % 2 ? own : browser(own.state.ip)).signIn(person.email, 'x'),
        ),
      ),
    )
    expect(count(answers, 401)).toBe(SIGN_IN_RATE_LIMIT.max)
  })

  it('cookie браузера не помогает с чужой записью, а поддельная — ни с какой', async () => {
    const own = browser()
    expect(await signInFully(own, personAt(17))).toEqual([200, 200])
    const [name = '', value = ''] = own.device() ?? []
    expect(value).not.toBe('')
    const forged = value.replace(/\.[^.]+$/, `.${'A'.repeat(43)}%3D`)
    expect(forged).not.toBe(value)
    // Адрес израсходовал свой предел на другие записи: пройти может только известный браузер.
    const ip = randomIp()
    for (let i = 0; i < SIGN_IN_RATE_LIMIT.max; i++) {
      expect((await browser(ip).signIn(`${randomUUID()}@example.test`, 'x')).status).toBe(401)
    }
    const withCookie = async (cookie: string, victim: Person) => {
      const b = browser(ip)
      b.jar.set(name, cookie)
      return (await b.signIn(victim.email, 'x')).status
    }
    expect(await withCookie(value, personAt(18))).toBe(429)
    expect(await withCookie(forged, personAt(17))).toBe(429)
    expect(await withCookie(value, personAt(17))).toBe(401)
  })
})

describe('подбор кода 2FA', () => {
  it('с одного адреса по разным записям: 3 неверных за 10 секунд, верные не считаются', async () => {
    const ip = randomIp()
    const browsers = [19, 20, 21, 22].map((i) => ({ person: personAt(i), b: browser(ip) }))
    for (const { person, b } of browsers) {
      expect((await b.signIn(person.email, person.password)).status).toBe(200)
    }
    const answers: number[] = []
    for (const { person, b } of browsers) {
      answers.push((await b.code(wrongCode(person.secret))).status)
    }
    expect(answers).toEqual([401, 401, 401, 429])
    pass(CODE_RATE_LIMIT.window + 1)
    for (const { person, b } of browsers)
      expect((await b.code(totp(person.secret))).status).toBe(200)
  })

  it('одна запись с многих адресов: 10 неверных кодов подряд, резервных тоже, — запись закрыта на 15 минут', async () => {
    const person = personAt(23)
    const tryCode = async (wrong: number) => {
      const b = browser()
      expect((await b.signIn(person.email, person.password)).status).toBe(200)
      return wrong % 2
        ? b.code(wrongCode(person.secret))
        : b.post('/two-factor/verify-backup-code', { code: 'aaaaa-bbbbb' })
    }
    for (let i = 0; i < 10; i++) expect((await tryCode(i)).status).toBe(401)
    const b = browser()
    await b.signIn(person.email, person.password)
    expect((await b.code(totp(person.secret))).status).toBe(429)
    expect(
      (await b.post('/two-factor/verify-backup-code', { code: person.backupCodes[0] })).status,
    ).toBe(429)
    pass(15 * 60 + 1)
    expect(await signInFully(browser(), person)).toEqual([200, 200])
  })
})

describe('адрес клиента', () => {
  /** API за Caddy (прокси один) или ещё и за прокси из списка; NODE_ENV — как на сервере. */
  function addressOf(header: string | null, trustedProxies: string[] = []) {
    const { options } = createAuth({
      db: h.appDb,
      secret: randomBytes(32).toString('base64'),
      baseURL: ORIGIN,
      secureCookies: true,
      trustedProxies,
    })
    const headers = new Headers(header === null ? {} : { 'x-forwarded-for': header })
    return getIP(headers, options)
  }

  it('подделанный X-Forwarded-For не выбирает адрес сам', () => {
    // Приписанное слева клиентом отбрасывается: верим справа налево до первого чужого адреса.
    expect(addressOf('203.0.113.7, 198.51.100.4, 10.1.0.2', ['10.1.0.0/16'])).toBe('198.51.100.4')
    // Адрес доверенного прокси, вписанный клиентом, цепочку не продлевает.
    expect(addressOf('203.0.113.7, 10.1.0.9, 198.51.100.4, 10.1.0.2', ['10.1.0.0/16'])).toBe(
      '198.51.100.4',
    )
    expect(addressOf('198.51.100.4')).toBe('198.51.100.4')
  })

  it('IPv6 — подсеть /64: смена адреса внутри неё предел не обходит; IPv4 в IPv6 — сам IPv4', () => {
    const first = addressOf('2001:db8:1:2:aaaa::1')
    expect(first).toBe(addressOf('2001:db8:1:2:bbbb::ffff'))
    expect(first).not.toBe(addressOf('2001:db8:1:3::1'))
    expect(addressOf('::ffff:198.51.100.4')).toBe('198.51.100.4')
  })

  it('на сервере адрес без заголовка и из неразобранной цепочки не определён, а не чей-то', () => {
    // Отдельный процесс: в тестах Better Auth подставляет 127.0.0.1, а NODE_ENV читает при загрузке.
    const script = `
      import { getIP } from 'better-auth/api'
      const ip = (header) => getIP(new Headers(header ? { 'x-forwarded-for': header } : {}), {})
      console.log(JSON.stringify([ip(''), ip('203.0.113.7, 198.51.100.4'), ip('unknown'), ip('198.51.100.4')]))
    `
    const { NODE_ENV: _, TEST: __, ...env } = process.env
    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: import.meta.dirname,
      env: { ...env, NODE_ENV: 'production' },
      encoding: 'utf8',
    })
    expect(JSON.parse(stdout)).toEqual([null, null, null, '198.51.100.4'])
  })

  it('не определён или внутренний — предупреждение, не чаще раза в час; обычный — тихо', () => {
    const warn = vi.fn()
    const watch = createAddressWatch(warn)
    for (const ip of ['8.8.8.8', '2a00:1450:4001:0800:0000:0000:0000:0000', '127.0.0.1']) watch(ip)
    expect(warn).not.toHaveBeenCalled()
    watch(null)
    watch('100.64.0.3')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).toContain('не определён')
    pass(3601)
    watch('100.64.0.3')
    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn.mock.calls[1]?.[0]).toContain('100.64.0.3')
  })

  it('API сообщает проверке адрес каждого запроса', async () => {
    const watchAddress = vi.fn()
    const app = createApp({ auth: h.auth, db: h.appDb, watchAddress })
    await app.request(`${ORIGIN}/me`, { headers: { 'x-forwarded-for': '198.51.100.4' } })
    expect(watchAddress.mock.calls).toEqual([['198.51.100.4']])
  })
})
