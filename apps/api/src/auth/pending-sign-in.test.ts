import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { sql } from 'kysely'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { totp } from '../testing/totp.ts'
import { MIN_PASSWORD_LENGTH } from './auth.ts'

// Вход начат — пароль принят, код 2FA ещё не введён, — и в это время пароль сменили, сессии
// закрыли или учётную запись отключили (тикет crm-build/23).

let h: ApiHarness
/** Владелец системы, он же администратор проекта. */
let owner: SignedInUser
let projectId: string

beforeAll(async () => {
  h = await startApiHarness('alpi_test_pending')
  owner = await h.signIn('owner')
  projectId = (await h.createProject(owner)).id
}, 120_000)

afterAll(async () => {
  await h?.stop()
})

afterEach(() => {
  vi.restoreAllMocks()
})

type Browser = ReturnType<ApiHarness['browser']>
type Person = SignedInUser

const newPassword = () => randomBytes(MIN_PASSWORD_LENGTH).toString('base64url')

/** Первый шаг входа; пароль принят. */
async function enterPassword(b: Browser, person: Person, password = person.password) {
  const res = await b.api('POST', '/auth/sign-in/email', {
    body: { email: person.email, password },
  })
  expect([res.status, await res.json()]).toEqual([
    200,
    expect.objectContaining({ twoFactorRedirect: true }),
  ])
}

async function startSignIn(person: Person): Promise<Browser> {
  const b = h.browser()
  await enterPassword(b, person)
  return b
}

const enterCode = (b: Browser, person: Person) =>
  b.api('POST', '/auth/two-factor/verify-totp', { body: { code: totp(person.totpSecret) } })

const sessionOf = async (b: Browser) => (await b.api('GET', '/auth/get-session')).json()

/** Действия журнала об этом человеке по порядку. */
const journal = async (person: Person) =>
  h.owner
    .selectFrom('system_audit_log')
    .select(['action', 'details'])
    .where('entity_id', '=', person.id)
    .execute()

const signIns = async (person: Person) =>
  (await journal(person)).filter(({ action }) => action === 'auth.sign_in').length

const sessions = (person: Person) =>
  h.owner.selectFrom('session').select('token').where('user_id', '=', person.id).execute()

/** Код отклонён: сессии нет ни у браузера, ни в базе, удачного входа в журнале нет. */
async function expectRefused(res: Response, b: Browser, person: Person, signedInBefore: number) {
  expect([res.status, await res.json()]).toEqual([
    401,
    expect.objectContaining({ code: 'INVALID_TWO_FACTOR_COOKIE' }),
  ])
  expect(await sessionOf(b)).toBeNull()
  expect(await signIns(person)).toBe(signedInBefore)
  const fresh = await h.owner
    .selectFrom('session')
    .select('id')
    .where('user_id', '=', person.id)
    .where('ip_address', '=', b.ip)
    .execute()
  expect(fresh).toEqual([])
}

const changeOwnPassword = (person: Person, password: string) =>
  person.api('POST', '/auth/change-password', {
    body: { currentPassword: person.password, newPassword: password, revokeOtherSessions: true },
  })

const ok = async (response: Promise<Response>) => expect((await response).status).toBe(200)
const asAdmin = (path: string, body: unknown) =>
  ok(owner.api('POST', path, { project: projectId, body }))

/** Событие; вернёт пароль, с которым теперь входят, или null — войти нельзя. */
type Event = (person: Person) => Promise<string | null>

const EVENTS: [string, Event][] = [
  [
    'человек сменил свой пароль',
    async (person) => {
      const password = newPassword()
      await ok(changeOwnPassword(person, password))
      return password
    },
  ],
  [
    'сменил свой пароль, остальные сессии не закрывал',
    async (person) => {
      const password = newPassword()
      const body = { currentPassword: person.password, newPassword: password }
      await ok(person.api('POST', '/auth/change-password', { body }))
      return password
    },
  ],
  [
    'пароль сброшен в базе ролью приложения',
    async (person) => {
      const password = newPassword()
      await h.appDb
        .updateTable('account')
        .set({ password: await (await h.auth.$context).password.hash(password) })
        .where('user_id', '=', person.id)
        .execute()
      return password
    },
  ],
  [
    'администратор выдал временный пароль',
    async (person) => {
      // Выдаётся только записи без пароля (members/service.ts).
      await h.owner.deleteFrom('account').where('user_id', '=', person.id).execute()
      await h.addMember(projectId, person.id)
      const path = `/members/${person.id}/temporary-password`
      const res = await owner.api('POST', path, { project: projectId, body: {} })
      expect(res.status).toBe(200)
      return ((await res.json()) as { temporaryPassword: string }).temporaryPassword
    },
  ],
  [
    'человек закрыл все свои сессии',
    async (person) => {
      await ok(person.api('POST', '/auth/revoke-sessions', { body: {} }))
      return person.password
    },
  ],
  [
    'человек закрыл остальные свои сессии',
    async (person) => {
      await ok(person.api('POST', '/auth/revoke-other-sessions', { body: {} }))
      return person.password
    },
  ],
  [
    'владелец системы закрыл все его сессии',
    async (person) => {
      await asAdmin('/auth/admin/revoke-user-sessions', { userId: person.id })
      return person.password
    },
  ],
  [
    'владелец системы заблокировал его',
    async (person) => {
      await asAdmin('/auth/admin/ban-user', { userId: person.id })
      return null
    },
  ],
  [
    'администратор отключил его в проекте',
    async (person) => {
      await h.addMember(projectId, person.id)
      await asAdmin(`/members/${person.id}/disable`, {})
      return person.password
    },
  ],
]

describe('начатый вход отменён', () => {
  it.each(EVENTS)('%s', async (_, event) => {
    const [person, neighbour] = [await h.signIn(), await h.signIn()]
    const b = await startSignIn(person)
    const other = await startSignIn(neighbour)
    const before = await signIns(person)

    const password = await event(person)
    await expectRefused(await enterCode(b, person), b, person, before)
    // Отказ виден в журнале, а браузер известным не стал.
    const refusals = await h.owner
      .selectFrom('system_audit_log')
      .select(['action', 'details'])
      .where('ip', '=', b.ip)
      .where('action', '=', 'auth.sign_in_failed')
      .execute()
    expect(refusals).toEqual([
      expect.objectContaining({
        details: expect.objectContaining({
          stage: 'second_factor',
          reason: 'INVALID_TWO_FACTOR_COOKIE',
        }),
      }),
    ])
    const known = await h.owner
      .selectFrom('known_device')
      .select('id')
      .where('user_id', '=', person.id)
      .execute()
    expect(known).toEqual([])

    // Вход соседа, начатый тогда же, продолжается.
    await ok(enterCode(other, neighbour))
    expect(await sessionOf(other)).toMatchObject({ user: { id: neighbour.id } })
    // И сам человек входит заново — с тем паролем, который теперь действует.
    if (password !== null) {
      await enterPassword(b, person, password)
      await ok(enterCode(b, person))
      expect(await sessionOf(b)).toMatchObject({ user: { id: person.id } })
    }
  })

  it('резервный код отменённый вход не тратит', async () => {
    const person = await h.signIn()
    const { backupCodes } = (await (
      await person.api('POST', '/auth/two-factor/generate-backup-codes', {
        body: { password: person.password },
      })
    ).json()) as { backupCodes: string[] }
    const b = await startSignIn(person)
    const before = await signIns(person)
    const password = newPassword()
    await ok(changeOwnPassword(person, password))
    const backup = () =>
      b.api('POST', '/auth/two-factor/verify-backup-code', { body: { code: backupCodes[0] } })
    await expectRefused(await backup(), b, person, before)
    await enterPassword(b, person, password)
    await ok(backup())
  })
})

describe('начатый вход продолжается', () => {
  it('после неверного кода и после выхода в другом браузере', async () => {
    const person = await h.signIn()
    const b = await startSignIn(person)
    const wrong = await b.api('POST', '/auth/two-factor/verify-totp', { body: { code: '12345' } })
    expect((await wrong.json()) as unknown).toMatchObject({ code: 'INVALID_CODE' })
    await ok(person.api('POST', '/auth/sign-out', { body: {} }))
    await ok(enterCode(b, person))
    expect(await sessionOf(b)).toMatchObject({ user: { id: person.id } })
  })
})

it('смена пароля без закрытия сессий законченный вход не трогает', async () => {
  const person = await h.signIn()
  const b = await startSignIn(person)
  await ok(enterCode(b, person))
  const body = { currentPassword: person.password, newPassword: newPassword() }
  await ok(person.api('POST', '/auth/change-password', { body }))
  expect(await sessionOf(b)).toMatchObject({ user: { id: person.id } })
  expect(await sessions(person)).toHaveLength(2)
})

it('брошенные входы не копятся: новый вход стирает отметки старше 10 минут', async () => {
  const person = await h.signIn()
  const marks = () =>
    h.owner
      .selectFrom('known_device')
      .select('id')
      .where('user_id', '=', person.id)
      .where('account', '=', 'pending')
      .execute()
  await startSignIn(person)
  const b = await startSignIn(person)
  expect(await marks()).toHaveLength(2)
  await h.owner
    .updateTable('known_device')
    .set({ seen_at: Date.now() - 10 * 60 * 1000 - 1 })
    .where('user_id', '=', person.id)
    .where('account', '=', 'pending')
    .execute()
  await enterPassword(b, person)
  expect(await marks()).toHaveLength(1)
  await ok(enterCode(b, person))
  expect(await marks()).toEqual([])
})

/** Задвижка: `reached` — до неё дошли, `open` — пропустить дальше. */
function gate() {
  let open = () => {}
  let arrive = () => {}
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  const reached = new Promise<void>((resolve) => {
    arrive = resolve
  })
  const pass = () => {
    arrive()
    return opened
  }
  return { open, reached, pass }
}

describe('гонка: код и смена пароля одновременно', () => {
  it('пароль сменили между проверкой кода и созданием сессии — сессии нет', async () => {
    const person = await h.signIn()
    const b = await startSignIn(person)
    const before = await signIns(person)
    const { internalAdapter } = await h.auth.$context
    const { createSession } = internalAdapter
    const { open, reached, pass } = gate()
    vi.spyOn(internalAdapter, 'createSession').mockImplementationOnce(async (...args) => {
      await pass()
      return createSession(...args)
    })
    const code = enterCode(b, person)
    await reached
    await ok(changeOwnPassword(person, newPassword()))
    open()
    await expectRefused(await code, b, person, before)
    // Осталась одна сессия — та, где пароль сменили.
    expect(await sessions(person)).toHaveLength(1)
    expect(await sessionOf(person)).toMatchObject({ user: { id: person.id } })
  })

  it('смена пароля ещё не записана, а код уже проверяется — ждёт её и отказывает', async () => {
    const person = await h.signIn()
    const b = await startSignIn(person)
    const before = await signIns(person)
    const code = await h.owner.transaction().execute(async (trx) => {
      await sql`update account set password = password || 'x' where user_id = ${person.id}`.execute(
        trx,
      )
      const started = enterCode(b, person)
      await sleep(500)
      return { started }
    })
    await expectRefused(await code.started, b, person, before)
  })

  // Библиотека удаляет сессии раньше, чем записан новый пароль и забыты начатые входы: вход,
  // законченный между этими шагами, её удаление не видит.
  it.each([
    [
      'смена пароля',
      'deleteUserSessions' as const,
      (person: Person) => changeOwnPassword(person, newPassword()),
      1,
    ],
    [
      'отзыв всех своих сессий',
      'deleteUserSessions' as const,
      (person: Person) => person.api('POST', '/auth/revoke-sessions', { body: {} }),
      0,
    ],
    [
      'отзыв остальных своих сессий',
      'listSessions' as const,
      (person: Person) => person.api('POST', '/auth/revoke-other-sessions', { body: {} }),
      1,
    ],
    [
      'отзыв сессий владельцем системы',
      'deleteUserSessions' as const,
      (person: Person) =>
        owner.api('POST', '/auth/admin/revoke-user-sessions', { body: { userId: person.id } }),
      0,
    ],
  ])('вход закончен посреди события «%s» — его сессия закрыта', async (_, step, event, left) => {
    const person = await h.signIn()
    const b = await startSignIn(person)
    const { internalAdapter } = await h.auth.$context
    const original = internalAdapter[step] as (...args: unknown[]) => Promise<unknown>
    const { open, reached, pass } = gate()
    vi.spyOn(internalAdapter, step).mockImplementationOnce((async (...args: unknown[]) => {
      const result = await original(...args)
      await pass()
      return result
    }) as never)
    const running = event(person)
    await reached
    await ok(enterCode(b, person))
    open()
    await ok(running)
    expect(await sessionOf(b)).toBeNull()
    expect(await sessions(person)).toHaveLength(left)
  })

  it('старый пароль проверен, но тут его сменили: код уже не подойдёт', async () => {
    const person = await h.signIn()
    const { password } = await h.auth.$context
    const { verify } = password
    const { open, reached, pass } = gate()
    vi.spyOn(password, 'verify').mockImplementationOnce(async (input) => {
      const valid = await verify(input)
      await pass()
      return valid
    })
    const b = h.browser()
    const before = await signIns(person)
    const first = enterPassword(b, person)
    await reached
    await ok(changeOwnPassword(person, newPassword()))
    open()
    await first
    await expectRefused(await enterCode(b, person), b, person, before)
  })

  it('старый пароль проверен, а новый ещё не записан: код тоже не подойдёт', async () => {
    const person = await h.signIn()
    const hash = await (await h.auth.$context).password.hash(newPassword())
    const b = h.browser()
    const before = await signIns(person)
    const first = await h.owner.transaction().execute(async (trx) => {
      await trx
        .updateTable('account')
        .set({ password: hash })
        .where('user_id', '=', person.id)
        .execute()
      const started = enterPassword(b, person)
      await sleep(1000)
      return { started }
    })
    await first.started
    await expectRefused(await enterCode(b, person), b, person, before)
  })
})
