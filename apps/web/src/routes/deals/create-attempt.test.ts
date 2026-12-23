import { describe, expect, it } from 'vitest'
import { CreateAttempt, DealAlreadyCreatedError } from './create-attempt.tsx'
import { DealsApiError } from './deals-api.ts'
import { fakeIdempotency } from './fake-idempotency.ts'

// Ключ попытки создания (тикет crm-deals/17): когда он прежний, когда новый и что бывает, если
// после неизвестного исхода изменили поля.

interface Input {
  title: string
}

function setup() {
  const server = fakeIdempotency(
    (status, code) => new DealsApiError(status, code),
    (error) => (error instanceof DealsApiError ? error.status : null),
  )
  const attempt = new CreateAttempt<Input, { id: string }>()
  const created: string[] = []
  let refusal: DealsApiError | null = null
  /** Отказ до обработчика и до ключа: сессия, права, обрыв по дороге к серверу. */
  let before: Error | null = null
  const create = (title: string) =>
    attempt.create({ title }, async (input, key) => {
      if (before) {
        const error = before
        before = null
        server.keys.push(key)
        throw error
      }
      return server.run(key, input, async () => {
        if (refusal) {
          const error = refusal
          refusal = null
          throw error
        }
        created.push(input.title)
        return { id: `deal-${created.length}` }
      })
    })
  return {
    server,
    created,
    create,
    refuseNext: (status: number, code: string) => {
      refusal = new DealsApiError(status, code)
    },
    failBefore: (error: Error) => {
      before = error
    },
    failure: (title: string) => create(title).catch((error: unknown) => error),
    keyCount: () => new Set(server.keys).size,
  }
}

describe('попытка создать сделку', () => {
  it('ответ потерян: повтор получает ту же сделку; после успеха ключ новый', async () => {
    const { server, created, create, failure, keyCount } = setup()
    server.loseNext = true
    expect(await failure('А')).toBeInstanceOf(TypeError)
    expect(await create('А')).toEqual({ id: 'deal-1' })
    expect(keyCount()).toBe(1)
    expect(await create('А')).toEqual({ id: 'deal-2' })
    expect(created).toEqual(['А', 'А'])
    expect(keyCount()).toBe(2)
  })

  it('запрос не дошёл, поля изменили — уходят новые, сделка одна', async () => {
    const { created, create, failure, failBefore, keyCount } = setup()
    failBefore(new TypeError('Failed to fetch'))
    await failure('А')
    expect(await create('Б')).toEqual({ id: 'deal-1' })
    expect(created).toEqual(['Б'])
    expect(keyCount()).toBe(1)
  })

  it('дошёл второй из двух вариантов — называется он', async () => {
    const { server, created, failure, failBefore } = setup()
    failBefore(new TypeError('Failed to fetch'))
    await failure('А')
    server.loseNext = true
    await failure('Б')
    const error = await failure('В')
    expect(error).toBeInstanceOf(DealAlreadyCreatedError)
    expect((error as DealAlreadyCreatedError).deal).toEqual({ id: 'deal-1', title: 'Б' })
    expect(created).toEqual(['Б'])
  })

  it('прошлую попытку сервер отклонил, ответ потерян, поля исправили — уходят новые', async () => {
    const { server, created, create, failure, refuseNext } = setup()
    refuseNext(422, 'STAGE_REQUIREMENTS_MISSING')
    server.loseNext = true
    expect(await failure('А')).toBeInstanceOf(TypeError)
    expect(await create('Б')).toEqual({ id: 'deal-1' })
    expect(created).toEqual(['Б'])
  })

  it.each([
    [401, 'UNAUTHORIZED'],
    [403, 'PERMISSION_DENIED'],
    [409, 'IDEMPOTENCY_IN_PROGRESS'],
    [502, ''],
  ])('после потерянного ответа %s %s о сделке не говорит — ключ прежний', async (status, code) => {
    const { server, created, create, failure, failBefore } = setup()
    server.loseNext = true
    await failure('А')
    failBefore(new DealsApiError(status, code))
    expect(await failure('А')).toMatchObject({ status, code })
    expect(await create('А')).toEqual({ id: 'deal-1' })
    expect(created).toEqual(['А'])
  })

  it('отказ на первый запрос — ключ новый: сохранённый отказ не повторится', async () => {
    const { created, create, failure, refuseNext, keyCount } = setup()
    refuseNext(403, 'PERMISSION_DENIED')
    expect(await failure('А')).toMatchObject({ status: 403 })
    expect(await create('А')).toEqual({ id: 'deal-1' })
    expect(created).toEqual(['А'])
    expect(keyCount()).toBe(2)
  })
})
