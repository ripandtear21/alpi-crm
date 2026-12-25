import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type FieldGroupAccess,
  fullPermissions,
  type RolePermissions,
  type UnacceptedValue,
} from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createApp } from '../app.ts'
import { runPoll } from '../pipedrive-sync/poll.ts'
import { runReconcile } from '../pipedrive-sync/reconcile.ts'
import { setRoute } from '../pipedrive-sync/routes.ts'
import { fakePipedrive } from '../pipedrive-sync/testing/fake-pipedrive.ts'
import { syncOptions } from '../pipedrive-sync/testing/load-bench.ts'
import { type Bench, files, loaded, move, projectOf } from '../pipedrive-sync/testing/moved-deal.ts'
import {
  BIG,
  BOOKING_FIELD,
  DEAL,
  LEAD,
  LINE,
  ORGANIZATION,
  PERSON,
  SECTIONS,
  SOURCE_FIELD,
  START_FIELD,
  TASK,
  UNKNOWN_FIELD,
  unacceptedFiles,
  unacceptedState,
} from '../pipedrive-sync/testing/unaccepted-data.ts'
import {
  type ApiHarness,
  type SignedInUser,
  startApiHarness,
  type Target,
} from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'

// Блок «Из Pipedrive» карточек (тикет crm-pipedrive-sync/45) поверх настоящей загрузки: что лежит в
// `pipedrive_unmapped`, что из этого отдаёт API и кому. Настоящий PostgreSQL (API ходит ролью
// приложения) против поддельного Pipedrive, данные выдуманные. Тесты идут по порядку: переезд сделки и
// окончательное удаление сделки из лида — последними.

vi.setConfig({ testTimeout: 120_000 })

type Type = 'deals' | 'contacts' | 'organizations' | 'tasks'
type Caller = SignedInUser | KeyClient

let h: ApiHarness
let base: Bench
let app: Target
let admin: SignedInUser
let alpi: string
let franch: string
/** id записей ALPI: сделка, сделка из лида, контакт, организация, задача. */
let ids: Record<'deal' | 'lead' | 'contact' | 'organization' | 'task', string>
let groups: Record<string, string>

beforeAll(async () => {
  h = await startApiHarness('alpi_test_from_pipedrive')
  const projects = await h.owner
    .insertInto('project')
    .values([
      { code: 'alpi', name: 'ALPI' },
      { code: 'franch', name: 'Франч' },
    ])
    .returning(['id', 'code'])
    .execute()
  await setRoute(h.owner, { pipedrivePipelineId: 1, projectCode: 'alpi' })
  await setRoute(h.owner, { pipedrivePipelineId: 2, projectCode: 'franch' })
  admin = await h.signIn('owner')
  for (const { id } of projects) await h.addMember(id, admin.id, 'admin')
  const fake = fakePipedrive()
  unacceptedState(fake)
  const archive = mkdtempSync(join(tmpdir(), 'pipedrive-unaccepted-'))
  const own = { owner: h.owner, app: h.appDb, appUrl: h.appUrl, archive, projects, fake }
  unacceptedFiles(own)
  base = await loaded(own)
  alpi = projectOf(base, 'alpi')
  franch = projectOf(base, 'franch')
  ids = {
    deal: await recordId(alpi, 'deal', DEAL),
    lead: await recordId(alpi, 'lead', LEAD),
    contact: await recordId(alpi, 'contact', PERSON),
    organization: await recordId(alpi, 'organization', ORGANIZATION),
    task: await recordId(alpi, 'task', TASK),
  }
  const fields = await h.owner
    .selectFrom('field_definition')
    .select(['name_uk', 'group_id'])
    .where('project_id', '=', alpi)
    .execute()
  groups = Object.fromEntries(fields.map((field) => [field.name_uk, field.group_id]))
  app = createApp({ auth: h.auth, db: h.appDb, storage: base.storage })
}, 180_000)

afterAll(async () => {
  await h?.stop()
})

async function recordId(project: string, type: string, id: number | string): Promise<string> {
  const row = await h.owner
    .selectFrom('external_link')
    .select('entity_id')
    .where('project_id', '=', project)
    .where('source', '=', 'pipedrive')
    .where('entity_type', '=', type)
    .where('external_id', '=', String(id))
    .executeTakeFirstOrThrow()
  return row.entity_id
}

/** Раздел `section` строки `pipedrive_unmapped` заменён на `value`, пока идёт `check`. */
async function withSection(
  [type, id]: readonly [type: string, id: number],
  section: string,
  value: unknown,
  check: () => Promise<void>,
): Promise<void> {
  const row = h.owner
    .updateTable('pipedrive_unmapped')
    .where('project_id', '=', alpi)
    .where('entity_type', '=', type)
    .where('entity_id', '=', String(id))
  const { data } = await h.owner
    .selectFrom('pipedrive_unmapped')
    .select('data')
    .where('project_id', '=', alpi)
    .where('entity_type', '=', type)
    .where('entity_id', '=', String(id))
    .executeTakeFirstOrThrow()
  await row.set({ data: JSON.stringify({ ...data, [section]: value }) }).execute()
  try {
    await check()
  } finally {
    await row.set({ data: JSON.stringify(data) }).execute()
  }
}

/** У записи CRM `record` есть и ссылки Pipedrive `external`, пока идёт `check`. */
async function withLinks(
  type: string,
  record: string,
  external: readonly string[],
  check: () => Promise<void>,
): Promise<void> {
  await h.owner
    .insertInto('external_link')
    .values(
      external.map((external_id) => ({
        project_id: alpi,
        entity_type: type,
        entity_id: record,
        source: 'pipedrive',
        external_id,
      })),
    )
    .execute()
  try {
    await check()
  } finally {
    await h.owner
      .deleteFrom('external_link')
      .where('project_id', '=', alpi)
      .where('entity_type', '=', type)
      .where('external_id', 'in', [...external])
      .execute()
  }
}

/** В запись CRM `record` влита ещё и запись Pipedrive `id` со строкой `data`, пока идёт `check`. */
async function withMerged(
  [type, record]: readonly [type: string, record: string],
  id: string,
  data: Record<string, unknown>,
  check: () => Promise<void>,
): Promise<void> {
  await h.owner
    .insertInto('pipedrive_unmapped')
    .values({
      project_id: alpi,
      entity_type: type,
      entity_id: id,
      data: JSON.stringify(data),
    })
    .execute()
  try {
    await withLinks(type, record, [id], check)
  } finally {
    await h.owner.deleteFrom('pipedrive_unmapped').where('entity_id', '=', id).execute()
  }
}

const get = (who: Caller, type: Type, id: string, project = alpi) =>
  who.call(app, 'GET', `/v1/${type}/${id}/from-pipedrive`, { project })

async function items(who: Caller, type: Type, id: string, project = alpi) {
  const res = await get(who, type, id, project)
  const text = await res.text()
  expect(res.status, text).toBe(200)
  return JSON.parse(text) as UnacceptedValue[]
}

const refused = async (who: Caller, type: Type, id: string, project = alpi) => {
  const res = await get(who, type, id, project)
  return { status: res.status, code: (await problemOf(res)).code }
}

/** Длинное значение — тремя первыми знаками и длиной. */
const short = (text: string) => (text.length > 40 ? `${text.slice(0, 3)}…${text.length}` : text)

/** Строки блока одной строкой каждая: что, значение, подпись, причина. */
const lines = (values: readonly UnacceptedValue[]) =>
  values
    .map(({ kind, field, name, key, value, label, reason, size }) => {
      const what = [kind === 'field' ? null : kind, name, key, field].filter(
        (part) => part !== null,
      )
      const said = [value === null ? null : short(value), label && `(${label})`, size]
      return `${what.join(' ')}: ${said.filter((part) => part !== null).join(' ')} — ${reason}`
    })
    .sort()

const shown = async (who: Caller, type: Type, id: string, project = alpi) =>
  lines(await items(who, type, id, project))

/** Участник проекта с правами `change` поверх полных. */
async function member(
  change: (permissions: RolePermissions) => void,
  project = alpi,
): Promise<SignedInUser> {
  const permissions = fullPermissions()
  change(permissions)
  const user = await h.signIn()
  const role_id = await createRole(h, project, permissions)
  await h.owner
    .insertInto('project_member')
    .values({ project_id: project, user_id: user.id, role_id })
    .execute()
  return user
}

const UNKNOWN = `custom ${UNKNOWN_FIELD}`

const DEAL_STANDARD = [
  'title: ДДД…300 — too_long',
  'value: -5 — out_of_range',
  'expected_close_date: 20265-01-10 — bad_date',
]
const DEAL_CUSTOM = [
  'custom Джерело угоди: 99 — unknown_option',
  'custom Дата старту: 20265-01-10 — bad_date',
]
const DEAL_PRODUCTS = [
  'product Курс product_variation_id: 77 — no_field',
  'product Курс is_enabled:  — disabled_line',
  'product Курс quantity: 0 — out_of_range',
  'product Курс item_price: -5 — negative_price',
  'product Курс discount: 150 % — out_of_range',
  'product Курс tax: 200 % (inclusive) — out_of_range',
  'product Курс comments: ккк…5001 — too_long',
]
const DEAL_FILES = [
  `file відео.mp4: ${BIG} — file_too_large`,
  'file таблиця.gsheet: (dropbox) 100 — file_no_url',
  // Файл заметки сделки.
  `file запис.mp3: ${BIG} — file_too_large`,
]
const DEAL_UNKNOWN = `${UNKNOWN}: без поля — no_field`
const DEAL_LINES = [...DEAL_STANDARD, ...DEAL_CUSTOM, ...DEAL_PRODUCTS, ...DEAL_FILES]

const CONTACT_LINES = [
  'name: ІІІ…150 — too_long',
  'phones: +380501112233 (home) — phone_label',
  'phones: немає (other) — bad_phone',
  'phones: уточнити — bad_phone',
  'phones: +380500000019 (mobile) — phone_limit',
  'emails: не пошта — bad_email',
  'job_title: ППП…300 — too_long',
  'birthday: 0000-00-00 — bad_date',
  `file паспорт.tiff: ${BIG} — file_too_large`,
]

const TASK_LINES = [
  'subject: ЗЗЗ…300 — too_long',
  'due_date: 20265-03-10 — bad_date',
  'due_time: 10:00 — bad_time',
  'duration: 00:30 — bad_time',
  'priority: 264 — unknown_priority',
  'note: ннн…100001 — too_long',
  'location: ммм…1001 — too_long',
]

describe('блок «Из Pipedrive»: каждый раздел', () => {
  it('разделы лежат в базе в том виде, в каком их пишет загрузка', async () => {
    const { rows } = await sql<{ record: string; data: unknown }>`
      select entity_type || '/' || entity_id as record, data from pipedrive_unmapped
      where project_id = ${alpi}::uuid and data <> '{}'::jsonb
    `.execute(h.owner)
    expect(Object.fromEntries(rows.map((row) => [row.record, row.data]))).toEqual(SECTIONS)
  })

  it('сделка: поля, свои поля, строка товара, файлы её и её заметки; принятой брони нет', async () => {
    const found = await items(admin, 'deals', ids.deal)
    expect(lines(found)).toEqual([...DEAL_LINES, DEAL_UNKNOWN].sort())
    expect(JSON.stringify(found)).not.toContain(BOOKING_FIELD)
    // Ключ Pipedrive называется, только если поля в CRM нет.
    expect(JSON.stringify(found)).not.toContain(SOURCE_FIELD)
    expect(JSON.stringify(found)).not.toContain(START_FIELD)
  })

  it('сделка из лида: поля лида, которым в сделке нет места', async () => {
    expect(await shown(admin, 'deals', ids.lead)).toEqual(
      [
        'title: ЛЛЛ…300 — too_long',
        'value: -1 UAH — out_of_range',
        'expected_close_date: 20265-01-10 — bad_date',
        'source_name: Вебсайт — no_field',
        'origin: ManuallyCreated — no_field',
        'channel: Реклама — no_field',
        'add_time: 2025-03-01T08:00:00Z — no_field',
        'custom Джерело угоди: 98 — unknown_option',
        `file бриф.zip: ${BIG} — file_too_large`,
      ].sort(),
    )
  })

  it('контакт: телефоны, email, имя, должность, день рождения; меток и мессенджеров здесь нет', async () => {
    const found = await items(admin, 'contacts', ids.contact)
    expect(lines(found)).toEqual([...CONTACT_LINES, `${UNKNOWN}: персона — no_field`].sort())
    expect(JSON.stringify(found)).not.toMatch(/vygadana|label_ids|telegram/)
  })

  it('организация и задача', async () => {
    expect(await shown(admin, 'organizations', ids.organization)).toEqual(
      [
        'name: ООО…300 — too_long',
        'address: ААА…600 — too_long',
        'file порожній.txt: 0 — file_empty',
        `${UNKNOWN}: організація — no_field`,
      ].sort(),
    )
    const task = await items(admin, 'tasks', ids.task)
    expect(lines(task)).toEqual([...TASK_LINES].sort())
    expect(JSON.stringify(task)).not.toContain(LEAD)
  })

  it('файл задачи больше предела — в блоке задачи', async () => {
    await sql`
      update pipedrive_unmapped set data = data || jsonb_build_object('files', jsonb_build_object(
        '5008', jsonb_build_object('name', 'урок.mov', 'reason', 'too_large', 'size', ${BIG}::int)))
      where entity_type = 'task' and entity_id = ${String(TASK)}
    `.execute(h.owner)
    expect(await shown(admin, 'tasks', ids.task)).toEqual(
      [...TASK_LINES, `file урок.mov: ${BIG} — file_too_large`].sort(),
    )
    await sql`
      update pipedrive_unmapped set data = data - 'files'
      where entity_type = 'task' and entity_id = ${String(TASK)}
    `.execute(h.owner)
  })

  it('пакет: вариант без строки товара — номером, принятый не показан', async () => {
    const field = 'e'.repeat(40)
    const line = await recordId(alpi, 'deal_product', LINE)
    const packages = async () =>
      (await shown(admin, 'deals', ids.deal)).filter((text) => text.includes(field))
    const made = (option: number) => `${DEAL}:${field}:${option}`
    await withSection(['deal', DEAL], 'custom_fields', { [field]: [31, 32] }, async () => {
      expect(await packages()).toEqual([`custom ${field}: 31, 32 — no_field`])
      await withLinks('deal_product_field', line, [made(31)], async () => {
        expect(await packages()).toEqual([`custom ${field}: 32 — no_field`])
      })
      await withLinks('deal_product_field', line, [made(31), made(32)], async () => {
        expect(await packages()).toEqual([])
      })
    })
  })

  it('одинаковое внутри одной записи Pipedrive видно каждое: строки товара, файлы, телефоны', async () => {
    const line = await recordId(alpi, 'deal_product', LINE)
    const two = { [LINE]: { is_enabled: false }, 7002: { is_enabled: false } }
    await withSection(['deal', DEAL], 'deal_products', two, () =>
      withLinks('deal_product', line, ['7002'], async () => {
        const products = (await shown(admin, 'deals', ids.deal)).filter((text) =>
          text.startsWith('product'),
        )
        const disabled = 'product Курс is_enabled:  — disabled_line'
        expect(products).toEqual([disabled, disabled])
      }),
    )
    const video = { name: 'відео.mp4', reason: 'too_large', size: BIG }
    await withSection(['deal', DEAL], 'files', { 5002: video, 5010: video }, async () => {
      const found = (await shown(admin, 'deals', ids.deal)).filter((text) =>
        text.includes('відео.mp4'),
      )
      expect(found).toEqual([DEAL_FILES[0], DEAL_FILES[0]])
    })
    const phones = ['уточнити', 'уточнити']
    await withSection(['contact', PERSON], 'standard_fields', { phones }, async () => {
      const bad = 'phones: уточнити — bad_phone'
      const found = async () =>
        (await shown(admin, 'contacts', ids.contact)).filter((text) => text.startsWith('phones'))
      expect(await found()).toEqual([bad, bad])
      // У слитой персоны тот же телефон: это повтор между записями, строк столько же.
      const merged = { standard_fields: { phones: ['уточнити'] } }
      await withMerged(['contact', ids.contact], '9998', merged, async () => {
        expect(await found()).toEqual([bad, bad])
      })
    })
  })

  it('сделки слили в Pipedrive: строка товара и файл с тем же id — раз, по оставшейся сделке', async () => {
    const before = await shown(admin, 'deals', ids.deal)
    const merged = {
      deal_products: { [LINE]: { is_enabled: false, item_price: -9 } },
      files: { 5002: { name: 'стара назва.mp4', reason: 'too_large', size: BIG } },
    }
    await withMerged(['deal', ids.deal], '9997', merged, async () => {
      expect(await shown(admin, 'deals', ids.deal)).toEqual(before)
    })
    // Строка с другим id — другая, даже если выглядит так же.
    const line = await recordId(alpi, 'deal_product', LINE)
    const other = { deal_products: { 7002: { is_enabled: false } } }
    await withMerged(['deal', ids.deal], '9997', other, () =>
      withLinks('deal_product', line, ['7002'], async () => {
        const disabled = 'product Курс is_enabled:  — disabled_line'
        expect(await shown(admin, 'deals', ids.deal)).toEqual([...before, disabled].sort())
      }),
    )
  })

  it('непринятого нет — пустой список', async () => {
    const other = await recordId(alpi, 'deal', 1003)
    expect(await items(admin, 'deals', other)).toEqual([])
  })
})

describe('права', () => {
  const hide = (name: string, access: FieldGroupAccess) => (permissions: RolePermissions) => {
    permissions.fieldGroups[groups[name] as string] = access
  }

  it('группа полей закрыта для роли — ни значения, ни названия, ни через ключ API', async () => {
    const closed = hide('Джерело угоди', 'hidden')
    const user = await member(closed)
    const permissions = fullPermissions()
    closed(permissions)
    const key = await createApiKey(h, admin, alpi, await createRole(h, alpi, permissions))
    for (const who of [user, key]) {
      const found = await items(who, 'deals', ids.deal)
      expect(lines(found)).toEqual(
        [...DEAL_STANDARD, ...DEAL_PRODUCTS, ...DEAL_FILES, DEAL_UNKNOWN].sort(),
      )
      expect(JSON.stringify(found)).not.toMatch(/Джерело угоди|Дата старту/)
      expect(JSON.stringify(found)).not.toContain(SOURCE_FIELD)
    }
    const reader = await member(hide('Джерело угоди', 'read'))
    expect(await shown(reader, 'deals', ids.deal)).toEqual(expect.arrayContaining(DEAL_CUSTOM))
  })

  it('поля в CRM нет — значение видит только тот, кто управляет интеграциями', async () => {
    for (const actions of [[], ['view']] as const) {
      const user = await member((permissions) => {
        permissions.actions.integrations = [...actions]
      })
      expect(await shown(user, 'deals', ids.deal)).toEqual([...DEAL_LINES].sort())
      expect(await shown(user, 'contacts', ids.contact)).toEqual([...CONTACT_LINES].sort())
      const org = await items(user, 'organizations', ids.organization)
      expect(JSON.stringify(org)).not.toContain('організація')
    }
  })

  it('поле в архиве или ссылка на стёртое поле: первое не видно никому, второе — как поле без описания', async () => {
    const archive = (at: string | null) =>
      sql`
        update field_definition set archived_at = ${at}::timestamptz
        where project_id = ${alpi}::uuid and name_uk = 'Джерело угоди'
      `.execute(h.owner)
    await archive('2026-12-01T00:00:00Z')
    expect(await shown(admin, 'deals', ids.deal)).not.toContain(DEAL_CUSTOM[0])
    await archive(null)
    const relink = (from: string, to: string) =>
      sql`
        update external_link set entity_id = ${to}
        where project_id = ${alpi}::uuid and entity_type = 'field' and entity_id = ${from}
      `.execute(h.owner)
    const field = await recordId(alpi, 'field', SOURCE_FIELD)
    const erased = '00000000-0000-4000-8000-000000000045'
    await relink(field, erased)
    expect(await shown(admin, 'deals', ids.deal)).toContain(`custom ${SOURCE_FIELD}: 99 — no_field`)
    const user = await member((permissions) => {
      permissions.actions.integrations = []
    })
    expect(JSON.stringify(await items(user, 'deals', ids.deal))).not.toContain(SOURCE_FIELD)
    await relink(erased, field)
  })

  it('контакт закрыт: вне охвата — 404, без права на контакты — 403', async () => {
    const own = await member((permissions) => {
      permissions.scopes.contacts = { read: 'own', write: 'own' }
    })
    expect(await refused(own, 'contacts', ids.contact)).toEqual({
      status: 404,
      code: 'CONTACT_NOT_FOUND',
    })
    const none = await member((permissions) => {
      permissions.actions.contacts = []
    })
    expect(await refused(none, 'contacts', ids.contact)).toEqual({
      status: 403,
      code: 'PERMISSION_DENIED',
    })
    // Блок сделки телефонов и email контакта не содержит.
    expect(JSON.stringify(await items(none, 'deals', ids.deal))).not.toMatch(/\+380|пошта/)
  })

  it('сделка закрытой воронки и чужие сделка и задача — 404', async () => {
    const { pipeline_id } = await h.owner
      .selectFrom('deal')
      .select('pipeline_id')
      .where('id', '=', ids.deal)
      .executeTakeFirstOrThrow()
    const other = await h.owner
      .insertInto('pipeline')
      .values({ project_id: alpi, code: 'insha', name: 'Інша', position: 90 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const NO_DEAL = { status: 404, code: 'DEAL_NOT_FOUND' }
    const closed = await member((permissions) => {
      permissions.pipelines = [other.id]
    })
    expect(await refused(closed, 'deals', ids.deal)).toEqual(NO_DEAL)
    const open = await member((permissions) => {
      permissions.pipelines = [pipeline_id]
    })
    expect(await shown(open, 'deals', ids.deal)).toEqual([...DEAL_LINES, DEAL_UNKNOWN].sort())
    const own = await member((permissions) => {
      permissions.scopes.deals = { read: 'own', write: 'own' }
      permissions.scopes.tasks = { read: 'own', write: 'own' }
    })
    expect(await refused(own, 'deals', ids.deal)).toEqual(NO_DEAL)
    expect(await refused(own, 'tasks', ids.task)).toEqual({ status: 404, code: 'TASK_NOT_FOUND' })
  })

  it('чужой проект и запись в корзине — 404', async () => {
    const records = [
      ['deals', ids.deal],
      ['contacts', ids.contact],
      ['organizations', ids.organization],
      ['tasks', ids.task],
    ] as const
    for (const [type, id] of records) {
      expect((await get(admin, type, id, franch)).status, type).toBe(404)
      expect((await get(admin, type, 'не-id')).status, type).toBe(404)
    }
    const trash = (at: string | null) =>
      sql`update task set deleted_at = ${at}::timestamptz where id = ${ids.task}::uuid`.execute(
        h.owner,
      )
    await trash('2026-12-14T09:00:00Z')
    expect((await get(admin, 'tasks', ids.task)).status).toBe(404)
    await trash(null)
  })

  it('ключ API читает то же, что и человек; чужим ключом — 404', async () => {
    const role = await createRole(h, alpi, fullPermissions())
    const key = await createApiKey(h, admin, alpi, role)
    for (const [type, id] of [
      ['deals', ids.deal],
      ['contacts', ids.contact],
      ['organizations', ids.organization],
      ['tasks', ids.task],
    ] as const) {
      expect(await items(key, type, id), type).toEqual(await items(admin, type, id))
    }
    const foreign = await createApiKey(
      h,
      admin,
      franch,
      await createRole(h, franch, fullPermissions()),
    )
    const res = await foreign.call(app, 'GET', `/v1/deals/${ids.deal}/from-pipedrive`)
    expect(res.status).toBe(404)
  })
})

describe('слияние и переезд', () => {
  const mirror = (on: boolean) =>
    h.owner.updateTable('project').set({ pipedrive_mirror: on }).execute()

  it('контакты и сделки слили — непринятое слитой записи у оставшейся, после отката — у своей', async () => {
    const contact = await recordId(alpi, 'contact', 903)
    const deal = await recordId(alpi, 'deal', 1003)
    await mirror(false)
    const contactLines = await shown(admin, 'contacts', ids.contact)
    const dealLines = await shown(admin, 'deals', ids.deal)
    const merge = async (path: string, body: unknown) => {
      const res = await admin.call(app, 'POST', path, { project: alpi, body })
      const text = await res.text()
      expect(res.status, text).toBe(200)
      return (JSON.parse(text) as { merge: { id: string } }).merge.id
    }
    const merges = [
      await merge(`/v1/deals/${deal}/merge`, { merge_deal_id: ids.deal }),
      await merge(`/v1/contacts/${contact}/merge`, { merge_contact_id: ids.contact }),
    ]
    // Номера слитого контакта перешли, поэтому причины телефонов остались прежними.
    expect(await shown(admin, 'contacts', contact)).toEqual(contactLines)
    expect(await shown(admin, 'deals', deal)).toEqual(dealLines)
    expect((await get(admin, 'contacts', ids.contact)).status).toBe(404)
    expect((await get(admin, 'deals', ids.deal)).status).toBe(404)
    // Права прежние: слияние закрытого не открывает.
    const user = await member((permissions) => {
      permissions.actions.integrations = []
      permissions.fieldGroups[groups['Джерело угоди'] as string] = 'hidden'
    })
    expect(JSON.stringify(await items(user, 'deals', deal))).not.toMatch(/Джерело|без поля/)

    for (const id of merges.reverse()) {
      const res = await admin.call(app, 'POST', `/v1/merges/${id}/undo`, { project: alpi })
      expect(res.status, await res.text()).toBe(200)
    }
    await mirror(true)
    expect(await items(admin, 'contacts', contact)).toEqual([])
    expect(await items(admin, 'deals', deal)).toEqual([])
    expect(await shown(admin, 'contacts', ids.contact)).toEqual(contactLines)
    expect(await shown(admin, 'deals', ids.deal)).toEqual(dealLines)
  })

  it('сделка ушла в другой проект — всё у новой копии по его правам, прежняя не отдаёт', async () => {
    move(base, 'franch', '2027-01-11T10:00:00Z')
    await runPoll(syncOptions(base))
    await runReconcile(syncOptions(base))
    expect((await files(base, 0)).failed).toEqual([])

    const moved = await recordId(franch, 'deal', DEAL)
    const task = await recordId(franch, 'task', TASK)
    expect(await shown(admin, 'deals', moved, franch)).toEqual([...DEAL_LINES, DEAL_UNKNOWN].sort())
    expect(await shown(admin, 'tasks', task, franch)).toEqual([...TASK_LINES].sort())
    for (const project of [alpi, franch]) {
      expect((await get(admin, 'deals', ids.deal, project)).status).toBe(404)
      expect((await get(admin, 'tasks', ids.task, project)).status).toBe(404)
    }

    const field = await h.owner
      .selectFrom('field_definition')
      .select('group_id')
      .where('project_id', '=', franch)
      .where('name_uk', '=', 'Джерело угоди')
      .executeTakeFirstOrThrow()
    const user = await member((permissions) => {
      permissions.fieldGroups[field.group_id] = 'hidden'
      permissions.actions.integrations = []
    }, franch)
    expect(await shown(user, 'deals', moved, franch)).toEqual(
      [...DEAL_STANDARD, ...DEAL_PRODUCTS, ...DEAL_FILES].sort(),
    )
    // Участник прежнего проекта новую копию не видит.
    const before = await member(() => {})
    expect((await get(before, 'deals', moved)).status).toBe(404)
    expect((await get(before, 'deals', moved, franch)).status).toBe(403)
  })

  it('сделку из лида стёрли окончательно — строки лида нет, и синхронизация её не возвращает', async () => {
    const left = async () => {
      const rows = await h.owner
        .selectFrom('pipedrive_unmapped')
        .select('entity_id')
        .where('entity_type', '=', 'lead')
        .execute()
      const deals = await h.owner
        .selectFrom('deal')
        .select('id')
        .where('id', '=', ids.lead)
        .execute()
      return { rows: rows.map((row) => row.entity_id), deals: deals.length }
    }
    expect(await left()).toEqual({ rows: [LEAD], deals: 1 })
    base.fake.state.leads.delete(LEAD)
    await mirror(false)
    for (const path of [`/v1/deals/${ids.lead}`, `/v1/deals/${ids.lead}/permanent`]) {
      const res = await admin.call(app, 'DELETE', path, { project: alpi })
      expect(res.status, await res.text()).toBe(204)
    }
    await mirror(true)
    expect(await left()).toEqual({ rows: [], deals: 0 })

    await runPoll(syncOptions(base))
    await runReconcile(syncOptions(base))
    await files(base, 0)
    expect(await left()).toEqual({ rows: [], deals: 0 })
  })
})
