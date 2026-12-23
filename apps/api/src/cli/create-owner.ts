// Создаёт владельца системы — первого пользователя:
//   pnpm create-owner <email> [имя]
// Пароль — из переменной OWNER_PASSWORD или со стандартного ввода (в терминале — без эха).
// Пароль нигде не печатается. Нужны те же переменные, что и API: DATABASE_URL,
// BETTER_AUTH_SECRET, BETTER_AUTH_URL.
import { createDb } from '@alpi/db'
import { APIError } from 'better-auth/api'
import { createAuth, MIN_PASSWORD_LENGTH } from '../auth/auth.ts'
import { createOwner } from '../auth/owner.ts'
import { readApiEnv } from '../config.ts'
import { readHidden } from './hidden-input.ts'

const [email, nameArg] = process.argv.slice(2)
if (!email?.includes('@')) {
  console.error('Использование: pnpm create-owner <email> [имя]')
  process.exit(2)
}

const env = readApiEnv()
const password = process.env.OWNER_PASSWORD || (await readHidden('Пароль владельца: '))
if (password.length < MIN_PASSWORD_LENGTH) {
  console.error(`Пароль короче ${MIN_PASSWORD_LENGTH} символов`)
  process.exit(2)
}

const db = createDb(env.databaseUrl)
try {
  const auth = createAuth({
    db,
    secret: env.authSecret,
    baseURL: env.authUrl,
    secureCookies: env.secureCookies,
  })
  const { id } = await createOwner(auth, {
    email,
    name: nameArg ?? email.slice(0, email.indexOf('@')),
    password,
  })
  console.log(`Владелец создан: ${email} (id ${id}). При первом входе он настроит 2FA.`)
} catch (error) {
  if (
    !(error instanceof APIError) ||
    error.body?.code !== 'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL'
  ) {
    throw error
  }
  console.error(`Пользователь ${email} уже есть: второй раз он не создан, пароль прежний.`)
  process.exitCode = 1
} finally {
  await db.destroy()
}
