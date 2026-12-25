import { setTimeout as sleep } from 'node:timers/promises'
import { withProject } from '@alpi/db'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { recordSql } from '../testing/sql-record.ts'
import { lockContactKeys } from './contacts.ts'
import { keysOfContacts } from './keys.ts'
import { phoneRow } from './phones.ts'

// Общее чтение телефонов и email контактов (тикет crm-integrations-api/27) на настоящем
// PostgreSQL. Порядок и состав в ответах держат тесты карточки, списка сделок и приёма; здесь —
// то, чего они не проверяют. Имена, телефоны и адреса — выдуманные.

describe('телефоны и email контактов одним чтением', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_contact_keys')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Ключі контактів')).id
  })

  afterAll(async () => {
    await h?.stop()
  })

  /** Контакт; первые телефон и email — основные. */
  async function createContact(
    options: { phones?: string[]; emails?: string[]; inTrash?: boolean } = {},
  ): Promise<string> {
    const { id } = await h.owner
      .insertInto('contact')
      .values({
        project_id: project,
        first_name: 'Вигадана',
        deleted_at: options.inTrash ? new Date() : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    for (const [index, phone] of (options.phones ?? []).entries()) {
      await h.owner
        .insertInto('contact_phone')
        .values({
          project_id: project,
          contact_id: id,
          ...phoneRow(phone),
          is_primary: index === 0,
        })
        .execute()
    }
    for (const [index, email] of (options.emails ?? []).entries()) {
      await h.owner
        .insertInto('contact_email')
        .values({ project_id: project, contact_id: id, email, is_primary: index === 0 })
        .execute()
    }
    return id
  }

  /** Ждёт, пока какой-нибудь запрос к базе встанет на блокировке. */
  async function waitForLockWaiter() {
    for (let i = 0; i < 500; i++) {
      const { rows } = await sql<{ n: string }>`
        select count(*) as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'
      `.execute(h.owner)
      if (Number(rows[0]?.n) > 0) return
      await sleep(20)
    }
    throw new Error('восстановление не дошло до блокировки телефона')
  }

  it('пачка — два запроса, пустой список — ни одного; контакт без телефонов — с пустыми списками', async () => {
    const full = await createContact({
      phones: ['+380671110003', '+380671110002'],
      emails: ['olena@example.com', 'a@example.com'],
    })
    const silent = await createContact()
    let queries = 0
    const counting = h.appDb.withPlugin({
      transformQuery: (args) => {
        queries += 1
        return args.node
      },
      transformResult: async (args) => args.result,
    })
    await withProject(counting, project, async (trx) => {
      queries = 0
      expect(await keysOfContacts(trx, [])).toEqual(new Map())
      expect(queries).toBe(0)
      expect(await keysOfContacts(trx, [full, silent])).toEqual(
        new Map([
          [
            full,
            {
              phones: [
                { phone: '+380671110003', isPrimary: true },
                { phone: '+380671110002', isPrimary: false },
              ],
              emails: [
                { email: 'olena@example.com', isPrimary: true },
                { email: 'a@example.com', isPrimary: false },
              ],
            },
          ],
          [silent, { phones: [], emails: [] }],
        ]),
      )
      expect(queries).toBe(2)
    })
  })

  it('сколько бы ни было контактов, у каждого из двух запросов один параметр (тикет crm-filters/44)', async () => {
    const ids = [await createContact(), await createContact(), await createContact()]
    const recorder = recordSql()
    const commands = await recorder.during(() =>
      withProject(h.appDb.withPlugin(recorder.plugin), project, (trx) => keysOfContacts(trx, ids)),
    )
    const reads = commands.filter((command) => /contact_(phone|email)/.test(command.sql))
    expect(reads.map((command) => command.parameters)).toEqual([[ids], [ids]])
  })

  it('восстановление по id заглавными буквами берёт блокировку телефона раньше строки контакта', async () => {
    const phone = '+380671110001'
    const id = await createContact({ phones: [phone], inTrash: true })
    let pending: Promise<Response> | undefined
    // Транзакция теста завершается раньше запроса: только тогда он получит блокировку.
    await h.owner.transaction().execute(async (trx) => {
      await lockContactKeys({ db: trx, projectId: project }, [phone], [])
      pending = admin.api('POST', `/v1/contacts/${id.toUpperCase()}/restore`, { project })
      await waitForLockWaiter()
      // Запрос ждёт телефон, а строка контакта ещё свободна — иначе здесь была бы ошибка 55P03.
      const row = await trx
        .selectFrom('contact')
        .select('id')
        .where('id', '=', id)
        .forUpdate()
        .noWait()
        .executeTakeFirst()
      expect(row).toEqual({ id })
    })
    expect((await pending)?.status).toBe(200)
  })

  // Тикет crm-integrations-api/31: отмена изменений ключа правит телефоны и email и в корзине.
  it('пока восстановление ждало строку, email контакта в корзине сменился: ждёт и новый, дубль отмечен', async () => {
    const email = 'restored@example.com'
    const id = await createContact({ emails: ['before@example.com'], inTrash: true })
    let pending: Promise<Response> | undefined
    // Приём регистрации с тем же email ещё не завершён: контакта пока никто не видит.
    const other = await h.owner.transaction().execute(async (intake) => {
      await lockContactKeys({ db: intake, projectId: project }, [], [email])
      await h.owner.transaction().execute(async (undo) => {
        await undo
          .selectFrom('contact')
          .select('id')
          .where('id', '=', id)
          .forUpdate()
          .executeTakeFirst()
        pending = admin.api('POST', `/v1/contacts/${id}/restore`, { project })
        await waitForLockWaiter()
        await undo
          .updateTable('contact_email')
          .set({ email })
          .where('contact_id', '=', id)
          .execute()
      })
      // Восстановление либо ждёт новый email, либо уже закончилось.
      await Promise.race([pending, sleep(1000)])
      const { id: created } = await intake
        .insertInto('contact')
        .values({ project_id: project, first_name: 'Вигаданий' })
        .returning('id')
        .executeTakeFirstOrThrow()
      await intake
        .insertInto('contact_email')
        .values({ project_id: project, contact_id: created, email, is_primary: true })
        .execute()
      return created
    })
    const res = await pending
    expect(res?.status).toBe(200)
    expect(await res?.json()).toMatchObject({
      emails: [email],
      possibleDuplicate: true,
      possibleDuplicateOf: other,
    })
  })
})
