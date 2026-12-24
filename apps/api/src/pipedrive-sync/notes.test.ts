import { randomUUID } from 'node:crypto'
import { withProject } from '@alpi/db'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { noteTextFromInput } from '../notes/note-text.ts'
import type { NoteVersion, NoteView } from '../notes/notes.ts'
import { createPipedriveClient } from '../pipedrive-filters/client.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import {
  chooseProject,
  indexDeals,
  projectTargets,
  upsertContact,
  upsertOrganization,
} from './contacts.ts'
import { mergeLinked, upsertDeal } from './deals.ts'
import { syncDictionaries } from './dictionaries.ts'
import type { PdField } from './fields.ts'
import {
  convertNote,
  fetchNotes,
  NOTE_PIN_LIMIT,
  NOTE_SOURCE_TOO_LONG,
  NOTE_TEXT_INVALID,
  PENDING_IMAGES_TEXT,
  toNote,
  trashLinked,
  upsertNote,
} from './notes.ts'
import { setRoute } from './routes.ts'
import { type SyncedUser, upsertUser } from './users.ts'

// Заметки из Pipedrive (тикет crm-pipedrive-sync/14): HTML Pipedrive через те же функции, что
// запись заметки в API (общая очистка crm-pipedrive-look/45 и проверка картинок по файлам
// проекта), картинки — файлы CRM, проект — проект записи заметки. Pipedrive — поддельный fetch;
// данные выдуманные. Запись — ролью приложения. Тесты идут по порядку и продолжают состояние
// базы.

/**
 * Запуски общей очистки sanitizeNoteInput (@alpi/shared) — той же, что у маршрута заметок
 * (note-text.ts). Обёртка зовёт настоящую функцию.
 */
const sanitizeRuns = vi.hoisted(() => ({ count: 0 }))

vi.mock('@alpi/shared', async (importOriginal) => {
  const original = await importOriginal<typeof import('@alpi/shared')>()
  return {
    ...original,
    sanitizeNoteInput: (...args: Parameters<typeof original.sanitizeNoteInput>) => {
      sanitizeRuns.count += 1
      return original.sanitizeNoteInput(...args)
    },
  }
})

const PIPELINE_ALPI = 1
const PIPELINE_FRANCH = 2

/** Автор заметок; без email — не сопоставляется (UNKNOWN_USER). */
const PD_AUTHOR = 701
const PD_NO_EMAIL = 702

const T1 = '2025-03-01 08:00:00'
const T2 = '2025-04-02 09:30:00'
const T3 = '2025-05-03 10:45:00'
const T4 = '2025-06-04 11:00:00'
const T5 = '2025-07-05 12:15:00'

const at = (value: string) => new Date(`${value.replace(' ', 'T')}Z`).toISOString()
const iso = (value: Date | string | null) => (value === null ? null : new Date(value).toISOString())

const pipelines = [
  { id: PIPELINE_ALPI, name: 'Школа AI', order_nr: 1, is_deleted: false },
  { id: PIPELINE_FRANCH, name: 'Франч', order_nr: 2, is_deleted: false },
]
const stages = [
  { id: 11, pipeline_id: PIPELINE_ALPI, name: 'Новий', order_nr: 1 },
  { id: 21, pipeline_id: PIPELINE_FRANCH, name: 'Новий', order_nr: 1 },
]

/** Сделка Pipedrive v2: открытая в ALPI, ответственный — автор заметок. */
function deal(id: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    title: `Угода ${id}`,
    owner_id: PD_AUTHOR,
    creator_user_id: PD_AUTHOR,
    person_id: 901,
    org_id: null,
    pipeline_id: PIPELINE_ALPI,
    stage_id: 11,
    value: 100,
    currency: 'UAH',
    status: 'open',
    is_deleted: false,
    is_archived: false,
    archive_time: null,
    add_time: '2025-01-01T08:00:00Z',
    update_time: '2025-01-02T08:00:00Z',
    stage_change_time: null,
    won_time: null,
    lost_time: null,
    close_time: null,
    expected_close_date: null,
    lost_reason: null,
    custom_fields: {},
    ...extra,
  }
}

function person(id: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    name: `Особа ${id}`,
    first_name: 'Особа',
    last_name: String(id),
    owner_id: null,
    org_id: null,
    phones: [],
    emails: [],
    add_time: '2025-01-01T08:00:00Z',
    update_time: '2025-01-01T08:00:00Z',
    is_deleted: false,
    custom_fields: {},
    ...extra,
  }
}

function organization(id: number) {
  return {
    id,
    name: `ТОВ Вигадка ${id}`,
    owner_id: null,
    address: null,
    add_time: '2025-01-01T08:00:00Z',
    update_time: '2025-01-01T08:00:00Z',
    is_deleted: false,
    custom_fields: {},
  }
}

// 901 — в ALPI и во «Франче» (сделки 1001, 1002, 1006), с организацией 801 (там же); 902 — только
// во «Франче»; 903 — без сделок (ALPI); 802 — организация без сделок (ALPI).
const deals = [
  deal(1001, { org_id: 801 }),
  deal(1002, { pipeline_id: PIPELINE_FRANCH, stage_id: 21 }),
  deal(1003, { person_id: 902, pipeline_id: PIPELINE_FRANCH, stage_id: 21 }),
  deal(1006, { status: 'won', won_time: '2025-01-02T08:00:00Z' }),
]
const persons = [person(901, { org_id: 801 }), person(902), person(903)]
const organizations = [organization(801), organization(802)]

/** Заметка Pipedrive v1: автор PD_AUTHOR, создана T1, изменена T2. */
function note(id: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    user_id: PD_AUTHOR,
    deal_id: null,
    person_id: null,
    org_id: null,
    lead_id: null,
    content: `<p>Нотатка ${id}</p>`,
    add_time: T1,
    update_time: T2,
    active_flag: true,
    pinned_to_deal_flag: false,
    ...extra,
  }
}

const PD_FILE_URL = (id: number) => `https://alpicompany.pipedrive.com/api/v1/files/${id}/download`

let h: ApiHarness
let admin: SignedInUser
let alpi: string
let franch: string
const users = new Map<number, SyncedUser>()

const ctx = () => ({ db: h.appDb, users })

async function createProject(code: string): Promise<string> {
  const res = await admin.api('POST', '/projects', { body: { code, name: code } })
  expect(res.status).toBe(201)
  return ((await res.json()) as { id: string }).id
}

beforeAll(async () => {
  h = await startApiHarness('alpi_sync_notes_test')
  admin = await h.signIn('owner')
  alpi = await createProject('alpi')
  franch = await createProject('franch')
  await setRoute(h.appDb, { pipedrivePipelineId: PIPELINE_ALPI, projectCode: 'alpi' })
  await setRoute(h.appDb, { pipedrivePipelineId: PIPELINE_FRANCH, projectCode: 'franch' })
  await syncDictionaries(h.appDb, { pipelines, stages, activityTypes: [], products: [], deals })
  for (const user of [
    { id: PD_AUTHOR, email: 'pd-701@example.test', name: 'Менеджер 701', active: true },
    { id: PD_NO_EMAIL, email: null, name: 'Без email', active: true },
  ]) {
    const synced = await upsertUser(h.appDb, user)
    if (synced) users.set(synced.pipedriveId, synced)
  }
  const index = indexDeals(deals, persons)
  const partyCtx = { db: h.appDb, users, fields: new Map<string, PdField>(), labels: new Map() }
  for (const raw of organizations) {
    const targets = await projectTargets(h.appDb, 'organization', raw.id, index)
    await upsertOrganization(partyCtx, raw, targets)
  }
  for (const raw of persons) {
    await upsertContact(partyCtx, raw, await projectTargets(h.appDb, 'contact', raw.id, index))
  }
  for (const raw of deals) await upsertDeal({ ...partyCtx }, raw)
})

afterAll(async () => {
  await h?.stop()
})

/** id записи CRM по ссылке Pipedrive в проекте — служебной ролью. */
async function linked(entityType: string, externalId: number | string, projectId: string) {
  const row = await h.owner
    .selectFrom('external_link')
    .select('entity_id')
    .where('project_id', '=', projectId)
    .where('entity_type', '=', entityType)
    .where('source', '=', 'pipedrive')
    .where('external_id', '=', String(externalId))
    .executeTakeFirst()
  return row?.entity_id ?? null
}

async function linkedOrThrow(entityType: string, externalId: number, projectId: string) {
  const id = await linked(entityType, externalId, projectId)
  if (id === null) throw new Error(`нет ссылки ${entityType} ${externalId}`)
  return id
}

/** Копии заметки Pipedrive: проект → строка заметки (служебной ролью). */
async function noteCopies(pipedriveId: number) {
  const links = await h.owner
    .selectFrom('external_link')
    .select(['project_id', 'entity_id'])
    .where('entity_type', '=', 'note')
    .where('external_id', '=', String(pipedriveId))
    .execute()
  const copies = new Map<string, Awaited<ReturnType<typeof noteById>>>()
  for (const link of links) copies.set(link.project_id, await noteById(link.entity_id))
  return copies
}

async function noteById(id: string) {
  return h.owner.selectFrom('note').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
}

async function noteIn(pipedriveId: number, projectId: string) {
  const copy = (await noteCopies(pipedriveId)).get(projectId)
  if (!copy) throw new Error(`нет копии заметки ${pipedriveId}`)
  return copy
}

async function unmapped(pipedriveId: number) {
  return h.owner
    .selectFrom('pipedrive_unmapped')
    .select(['project_id', 'data'])
    .where('entity_type', '=', 'note')
    .where('entity_id', '=', String(pipedriveId))
    .execute()
}

async function openIssues(pipedriveId: number | string, entity = 'note') {
  const rows = await h.owner
    .selectFrom('pipedrive_issue')
    .select(['code', 'project_id', 'blocking'])
    .where('entity', '=', entity)
    .where('pipedrive_id', '=', String(pipedriveId))
    .where('resolved_at', 'is', null)
    .execute()
  return rows.map((r) => ({ code: r.code, project_id: r.project_id, blocking: r.blocking }))
}

async function noteCount() {
  const rows = await h.owner.selectFrom('note').select('id').execute()
  return rows.length
}

/** Файл записи прямо в базе и его ссылка `file` (как после переноса файла, тикет 20). */
async function transferFile(
  pdFileId: number,
  projectId: string,
  record: { deal_id?: string; contact_id?: string },
  contentType = 'image/png',
): Promise<string> {
  const id = randomUUID()
  await h.owner
    .insertInto('file')
    .values({
      id,
      project_id: projectId,
      ...record,
      name: contentType === 'application/pdf' ? 'договір.pdf' : 'схема.png',
      content_type: contentType,
      size: 100,
      storage_key: `${projectId}/${id}`,
      author_id: admin.id,
    })
    .execute()
  await h.owner
    .insertInto('external_link')
    .values({
      project_id: projectId,
      entity_type: 'file',
      entity_id: id,
      source: 'pipedrive',
      external_id: String(pdFileId),
    })
    .execute()
  return id
}

describe('преобразование', () => {
  it('поля заметки v1; active_flag = false — удалена', () => {
    const pd = toNote(note(1, { deal_id: 5, person_id: 0, org_id: null, lead_id: ' ' }))
    expect(pd).toMatchObject({
      pipedriveId: 1,
      authorPipedriveId: PD_AUTHOR,
      dealPipedriveId: 5,
      personPipedriveId: null,
      organizationPipedriveId: null,
      leadPipedriveId: null,
      content: '<p>Нотатка 1</p>',
      deleted: false,
      pinnedTo: { deal: false, lead: false, contact: false, organization: false },
    })
    expect([iso(pd.createdAt), iso(pd.updatedAt)]).toEqual([at(T1), at(T2)])
    expect(toNote(note(2, { active_flag: false })).deleted).toBe(true)
    // Флаги закрепления Pipedrive (тикет 25); нет флага — не закреплена.
    const flags = {
      pinned_to_deal_flag: true,
      pinned_to_lead_flag: false,
      pinned_to_person_flag: true,
      pinned_to_organization_flag: null,
    }
    expect(toNote(note(3, flags)).pinnedTo).toEqual({
      deal: true,
      lead: false,
      contact: true,
      organization: false,
    })
    expect(toNote(note(4, { pinned_to_lead_flag: true })).pinnedTo.lead).toBe(true)
    expect(toNote(note(5, { pinned_to_organization_flag: true })).pinnedTo.organization).toBe(true)
  })

  it('запись не той формы — ошибка без текста заметки', () => {
    expect(() => toNote({ id: 3, content: 'Секретний текст' })).toThrow(
      /^Pipedrive note: запись не той формы \(user_id\)$/,
    )
  })

  it('fetchNotes: все страницы GET /v1/notes с отбором', async () => {
    const seen: string[] = []
    const fetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input))
      seen.push(`${url.pathname}?${url.searchParams.get('updated_since')}`)
      const start = Number(url.searchParams.get('start'))
      const body = {
        success: true,
        data: [note(start + 1)],
        additional_data: { pagination: { more_items_in_collection: start === 0, next_start: 1 } },
      }
      return new Response(JSON.stringify(body), {
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof globalThis.fetch
    let now = 0
    const client = createPipedriveClient({
      token: 'vygadanyi-token-notes-0123456789',
      fetch,
      now: () => now,
      sleep: async (ms) => {
        now += ms
      },
    })
    const notes = await fetchNotes(client, { updated_since: '2025-01-01 00:00:00' })
    expect(notes.map((n) => (n as { id: number }).id)).toEqual([1, 2])
    expect(seen).toEqual(['/v1/notes?2025-01-01 00:00:00', '/v1/notes?2025-01-01 00:00:00'])
  })
})

describe('запись', () => {
  it('заметки сделки, контакта, организации — текст, автор, даты и привязка как в Pipedrive', async () => {
    const author = users.get(PD_AUTHOR)?.userId
    const writes = [
      await upsertNote(ctx(), note(5001, { deal_id: 1001, person_id: 901, org_id: 801 })),
      await upsertNote(ctx(), note(5002, { deal_id: 1002, person_id: 901 })),
      await upsertNote(ctx(), note(5003, { person_id: 901, org_id: 801 })),
      await upsertNote(ctx(), note(5004, { person_id: 902 })),
      await upsertNote(ctx(), note(5005, { org_id: 802 })),
    ]
    expect(writes.map((w) => w.map((x) => [x.projectId, x.outcome]))).toEqual([
      [[alpi, 'created']],
      [[franch, 'created']],
      [[alpi, 'created']],
      [[franch, 'created']],
      [[alpi, 'created']],
    ])

    // Сделка — к сделке, даже если у заметки есть контакт и организация (как в карточке).
    const dealNote = await noteIn(5001, alpi)
    expect(dealNote).toMatchObject({
      deal_id: await linkedOrThrow('deal', 1001, alpi),
      contact_id: null,
      organization_id: null,
      text: '<p>Нотатка 5001</p>',
      author_id: author,
      author_api_key_id: null,
      deleted_at: null,
    })
    expect([iso(dealNote.created_at), iso(dealNote.updated_at)]).toEqual([at(T1), at(T2)])
    expect((await noteIn(5002, franch)).deal_id).toBe(await linkedOrThrow('deal', 1002, franch))
    // Контакт с копиями в двух проектах — в ALPI; к контакту, не к организации.
    expect(await noteIn(5003, alpi)).toMatchObject({
      contact_id: await linkedOrThrow('contact', 901, alpi),
      deal_id: null,
      organization_id: null,
    })
    expect((await noteIn(5004, franch)).contact_id).toBe(
      await linkedOrThrow('contact', 902, franch),
    )
    expect((await noteIn(5005, alpi)).organization_id).toBe(
      await linkedOrThrow('organization', 802, alpi),
    )
    // Каждая заметка — одна копия, в одном проекте.
    for (const id of [5001, 5002, 5003, 5004, 5005]) expect((await noteCopies(id)).size).toBe(1)
    // Автор — участник проекта заметки.
    const members = await h.owner
      .selectFrom('project_member')
      .select('project_id')
      .where('user_id', '=', author ?? '')
      .execute()
    expect(members.map((m) => m.project_id).sort()).toEqual([alpi, franch].sort())
  })

  it('форматирование Pipedrive хранится той же разметкой, её отдаёт GET …/notes', async () => {
    const content =
      '<p><b>Жирний</b> <i>курсив</i> <u>підкреслений</u></p><ul><li>один</li><li>два</li></ul>' +
      '<p><a href="https://example.com/kurs">посилання</a><br>другий рядок</p>'
    await upsertNote(ctx(), note(5010, { deal_id: 1001, content }))
    const dealId = await linkedOrThrow('deal', 1001, alpi)
    expect((await noteIn(5010, alpi)).text).toBe(content)
    const res = await admin.api('GET', `/v1/deals/${dealId}/notes`, { project: alpi })
    expect(res.status).toBe(200)
    const { data } = (await res.json()) as { data: NoteView[] }
    expect(data.find((n) => n.text === content)).toBeDefined()
  })

  it('очистка — та же функция, что маршрут заметок: опасное удаляется, в pipedrive_unmapped не пишется', async () => {
    const content =
      '<p onclick="steal()">Текст<script>alert(1)</script></p>' +
      '<img src="x" onerror="alert(1)">' +
      '<a href="javascript:alert(1)">js</a> <a href="data:text/html,<b>x</b>">data</a>' +
      '<p style="color:red">стиль</p><iframe src="https://evil.example/"></iframe>' +
      '<object data="https://evil.example/x.swf"></object><svg><circle r="1"/></svg>' +
      '<img src="https://example.com/a.png">'
    sanitizeRuns.count = 0
    await upsertNote(ctx(), note(5011, { deal_id: 1001, content }))
    expect(sanitizeRuns.count).toBe(1)
    const text = (await noteIn(5011, alpi)).text
    for (const bad of [
      '<script',
      'alert',
      'onclick',
      'onerror',
      'javascript:',
      'data:',
      'style',
      '<iframe',
      '<object',
      '<svg',
      '<img',
      'example.com',
    ]) {
      expect(text).not.toContain(bad)
    }
    // Тот же результат, что у цепочки маршрута, и у записи заметки через API.
    const route = await withProject(h.appDb, alpi, (trx) => noteTextFromInput(trx, alpi, content))
    expect(text).toBe(route)
    const dealId = await linkedOrThrow('deal', 1001, alpi)
    const res = await admin.api('POST', `/v1/deals/${dealId}/notes`, {
      project: alpi,
      body: { text: content },
    })
    expect(res.status).toBe(201)
    expect(((await res.json()) as NoteView).text).toBe(text)
    expect(await unmapped(5011)).toEqual([])
  })

  it('картинки: файл перенесён — путь файла CRM; не перенесён — без img и исходный HTML до convertNote', async () => {
    const dealId = await linkedOrThrow('deal', 1001, alpi)
    const fileId = await transferFile(7001, alpi, { deal_id: dealId })
    await upsertNote(
      ctx(),
      note(5020, { deal_id: 1001, content: `<p>Схема</p><img src="${PD_FILE_URL(7001)}">` }),
    )
    expect((await noteIn(5020, alpi)).text).toBe(
      `<p>Схема</p><img src="/v1/deals/${dealId}/files/${fileId}">`,
    )
    expect(await unmapped(5020)).toEqual([])

    // Файл 7002 ещё не перенесён: заметка без картинки, исходный HTML — в pipedrive_unmapped.
    const content = `<p>Фото</p><img src='${PD_FILE_URL(7002)}' alt="фото">`
    await upsertNote(ctx(), note(5021, { deal_id: 1001, content }))
    expect((await noteIn(5021, alpi)).text).toBe('<p>Фото</p>')
    expect(await unmapped(5021)).toEqual([
      { project_id: alpi, data: { standard_fields: { content } } },
    ])
    // Только картинка — заметка с текстом-заглушкой.
    const onlyImage = `<img src="${PD_FILE_URL(7002)}">`
    await upsertNote(ctx(), note(5022, { person_id: 903, content: onlyImage }))
    expect((await noteIn(5022, alpi)).text).toBe(PENDING_IMAGES_TEXT)

    // Файл перенесли (тикет 20) — convertNote: img на месте, строка pipedrive_unmapped снята.
    const before = await noteIn(5021, alpi)
    const photoId = await transferFile(7002, alpi, { deal_id: dealId })
    expect(await convertNote(h.appDb, 5021)).toEqual([
      { projectId: alpi, id: before.id, outcome: 'updated' },
    ])
    const after = await noteIn(5021, alpi)
    expect(after.text).toBe(
      `<p>Фото</p><img src="/v1/deals/${dealId}/files/${photoId}" alt="фото">`,
    )
    expect(iso(after.updated_at)).toBe(iso(before.updated_at))
    expect(await unmapped(5021)).toEqual([])
    // Картинка контакта 903 — файл сделки ALPI: путь файла его записи, той же проверкой.
    await convertNote(h.appDb, 5022)
    expect((await noteIn(5022, alpi)).text).toBe(`<img src="/v1/deals/${dealId}/files/${photoId}">`)
    expect(await unmapped(5022)).toEqual([])
    // Повтор — ничего не меняет.
    expect(await convertNote(h.appDb, 5021)).toEqual([
      { projectId: alpi, id: before.id, outcome: 'unchanged' },
    ])
  })

  it('картинки: внешний адрес, файл CRM другого проекта, PDF — удалены той же проверкой, в pipedrive_unmapped не попали', async () => {
    const franchDeal = await linkedOrThrow('deal', 1002, franch)
    const foreign = await transferFile(7101, franch, { deal_id: franchDeal })
    const dealId = await linkedOrThrow('deal', 1001, alpi)
    await transferFile(7102, alpi, { deal_id: dealId }, 'application/pdf')
    const content =
      '<p>Картинки</p><img src="https://example.com/a.png">' +
      `<img src="/v1/deals/${franchDeal}/files/${foreign}">` +
      `<img src="${PD_FILE_URL(7101)}"><img src="${PD_FILE_URL(7102)}">`
    await upsertNote(ctx(), note(5030, { deal_id: 1001, content }))
    expect((await noteIn(5030, alpi)).text).toBe('<p>Картинки</p>')
    // 7101 перенесён в другой проект: в проекте заметки ссылки нет — ждёт перенос здесь.
    expect((await unmapped(5030)).map((r) => r.project_id)).toEqual([alpi])

    await upsertNote(
      ctx(),
      note(5031, {
        deal_id: 1001,
        content: `<p>Без чужих</p><img src="https://example.com/a.png"><img src="${PD_FILE_URL(7102)}">`,
      }),
    )
    expect((await noteIn(5031, alpi)).text).toBe('<p>Без чужих</p>')
    expect(await unmapped(5031)).toEqual([])
  })

  it('updated_at сделки не сдвигается, событий и журнала нет', async () => {
    const dealId = await linkedOrThrow('deal', 1003, franch)
    const before = await h.owner
      .selectFrom('deal')
      .select('updated_at')
      .where('id', '=', dealId)
      .executeTakeFirstOrThrow()
    const count = async (table: 'webhook_event' | 'change_log') =>
      (await h.owner.selectFrom(table).select('id').execute()).length
    const events = await count('webhook_event')
    const history = await count('change_log')
    await upsertNote(ctx(), note(5040, { deal_id: 1003 }))
    await upsertNote(ctx(), note(5040, { deal_id: 1003, update_time: T3, content: '<p>Нове</p>' }))
    const after = await h.owner
      .selectFrom('deal')
      .select('updated_at')
      .where('id', '=', dealId)
      .executeTakeFirstOrThrow()
    expect(iso(after.updated_at)).toBe(iso(before.updated_at))
    expect(iso(after.updated_at)).toBe('2025-01-02T08:00:00.000Z')
    expect(await count('webhook_event')).toBe(events)
    expect(await count('change_log')).toBe(history)
  })

  it('повтор — без дублей; старое update_time не перезаписывает, новое — меняет', async () => {
    const raw = note(5050, { deal_id: 1001, content: '<p>Перша</p>', update_time: T3 })
    await upsertNote(ctx(), raw)
    const count = await noteCount()
    expect(await upsertNote(ctx(), raw)).toEqual([
      { projectId: alpi, id: (await noteIn(5050, alpi)).id, outcome: 'unchanged' },
    ])
    await upsertNote(ctx(), { ...raw, content: '<p>Стара</p>', update_time: T2 })
    expect(await noteCount()).toBe(count)
    expect((await noteIn(5050, alpi)).text).toBe('<p>Перша</p>')
    // Та же версия с другим текстом — тоже не перезаписывает.
    await upsertNote(ctx(), { ...raw, content: '<p>Та сама версія</p>' })
    expect((await noteIn(5050, alpi)).text).toBe('<p>Перша</p>')

    const id = (await noteIn(5050, alpi)).id
    await upsertNote(ctx(), { ...raw, content: '<p>Друга</p>', update_time: T4 })
    const updated = await noteIn(5050, alpi)
    expect([updated.id, updated.text, iso(updated.updated_at), iso(updated.created_at)]).toEqual([
      id,
      '<p>Друга</p>',
      at(T4),
      at(T1),
    ])
    expect(await noteCount()).toBe(count)
  })

  it('сделка или контакт сменились в том же проекте — та же копия (id, закрепление, история); организация — новая копия', async () => {
    const dealCtx = { db: h.appDb, users, fields: new Map<string, PdField>() }
    await upsertDeal(dealCtx, deal(1010, { status: 'won', won_time: '2025-01-02T08:00:00Z' }))
    await upsertNote(ctx(), note(5060, { deal_id: 1001 }))
    const old = await noteIn(5060, alpi)
    // Закрепление и история правок заметки — служебной ролью, как если бы их поставил CRM.
    await h.owner
      .updateTable('note')
      .set({ pinned_at: new Date(at(T2)) })
      .where('id', '=', old.id)
      .execute()
    await h.owner
      .insertInto('change_log')
      .values({
        project_id: alpi,
        actor_id: admin.id,
        entity_type: 'note',
        entity_id: old.id,
        field: 'text',
        before: JSON.stringify('<p>Було</p>'),
        after: JSON.stringify(old.text),
      })
      .execute()
    const history = () =>
      h.owner.selectFrom('change_log').select('id').where('entity_id', '=', old.id).execute()
    const count = await noteCount()

    // Другая сделка — UPDATE той же копии; закреплена и там — время закрепления прежнее.
    await upsertNote(
      ctx(),
      note(5060, { deal_id: 1010, update_time: T3, pinned_to_deal_flag: true }),
    )
    const toDeal = await noteIn(5060, alpi)
    expect([toDeal.id, toDeal.deal_id, iso(toDeal.pinned_at)]).toEqual([
      old.id,
      await linkedOrThrow('deal', 1010, alpi),
      at(T2),
    ])
    // Контакт вместо сделки — тоже UPDATE.
    await upsertNote(ctx(), note(5060, { person_id: 903, update_time: T4 }))
    const toContact = await noteIn(5060, alpi)
    expect([toContact.id, toContact.deal_id, toContact.contact_id]).toEqual([
      old.id,
      null,
      await linkedOrThrow('contact', 903, alpi),
    ])
    expect(await history()).toHaveLength(1)
    expect(await noteCount()).toBe(count)

    // Организация: права на её столбец у роли приложения нет — новая копия, ссылка на неё.
    await upsertNote(ctx(), note(5060, { org_id: 802, update_time: T5 }))
    const toOrganization = await noteIn(5060, alpi)
    expect(toOrganization.id).not.toBe(old.id)
    expect(toOrganization.organization_id).toBe(await linkedOrThrow('organization', 802, alpi))
    expect(iso(toOrganization.created_at)).toBe(at(T1))
    expect(await noteCount()).toBe(count)
  })

  it('сделку перенесли в другой проект — та же версия заметки доделывает перенос', async () => {
    await upsertNote(ctx(), note(5070, { deal_id: 1006, update_time: T2 }))
    const old = await noteIn(5070, alpi)
    // Сделка ушла во «Франч»: в ALPI её копия в корзине, во «Франче» — новая.
    await upsertDeal(
      { db: h.appDb, users, fields: new Map() },
      deal(1006, {
        status: 'won',
        won_time: '2025-01-02T08:00:00Z',
        pipeline_id: PIPELINE_FRANCH,
        stage_id: 21,
        update_time: '2025-02-01T08:00:00Z',
      }),
    )
    // Старая версия ничего не делает.
    const stale = await upsertNote(ctx(), note(5070, { deal_id: 1006, update_time: T1 }))
    expect(stale.map((w) => w.outcome)).toEqual(['unchanged'])
    expect((await noteCopies(5070)).size).toBe(1)

    const writes = await upsertNote(ctx(), note(5070, { deal_id: 1006, update_time: T2 }))
    expect(writes.map((w) => [w.projectId, w.outcome])).toEqual([
      [franch, 'created'],
      [alpi, 'trashed'],
    ])
    expect((await noteIn(5070, franch)).deal_id).toBe(await linkedOrThrow('deal', 1006, franch))
    expect((await noteById(old.id)).deleted_at).not.toBeNull()
    // Повтор — без изменений.
    const again = await upsertNote(ctx(), note(5070, { deal_id: 1006, update_time: T2 }))
    expect(again.map((w) => [w.projectId, w.outcome])).toEqual([
      [franch, 'unchanged'],
      [alpi, 'unchanged'],
    ])

    // Сделку вернули в ALPI: та же версия заметки возвращает копию ALPI из корзины, копия
    // «Франча» (у сделки в корзине) — в корзину.
    const franchCopy = await noteIn(5070, franch)
    await upsertDeal(
      { db: h.appDb, users, fields: new Map() },
      deal(1006, {
        status: 'won',
        won_time: '2025-01-02T08:00:00Z',
        update_time: '2025-03-01T08:00:00Z',
      }),
    )
    const back = await upsertNote(ctx(), note(5070, { deal_id: 1006, update_time: T2 }))
    expect(back).toEqual([
      { projectId: alpi, id: old.id, outcome: 'updated' },
      { projectId: franch, id: franchCopy.id, outcome: 'trashed' },
    ])
    const restored = await noteById(old.id)
    expect([restored.deleted_at, restored.deal_id, iso(restored.updated_at)]).toEqual([
      null,
      await linkedOrThrow('deal', 1006, alpi),
      at(T2),
    ])
    expect((await noteById(franchCopy.id)).deleted_at).not.toBeNull()
  })

  it('сделки слили в том же проекте — та же версия заметки переходит к копии победителя', async () => {
    const dealCtx = { db: h.appDb, users, fields: new Map<string, PdField>() }
    for (const id of [1007, 1008]) {
      await upsertDeal(dealCtx, deal(id, { status: 'won', won_time: '2025-01-02T08:00:00Z' }))
    }
    await upsertNote(ctx(), note(5140, { deal_id: 1007 }))
    const old = await noteIn(5140, alpi)
    const count = await noteCount()
    await mergeLinked(h.appDb, 1007, 1008)
    const writes = await upsertNote(ctx(), note(5140, { deal_id: 1007 }))
    const moved = await noteIn(5140, alpi)
    expect(writes).toEqual([{ projectId: alpi, id: moved.id, outcome: 'updated' }])
    expect(moved.deal_id).toBe(await linkedOrThrow('deal', 1008, alpi))
    expect(moved.deal_id).not.toBe(old.deal_id)
    expect(iso(moved.updated_at)).toBe(at(T2))
    expect(await noteCount()).toBe(count)
    // Повтор — без изменений.
    expect((await upsertNote(ctx(), note(5140, { deal_id: 1007 }))).map((w) => w.outcome)).toEqual([
      'unchanged',
    ])
  })

  it('записи нет в проекте — PENDING_LINK, заметка не попадает в проект другой своей записи', async () => {
    const count = await noteCount()
    // Сделки 1999 ещё нет; контакт 901 есть в ALPI — туда заметка сделки не идёт.
    expect(await upsertNote(ctx(), note(5080, { deal_id: 1999, person_id: 901 }))).toEqual([
      { projectId: null, id: null, outcome: 'blocked' },
    ])
    // Персоны 997 нет нигде и организации у заметки нет.
    expect(await upsertNote(ctx(), note(5081, { person_id: 997 }))).toEqual([
      { projectId: null, id: null, outcome: 'blocked' },
    ])
    expect(await noteCount()).toBe(count)
    expect(await openIssues(5080)).toEqual([
      { code: 'PENDING_LINK', project_id: null, blocking: true },
    ])
    expect(await openIssues(5081)).toEqual([
      { code: 'PENDING_LINK', project_id: null, blocking: true },
    ])

    // Сделка пришла — следующий проход досвязывает, проблема закрыта.
    await upsertDeal({ db: h.appDb, users, fields: new Map() }, deal(1999, { status: 'won' }))
    const writes = await upsertNote(ctx(), note(5080, { deal_id: 1999, person_id: 901 }))
    expect(writes.map((w) => [w.projectId, w.outcome])).toEqual([[alpi, 'created']])
    expect(await openIssues(5080)).toEqual([])
  })

  it('контакт и организация: проект контакта; живой копии контакта нет — организации', async () => {
    // Контакт 902 только во «Франче», организация 802 — только в ALPI: к контакту, во «Франч».
    const toContact = await upsertNote(ctx(), note(5083, { person_id: 902, org_id: 802 }))
    expect(toContact.map((w) => [w.projectId, w.outcome])).toEqual([[franch, 'created']])
    expect((await noteIn(5083, franch)).contact_id).toBe(
      await linkedOrThrow('contact', 902, franch),
    )
    // Персоны 998 нет ни в одном проекте — к организации, в её проект.
    const toOrganization = await upsertNote(ctx(), note(5084, { person_id: 998, org_id: 802 }))
    expect(toOrganization.map((w) => [w.projectId, w.outcome])).toEqual([[alpi, 'created']])
    expect(await noteIn(5084, alpi)).toMatchObject({
      organization_id: await linkedOrThrow('organization', 802, alpi),
      contact_id: null,
    })
    // Персона может появиться: заметка записана, но ждёт её — досвязывание перенесёт к контакту.
    expect(await openIssues(5084)).toEqual([
      { code: 'PENDING_LINK', project_id: null, blocking: false },
    ])
  })

  it('выбор проекта: ALPI среди кандидатов при любом их порядке, иначе первый', async () => {
    const other = randomUUID()
    expect(await chooseProject(h.appDb, [alpi, franch])).toBe(alpi)
    expect(await chooseProject(h.appDb, [franch, alpi])).toBe(alpi)
    expect(await chooseProject(h.appDb, [franch, other])).toBe(franch)
    expect(await chooseProject(h.appDb, [other, franch])).toBe(other)
    expect(await chooseProject(h.appDb, [franch])).toBe(franch)
    expect(await chooseProject(h.appDb, [])).toBeNull()
  })

  it('заглушка — только когда без ждущих картинок текст пуст; длинный текст — NOTE_TEXT_INVALID', async () => {
    const count = await noteCount()
    const content = `<p>${'я'.repeat(100_001)}</p><img src="${PD_FILE_URL(7301)}">`
    expect(
      (await upsertNote(ctx(), note(5150, { deal_id: 1001, content }))).map((w) => w.outcome),
    ).toEqual(['blocked'])
    expect(await noteCount()).toBe(count)
    expect(await openIssues(5150)).toEqual([
      { code: NOTE_TEXT_INVALID, project_id: alpi, blocking: true },
    ])
    expect(await unmapped(5150)).toEqual([])
  })

  it('заметка в 100 000 знаков и таблица — пишутся целиком', async () => {
    const content = `<p>${'я'.repeat(100_000 - '<p></p>'.length)}</p>`
    await upsertNote(ctx(), note(5151, { deal_id: 1001, content }))
    expect((await noteIn(5151, alpi)).text).toBe(content)
    const table = '<table><tr><td>Артикул</td><td>AL-1</td></tr></table>'
    await upsertNote(ctx(), note(5152, { deal_id: 1001, content: table }))
    expect((await noteIn(5152, alpi)).text).toBe(table)
    expect([...(await openIssues(5151)), ...(await openIssues(5152))]).toEqual([])
  })

  it('таблица, которую вырезала прежняя загрузка: та же версия возвращает её один раз; правку в CRM — нет', async () => {
    const table = '<table><tr><td>Артикул</td><td>AL-1</td></tr></table>'
    const raw = note(5153, { deal_id: 1001, content: `<p>Замір</p>${table}` })
    await upsertNote(ctx(), raw)
    const before = await noteIn(5153, alpi)
    const strip = (set: { updated_at?: Date }) =>
      h.owner
        .updateTable('note')
        .set({ text: '<p>Замір</p>', ...set })
        .where('id', '=', before.id)
        .execute()
    await strip({ updated_at: before.updated_at })
    for (const outcome of ['updated', 'unchanged']) {
      expect((await upsertNote(ctx(), raw)).map((w) => w.outcome)).toEqual([outcome])
      expect(await noteIn(5153, alpi)).toEqual(before)
    }
    await strip({ updated_at: new Date() })
    await upsertNote(ctx(), raw)
    expect((await noteIn(5153, alpi)).text).toBe('<p>Замір</p>')
  })

  it('вход длиннее 300 000 символов, который очистка сокращает (картинка data:), — пишется', async () => {
    const big = `<img src="data:image/png;base64,${'A'.repeat(310_000)}">`
    await upsertNote(ctx(), note(5160, { deal_id: 1001, content: `<p>Текст</p>${big}` }))
    expect((await noteIn(5160, alpi)).text).toBe('<p>Текст</p>')
    expect(await openIssues(5160)).toEqual([])

    // Плюс картинка, ждущая перенос: исходный HTML длиннее предела не хранится — проблема.
    const pending = `<p>Текст</p>${big}<img src="${PD_FILE_URL(7302)}">`
    await upsertNote(ctx(), note(5161, { deal_id: 1001, content: pending }))
    expect((await noteIn(5161, alpi)).text).toBe('<p>Текст</p>')
    expect(await unmapped(5161)).toEqual([])
    expect(await openIssues(5161)).toEqual([
      { code: NOTE_SOURCE_TOO_LONG, project_id: alpi, blocking: false },
    ])
    // Новая версия без неё — проблема закрыта.
    await upsertNote(ctx(), note(5161, { deal_id: 1001, update_time: T3 }))
    expect(await openIssues(5161)).toEqual([])
  })

  it('адрес файла Pipedrive вне img (iframe) — не картинка: исходный HTML не хранится', async () => {
    const content = `<p>Вкладка</p><iframe src="${PD_FILE_URL(7303)}"></iframe>`
    await upsertNote(ctx(), note(5170, { deal_id: 1001, content }))
    expect((await noteIn(5170, alpi)).text).toBe('<p>Вкладка</p>')
    expect(await unmapped(5170)).toEqual([])
  })

  it('сделка заметки в корзине — не связь (PENDING_LINK)', async () => {
    const count = await noteCount()
    await upsertDeal(
      { db: h.appDb, users, fields: new Map() },
      deal(1999, { status: 'won', is_deleted: true, update_time: '2025-02-01T08:00:00Z' }),
    )
    expect(await upsertNote(ctx(), note(5082, { deal_id: 1999 }))).toEqual([
      { projectId: null, id: null, outcome: 'blocked' },
    ])
    expect(await noteCount()).toBe(count)
  })

  it('автора нельзя сопоставить — UNKNOWN_USER, заметка не пишется', async () => {
    const count = await noteCount()
    const writes = await upsertNote(ctx(), note(5090, { deal_id: 1001, user_id: PD_NO_EMAIL }))
    expect(writes.map((w) => w.outcome)).toEqual(['blocked'])
    expect(await noteCount()).toBe(count)
    expect(await openIssues(PD_NO_EMAIL, 'user')).toEqual([
      { code: 'UNKNOWN_USER', project_id: null, blocking: true },
    ])
  })

  it('текст после очистки пуст — NOTE_TEXT_INVALID; новая версия с текстом её закрывает', async () => {
    const count = await noteCount()
    const empty = note(5100, { deal_id: 1001, content: '<img src="https://example.com/a.png">' })
    expect((await upsertNote(ctx(), empty)).map((w) => w.outcome)).toEqual(['blocked'])
    expect(await noteCount()).toBe(count)
    expect(await openIssues(5100)).toEqual([
      { code: NOTE_TEXT_INVALID, project_id: alpi, blocking: true },
    ])
    expect(await unmapped(5100)).toEqual([])
    // Старая версия проблему не закрывает.
    await upsertNote(ctx(), { ...empty, update_time: T1 })
    expect(await openIssues(5100)).toHaveLength(1)
    await upsertNote(ctx(), { ...empty, content: '<p>Текст</p>', update_time: T3 })
    expect((await noteIn(5100, alpi)).text).toBe('<p>Текст</p>')
    expect(await openIssues(5100)).toEqual([])
  })

  it('проблема в проекте без копии закрывается, когда заметка записана в другом проекте', async () => {
    const empty = note(5105, { person_id: 902, content: '<p> </p>' })
    await upsertNote(ctx(), empty)
    expect(await openIssues(5105)).toEqual([
      { code: NOTE_TEXT_INVALID, project_id: franch, blocking: true },
    ])
    const writes = await upsertNote(ctx(), {
      ...empty,
      person_id: 903,
      content: '<p>Є</p>',
      update_time: T3,
    })
    expect(writes.map((w) => [w.projectId, w.outcome])).toEqual([[alpi, 'created']])
    expect(await openIssues(5105)).toEqual([])
    // Удаление закрывает проблемы во всех проектах.
    await upsertNote(ctx(), { ...empty, update_time: T4 })
    expect(await openIssues(5105)).toEqual([
      { code: NOTE_TEXT_INVALID, project_id: franch, blocking: true },
    ])
    await upsertNote(ctx(), { ...empty, active_flag: false, update_time: T5 })
    expect(await openIssues(5105)).toEqual([])
  })

  it('удаление в Pipedrive — корзина; старая живая версия не возвращает, новая — возвращает', async () => {
    await upsertNote(ctx(), note(5110, { deal_id: 1001, update_time: T2 }))
    const id = (await noteIn(5110, alpi)).id
    expect(
      await upsertNote(ctx(), note(5110, { deal_id: 1001, active_flag: false, update_time: T3 })),
    ).toEqual([{ projectId: alpi, id, outcome: 'trashed' }])
    const trashed = await noteById(id)
    expect([trashed.deleted_at !== null, trashed.deleted_by, iso(trashed.updated_at)]).toEqual([
      true,
      null,
      at(T3),
    ])
    await upsertNote(ctx(), note(5110, { deal_id: 1001, update_time: T2 }))
    expect((await noteById(id)).deleted_at).not.toBeNull()
    await upsertNote(ctx(), note(5110, { deal_id: 1001, update_time: T4, content: '<p>Знову</p>' }))
    const back = await noteById(id)
    expect([back.deleted_at, back.text, iso(back.updated_at)]).toEqual([
      null,
      '<p>Знову</p>',
      at(T4),
    ])
    expect((await noteCopies(5110)).size).toBe(1)

    // Ночная сверка (тикет 16): удаление по id без записи; копия новее времени удаления цела.
    expect(await trashLinked(h.appDb, 5110, new Date(at(T3)))).toEqual([])
    expect(await trashLinked(h.appDb, 5110, new Date(at(T5)))).toEqual([alpi])
    expect(iso((await noteById(id)).updated_at)).toBe(at(T5))
    expect(await trashLinked(h.appDb, 5110)).toEqual([])
    expect(await trashLinked(h.appDb, 5999)).toEqual([])
  })

  // Правка и удаление человеком (тикет crm-deals/30, пункт 7).
  describe('заметку исправил или удалил человек', () => {
    const notePath = async (id: string) =>
      `/v1/deals/${await linkedOrThrow('deal', 1001, alpi)}/notes/${id}`
    const edit = async (id: string, text: string) => {
      const res = await admin.api('PUT', await notePath(id), { project: alpi, body: { text } })
      expect(res.status, await res.clone().text()).toBe(200)
      return (await res.json()) as NoteView
    }
    const history = (id: string) =>
      h.owner
        .selectFrom('change_log')
        .select(['actor_id', 'before', 'after'])
        .where('entity_type', '=', 'note')
        .where('entity_id', '=', id)
        .where('field', '=', 'text')
        .orderBy('occurred_at')
        .execute()

    it('правка: та же и прежняя версия её не перезаписывают, более новая — да, текст человека в истории', async () => {
      const raw = note(5130, { deal_id: 1001, content: '<p>З Pipedrive</p>', update_time: T3 })
      await upsertNote(ctx(), raw)
      const { id, author_id } = await noteIn(5130, alpi)
      expect(author_id).not.toBe(admin.id)
      expect(await edit(id, '<p>Виправив людина</p>')).toMatchObject({
        authorId: author_id,
        editedByName: 'Власник',
      })

      for (const version of [T2, T3, T5]) {
        await upsertNote(ctx(), { ...raw, update_time: version })
        const row = await noteIn(5130, alpi)
        expect([row.id, row.text, row.edited_by], version).toEqual([
          id,
          '<p>Виправив людина</p>',
          admin.id,
        ])
      }

      const later = '2099-01-01 00:00:00'
      await upsertNote(ctx(), { ...raw, content: '<p>Нова з Pipedrive</p>', update_time: later })
      expect(await noteIn(5130, alpi)).toMatchObject({
        id,
        text: '<p>Нова з Pipedrive</p>',
        edited_at: null,
        edited_by: null,
      })
      expect(await history(id)).toEqual([
        { actor_id: admin.id, before: '<p>З Pipedrive</p>', after: '<p>Виправив людина</p>' },
        { actor_id: null, before: '<p>Виправив людина</p>', after: '<p>Нова з Pipedrive</p>' },
      ])
      // Обычная новая версия поверх текста Pipedrive истории не пишет.
      await upsertNote(ctx(), { ...raw, content: '<p>Ще</p>', update_time: '2099-02-01 00:00:00' })
      expect(await history(id)).toHaveLength(2)
    })

    it('исправленную заметку перенос картинок не переписывает, исходный HTML снимается', async () => {
      const content = `<p>Фото</p><img src="${PD_FILE_URL(7130)}">`
      await upsertNote(ctx(), note(5131, { deal_id: 1001, content }))
      const { id } = await noteIn(5131, alpi)
      await edit(id, '<p>Без фото</p>')
      await transferFile(7130, alpi, { deal_id: await linkedOrThrow('deal', 1001, alpi) })
      expect(await convertNote(h.appDb, 5131)).toEqual([
        { projectId: alpi, id, outcome: 'unchanged' },
      ])
      expect((await noteIn(5131, alpi)).text).toBe('<p>Без фото</p>')
      expect(await unmapped(5131)).toEqual([])
    })

    it('удаление: та же версия не возвращает ни из корзины, ни после её очистки; новая — возвращает', async () => {
      const raw = note(5132, { deal_id: 1001, update_time: T3 })
      await upsertNote(ctx(), raw)
      const { id } = await noteIn(5132, alpi)
      const path = await notePath(id)
      expect((await admin.api('DELETE', path, { project: alpi })).status).toBe(204)
      expect(await noteById(id)).toMatchObject({ deleted_by: admin.id })
      const same = [{ projectId: alpi, id, outcome: 'unchanged' }]
      expect(await upsertNote(ctx(), raw)).toEqual(same)
      expect((await noteById(id)).deleted_at).not.toBeNull()

      expect((await admin.api('DELETE', `${path}/permanent`, { project: alpi })).status).toBe(204)
      const count = await noteCount()
      for (const version of [T2, T3]) {
        expect(await upsertNote(ctx(), { ...raw, update_time: version })).toEqual([
          { projectId: alpi, id: null, outcome: 'unchanged' },
        ])
      }
      expect(await noteCount()).toBe(count)

      await upsertNote(ctx(), { ...raw, update_time: T4 })
      const back = await noteIn(5132, alpi)
      expect([back.id === id, back.deleted_at, iso(back.updated_at)]).toEqual([false, null, at(T4)])
    })

    it('сохранили без правки — время прежнее, и правка из Pipedrive, сделанная раньше, ложится', async () => {
      const raw = note(5133, { deal_id: 1001, content: '<p>Той самий</p>', update_time: T3 })
      await upsertNote(ctx(), raw)
      const { id } = await noteIn(5133, alpi)
      expect(await edit(id, '<p>Той самий</p>')).toMatchObject({ updatedAt: at(T3) })
      await upsertNote(ctx(), { ...raw, content: '<p>З Pipedrive</p>', update_time: T4 })
      expect(await noteIn(5133, alpi)).toMatchObject({ id, text: '<p>З Pipedrive</p>' })
    })

    // Смена организации или автора в Pipedrive — новая строка заметки: история правок идёт за ней.
    describe('новая строка заметки', () => {
      const YEAR = (year: number) => `${year}-01-01 00:00:00`
      const pathOf = async (type: 'deal' | 'organization', record: number, id: string) =>
        `/v1/${type}s/${await linkedOrThrow(type, record, alpi)}/notes/${id}`
      const save = async (user: SignedInUser, path: string, text: string) => {
        const res = await user.api('PUT', path, { project: alpi, body: { text } })
        expect(res.status, await res.clone().text()).toBe(200)
      }
      const versions = async (path: string) => {
        const res = await admin.api('GET', `${path}/history`, { project: alpi })
        expect(res.status, await res.clone().text()).toBe(200)
        return ((await res.json()) as { data: NoteVersion[] }).data
      }
      const texts = async (path: string) =>
        (await versions(path)).map(({ text, changedByName }) => [text, changedByName])

      it('две правки людей, затем версия с другой организацией — все тексты, время и авторы на месте', async () => {
        const raw = note(5140, { org_id: 801, content: '<p>Перший</p>' })
        await upsertNote(ctx(), raw)
        const { id } = await noteIn(5140, alpi)
        const colleague = await h.signIn()
        await h.addMember(alpi, colleague.id, 'head')
        await h.owner
          .updateTable('user')
          .set({ name: 'Колега' })
          .where('id', '=', colleague.id)
          .execute()
        const path = await pathOf('organization', 801, id)
        await save(admin, path, '<p>Другий</p>')
        await save(colleague, path, '<p>Третій</p>')
        const before = await versions(path)
        expect(before).toHaveLength(2)

        await upsertNote(ctx(), {
          ...raw,
          org_id: 802,
          content: '<p>З Pipedrive</p>',
          update_time: YEAR(2099),
        })
        const moved = await noteIn(5140, alpi)
        expect(moved.id).not.toBe(id)
        const after = await versions(await pathOf('organization', 802, moved.id))
        expect(after.map(({ text, changedByName }) => [text, changedByName])).toEqual([
          ['<p>Третій</p>', null],
          ['<p>Другий</p>', 'Колега'],
          ['<p>Перший</p>', 'Власник'],
        ])
        expect(after.slice(1).map((version) => version.changedAt)).toEqual(
          before.map((version) => version.changedAt),
        )
      })

      it('правка, поверх неё новая версия, затем ещё одна с другой организацией — текст человека цел', async () => {
        const raw = note(5141, { org_id: 801, content: '<p>Перший</p>' })
        await upsertNote(ctx(), raw)
        const { id } = await noteIn(5141, alpi)
        await save(admin, await pathOf('organization', 801, id), '<p>Від людини</p>')
        await upsertNote(ctx(), { ...raw, content: '<p>Нова</p>', update_time: YEAR(2099) })
        expect(await noteIn(5141, alpi)).toMatchObject({ id, edited_at: null })

        await upsertNote(ctx(), {
          ...raw,
          org_id: 802,
          content: '<p>Ще новіша</p>',
          update_time: YEAR(2100),
        })
        const moved = await noteIn(5141, alpi)
        expect(moved.id).not.toBe(id)
        expect(await texts(await pathOf('organization', 802, moved.id))).toEqual([
          ['<p>Від людини</p>', null],
          ['<p>Перший</p>', 'Власник'],
        ])
      })

      it('заметка ушла в другой проект и вернулась от другого автора — тексты прежней копии целы', async () => {
        const synced = await upsertUser(h.appDb, {
          id: 704,
          email: 'pd-704@example.test',
          name: 'Менеджер 704',
          active: true,
        })
        if (synced) users.set(synced.pipedriveId, synced)
        const dealCtx = { db: h.appDb, users, fields: new Map<string, PdField>() }
        await upsertDeal(dealCtx, deal(1014))
        const raw = note(5142, { deal_id: 1014, content: '<p>Перший</p>' })
        await upsertNote(ctx(), raw)
        const { id } = await noteIn(5142, alpi)
        await save(admin, await pathOf('deal', 1014, id), '<p>Від людини</p>')

        await upsertDeal(
          dealCtx,
          deal(1014, {
            pipeline_id: PIPELINE_FRANCH,
            stage_id: 21,
            update_time: '2025-02-01T08:00:00Z',
          }),
        )
        const away = { ...raw, content: '<p>У Франчі</p>', update_time: YEAR(2099) }
        expect((await upsertNote(ctx(), away)).map((w) => [w.projectId, w.outcome])).toEqual([
          [franch, 'created'],
          [alpi, 'trashed'],
        ])
        // Прежняя копия — в корзине целиком, вместе с историей.
        expect((await noteById(id)).deleted_at).not.toBeNull()
        expect(await history(id)).toHaveLength(1)

        await upsertDeal(dealCtx, deal(1014, { update_time: '2025-03-01T08:00:00Z' }))
        await upsertNote(ctx(), {
          ...raw,
          user_id: 704,
          content: '<p>Повернулась</p>',
          update_time: YEAR(2100),
        })
        const back = await noteIn(5142, alpi)
        expect([back.id === id, back.deleted_at]).toEqual([false, null])
        expect(await texts(await pathOf('deal', 1014, back.id))).toEqual([
          ['<p>Від людини</p>', null],
          ['<p>Перший</p>', 'Власник'],
        ])
      })
    })
  })

  it('изоляция: ALPI не видит заметок и исходного HTML «Франча», и наоборот', async () => {
    const franchDeal = await linkedOrThrow('deal', 1002, franch)
    await upsertNote(
      ctx(),
      note(5120, {
        deal_id: 1002,
        content: `<p>Франч</p><img src="${PD_FILE_URL(7999)}">`,
      }),
    )
    const franchNote = await noteIn(5120, franch)
    expect(franchNote.deal_id).toBe(franchDeal)
    const seenFrom = (projectId: string) =>
      withProject(h.appDb, projectId, async (trx) => ({
        notes: (await trx.selectFrom('note').select('id').execute()).map((n) => n.id),
        unmapped: (
          await trx
            .selectFrom('pipedrive_unmapped')
            .select('entity_id')
            .where('entity_type', '=', 'note')
            .execute()
        ).map((r) => r.entity_id),
      }))
    const fromAlpi = await seenFrom(alpi)
    expect(fromAlpi.notes).not.toContain(franchNote.id)
    expect(fromAlpi.unmapped).not.toContain('5120')
    const fromFranch = await seenFrom(franch)
    expect(fromFranch.notes).toContain(franchNote.id)
    expect(fromFranch.unmapped).toContain('5120')
    expect(fromFranch.notes).not.toContain((await noteIn(5001, alpi)).id)
    const res = await admin.api('GET', `/v1/deals/${franchDeal}/notes`, { project: alpi })
    expect(res.status).toBe(404)
  })
})

// Закреплённые заметки (тикет crm-pipedrive-sync/25): флаг закрепления записи, к которой заметка
// привязана в CRM, → note.pinned_at; время — update_time заметки. Не больше 100 у записи.
describe('закрепление', () => {
  /** Время закрепления копии заметки в проекте (ISO) или null. */
  const pinnedAt = async (pipedriveId: number, projectId = alpi) =>
    iso((await noteIn(pipedriveId, projectId)).pinned_at)

  /** Живые закреплённые заметки сделки. */
  async function pinnedOf(dealId: string) {
    const rows = await h.owner
      .selectFrom('note')
      .select('id')
      .where('deal_id', '=', dealId)
      .where('deleted_at', 'is', null)
      .where('pinned_at', 'is not', null)
      .execute()
    return rows.length
  }

  it('закреплена на сделке, контакте, организации, лиде — pinned_at = update_time; без флага своей записи — null', async () => {
    await upsertNote(
      ctx(),
      note(5201, { deal_id: 1001, update_time: T3, pinned_to_deal_flag: true }),
    )
    await upsertNote(ctx(), note(5202, { person_id: 903, pinned_to_person_flag: true }))
    await upsertNote(ctx(), note(5203, { org_id: 802, pinned_to_organization_flag: true }))
    await upsertNote(ctx(), note(5204, { deal_id: 1001 }))
    // Заметка сделки, закреплённая в Pipedrive только на персоне и организации, — в CRM она у
    // сделки и там не закреплена; заметка контакта с флагом сделки — тоже.
    const otherFlags = { pinned_to_person_flag: true, pinned_to_organization_flag: true }
    await upsertNote(ctx(), note(5205, { deal_id: 1001, person_id: 903, ...otherFlags }))
    await upsertNote(ctx(), note(5206, { person_id: 903, pinned_to_deal_flag: true }))
    expect([
      await pinnedAt(5201),
      await pinnedAt(5202),
      await pinnedAt(5203),
      await pinnedAt(5204),
      await pinnedAt(5205),
      await pinnedAt(5206),
    ]).toEqual([at(T3), at(T2), at(T2), null, null, null])

    // Лид (ссылка `lead` на сделку, тикет 17): закрепление — флаг лида, а не сделки.
    const dealId = await linkedOrThrow('deal', 1001, alpi)
    const lead = 'a1b2c3d4-0000-4000-8000-000000000025'
    await h.owner
      .insertInto('external_link')
      .values({
        project_id: alpi,
        entity_type: 'lead',
        entity_id: dealId,
        source: 'pipedrive',
        external_id: lead,
      })
      .execute()
    await upsertNote(ctx(), note(5207, { lead_id: lead, pinned_to_lead_flag: true }))
    await upsertNote(ctx(), note(5208, { lead_id: lead, pinned_to_deal_flag: true }))
    expect([await pinnedAt(5207), await pinnedAt(5208)]).toEqual([at(T2), null])

    // Пункт приёмки 15: закреплённые заметки сделки отдаёт API — те же, что в Pipedrive.
    const res = await admin.api('GET', `/v1/deals/${dealId}/notes?pinned=true`, { project: alpi })
    expect(res.status).toBe(200)
    const { data } = (await res.json()) as { data: NoteView[] }
    const onDeal = (await noteIn(5201, alpi)).id
    expect(data.map((n) => n.id).sort()).toEqual([onDeal, (await noteIn(5207, alpi)).id].sort())
    expect(data.find((n) => n.id === onDeal)?.pinnedAt).toBe(at(T3))
  })

  it('открепили в Pipedrive — null, повтор и старая версия ничего не меняют; правка закреплённой — время прежнее', async () => {
    const pinned = { deal_id: 1001, pinned_to_deal_flag: true }
    await upsertNote(ctx(), note(5211, { ...pinned, update_time: T2 }))
    // Новая версия, по-прежнему закреплена: закрепление не сдвигается.
    await upsertNote(ctx(), note(5211, { ...pinned, update_time: T3, content: '<p>Правка</p>' }))
    expect(await pinnedAt(5211)).toBe(at(T2))

    const unpinned = note(5211, { deal_id: 1001, update_time: T4 })
    await upsertNote(ctx(), unpinned)
    expect(await pinnedAt(5211)).toBeNull()
    const id = (await noteIn(5211, alpi)).id
    expect(await upsertNote(ctx(), unpinned)).toEqual([
      { projectId: alpi, id, outcome: 'unchanged' },
    ])
    await upsertNote(ctx(), note(5211, { ...pinned, update_time: T3 }))
    expect(await pinnedAt(5211)).toBeNull()

    // Закрепили снова — время закрепления — update_time новой версии.
    await upsertNote(ctx(), note(5211, { ...pinned, update_time: T5 }))
    expect(await pinnedAt(5211)).toBe(at(T5))
  })

  it('закрепление и открепление: updated_at сделки не сдвигается, событий и журнала нет', async () => {
    const dealId = await linkedOrThrow('deal', 1003, franch)
    const dealTime = async () =>
      iso(
        (
          await h.owner
            .selectFrom('deal')
            .select('updated_at')
            .where('id', '=', dealId)
            .executeTakeFirstOrThrow()
        ).updated_at,
      )
    const before = await dealTime()
    const count = async (table: 'webhook_event' | 'change_log') =>
      (await h.owner.selectFrom(table).select('id').execute()).length
    const events = await count('webhook_event')
    const history = await count('change_log')
    const raw = note(5212, { deal_id: 1003, pinned_to_deal_flag: true, update_time: T2 })
    await upsertNote(ctx(), raw)
    expect(await pinnedAt(5212, franch)).toBe(at(T2))
    await upsertNote(ctx(), { ...raw, pinned_to_deal_flag: false, update_time: T3 })
    expect(await pinnedAt(5212, franch)).toBeNull()
    await upsertNote(ctx(), { ...raw, update_time: T4 })
    expect(await pinnedAt(5212, franch)).toBe(at(T4))
    expect(await dealTime()).toBe(before)
    expect(await count('webhook_event')).toBe(events)
    expect(await count('change_log')).toBe(history)
  })

  it('смена автора или организации — новая копия, закрепление переходит к ней', async () => {
    const synced = await upsertUser(h.appDb, {
      id: 703,
      email: 'pd-703@example.test',
      name: 'Менеджер 703',
      active: true,
    })
    if (synced) users.set(synced.pipedriveId, synced)

    await upsertNote(ctx(), note(5220, { deal_id: 1001, pinned_to_deal_flag: true }))
    const old = await noteIn(5220, alpi)
    await upsertNote(
      ctx(),
      note(5220, { deal_id: 1001, user_id: 703, pinned_to_deal_flag: true, update_time: T3 }),
    )
    const byAuthor = await noteIn(5220, alpi)
    expect([byAuthor.id === old.id, iso(byAuthor.pinned_at)]).toEqual([false, at(T2)])

    await upsertNote(ctx(), note(5221, { person_id: 903, pinned_to_person_flag: true }))
    const onContact = await noteIn(5221, alpi)
    await upsertNote(
      ctx(),
      note(5221, { org_id: 802, pinned_to_organization_flag: true, update_time: T3 }),
    )
    const onOrganization = await noteIn(5221, alpi)
    expect([onOrganization.id === onContact.id, iso(onOrganization.pinned_at)]).toEqual([
      false,
      at(T2),
    ])
    // У новой записи не закреплена — не переходит.
    await upsertNote(ctx(), note(5221, { person_id: 903, update_time: T4 }))
    expect(await pinnedAt(5221)).toBeNull()
  })

  it('больше 100 у записи — первые 100 по времени, остальные ждут с не блокирующей проблемой', async () => {
    const minute = (m: number) =>
      new Date(Date.UTC(2025, 7, 1, 0, m)).toISOString().replace('T', ' ').slice(0, 19)
    const dealCtx = { db: h.appDb, users, fields: new Map<string, PdField>() }
    await upsertDeal(dealCtx, deal(1020, { status: 'won', won_time: '2025-01-02T08:00:00Z' }))
    const dealId = await linkedOrThrow('deal', 1020, alpi)
    const pin = (id: number, m: number, extra: Record<string, unknown> = {}) =>
      upsertNote(
        ctx(),
        note(id, { deal_id: 1020, pinned_to_deal_flag: true, update_time: minute(m), ...extra }),
      )
    const waiting = [{ code: NOTE_PIN_LIMIT, project_id: alpi, blocking: false }]

    for (let i = 1; i <= 100; i++) await pin(6000 + i, i)
    expect(await pinnedOf(dealId)).toBe(100)

    // Сто первая, закреплённая позже всех, — ждёт.
    await pin(6101, 200)
    expect(await pinnedAt(6101)).toBeNull()
    expect(await openIssues(6101)).toEqual(waiting)
    // Закреплённая раньше всех вытесняет самую позднюю из ста.
    await pin(6102, 0)
    expect([await pinnedAt(6102), await pinnedAt(6100)]).toEqual([at(minute(0)), null])
    expect(await openIssues(6100)).toEqual(waiting)
    await pin(6103, 250)
    expect(await pinnedOf(dealId)).toBe(100)

    // Открепили одну из ста — место занимает самая ранняя из ждущих, её проблема закрыта.
    await pin(6050, 300, { pinned_to_deal_flag: false })
    expect([await pinnedAt(6050), await pinnedAt(6100), await pinnedAt(6101)]).toEqual([
      null,
      at(minute(100)),
      null,
    ])
    expect(await openIssues(6100)).toEqual([])
    expect(await openIssues(6101)).toEqual(waiting)

    // Удалили в Pipedrive — место освобождает корзина.
    await pin(6001, 400, { active_flag: false })
    expect(await pinnedAt(6101)).toBe(at(minute(200)))
    expect(await openIssues(6101)).toEqual([])

    // Заметка ушла к другой сделке — место у прежней освобождается.
    await pin(6002, 500, { deal_id: 1010 })
    expect(await pinnedAt(6103)).toBe(at(minute(250)))
    expect(await openIssues(6103)).toEqual([])
    expect(await pinnedOf(dealId)).toBe(100)

    // Ждущую открепили в Pipedrive — больше не ждёт: проблема закрыта, место ей не достаётся.
    await pin(6104, 600)
    expect(await openIssues(6104)).toEqual(waiting)
    await pin(6104, 700, { pinned_to_deal_flag: false })
    expect(await openIssues(6104)).toEqual([])
    await pin(6003, 800, { pinned_to_deal_flag: false })
    expect([await pinnedAt(6104), await pinnedOf(dealId)]).toEqual([null, 99])

    // Повтор той же версии — без изменений.
    const id = (await noteIn(6103, alpi)).id
    expect(await pin(6103, 250)).toEqual([{ projectId: alpi, id, outcome: 'unchanged' }])
    expect(await pinnedAt(6103)).toBe(at(minute(250)))

    // Заметка CRM без ссылки Pipedrive, закреплённая в CRM: считается в пределе, но синхронизация
    // её не открепляет, даже когда заметка Pipedrive закреплена раньше неё.
    const crmPinned = new Date(at(minute(900)))
    const crmNote = await h.owner
      .insertInto('note')
      .values({
        project_id: alpi,
        deal_id: dealId,
        text: '<p>Закріплена в CRM</p>',
        author_id: admin.id,
        pinned_at: crmPinned,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    expect(await pinnedOf(dealId)).toBe(100)
    await pin(6106, 850)
    expect(iso((await noteById(crmNote.id)).pinned_at)).toBe(crmPinned.toISOString())
    expect([await pinnedAt(6106), await pinnedOf(dealId)]).toEqual([null, 100])
    expect(await openIssues(6106)).toEqual(waiting)
  }, 120_000)

  it('счёт предела — под рекомендательной блокировкой записи, той же, что закрепление в API', async () => {
    const dealId = await linkedOrThrow('deal', 1001, alpi)
    // Другая транзакция держит блокировку записи (общую: исключительная запись синхронизации её ждёт).
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    let locked = () => {}
    const lockTaken = new Promise<void>((resolve) => {
      locked = resolve
    })
    const holder = h.owner.transaction().execute(async (trx) => {
      await sql`select pg_advisory_xact_lock_shared(hashtextextended(${`note_pin:${dealId}`}, 0))`.execute(
        trx,
      )
      locked()
      await released
    })
    await lockTaken
    let settled = false
    const write = upsertNote(
      ctx(),
      note(5230, { deal_id: 1001, pinned_to_deal_flag: true, update_time: T3 }),
    ).finally(() => {
      settled = true
    })
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(settled).toBe(false)
    release()
    await holder
    await write
    expect(await pinnedAt(5230)).toBe(at(T3))
  })
})
