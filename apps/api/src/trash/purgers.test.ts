import { randomInt } from 'node:crypto'
import { withProject } from '@alpi/db'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { relink } from '../pipedrive-sync/links.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { purgeProjectTrash } from './purge.ts'
import { PIPEDRIVE_UNMAPPED_PURGE, TRASH_PURGERS } from './purgers.ts'

// Очистка pipedrive_unmapped при окончательном удалении записи из корзины (тикет
// crm-pipedrive-sync/28) на настоящем PostgreSQL: очистка корзины ходит ролью приложения, ссылки
// и строки pipedrive_unmapped пишет служебное подключение, как их писала бы синхронизация.
// Имена, телефоны и id Pipedrive — вымышленные.

type Entity = 'contact' | 'organization' | 'deal'

const fakePhone = () => `+38067${randomInt(1_000_000, 9_999_999)}`

describe('очистка pipedrive_unmapped при окончательном удалении из корзины', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let projectA: string
  let projectB: string
  let counter = 0
  /** id Pipedrive: свои у каждой проверки, кроме проверки изоляции. */
  let pd = 9000

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_trash_unmapped')
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Кошик Pipedrive А')).id
    projectB = (await h.createProject(admin, 'Кошик Pipedrive Б')).id
  })

  afterAll(async () => {
    await h?.stop()
  })

  async function created(
    project: string,
    path: string,
    body: Record<string, unknown>,
  ): Promise<string> {
    const res = await admin.api('POST', path, { project, body })
    const json = (await res.json()) as { id: string }
    expect(res.status, JSON.stringify(json)).toBe(201)
    return json.id
  }

  const createContact = (project: string) =>
    created(project, '/v1/contacts', { firstName: `Вигаданий ${++counter}`, phones: [fakePhone()] })

  const createOrganization = (project: string) =>
    created(project, '/v1/organizations', { name: `Вигадана організація ${++counter}` })

  async function createDeal(project: string): Promise<string> {
    counter += 1
    const { id: pipelineId } = await h.owner
      .insertInto('pipeline')
      .values({
        project_id: project,
        code: `u${counter}`,
        name: `Воронка ${counter}`,
        position: counter,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: pipelineId, name: 'Новий', position: 1 })
      .execute()
    return created(project, '/v1/deals', {
      title: `Вигадана угода ${counter}`,
      pipelineId,
      contactId: await createContact(project),
    })
  }

  const plural: Record<Entity, string> = {
    contact: 'contacts',
    organization: 'organizations',
    deal: 'deals',
  }

  /** В корзину через API; `expired` — пролежала дольше срока (31 день). */
  async function trash(project: string, entity: Entity, id: string, expired = true) {
    const res = await admin.api('DELETE', `/v1/${plural[entity]}/${id}`, { project })
    expect(res.status).toBe(204)
    if (!expired) return
    await sql`
      update ${sql.table(entity)} set deleted_at = deleted_at - interval '31 days' where id = ${id}
    `.execute(h.owner)
  }

  /** Ссылка `source` (по умолчанию pipedrive) записи на id Pipedrive. */
  async function link(
    project: string,
    entity: string,
    entityId: string,
    pipedriveId: number,
    source = 'pipedrive',
  ) {
    await h.owner
      .insertInto('external_link')
      .values({
        project_id: project,
        entity_type: entity,
        entity_id: entityId,
        source,
        external_id: String(pipedriveId),
      })
      .execute()
  }

  /** Строка pipedrive_unmapped с телефоном и пользовательским полем, как у синхронизации. */
  async function unmapped(project: string, entity: string, pipedriveId: number) {
    await h.owner
      .insertInto('pipedrive_unmapped')
      .values({
        project_id: project,
        entity_type: entity,
        entity_id: String(pipedriveId),
        data: JSON.stringify({
          standard_fields: { phone: [{ value: 'не телефон', primary: true }] },
          custom_fields: { a1b2c3: 'вигадане значення' },
        }),
      })
      .execute()
  }

  /** Запись CRM со ссылкой и строкой pipedrive_unmapped; возвращает id Pipedrive. */
  async function linked(project: string, entity: Entity, id: string, pipedriveId = ++pd) {
    await link(project, entity, id, pipedriveId)
    await unmapped(project, entity, pipedriveId)
    return pipedriveId
  }

  /** Строки pipedrive_unmapped проекта: `<entity_type>:<id Pipedrive>`. */
  async function rows(project: string): Promise<string[]> {
    const found = await h.owner
      .selectFrom('pipedrive_unmapped')
      .select(['entity_type', 'entity_id'])
      .where('project_id', '=', project)
      .execute()
    return found.map((r) => `${r.entity_type}:${r.entity_id}`).sort()
  }

  async function exists(entity: Entity, id: string): Promise<boolean> {
    const { rows: found } = await sql`select 1 from ${sql.table(entity)} where id = ${id}`.execute(
      h.owner,
    )
    return found.length > 0
  }

  const purge = (project: string) => purgeProjectTrash(h.appDb, project, TRASH_PURGERS)

  it('крючок — последний в реестре: после всех записей, которые стирает очистка', () => {
    expect([...TRASH_PURGERS.keys()].at(-1)).toBe(PIPEDRIVE_UNMAPPED_PURGE)
  })

  it('контакт окончательно удалён из корзины — его строки pipedrive_unmapped (standard_fields и custom_fields) нет; живой контакт свою строку держит', async () => {
    const gone = await createContact(projectA)
    const kept = await createContact(projectA)
    const gonePd = await linked(projectA, 'contact', gone)
    const keptPd = await linked(projectA, 'contact', kept)
    await trash(projectA, 'contact', gone)

    const deleted = await purge(projectA)

    expect(await exists('contact', gone)).toBe(false)
    expect(deleted[PIPEDRIVE_UNMAPPED_PURGE]).toBeGreaterThanOrEqual(1)
    const left = await rows(projectA)
    expect(left).not.toContain(`contact:${gonePd}`)
    expect(left).toContain(`contact:${keptPd}`)
  })

  it('организация и сделка окончательно удалены — их строк нет', async () => {
    const organization = await createOrganization(projectA)
    const deal = await createDeal(projectA)
    const orgPd = await linked(projectA, 'organization', organization)
    const dealPd = await linked(projectA, 'deal', deal)
    await trash(projectA, 'organization', organization)
    await trash(projectA, 'deal', deal)

    await purge(projectA)

    expect(await exists('organization', organization)).toBe(false)
    expect(await exists('deal', deal)).toBe(false)
    const left = await rows(projectA)
    expect(left).not.toContain(`organization:${orgPd}`)
    expect(left).not.toContain(`deal:${dealPd}`)
  })

  it('запись в корзине, срок не вышел, — строки на месте', async () => {
    const contact = await createContact(projectA)
    const organization = await createOrganization(projectA)
    const deal = await createDeal(projectA)
    const contactPd = await linked(projectA, 'contact', contact)
    const orgPd = await linked(projectA, 'organization', organization)
    const dealPd = await linked(projectA, 'deal', deal)
    await trash(projectA, 'contact', contact, false)
    await trash(projectA, 'organization', organization, false)
    await trash(projectA, 'deal', deal, false)

    await purge(projectA)

    expect(await exists('contact', contact)).toBe(true)
    expect(await rows(projectA)).toEqual(
      expect.arrayContaining([`contact:${contactPd}`, `organization:${orgPd}`, `deal:${dealPd}`]),
    )
  })

  /** Объединение в Pipedrive, как mergeLinked (pipedrive-sync/contacts.ts): relink и корзина. */
  async function mergeInPipedrive(project: string, winner: string, loser: string, loserPd: number) {
    await withProject(h.appDb, project, (trx) => relink(trx, 'contact', winner, loserPd))
    await trash(project, 'contact', loser)
  }

  it('объединение: ссылка проигравшей переведена relink на живую копию победителя — строка проигравшей остаётся, хотя её копия стёрта', async () => {
    const winner = await createContact(projectA)
    const loser = await createContact(projectA)
    const winnerPd = await linked(projectA, 'contact', winner)
    const loserPd = await linked(projectA, 'contact', loser)
    await mergeInPipedrive(projectA, winner, loser, loserPd)

    await purge(projectA)

    expect(await exists('contact', loser)).toBe(false)
    expect(await rows(projectA)).toEqual(
      expect.arrayContaining([`contact:${winnerPd}`, `contact:${loserPd}`]),
    )
  })

  it('P2 слит в P1, потом P1 удалён в Pipedrive: ссылка P2 снята, через 30 дней нет строк ни P1, ни P2', async () => {
    const p1 = await createContact(projectA)
    const p2 = await createContact(projectA)
    const pd1 = await linked(projectA, 'contact', p1)
    const pd2 = await linked(projectA, 'contact', p2)
    await mergeInPipedrive(projectA, p1, p2, pd2)
    // Удаление основного id P1 (trashLinked): копия в корзину, ссылки слитых в неё id снимаются
    // (unlinkAbsorbed), ссылка самого P1 остаётся.
    await h.owner
      .deleteFrom('external_link')
      .where('project_id', '=', projectA)
      .where('entity_type', '=', 'contact')
      .where('entity_id', '=', p1)
      .where('external_id', '<>', String(pd1))
      .execute()
    await trash(projectA, 'contact', p1)

    await purge(projectA)

    expect(await exists('contact', p1)).toBe(false)
    const left = await rows(projectA)
    expect(left).not.toContain(`contact:${pd1}`)
    expect(left).not.toContain(`contact:${pd2}`)
  })

  it('строку решает ссылка Pipedrive того же типа: ни организация с тем же номером, ни ссылка другого источника на живую запись её не держат', async () => {
    const contact = await createContact(projectA)
    const organization = await createOrganization(projectA)
    const gone = await createContact(projectA)
    const kept = await createContact(projectA)
    const shared = await linked(projectA, 'contact', contact)
    // Стёртая организация с тем же номером Pipedrive, что у живого контакта.
    await linked(projectA, 'organization', organization, shared)
    // Стёртый контакт; на его номер ещё ссылка не из Pipedrive — на живой контакт.
    const gonePd = await linked(projectA, 'contact', gone)
    await link(projectA, 'contact', kept, gonePd, 'intake')
    await trash(projectA, 'organization', organization)
    await trash(projectA, 'contact', gone)

    await purge(projectA)

    expect(await exists('organization', organization)).toBe(false)
    expect(await exists('contact', gone)).toBe(false)
    const left = await rows(projectA)
    expect(left).toContain(`contact:${shared}`)
    expect(left).not.toContain(`organization:${shared}`)
    expect(left).not.toContain(`contact:${gonePd}`)
  })

  it('окончательное удаление контакта из корзины вручную — его строк (и слитого в него id) нет сразу, чужая строка на месте', async () => {
    const gone = await createContact(projectA)
    const other = await createContact(projectA)
    const own = await linked(projectA, 'contact', gone)
    const absorbed = await linked(projectA, 'contact', other)
    await withProject(h.appDb, projectA, (trx) => relink(trx, 'contact', gone, absorbed))
    const keptPd = await linked(projectA, 'contact', other)
    // Ссылка не из Pipedrive у стираемого контакта на номер чужой строки — её не стирает.
    await link(projectA, 'contact', gone, keptPd, 'intake')
    await trash(projectA, 'contact', gone, false)

    const res = await admin.api('DELETE', `/v1/contacts/${gone}/permanent`, { project: projectA })

    expect(res.status).toBe(204)
    expect(await exists('contact', gone)).toBe(false)
    const left = await rows(projectA)
    expect(left).not.toContain(`contact:${own}`)
    expect(left).not.toContain(`contact:${absorbed}`)
    expect(left).toContain(`contact:${keptPd}`)
  })

  /** Сделка из лида Pipedrive: ссылка и строка вида `lead`; возвращает её строку. */
  async function leadDeal(): Promise<{ deal: string; row: string }> {
    const deal = await createDeal(projectA)
    const lead = ++pd
    await link(projectA, 'lead', deal, lead)
    await unmapped(projectA, 'lead', lead)
    return { deal, row: `lead:${lead}` }
  }

  it('сделка из лида стёрта очисткой — строки лида нет; живая сделка и та, что ждёт срока, свою держат', async () => {
    const [gone, waits, kept] = [await leadDeal(), await leadDeal(), await leadDeal()]
    await trash(projectA, 'deal', gone.deal)
    await trash(projectA, 'deal', waits.deal, false)

    await purge(projectA)

    expect(await exists('deal', gone.deal)).toBe(false)
    const left = await rows(projectA)
    expect(left).not.toContain(gone.row)
    expect(left).toEqual(expect.arrayContaining([waits.row, kept.row]))
  })

  it('сделку из лида стёрли вручную — строки лида нет сразу, чужая на месте', async () => {
    const [gone, kept] = [await leadDeal(), await leadDeal()]
    await trash(projectA, 'deal', gone.deal, false)

    const res = await admin.api('DELETE', `/v1/deals/${gone.deal}/permanent`, { project: projectA })

    expect(res.status).toBe(204)
    const left = await rows(projectA)
    expect(left).not.toContain(gone.row)
    expect(left).toContain(kept.row)
  })

  it('изоляция: очистка проекта А не трогает строку с тем же id Pipedrive в проекте Б', async () => {
    const shared = 777_001
    const orphan = 777_002
    const inA = await createContact(projectA)
    const inB = await createContact(projectB)
    await linked(projectA, 'contact', inA, shared)
    await linked(projectB, 'contact', inB, shared)
    // В Б запись тоже пролежала дольше срока, и есть строка без ссылки: стереть их может только
    // очистка проекта Б.
    await unmapped(projectB, 'contact', orphan)
    await trash(projectA, 'contact', inA)
    await trash(projectB, 'contact', inB)

    await purge(projectA)

    expect(await rows(projectA)).not.toContain(`contact:${shared}`)
    expect(await exists('contact', inB)).toBe(true)
    expect(await rows(projectB)).toEqual(
      expect.arrayContaining([`contact:${shared}`, `contact:${orphan}`]),
    )

    await purge(projectB)

    expect(await rows(projectB)).not.toContain(`contact:${shared}`)
    expect(await rows(projectB)).not.toContain(`contact:${orphan}`)
  })
})
