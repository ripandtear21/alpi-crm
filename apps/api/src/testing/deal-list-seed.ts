import { fullPermissions, type RolePermissions } from '@alpi/shared'
import { expect } from 'vitest'
import { phoneRow } from '../contacts/phones.ts'
import { type SignedInUser, startApiHarness } from './api-harness.ts'
import { createRole } from './api-key.ts'

// Только для тестов: проект со сделками, у которых видимость контакта разная (тикет
// crm-filters/43). Все четыре читателя видят все сделки, а контакты — по-разному, поэтому
// чужой телефон, email или заявка, попавшие в ответ, — утечка. Имена, номера и адреса выдуманные.

export interface SeedRegistration {
  webinar?: string
  utmSource?: string
  utmMedium?: string
  utmCampaign?: string
  utmContent?: string
  utmTerm?: string
  createdAt?: string
  /** Контакт заявки, если не основной контакт сделки. */
  contact?: string
}

export interface SeedDeal {
  title: string
  owner: string | null
  contact: string
  projectId?: string
  registrations?: SeedRegistration[]
  /** Названия товаров по порядку строк; одинаковое название — тот же товар. */
  products?: string[]
  expectedCloseDate?: string
}

export async function startDealList(dbName: string) {
  const h = await startApiHarness(dbName)
  const admin = await h.signIn('owner')
  /** Охват контактов «свои», сделок — «все». */
  const own = await h.signIn()
  /** Охват контактов «команда»: руководит командой, где состоит `mate`. */
  const team = await h.signIn()
  const mate = await h.signIn()
  /** Сделки видит все, а права смотреть контакты нет. */
  const blind = await h.signIn()
  const project = (await h.createProject(admin, 'Список угод')).id
  const otherProject = (await h.createProject(admin, 'Інший проєкт')).id

  const permissions = (change: (p: RolePermissions) => void) => {
    const p = fullPermissions()
    change(p)
    return p
  }
  for (const [user, role] of [
    [own, permissions((p) => (p.scopes.contacts = { read: 'own', write: 'own' }))],
    [team, permissions((p) => (p.scopes.contacts = { read: 'team', write: 'team' }))],
    [mate, permissions((p) => (p.scopes.contacts = { read: 'own', write: 'own' }))],
    [blind, permissions((p) => (p.actions.contacts = []))],
  ] as const) {
    await h.owner
      .insertInto('project_member')
      .values({
        project_id: project,
        user_id: user.id,
        role_id: await createRole(h, project, role),
      })
      .execute()
  }
  await h.addTeam(project, 'Команда', team.id, [mate.id])

  /** Воронка, этап и источник заявок проекта. */
  const places = new Map<string, { pipeline: string; stage: string; source: string }>()
  for (const [index, id] of [project, otherProject].entries()) {
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: id, code: `dl${index}`, name: 'Продажі', position: 90 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: id, pipeline_id: pipeline.id, name: 'Новий лід', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const source = await h.owner
      .insertInto('intake_source')
      .values({
        project_id: id,
        name: 'Вебінари',
        pipeline_id: pipeline.id,
        key_hash: String(index).padStart(64, 'e'),
        key_prefix: 'alpi_src_dls',
        created_by: admin.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    places.set(id, { pipeline: pipeline.id, stage: stage.id, source: source.id })
  }
  const placeOf = (id: string) => {
    const place = places.get(id)
    if (!place) throw new Error(`нет проекта ${id}`)
    return place
  }

  let counter = 0

  /** Контакт с номерами и адресами; основной — первый. */
  async function contact(seed: {
    createdBy: string
    phones?: string[]
    emails?: string[]
    projectId?: string
  }): Promise<string> {
    const projectId = seed.projectId ?? project
    const { id } = await h.owner
      .insertInto('contact')
      .values({
        project_id: projectId,
        first_name: `Клієнт ${++counter}`,
        created_by: seed.createdBy,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const row = { project_id: projectId, contact_id: id }
    for (const [i, phone] of (seed.phones ?? []).entries()) {
      await h.owner
        .insertInto('contact_phone')
        .values({ ...row, ...phoneRow(phone), is_primary: i === 0 })
        .execute()
    }
    for (const [i, email] of (seed.emails ?? []).entries()) {
      await h.owner
        .insertInto('contact_email')
        .values({ ...row, email, is_primary: i === 0 })
        .execute()
    }
    return id
  }

  const products = new Map<string, string>()

  async function productId(projectId: string, name: string): Promise<string> {
    const key = `${projectId} ${name}`
    const known = products.get(key)
    if (known) return known
    const { id } = await h.owner
      .insertInto('product')
      .values({ project_id: projectId, name })
      .returning('id')
      .executeTakeFirstOrThrow()
    products.set(key, id)
    return id
  }

  async function deal(seed: SeedDeal): Promise<string> {
    const projectId = seed.projectId ?? project
    const place = placeOf(projectId)
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: projectId,
        title: seed.title,
        pipeline_id: place.pipeline,
        stage_id: place.stage,
        amount: 100,
        currency: 'EUR',
        owner_id: seed.owner,
        primary_contact_id: seed.contact,
        expected_close_date: seed.expectedCloseDate ?? null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    for (const r of seed.registrations ?? []) {
      await h.owner
        .insertInto('registration')
        .values({
          project_id: projectId,
          intake_source_id: place.source,
          event_id: `event-${++counter}`,
          contact_id: r.contact ?? seed.contact,
          deal_id: id,
          webinar: r.webinar ?? null,
          utm_source: r.utmSource ?? null,
          utm_medium: r.utmMedium ?? null,
          utm_campaign: r.utmCampaign ?? null,
          utm_content: r.utmContent ?? null,
          utm_term: r.utmTerm ?? null,
          ...(r.createdAt ? { created_at: r.createdAt } : {}),
        })
        .execute()
    }
    for (const [i, name] of (seed.products ?? []).entries()) {
      await h.owner
        .insertInto('deal_product')
        .values({
          project_id: projectId,
          deal_id: id,
          product_id: await productId(projectId, name),
          quantity: 1,
          unit_price: 10,
          created_at: new Date(Date.UTC(2026, 10, 1, 10, i)).toISOString(),
        })
        .execute()
    }
    return id
  }

  /** Ответ `GET /v1<path>` текстом; статус не тот — тест красный. */
  async function text(user: SignedInUser, path: string, status = 200): Promise<string> {
    const res = await user.api('GET', `/v1${path}`, { project })
    const body = await res.text()
    expect(res.status, `${path}: ${body}`).toBe(status)
    return body
  }

  const json = async <T>(user: SignedInUser, path: string, status = 200): Promise<T> =>
    JSON.parse(await text(user, path, status)) as T

  return {
    h,
    admin,
    own,
    team,
    mate,
    blind,
    project,
    otherProject,
    pipeline: placeOf(project).pipeline,
    contact,
    deal,
    text,
    json,
  }
}

export type DealList = Awaited<ReturnType<typeof startDealList>>
