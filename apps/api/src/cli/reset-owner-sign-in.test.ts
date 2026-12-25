import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MIN_PASSWORD_LENGTH } from '../auth/auth.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { problemOf } from '../testing/problem.ts'
import { totp } from '../testing/totp.ts'
import { runResetOwnerSignIn } from './reset-owner-sign-in.ts'

// Команда `pnpm reset-owner-sign-in` (тикет crm-build/37) на настоящем PostgreSQL ролью приложения.

let h: ApiHarness
beforeAll(async () => {
  h = await startApiHarness('alpi_test_owner_reset')
}, 120_000)
afterAll(async () => {
  await h?.stop()
})

const temporary = () => `Tymchasovyi-${randomUUID()}`

/** Запуск команды: код выхода, весь вывод и сколько раз спросили пароль; `during` — пока его вводят. */
async function run(args: string[], password = temporary(), during?: () => Promise<unknown>) {
  const lines: string[] = []
  let asked = 0
  const exit = await runResetOwnerSignIn(args, {
    db: h.appDb,
    readPassword: async () => {
      asked += 1
      await during?.()
      return password
    },
    out: { log: (m) => lines.push(m), error: (m) => lines.push(m) },
  })
  return { exit, asked, output: lines.join('\n'), password }
}

/** Всё, чем человек входит, и записи журнала о нём. */
async function stateOf(userId: string) {
  const of = (table: 'account' | 'two_factor' | 'session' | 'known_device') =>
    h.owner.selectFrom(table).selectAll().where('user_id', '=', userId).execute()
  return {
    user: await h.owner
      .selectFrom('user')
      .selectAll()
      .where('id', '=', userId)
      .executeTakeFirstOrThrow(),
    accounts: await of('account'),
    twoFactor: await of('two_factor'),
    sessions: await of('session'),
    devices: await of('known_device'),
    /** Входы, которые ждут код второго фактора. */
    waiting: await h.owner
      .selectFrom('verification')
      .selectAll()
      .where('value', '=', userId)
      .execute(),
    journal: await h.owner
      .selectFrom('system_audit_log')
      .selectAll()
      .where('entity_id', '=', userId)
      .execute(),
  }
}

const signIn = (email: string, password: string) => {
  const browser = h.browser()
  return browser
    .api('POST', '/auth/sign-in/email', { body: { email, password } })
    .then((res) => ({ browser, res }))
}

async function expectUntouched(
  user: SignedInUser,
  args: string[],
  exit: number,
  password?: string,
) {
  const before = await stateOf(user.id)
  const ran = await run(args, password)
  expect(ran.exit, ran.output).toBe(exit)
  expect(await stateOf(user.id)).toEqual(before)
  expect((await user.api('GET', '/me')).status).toBe(200)
  return ran
}

describe('reset-owner-sign-in', () => {
  it('без --confirm говорит, что сделает, и ничего не меняет', async () => {
    const owner = await h.signIn('owner')
    const { asked, output } = await expectUntouched(owner, [owner.email], 2)
    expect(asked).toBe(0)
    expect(output).toContain(`сбросит вход владельца системы ${owner.email}`)
    expect(output).toContain('Пока ничего не изменено')
    expect(output).toContain('--confirm')
  })

  it('с --confirm сбрасывает только названного: пароль, второй фактор, сессии и начатый вход', async () => {
    const [owner, second, manager] = [
      await h.signIn('owner'),
      await h.signIn('owner'),
      await h.signIn(),
    ]
    const others = [await stateOf(second.id), await stateOf(manager.id)]
    const started = await signIn(owner.email, owner.password)
    expect(started.res.status).toBe(200)
    const before = await stateOf(owner.id)
    // Есть что забывать: известный браузер, отметка начатого входа и сам этот вход, который ждёт код.
    expect(before.devices.map((row) => row.account === 'pending').sort()).toEqual([false, true])
    expect(before.waiting).toHaveLength(1)
    const secrets = before.twoFactor.map((row) => row.secret)

    // Регистр email не важен.
    const { exit, asked, output, password } = await run([owner.email.toUpperCase(), '--confirm'])

    expect([exit, asked]).toEqual([0, 1])
    const after = await stateOf(owner.id)
    expect(after.user).toMatchObject({
      email: owner.email,
      role: 'admin',
      two_factor_enabled: false,
      must_change_password: true,
    })
    expect(after).toMatchObject({ twoFactor: [], sessions: [], devices: [], waiting: [] })
    expect((await owner.api('GET', '/me')).status).toBe(401)
    const code = { body: { code: totp(owner.totpSecret) } }
    expect((await started.browser.api('POST', '/auth/two-factor/verify-totp', code)).status).toBe(
      401,
    )
    expect([await stateOf(second.id), await stateOf(manager.id)]).toEqual(others)

    // Прежний пароль не подходит; с временным — сначала свой пароль, потом второй фактор.
    expect((await signIn(owner.email, owner.password)).res.status).toBe(401)
    const { browser, res } = await signIn(owner.email, password)
    expect(res.status).toBe(200)
    expect((await problemOf(await browser.api('GET', '/me'))).code).toBe('PASSWORD_CHANGE_REQUIRED')
    const own = temporary()
    const changed = await browser.api('POST', '/auth/change-password', {
      body: { currentPassword: password, newPassword: own },
    })
    expect(changed.status).toBe(200)
    expect((await problemOf(await browser.api('GET', '/me'))).code).toBe(
      'TWO_FACTOR_SETUP_REQUIRED',
    )

    // След в журнале есть, секретов нет ни в нём, ни на экране.
    expect(after.journal.filter((row) => row.action === 'auth.owner_sign_in_reset')).toEqual([
      expect.objectContaining({
        actor_id: null,
        entity_type: 'user',
        details: {},
      }),
    ])
    const seen = output + JSON.stringify(after.journal)
    const hashes = after.accounts.map((row) => row.password)
    for (const secret of [password, owner.password, owner.totpSecret, ...secrets, ...hashes]) {
      expect(secret).toBeTruthy()
      expect(seen).not.toContain(secret)
    }
  })

  // Отметки, которые есть до сброса, стирает триггер базы на смену пароля (0064). Вход, который
  // заканчивается одновременно со сбросом, добавляет свои позже — после пароля, до конца транзакции.
  it('вход, успевший во время сброса: известный браузер, начатый вход и сессия тоже забыты', async () => {
    const owner = await h.signIn('owner')
    await sql`
      create function late_sign_in() returns trigger language plpgsql as $$ begin
        insert into known_device (id, user_id, account, seen_at)
          values ('late-browser', old.user_id, 'browser', 1), ('late-start', old.user_id, 'pending', 1);
        insert into session (id, token, user_id, expires_at)
          values ('late-session', 'late-session', old.user_id, now() + interval '1 day');
        return null;
      end $$
    `.execute(h.owner)
    await sql`
      create trigger late_sign_in after delete on two_factor
        for each row execute function late_sign_in()
    `.execute(h.owner)
    try {
      expect((await run([owner.email, '--confirm'])).exit).toBe(0)
    } finally {
      await sql`drop trigger late_sign_in on two_factor`.execute(h.owner)
      await sql`drop function late_sign_in()`.execute(h.owner)
    }
    expect(await stateOf(owner.id)).toMatchObject({ sessions: [], devices: [], waiting: [] })
  })

  it('не владелец системы, незнакомый и заблокированный — код 1, ничего не меняется', async () => {
    const manager = await h.signIn()
    const refused = await expectUntouched(manager, [manager.email, '--confirm'], 1)
    expect(refused.asked).toBe(0)
    expect((await run([`${randomUUID()}@example.test`, '--confirm'])).exit).toBe(1)

    const banned = await h.signIn('owner')
    await h.owner.updateTable('user').set({ banned: true }).where('id', '=', banned.id).execute()
    const before = await stateOf(banned.id)
    const ran = await run([banned.email, '--confirm'])
    expect([ran.exit, ran.asked]).toEqual([1, 0])
    expect(ran.output).toContain('заблокирована')
    expect(await stateOf(banned.id)).toEqual(before)
  })

  it('роль владельца системы сняли, пока вводили пароль, — код 1, вход не тронут', async () => {
    const owner = await h.signIn('owner')
    const before = await stateOf(owner.id)
    const demote = () =>
      h.owner.updateTable('user').set({ role: 'user' }).where('id', '=', owner.id).execute()
    const { exit, asked } = await run([owner.email, '--confirm'], temporary(), demote)
    expect([exit, asked]).toEqual([1, 1])
    expect(await stateOf(owner.id)).toEqual({ ...before, user: { ...before.user, role: 'user' } })
  })

  it('короткий пароль и неверный вызов — код 2, ничего не меняется', async () => {
    const owner = await h.signIn('owner')
    const short = 'k'.repeat(MIN_PASSWORD_LENGTH - 1)
    const { output } = await expectUntouched(owner, [owner.email, '--confirm'], 2, short)
    expect(output).not.toContain(short)
    for (const args of [[], ['не-email'], [owner.email, owner.email], [owner.email, '--yes']]) {
      const ran = await expectUntouched(owner, args, 2)
      expect(ran.output).toMatch(/^Использование:/)
    }
  })
})
