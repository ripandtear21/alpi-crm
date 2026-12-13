import { randomInt } from 'node:crypto'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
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

  it('ссылка после объединения ведёт на живую копию — строка остаётся, хотя проигравшая стёрта', async () => {
    // Объединение в Pipedrive (mergeLinked, pipedrive-sync/contacts.ts): ссылка id проигравшей
    // переведена на копию победителя, проигравшая — в корзину без ссылок.
    const winner = await createContact(projectA)
    const loser = await createContact(projectA)
    const winnerPd = await linked(projectA, 'contact', winner)
    const loserPd = ++pd
    await link(projectA, 'contact', winner, loserPd)
    await unmapped(projectA, 'contact', loserPd)
    await trash(projectA, 'contact', loser)

    await purge(projectA)

    expect(await exists('contact', loser)).toBe(false)
    expect(await rows(projectA)).toEqual(
      expect.arrayContaining([`contact:${winnerPd}`, `contact:${loserPd}`]),
    )
  })

  it('строку решает ссылка Pipedrive того же типа: ни организация с тем же номером, ни ссылка другого источника её не стирают', async () => {
    const contact = await createContact(projectA)
    const organization = await createOrganization(projectA)
    const other = await createContact(projectA)
    const shared = await linked(projectA, 'contact', contact)
    // Стёртая организация с тем же номером Pipedrive, что у живого контакта.
    await linked(projectA, 'organization', organization, shared)
    // Стёртый контакт со ссылкой не из Pipedrive на тот же номер.
    await link(projectA, 'contact', other, shared, 'intake')
    await trash(projectA, 'organization', organization)
    await trash(projectA, 'contact', other)

    await purge(projectA)

    expect(await exists('organization', organization)).toBe(false)
    expect(await exists('contact', other)).toBe(false)
    const left = await rows(projectA)
    expect(left).toContain(`contact:${shared}`)
    expect(left).not.toContain(`organization:${shared}`)
  })

  it('изоляция: очистка проекта А не трогает строку с тем же id Pipedrive в проекте Б', async () => {
    const shared = 777_001
    const inA = await createContact(projectA)
    const inB = await createContact(projectB)
    await linked(projectA, 'contact', inA, shared)
    await linked(projectB, 'contact', inB, shared)
    // В Б запись тоже пролежала дольше срока: стереть её может только очистка проекта Б.
    await trash(projectA, 'contact', inA)
    await trash(projectB, 'contact', inB)

    await purge(projectA)

    expect(await rows(projectA)).not.toContain(`contact:${shared}`)
    expect(await exists('contact', inB)).toBe(true)
    expect(await rows(projectB)).toContain(`contact:${shared}`)

    await purge(projectB)

    expect(await rows(projectB)).not.toContain(`contact:${shared}`)
  })
})
