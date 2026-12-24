import { CreateAttempt } from '../../create-attempt.ts'

// Новый контакт сразу участником сделки (тикет crm-deals/19) — два запроса: создать контакт и
// добавить его. Обрыв на любом из них и повтор не должны дать второго клиента: контакт создаётся с
// `Idempotency-Key` (../../create-attempt.ts), а уже созданный повтор только добавляет.

interface CreatedContact {
  id: string
  firstName: string
  lastName: string | null
}

/** Контакт создала прошлая попытка; новые поля в него не попали. */
export class ParticipantAlreadyCreatedError extends Error {
  readonly contactName: string

  constructor({ firstName, lastName }: CreatedContact) {
    super('Контакт создала прошлая попытка')
    this.name = 'ParticipantAlreadyCreatedError'
    this.contactName = [firstName, lastName].filter(Boolean).join(' ')
  }
}

/** Попытки одной открытой формы «новий контакт»; новое открытие — новая попытка. */
export class NewParticipantAttempt {
  private readonly creation = new CreateAttempt<object, CreatedContact>(
    (created) => new ParticipantAlreadyCreatedError(created),
  )
  /** Контакт создан, а участником ещё не стал. */
  private waiting: { input: string; contact: CreatedContact } | null = null

  /** Контакт для добавления: созданный прошлой попыткой с теми же полями или новый. */
  async contact<I extends object>(
    input: I,
    post: (input: I, idempotencyKey: string) => Promise<CreatedContact>,
  ): Promise<CreatedContact> {
    const fields = JSON.stringify(input)
    const { waiting } = this
    if (waiting?.input === fields) return waiting.contact
    this.waiting = null
    // Поля исправили — прежний контакт уже есть: сказать о нём, а не молча создать второго.
    if (waiting) throw new ParticipantAlreadyCreatedError(waiting.contact)
    const contact = await this.creation.create(input, (sent, key) => post(sent as I, key))
    this.waiting = { input: fields, contact }
    return contact
  }
}
