import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { type Database, withProject } from '@alpi/db'
import { sql, type Transaction } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { contactChains, lockContactChains } from '../contacts/chains.ts'
import { lockDealChains, shareContacts } from '../deals/store.ts'
import { rememberRemoved } from '../files/content.ts'
import { type FileStorage, localDiskStorage, objectKey } from '../storage/storage.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { purgeProjectTrash, purgeTrash } from './purge.ts'
import { TRASH_PURGERS, trashPurgers } from './purgers.ts'

// Ночная очистка корзины не останавливается на одной записи (тикет crm-deals/27): цепочка слитых
// контактов, восстановление во время ожидания блокировки, отказ одной записи, объекты хранилища без
// строки `file`. Настоящий PostgreSQL (очистка ходит ролью приложения) и настоящий каталог
// хранилища. Имена — вымышленные.

type Entity = 'contact' | 'organization' | 'deal' | 'note' | 'file'

const DAY_MS = 24 * 60 * 60 * 1000
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS)
/** Срок корзины — 30 дней: эта отметка просрочена, а FRESH — нет. */
const EXPIRED = daysAgo(40)
const FRESH = daysAgo(5)
/** Весь реестр API; файлов в хранилище у этих проверок нет. */
const ALL_PURGERS = trashPurgers(localDiskStorage(path.join(tmpdir(), randomUUID())))

describe('ночная очистка корзины', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let counter = 0

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_trash_cleanup')
    admin = await h.signIn('owner')
  })

  afterAll(async () => {
    await h?.stop()
  })

  /** Свой проект у каждой проверки: очистка идёт по всей корзине проекта. */
  const createProject = async () => (await h.createProject(admin, `Нічне очищення ${++counter}`)).id

  async function createContact(
    project: string,
    values: { id?: string; deleted_at?: Date; merged_into_id?: string; merged_at?: Date } = {},
  ): Promise<string> {
    const { id } = await h.owner
      .insertInto('contact')
      .values({
        project_id: project,
        first_name: `Вигаданий ${++counter}`,
        created_by: admin.id,
        ...values,
      } as never)
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function createOrganization(project: string, deleted_at: Date | null, name?: string) {
    const { id } = await h.owner
      .insertInto('organization')
      .values({
        project_id: project,
        name: name ?? `Вигадана організація ${++counter}`,
        deleted_at,
      } as never)
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function createDeal(
    project: string,
    values: {
      deleted_at?: Date
      primary_contact_id?: string
      merged_into_id?: string
      merged_at?: Date
    } = {},
  ): Promise<string> {
    counter += 1
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({
        project_id: project,
        code: `n${counter}`,
        name: `Воронка ${counter}`,
        position: counter,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: project,
        title: `Вигадана угода ${counter}`,
        pipeline_id: pipeline.id,
        stage_id: stage.id,
        ...values,
      } as never)
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function createNote(project: string, deleted_at: Date): Promise<string> {
    const { id } = await h.owner
      .insertInto('note')
      .values({
        project_id: project,
        deal_id: await createDeal(project),
        text: 'Вигадана нотатка',
        author_id: admin.id,
        deleted_at,
      } as never)
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  /** Какие из записей `ids` ещё есть в базе. */
  async function left(entity: Entity, ids: string[]): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      select id from ${sql.table(entity)} where id = any (${ids}::uuid[])
    `.execute(h.owner)
    return rows.map((row) => row.id).sort()
  }

  /** История «основной контакт» сделки: пары [было, стало]. */
  async function contactHistory(deal: string) {
    const rows = await h.owner
      .selectFrom('change_log')
      .select(['before', 'after'])
      .where('entity_type', '=', 'deal')
      .where('entity_id', '=', deal)
      .where('field', '=', 'primaryContactId')
      .execute()
    return rows.map((row) => [row.before, row.after])
  }

  /**
   * Очистка проекта встаёт на строке, которую уже меняет `change` служебной транзакции (как
   * восстановление человеком), и продолжает после её фиксации. Функция, которую вернул `change`,
   * выполняется в той же транзакции, когда очистка уже ждёт.
   */
  async function purgeWhile(
    project: string,
    change: (trx: Transaction<Database>) => Promise<unknown>,
  ) {
    let purging: ReturnType<typeof purgeProjectTrash> | undefined
    await h.owner.transaction().execute(async (trx) => {
      const next = await change(trx)
      purging = purgeProjectTrash(h.appDb, project, ALL_PURGERS)
      // Отказ ждёт ниже, после фиксации: без обработчика он упал бы раньше проверки.
      purging.catch(() => undefined)
      await expect
        .poll(async () => {
          const { rows } = await sql<{ n: number }>`
            select count(*)::int as n from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`.execute(h.owner)
          return rows[0]?.n
        })
        .toBe(1)
      if (typeof next === 'function') await next()
    })
    return purging as ReturnType<typeof purgeProjectTrash>
  }

  /** Журнал процесса на время `fn`: возвращает исход и строки `console.error`. */
  async function logged<T>(fn: () => Promise<T>) {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const error = await fn().then(
        () => null,
        (reason: unknown) => reason,
      )
      return { error, lines: spy.mock.calls.map((args) => args.map(String).join(' ')) }
    } finally {
      spy.mockRestore()
    }
  }

  /** База отказывает стирать запись `id` таблицы `table`; возвращает снятие отказа. */
  async function refuseDelete(table: string, id: string, code = 'P0001') {
    const name = `refuse_${table}_${++counter}`
    await sql
      .raw(`
          create function ${name}() returns trigger language plpgsql as $$
          begin
            raise exception 'вигадана відмова' using errcode = '${code}';
          end $$;
          create trigger ${name} before delete on ${table} for each row
            when (old.id = '${id}') execute function ${name}();
        `)
      .execute(h.owner)
    return () => sql.raw(`drop function ${name}() cascade`).execute(h.owner)
  }

  describe('цепочка слитых', () => {
    it('контакты: просрочены оставшийся и слитые в него — цепочка и остальные просроченные записи стёрты за один проход', async () => {
      const project = await createProject()
      // id по возрастанию: оставшийся стирается первым и уносит цепочку.
      const ids = [randomUUID(), randomUUID(), randomUUID()].sort() as [string, string, string]
      const [survivor, middle, last] = ids
      const merged = { deleted_at: EXPIRED, merged_at: daysAgo(50) }
      await createContact(project, { id: survivor, deleted_at: EXPIRED })
      await createContact(project, { id: middle, ...merged, merged_into_id: survivor })
      await createContact(project, { id: last, ...merged, merged_into_id: middle })
      const others = [
        await createContact(project, { deleted_at: EXPIRED }),
        await createContact(project, { deleted_at: EXPIRED }),
      ]
      // Живая сделка, где слитый контакт основной: остаётся без него, и это видно в её истории.
      const deal = await createDeal(project, { primary_contact_id: last })
      const trashedDeal = await createDeal(project, { deleted_at: EXPIRED })
      const organization = await createOrganization(project, EXPIRED)

      const deleted = await purgeProjectTrash(h.appDb, project, TRASH_PURGERS)

      expect(deleted).toMatchObject({ contact: 5, deal: 1, organization: 1 })
      expect(await left('contact', [...ids, ...others])).toEqual([])
      expect(await left('deal', [deal, trashedDeal])).toEqual([deal])
      expect(await left('organization', [organization])).toEqual([])
      expect(await contactHistory(deal)).toEqual([[last, null]])
    })

    it('контакты: id слитого меньше, чем у оставшегося, — стёрты оба', async () => {
      const project = await createProject()
      const [merged, survivor] = [randomUUID(), randomUUID()].sort() as [string, string]
      await createContact(project, { id: survivor, deleted_at: EXPIRED })
      await createContact(project, {
        id: merged,
        deleted_at: EXPIRED,
        merged_into_id: survivor,
        merged_at: daysAgo(50),
      })
      const deal = await createDeal(project, { primary_contact_id: merged })
      expect(await purgeProjectTrash(h.appDb, project, TRASH_PURGERS)).toMatchObject({ contact: 2 })
      expect(await left('contact', [merged, survivor])).toEqual([])
      expect(await contactHistory(deal)).toEqual([[merged, null]])
    })

    it('контакты: слитый просрочен, оставшийся ещё нет — стёрт только слитый', async () => {
      const project = await createProject()
      const survivor = await createContact(project, { deleted_at: FRESH })
      const merged = await createContact(project, {
        deleted_at: EXPIRED,
        merged_into_id: survivor,
        merged_at: daysAgo(50),
      })
      expect(await purgeProjectTrash(h.appDb, project, TRASH_PURGERS)).toMatchObject({ contact: 1 })
      expect(await left('contact', [survivor, merged])).toEqual([survivor])
    })

    it('сделки: слитая просрочена вместе с оставшейся — обе стёрты, очистка завершается', async () => {
      const project = await createProject()
      const survivor = await createDeal(project, { deleted_at: EXPIRED })
      const merged = await createDeal(project, {
        deleted_at: EXPIRED,
        merged_into_id: survivor,
        merged_at: daysAgo(50),
      })
      const other = await createDeal(project, { deleted_at: EXPIRED })
      expect(await purgeProjectTrash(h.appDb, project, TRASH_PURGERS)).toMatchObject({ deal: 2 })
      expect(await left('deal', [survivor, merged, other])).toEqual([])
    })
  })

  // Просроченных записей бывает больше, чем параметров принимает один запрос (65 535), а стирает их
  // очистка по одной: 66 тысяч настоящих заняли бы минуты. Здесь — её запросы по списку id.
  describe('записей больше предела параметров запроса', () => {
    const many = (...ids: string[]) => [
      ...ids,
      ...Array.from({ length: 66_000 }, () => randomUUID()),
    ]

    it('сделки: цепочка слитых заблокирована вместе с остальными', async () => {
      const project = await createProject()
      const contact = await createContact(project)
      const survivor = await createDeal(project, { primary_contact_id: contact })
      const merged = await createDeal(project, { merged_into_id: survivor, merged_at: daysAgo(5) })
      const last = await createDeal(project, { merged_into_id: merged, merged_at: daysAgo(5) })
      const other = await createDeal(project)
      const locked = await withProject(h.appDb, project, (trx) =>
        lockDealChains(trx, many(survivor, other)),
      )
      expect(locked.map((row) => row.id)).toEqual([survivor, merged, last, other].sort())
    }, 60_000)

    it('контакты: заблокированы и вместе со слитыми, и как основные контакты сделок', async () => {
      const project = await createProject()
      const survivor = await createContact(project)
      const merged = await createContact(project, {
        merged_into_id: survivor,
        merged_at: daysAgo(5),
      })
      await withProject(h.appDb, project, async (trx) => {
        await lockContactChains(trx, many(survivor))
        await shareContacts(trx, many(merged))
        expect(Object.fromEntries(await contactChains(trx, many(survivor)))).toEqual({
          [survivor]: [survivor, merged].sort(),
        })
      })
    }, 60_000)

    it('файлы: у ссылки удалённого файла есть отметка, у остальных нет', async () => {
      const project = await createProject()
      const [gone, kept] = [randomUUID(), randomUUID()]
      await h.owner
        .insertInto('external_link')
        .values(
          [gone, kept].map((entity_id, index) => ({
            project_id: project,
            entity_type: 'file',
            entity_id,
            source: 'pipedrive',
            external_id: String(index + 1),
          })),
        )
        .execute()
      await withProject(h.appDb, project, (trx) => rememberRemoved(trx, many(gone)))
      const links = await h.owner
        .selectFrom('external_link')
        .select(['entity_id', 'removed_version'])
        .where('project_id', '=', project)
        .execute()
      expect(links.find((link) => link.entity_id === gone)?.removed_version).not.toBeNull()
      expect(links.find((link) => link.entity_id === kept)?.removed_version).toBeNull()
    }, 60_000)
  })

  describe('запись изменилась, пока очистка её ждала', () => {
    const create = {
      deal: (project: string) => createDeal(project, { deleted_at: EXPIRED }),
      organization: (project: string) => createOrganization(project, EXPIRED),
      note: (project: string) => createNote(project, EXPIRED),
    }

    describe.each(['deal', 'organization', 'note'] as const)('%s', (entity) => {
      it('восстановили — цела, остальные просроченные стёрты', async () => {
        const project = await createProject()
        const restored = await create[entity](project)
        const others = [await create[entity](project), await create[entity](project)]
        const contact = await createContact(project, { deleted_at: EXPIRED })

        const deleted = await purgeWhile(project, (trx) =>
          sql`update ${sql.table(entity)} set deleted_at = null where id = ${restored}`.execute(
            trx,
          ),
        )

        expect(await left(entity, [restored, ...others])).toEqual([restored])
        expect(await left('contact', [contact])).toEqual([])
        expect(deleted).toMatchObject({ [entity]: 2, contact: 1 })
      })

      it('восстановили и удалили снова — новые 30 дней, не стёрта', async () => {
        const project = await createProject()
        const again = await create[entity](project)
        const other = await create[entity](project)

        const deleted = await purgeWhile(project, (trx) =>
          sql`update ${sql.table(entity)} set deleted_at = now() where id = ${again}`.execute(trx),
        )

        expect(await left(entity, [again, other])).toEqual([again])
        expect(deleted).toMatchObject({ [entity]: 1 })
      })
    })
  })

  // Слитый контакт сам не удалён, но уходит с оставшимся: его строка блокируется вместе с
  // просроченными, по id и до сделок, — иначе взаимоблокировка (40P01).
  describe('человек держит слитый контакт', () => {
    it.each([
      ['очистка', 'сделку'],
      ['очистка', 'оставшегося'],
      ['удаление вручную', 'сделку'],
      ['удаление вручную', 'оставшегося'],
    ])('%s ждёт его, а он берёт %s — без взаимоблокировки', async (who, next) => {
      const project = await createProject()
      const [merged, survivor] = [randomUUID(), randomUUID()].sort() as [string, string]
      await createContact(project, { id: survivor, deleted_at: EXPIRED })
      await createContact(project, {
        id: merged,
        merged_into_id: survivor,
        merged_at: daysAgo(50),
      })
      const deal = await createDeal(project, { primary_contact_id: merged })
      const start = async () => {
        if (who === 'очистка') {
          return (await purgeProjectTrash(h.appDb, project, TRASH_PURGERS)).contact
        }
        return (await admin.api('DELETE', `/v1/contacts/${survivor}/permanent`, { project })).status
      }
      let purging: ReturnType<typeof start> | undefined
      await h.owner.transaction().execute(async (trx) => {
        await sql`select id from contact where id = ${merged} for update`.execute(trx)
        purging = start()
        purging.catch(() => undefined)
        await expect
          .poll(async () => {
            const { rows } = await sql<{ n: number }>`
              select count(*)::int as n from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'`.execute(h.owner)
            return rows[0]?.n
          })
          .toBe(1)
        const second =
          next === 'сделку'
            ? sql`select id from deal where id = ${deal} for update`
            : sql`select id from contact where id = ${survivor} for update`
        await second.execute(trx)
      })
      expect(await purging).toBe(who === 'очистка' ? 1 : 204)
      expect(await left('contact', [merged, survivor])).toEqual([])
      expect(await contactHistory(deal)).toEqual([[merged, null]])
    })

    it('просрочена и сделка оставшегося: очистка сделок не берёт его раньше слитого — без взаимоблокировки', async () => {
      const project = await createProject()
      const [merged, survivor] = [randomUUID(), randomUUID()].sort() as [string, string]
      await createContact(project, { id: survivor, deleted_at: EXPIRED })
      await createContact(project, {
        id: merged,
        merged_into_id: survivor,
        merged_at: daysAgo(50),
      })
      const deal = await createDeal(project, {
        primary_contact_id: survivor,
        deleted_at: EXPIRED,
      })
      // Порядок окончательного удаления вручную: цепочка по id, слитый раньше оставшегося.
      const deleted = await purgeWhile(project, async (trx) => {
        await sql`select id from contact where id = ${merged} for update`.execute(trx)
        return async () => {
          await sql`select id from contact where id = ${survivor} for update`.execute(trx)
        }
      })
      expect(deleted).toMatchObject({ deal: 1, contact: 1 })
      expect(await left('contact', [merged, survivor])).toEqual([])
      expect(await left('deal', [deal])).toEqual([])
    })
  })

  describe('отказ одной записи', () => {
    it('записи: остальные стёрты, отказавшая цела вместе со связями, ошибка — в журнале и в итоге запуска', async () => {
      const project = await createProject()
      const contacts = [
        await createContact(project, { deleted_at: EXPIRED }),
        await createContact(project, { deleted_at: EXPIRED }),
      ]
      const deals = [
        await createDeal(project, { deleted_at: EXPIRED }),
        await createDeal(project, { deleted_at: EXPIRED }),
      ]
      const organizations = [
        await createOrganization(project, EXPIRED),
        await createOrganization(project, EXPIRED),
      ]
      const [contact, deal, organization] = [contacts[0], deals[0], organizations[0]] as [
        string,
        string,
        string,
      ]
      const live = await createDeal(project, { primary_contact_id: contact })
      const allow = [
        await refuseDelete('contact', contact),
        await refuseDelete('deal', deal),
        await refuseDelete('organization', organization),
      ]
      try {
        const { error, lines } = await logged(() => purgeTrash(h.appDb, TRASH_PURGERS))

        expect(error).toBeInstanceOf(AggregateError)
        const [failed, ...rest] = (error as AggregateError).errors as AggregateError[]
        expect(rest).toEqual([])
        expect(failed?.message).toContain(project)
        const messages = failed?.errors.map((e: Error) => e.message)
        for (const id of [contact, deal, organization]) {
          expect(messages).toContainEqual(expect.stringContaining(id))
          expect(lines).toContainEqual(expect.stringMatching(`${id}.*вигадана відмова`))
        }
        expect(messages).toHaveLength(3)
        // Каждый отказ — в журнале один раз.
        expect(lines).toHaveLength(3)
      } finally {
        for (const drop of allow) await drop()
      }
      expect(await left('contact', contacts)).toEqual([contact])
      expect(await left('deal', deals)).toEqual([deal])
      expect(await left('organization', organizations)).toEqual([organization])
      // Изменения вокруг отказавшего контакта откатились вместе с ним.
      const { primary_contact_id } = await h.owner
        .selectFrom('deal')
        .select('primary_contact_id')
        .where('id', '=', live)
        .executeTakeFirstOrThrow()
      expect(primary_contact_id).toBe(contact)
      expect(await contactHistory(live)).toEqual([])

      // Отказа больше нет — следующий запуск стирает и её.
      await purgeTrash(h.appDb, TRASH_PURGERS)
      expect(await left('contact', contacts)).toEqual([])
      expect(await left('deal', deals)).toEqual([])
      expect(await left('organization', organizations)).toEqual([])
    })

    it('заметки и файлы стираются одним запросом на вид: отказ оставляет весь вид, остальное стёрто', async () => {
      const project = await createProject()
      const notes = [await createNote(project, EXPIRED), await createNote(project, EXPIRED)]
      const organization = await createOrganization(project, EXPIRED)
      const allow = await refuseDelete('note', notes[0] as string)
      try {
        const { error, lines } = await logged(() =>
          purgeProjectTrash(h.appDb, project, ALL_PURGERS),
        )
        expect((error as AggregateError).errors).toHaveLength(1)
        expect(lines).toEqual([expect.stringMatching(`${project}.*note.*вигадана відмова`)])
      } finally {
        await allow()
      }
      expect(await left('note', notes)).toEqual([...notes].sort())
      expect(await left('organization', [organization])).toEqual([])
    })

    it('сорвалась вся транзакция: и ранний отказ записи, и причина срыва — в журнале, по одному разу', async () => {
      const project = await createProject()
      const organizations = [
        await createOrganization(project, EXPIRED),
        await createOrganization(project, EXPIRED),
      ]
      const refused = organizations[0] as string
      const allow = await refuseDelete('organization', refused)
      const purgers = new Map([
        ...TRASH_PURGERS,
        [
          'сбой',
          {
            purgeExpired: async (trx: Transaction<Database>) => {
              const { rows } = await sql<{ id: string }>`
                select current_setting('app.project_id') as id`.execute(trx)
              if (rows[0]?.id === project) throw new Error('сбой очистки')
              return 0
            },
          },
        ] as const,
      ])
      try {
        const { error, lines } = await logged(() => purgeTrash(h.appDb, purgers))
        expect(error).toBeInstanceOf(AggregateError)
        expect(lines).toEqual([
          expect.stringMatching(`${refused}.*вигадана відмова`),
          expect.stringMatching(`${project}.*сбой очистки`),
        ])
      } finally {
        await allow()
      }
      expect(await left('organization', organizations)).toEqual([...organizations].sort())
      await purgeTrash(h.appDb, TRASH_PURGERS)
    })

    it('«записи нет в корзине» (CL001) — пропуск без ошибки: остальные стёрты, в счёт не идёт', async () => {
      const project = await createProject()
      const [skipped, other] = [
        await createContact(project, { deleted_at: EXPIRED }),
        await createContact(project, { deleted_at: EXPIRED }),
      ]
      const live = await createDeal(project, { primary_contact_id: skipped })
      const allow = await refuseDelete('contact', skipped, 'CL001')
      try {
        expect(await purgeProjectTrash(h.appDb, project, TRASH_PURGERS)).toMatchObject({
          contact: 1,
        })
      } finally {
        await allow()
      }
      expect(await left('contact', [skipped, other])).toEqual([skipped])
      expect(await contactHistory(live)).toEqual([])
    })
  })

  describe('объекты хранилища без строки file', () => {
    let base: string
    let root: string
    let storage: FileStorage

    beforeAll(async () => {
      base = await mkdtemp(path.join(tmpdir(), 'alpi-cleanup-'))
      root = path.join(base, 'storage')
      await mkdir(root)
      storage = localDiskStorage(root)
    })

    afterAll(async () => {
      await rm(base, { recursive: true, force: true })
    })

    /** Объект в хранилище, записанный `writtenAt`; возвращает id файла. */
    async function putObject(project: string, writtenAt: Date): Promise<string> {
      const id = randomUUID()
      const key = objectKey(project, id)
      await storage.put(
        key,
        (async function* () {
          yield new TextEncoder().encode('вміст')
        })(),
      )
      await utimes(path.join(root, key), writtenAt, writtenAt)
      return id
    }

    /** Файл сделки: объект и строка. */
    async function createFile(project: string, deal: string, deletedAt: Date | null = null) {
      const id = await putObject(project, daysAgo(60))
      await h.owner
        .insertInto('file')
        .values({
          id,
          project_id: project,
          deal_id: deal,
          name: 'a.txt',
          content_type: 'text/plain',
          size: 5,
          storage_key: objectKey(project, id),
          author_id: admin.id,
          deleted_at: deletedAt,
        } as never)
        .execute()
      return id
    }

    /** Объекты проекта на диске. */
    const objects = async (project: string) =>
      (await readdir(path.join(root, project)).catch(() => [])).sort()

    it('31 день без строки — убран; 29 дней, со строкой (и в корзине), чужого проекта и неизвестного каталога — на месте', async () => {
      const [project, other] = [await createProject(), await createProject()]
      const [deal, otherDeal] = [await createDeal(project), await createDeal(other)]
      const lost = await putObject(project, daysAgo(31))
      const recent = await putObject(project, daysAgo(29))
      const kept = await createFile(project, deal)
      const trashed = await createFile(project, deal, FRESH)
      const foreign = await createFile(other, otherDeal)
      const foreignLost = await putObject(other, daysAgo(31))
      // Проекта с таким id в этой базе нет: чьи это файлы, очистка не знает.
      const unknown = randomUUID()
      const stranger = await putObject(unknown, daysAgo(60))

      await purgeProjectTrash(h.appDb, project, trashPurgers(storage))
      expect(await objects(project)).toEqual([recent, kept, trashed].sort())
      expect(await objects(project)).not.toContain(lost)
      expect(await objects(other)).toEqual([foreign, foreignLost].sort())

      await purgeTrash(h.appDb, trashPurgers(storage))
      expect(await objects(project)).toEqual([recent, kept, trashed].sort())
      expect(await objects(other)).toEqual([foreign])
      expect(await objects(unknown)).toEqual([stranger])
    })

    it('хранилище назвало объект чужого проекта — он на месте: его строку в этом контексте не видно', async () => {
      const [project, other] = [await createProject(), await createProject()]
      const foreign = await createFile(other, await createDeal(other))
      const lost = await putObject(project, daysAgo(31))
      await createFile(project, await createDeal(project))
      const mixed: FileStorage = {
        ...storage,
        async *list(prefix) {
          yield* storage.list(prefix)
          yield { key: objectKey(other, foreign), writtenAt: daysAgo(60) }
        },
      }
      await purgeProjectTrash(h.appDb, project, trashPurgers(mixed))
      expect(await objects(project)).not.toContain(lost)
      expect(await objects(other)).toEqual([foreign])
    })

    it('хранилище не перечисляет объекты — корзина проекта всё равно очищена, отказ в итоге запуска', async () => {
      const project = await createProject()
      const deal = await createDeal(project, { deleted_at: EXPIRED })
      const broken: FileStorage = {
        ...storage,
        list: () => {
          throw new Error('каталог недоступен')
        },
      }
      const { error, lines } = await logged(() =>
        purgeProjectTrash(h.appDb, project, trashPurgers(broken)),
      )
      expect(error).toBeInstanceOf(AggregateError)
      expect(lines).toContainEqual(expect.stringMatching(`${project}.*каталог недоступен`))
      expect(await left('deal', [deal])).toEqual([])
    })

    it('перечисление оборвалось посередине — не стёрто ничего, отказ в журнале и в итоге запуска', async () => {
      const project = await createProject()
      const kept = await createFile(project, await createDeal(project))
      const lost: string[] = []
      for (let i = 0; i < 501; i++) lost.push(await putObject(project, daysAgo(31)))
      const broken: FileStorage = {
        ...storage,
        async *list(prefix) {
          yield* storage.list(prefix)
          throw new Error('каталог недоступен')
        },
      }
      const { error, lines } = await logged(() =>
        purgeProjectTrash(h.appDb, project, trashPurgers(broken)),
      )
      expect(error).toBeInstanceOf(AggregateError)
      expect(lines).toContainEqual(expect.stringMatching(`${project}.*каталог недоступен`))
      expect(await objects(project)).toEqual([...lost, kept].sort())
    })

    it('в проекте нет ни одной строки file (база пуста) — не стёрто ничего, запись в журнале', async () => {
      const project = await createProject()
      const lost = await putObject(project, daysAgo(60))
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        await purgeProjectTrash(h.appDb, project, trashPurgers(storage))
        expect(warned).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(project))
      } finally {
        warned.mockRestore()
      }
      expect(await objects(project)).toEqual([lost])
    })

    /** Файл-ссылка сделки (тикет crm-deals/23): строка без ключа хранилища. */
    async function createLink(project: string, deal: string, deletedAt: Date | null = null) {
      const { id } = await h.owner
        .insertInto('file')
        .values({
          project_id: project,
          deal_id: deal,
          name: 'Програма курсу',
          external_url: 'https://files.example.com/program',
          author_id: admin.id,
          deleted_at: deletedAt,
        } as never)
        .returning('id')
        .executeTakeFirstOrThrow()
      return id
    }

    it('файлы-ссылки без ключа хранилища уборке не мешают: объект без строки убран, файл и ссылка на месте', async () => {
      const project = await createProject()
      const deal = await createDeal(project)
      const link = await createLink(project, deal)
      const expired = await createLink(project, deal, EXPIRED)
      const kept = await createFile(project, deal)
      const lost = await putObject(project, daysAgo(31))
      expect(await purgeProjectTrash(h.appDb, project, trashPurgers(storage))).toMatchObject({
        file: 1,
      })
      expect(await objects(project)).toEqual([kept])
      expect(await objects(project)).not.toContain(lost)
      expect(await left('file', [link, expired, kept])).toEqual([link, kept].sort())
    })

    it('в проекте только файлы-ссылки: строк с содержимым нет, сверять не с чем — не стёрто ничего', async () => {
      const project = await createProject()
      await createLink(project, await createDeal(project))
      const lost = await putObject(project, daysAgo(60))
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        await purgeProjectTrash(h.appDb, project, trashPurgers(storage))
        expect(warned).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(project))
      } finally {
        warned.mockRestore()
      }
      expect(await objects(project)).toEqual([lost])
    })

    it('база отказала стирать файлы — строки и содержимое на месте, остальная корзина стёрта', async () => {
      const project = await createProject()
      const deal = await createDeal(project)
      const files = [
        await createFile(project, deal, EXPIRED),
        await createFile(project, deal, EXPIRED),
      ]
      const organization = await createOrganization(project, EXPIRED)
      const allow = await refuseDelete('file', files[0] as string)
      try {
        const { error } = await logged(() =>
          purgeProjectTrash(h.appDb, project, trashPurgers(storage)),
        )
        expect(error).toBeInstanceOf(AggregateError)
      } finally {
        await allow()
      }
      expect(await left('file', files)).toEqual([...files].sort())
      expect(await objects(project)).toEqual([...files].sort())
      expect(await left('organization', [organization])).toEqual([])
    })

    it('файл стёрт вместе со сделкой — его объект убран в тот же запуск', async () => {
      const project = await createProject()
      const deal = await createDeal(project, { deleted_at: EXPIRED })
      const file = await createFile(project, deal)
      const kept = await createFile(project, await createDeal(project))
      await purgeProjectTrash(h.appDb, project, trashPurgers(storage))
      expect(await left('file', [file])).toEqual([])
      expect(await objects(project)).toEqual([kept])
    })

    it('хранилище отказало после фиксации — следующий запуск убирает объект', async () => {
      const project = await createProject()
      const file = await createFile(project, await createDeal(project), EXPIRED)
      const kept = await createFile(project, await createDeal(project))
      const broken: FileStorage = {
        ...storage,
        delete: () => Promise.reject(new Error('сховище не відповідає')),
      }
      const { error, lines } = await logged(() => purgeTrash(h.appDb, trashPurgers(broken)))
      expect(error).toBeInstanceOf(AggregateError)
      expect(lines).toContainEqual(expect.stringMatching(`${file}.*сховище не відповідає`))
      expect(await left('file', [file])).toEqual([])
      expect(await objects(project)).toEqual([file, kept].sort())

      await purgeTrash(h.appDb, trashPurgers(storage))
      expect(await objects(project)).toEqual([kept])
    })

    it('отказ на одном объекте не мешает убрать остальные', async () => {
      const project = await createProject()
      const [stuck, lost] = [
        await putObject(project, daysAgo(31)),
        await putObject(project, daysAgo(31)),
      ]
      const kept = await createFile(project, await createDeal(project))
      const { error } = await logged(() =>
        purgeProjectTrash(
          h.appDb,
          project,
          trashPurgers({
            ...storage,
            delete: (key) =>
              key.endsWith(stuck) ? Promise.reject(new Error('відмова')) : storage.delete(key),
          }),
        ),
      )
      expect(error).toBeInstanceOf(AggregateError)
      expect(await objects(project)).toEqual([stuck, kept].sort())
      expect(await objects(project)).not.toContain(lost)
    })

    it('объектов больше одной порции — проверены все', async () => {
      const project = await createProject()
      const kept = await createFile(project, await createDeal(project))
      for (let i = 0; i < 1_005; i++) await putObject(project, daysAgo(31))
      await purgeProjectTrash(h.appDb, project, trashPurgers(storage))
      expect(await objects(project)).toEqual([kept])
    }, 60_000)
  })
})
