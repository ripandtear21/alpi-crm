import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { projectHref, useProjectCode } from '../../components/project-switcher/current-project.tsx'
import { serverAnswered } from '../../offline.ts'

// Создание сделки без случайной второй (тикет crm-deals/17): «Нова угода» и допродажа шлют
// `Idempotency-Key` — один, пока неизвестно, создана ли сделка. Ответ потерялся, нажали ещё раз —
// сервер вернёт уже созданную (apps/api/src/http/idempotency.ts). Новое открытие окна — новый
// ключ: вторую такую же сделку намеренно можно создать всегда, без вопросов.
//
// Поля изменили после потерянного ответа — сервер отвечает 422 IDEMPOTENCY_KEY_REUSED, только если
// прошлый запрос дошёл. Тогда прошлый запрос повторяется как был, и его ответ говорит, что вышло:
// отказ — уходит запрос с новыми полями; сделка создана — окно показывает ссылку на неё
// (DealAlreadyCreatedError), а следующее нажатие создаёт ещё одну.

/** Сделку создала прошлая попытка, ответ на которую не дошёл; новые поля в неё не попали. */
export class DealAlreadyCreatedError extends Error {
  readonly deal: { id: string; title: string }

  constructor(deal: { id: string; title: string }) {
    super('Сделку создала прошлая попытка')
    this.name = 'DealAlreadyCreatedError'
    this.deal = deal
  }
}

/**
 * Отказы до разбора запроса и сам ключ: о судьбе прошлой попытки с тем же ключом не говорят. 403
 * без `Idempotent-Replayed` — тоже: так сервер отвечает и на повтор созданного, если прав стало
 * меньше. С заголовком это сохранённый отказ: запрос не выполнялся.
 */
const SILENT_STATUSES = new Set([401, 403, 408, 429])
const SILENT_CODES = new Set([
  'IDEMPOTENCY_IN_PROGRESS',
  'IDEMPOTENCY_KEY_REUSED',
  'PROJECT_MIRROR_READ_ONLY',
])

const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code
const isReused = (error: unknown) => codeOf(error) === 'IDEMPOTENCY_KEY_REUSED'
/** Отказ, сохранённый у ключа (`Idempotent-Replayed: true`), а не ответ на этот запрос. */
const isReplayed = (error: unknown) => (error as { replayed?: unknown } | null)?.replayed === true

/** Случайное значение; randomUUID браузер даёт только по https и на localhost. */
function newKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

type Post<I, R> = (input: I, idempotencyKey: string) => Promise<R>

/** Попытки создать одну сделку из одного окна. */
export class CreateAttempt<I extends { title: string }, R extends { id: string }> {
  private key = newKey()
  /** Что ушло с этим ключом и могло быть записано. */
  private sent: I[] = []

  async create(input: I, post: Post<I, R>): Promise<R> {
    try {
      return await this.send(input, post)
    } catch (error) {
      // Отказ — прошлой попытке; с тех пор права могли вернуть. Ключ уже новый: ответ будет свежим.
      if (isReplayed(error)) return this.send(input, post)
      if (!isReused(error)) throw error
      return this.afterReused(input, post, error)
    }
  }

  /** Ключ занят прошлой попыткой с другими полями: узнать её исход повтором как был. */
  private async afterReused(input: I, post: Post<I, R>, reused: unknown): Promise<R> {
    for (const earlier of this.sent.filter((item) => item !== input)) {
      const key = this.key
      let created: R
      try {
        created = await this.send(earlier, post)
      } catch (error) {
        if (isReused(error)) continue
        // Ключ сменился — прошлая попытка точно отклонена: уходят новые поля.
        if (this.key !== key) return this.send(input, post)
        throw error
      }
      throw new DealAlreadyCreatedError({ id: created.id, title: earlier.title })
    }
    throw reused
  }

  private async send(input: I, post: Post<I, R>): Promise<R> {
    const first = this.sent.length === 0
    if (!this.sent.includes(input)) this.sent.push(input)
    try {
      const created = await post(input, this.key)
      this.renew()
      return created
    } catch (error) {
      if (refused(error, first)) this.renew()
      throw error
    }
  }

  private renew() {
    this.key = newKey()
    this.sent = []
  }
}

/**
 * С этим ключом точно ничего не создано: сервер отклонил запрос. Отказ хранится у ключа, и с
 * прежним ключом пришёл бы снова. Обрыв, 5xx и SILENT_* после неизвестного исхода — не ответ.
 */
function refused(error: unknown, first: boolean): boolean {
  if (!serverAnswered(error)) return false
  if (isReplayed(error)) return true
  const { status } = error as unknown as { status: number }
  if (status >= 500 || status === 408 || SILENT_CODES.has(String(codeOf(error)))) return false
  return first || !SILENT_STATUSES.has(status)
}

/** Попытка окна: живёт, пока окно открыто. */
export function useCreateAttempt<I extends { title: string }, R extends { id: string }>() {
  return useState(() => new CreateAttempt<I, R>())[0]
}

/** Сделку создала прошлая попытка — ссылка на неё и что делать дальше. */
export function DealAlreadyCreated({ deal }: { deal: { id: string; title: string } }) {
  const { t } = useTranslation('deals')
  const code = useProjectCode()
  return (
    <p className="ui-notice" role="alert">
      <span>
        {t('alreadyCreated.title')}{' '}
        <a href={projectHref(code, `/deals/${deal.id}`)} target="_blank" rel="noopener noreferrer">
          {deal.title}
        </a>
        . {t('alreadyCreated.hint')}
      </span>
    </p>
  )
}
