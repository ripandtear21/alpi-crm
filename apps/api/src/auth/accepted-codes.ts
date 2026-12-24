import { createHmac } from 'node:crypto'
import type { Database } from '@alpi/db'
import { type createAuthMiddleware, isAPIError } from 'better-auth/api'
import type { Kysely } from 'kysely'

// Принятые коды второго фактора (тикет crm-build/31).
//
// Better Auth принимает верный код сколько угодно раз, пока он не истёк. Для подтверждения действия этого
// мало: кто подсмотрел один код, сбросил бы им несколько чужих входов. Поэтому каждый принятый код —
// при входе, настройке второго фактора или подтверждении — запоминается, и действие подтверждает только
// код, который приняли впервые (`confirmCode` в auth.ts). Вход принятый раньше код по-прежнему пускает.
//
// Самого кода в базе нет, только HMAC с ключом API: код из шести цифр по обычному хешу подбирается сразу.

const TOTP_PATH = '/two-factor/verify-totp'

/** Библиотека принимает код полторы минуты: своё окно в 30 секунд и по одному до и после. */
const KEEP_MS = 120_000

type HookContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0]

export function acceptedCodes(db: Kysely<Database>, secret: string) {
  const first = new WeakSet<Request>()

  /** Код верен: запомнить его. Из двух одновременных запросов с одним кодом первым будет один. */
  async function after(ctx: HookContext): Promise<void> {
    const { returned } = ctx.context
    if (ctx.path !== TOTP_PATH || !ctx.request || isAPIError(returned)) return
    const { user } = returned as { user: { id: string } }
    const now = Date.now()
    await db
      .deleteFrom('accepted_code')
      .where('user_id', '=', user.id)
      .where('accepted_at', '<', String(now - KEEP_MS))
      .execute()
    const added = await db
      .insertInto('accepted_code')
      .values({
        user_id: user.id,
        code_hash: createHmac('sha256', secret).update(`${user.id}:${ctx.body.code}`).digest('hex'),
        accepted_at: now,
      })
      .onConflict((conflict) => conflict.doNothing())
      .returning('user_id')
      .executeTakeFirst()
    if (added) first.add(ctx.request)
  }

  return { after, isFirst: (request: Request) => first.has(request) }
}
