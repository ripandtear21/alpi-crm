// Восстанавливает вход владельца системы, который забыл пароль или потерял телефон и резервные коды
// (тикет crm-build/37, docs/setup/owner-sign-in.md):
//   pnpm reset-owner-sign-in <email> [--confirm]
// С экрана вход владельца системы не сбросить никому, поэтому команду запускает человек с доступом к
// серверу. Без --confirm она только говорит, что сделает. С ним — спрашивает временный пароль без эха и
// тем же путём, что сброс участнику (members/service.ts, replaceSignIn), меняет пароль, снимает второй
// фактор и завершает все сессии. Временный пароль владелец сменит при первом входе.
//
// Пароль нигде не печатается, в аргументах и переменных окружения его нет. Нужна только DATABASE_URL.
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createDb, type Database } from '@alpi/db'
import { hashPassword } from 'better-auth/crypto'
import type { Kysely } from 'kysely'
import { audit } from '../audit/record.ts'
import { MIN_PASSWORD_LENGTH } from '../auth/auth.ts'
import {
  type LockedAccount,
  lockAccount,
  normalizeEmail,
  replaceSignIn,
} from '../members/service.ts'
import { isSystemOwner } from '../projects/projects.ts'
import { readHidden } from './hidden-input.ts'

const USAGE = 'Использование: pnpm reset-owner-sign-in <email владельца системы> [--confirm]'

export interface ResetOwnerDeps {
  db: Kysely<Database>
  readPassword: () => Promise<string>
  out?: { log(message: string): void; error(message: string): void }
}

/** Почему сбросить нельзя; null — можно. */
function refusal(account: LockedAccount | null, email: string): string | null {
  if (!account || !isSystemOwner(account)) {
    return `Владельца системы с email ${email} нет. Вход остальным сбрасывает администратор: Налаштування → Користувачі.`
  }
  return account.banned ? `Учётная запись ${email} заблокирована: сброс входа её не откроет.` : null
}

function readArgs(args: string[]): { email: string; confirm: boolean } | null {
  try {
    const { values, positionals } = parseArgs({
      args,
      options: { confirm: { type: 'boolean', default: false } },
      allowPositionals: true,
    })
    const email = positionals.length === 1 ? normalizeEmail(positionals[0]) : null
    return email === null ? null : { email, confirm: values.confirm }
  } catch {
    return null
  }
}

/** Код выхода: 0 — сброшено, 1 — нельзя, 2 — неверный вызов или нет подтверждения. */
export async function runResetOwnerSignIn(args: string[], deps: ResetOwnerDeps): Promise<number> {
  const { db, readPassword, out = console } = deps
  const input = readArgs(args)
  if (!input) {
    out.error(USAGE)
    return 2
  }
  const { email, confirm } = input
  const early = refusal(await lockAccount(db, { email }), email)
  if (early) {
    out.error(early)
    return 1
  }
  if (!confirm) {
    out.error(
      [
        `Команда сбросит вход владельца системы ${email}:`,
        '- прежний пароль, второй фактор и резервные коды перестанут действовать;',
        '- на всех его устройствах вход завершится;',
        '- вы зададите временный пароль, владелец сменит его при первом входе.',
        'Пока ничего не изменено. Чтобы сбросить, повторите команду с --confirm.',
      ].join('\n'),
    )
    return 2
  }
  const password = await readPassword()
  if (password.length < MIN_PASSWORD_LENGTH) {
    out.error(`Пароль короче ${MIN_PASSWORD_LENGTH} символов. Ничего не изменено.`)
    return 2
  }
  const hash = await hashPassword(password)
  const failure = await db.transaction().execute(async (trx) => {
    const account = await lockAccount(trx, { email })
    // Пока вводили пароль, учётную запись могли изменить.
    const late = refusal(account, email)
    if (!account || late) return late
    await replaceSignIn(trx, account, hash)
    await audit.recordSystem(trx, {
      action: 'auth.owner_sign_in_reset',
      actorId: null,
      ip: null,
      entity: { type: 'user', id: account.id },
    })
    return null
  })
  if (failure) {
    out.error(failure)
    return 1
  }
  out.log(
    `Вход владельца системы ${email} сброшен. При первом входе с временным паролем он задаст свой и заново настроит двухфакторную аутентификацию.`,
  )
  return 0
}

function isMain(): boolean {
  const entry = process.argv[1]
  return entry !== undefined && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
}

if (isMain()) {
  const url = process.env.DATABASE_URL
  if (!url) {
    console.error('Не задана DATABASE_URL')
    process.exit(2)
  }
  const db = createDb(url)
  try {
    process.exitCode = await runResetOwnerSignIn(process.argv.slice(2), {
      db,
      readPassword: () => readHidden('Временный пароль владельца: '),
    })
  } finally {
    await db.destroy()
  }
}
