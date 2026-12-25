import { sql } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import { MAX_FILE_BYTES } from '../files/openapi.ts'
import { purgeProjectTrash } from '../trash/purge.ts'
import { trashPurgers } from '../trash/purgers.ts'
import { runPoll } from './poll.ts'
import { runReconcile } from './reconcile.ts'
import { type Base, loadBench, syncOptions } from './testing/load-bench.ts'
import {
  addFile,
  type Bench,
  DEAL,
  files,
  move,
  openMoved,
  projectOf,
} from './testing/moved-deal.ts'

// Значения Pipedrive, которых CRM не приняла, когда сделку переносят в другой проект (тикет
// crm-pipedrive-sync/45): каждый раздел `pipedrive_unmapped` остаётся у живой записи. Настоящий PostgreSQL
// против поддельного Pipedrive, данные выдуманные.

loadBench()
vi.setConfig({ testTimeout: 120_000 })

const PERSON = 901
const ORGANIZATION = 801
const TASK = 3001
const NOTE = 4001
const LINE = 7001
/** Поле Pipedrive без описания: поля CRM у него нет. */
const UNKNOWN_KEY = 'f'.repeat(40)
const BIG = MAX_FILE_BYTES + 1

/** База, где у сделки 1001, её строки, задачи, заметки, контакта и организации есть непринятое. */
const opened = (name: string) =>
  openMoved(
    name,
    ({ deals, persons, organizations, activities, dealProducts }) => {
      const custom_fields = { [UNKNOWN_KEY]: 'без поля' }
      deals.set(DEAL, {
        ...deals.get(DEAL),
        title: 'Д'.repeat(300),
        org_id: ORGANIZATION,
        custom_fields,
      })
      persons.set(PERSON, {
        ...persons.get(PERSON),
        phones: [{ value: 'немає', primary: true, label: 'work' }],
        custom_fields,
      })
      organizations.set(ORGANIZATION, {
        ...organizations.get(ORGANIZATION),
        name: 'О'.repeat(300),
        custom_fields,
      })
      activities.set(TASK, { ...activities.get(TASK), subject: 'З'.repeat(300) })
      dealProducts.set(LINE, { ...dealProducts.get(LINE), product_variation_id: 77 })
    },
    (base) => {
      addFile(base, 5002, { file_size: BIG })
      addFile(base, 5003, { remote_location: 'dropbox' })
      addFile(base, 5004, { file_size: BIG, deal_id: null, note_id: NOTE })
      addFile(base, 5005, { file_size: BIG, deal_id: null, person_id: PERSON })
      addFile(base, 5006, { file_size: BIG, deal_id: null, org_id: ORGANIZATION })
    },
  )

const TABLES = ['deal', 'contact', 'organization', 'task', 'note'] as const

/** Непринятое у живых записей проекта: «тип/id раздел.ключ». */
async function shown(base: Base, code: string): Promise<string[]> {
  const lines: string[] = []
  for (const table of TABLES) {
    const { rows } = await sql<{ line: string }>`
      select u.entity_type || '/' || u.entity_id || ' ' || s.key || '.' || k as line
      from pipedrive_unmapped u
      join external_link l on l.project_id = u.project_id and l.entity_type = u.entity_type
        and l.source = 'pipedrive' and l.external_id = u.entity_id
      join ${sql.table(table)} t on t.id::text = l.entity_id
      cross join lateral jsonb_each(u.data) s
      cross join lateral jsonb_object_keys(s.value) k
      where u.entity_type = ${table} and u.project_id = ${projectOf(base, code)}::uuid
        and t.deleted_at is null and s.key not in ('carried', 'contact_info')
    `.execute(base.owner)
    lines.push(...rows.map((row) => row.line))
  }
  return lines.sort()
}

/** Что едет за сделкой. */
const DEAL_LINES = [
  `deal/${DEAL} custom_fields.${UNKNOWN_KEY}`,
  `deal/${DEAL} deal_products.${LINE}`,
  `deal/${DEAL} files.5002`,
  `deal/${DEAL} files.5003`,
  `deal/${DEAL} standard_fields.title`,
  `note/${NOTE} files.5004`,
  `task/${TASK} standard_fields.subject`,
]
/** Копия контакта и организации есть в обоих проектах, и в каждой — свои разделы полей. */
const PARTY_FIELDS = [
  `contact/${PERSON} custom_fields.${UNKNOWN_KEY}`,
  `contact/${PERSON} standard_fields.phones`,
  `organization/${ORGANIZATION} custom_fields.${UNKNOWN_KEY}`,
  `organization/${ORGANIZATION} standard_fields.name`,
]
/** Их файлы — у одной живой копии, как и строки файлов. */
const PARTY_FILES = [`contact/${PERSON} files.5005`, `organization/${ORGANIZATION} files.5006`]

async function go(base: Bench, to: 'franch' | 'alpi', time: string) {
  move(base, to, time)
  await runPoll(syncOptions(base))
  await runReconcile(syncOptions(base))
  expect((await files(base, 0)).failed).toEqual([])
}

/** Прежние копии пролежали в корзине 31 день, и прошла очистка. */
async function purge(base: Bench, code: string) {
  for (const table of ['deal', 'task', 'note'] as const) {
    await sql`
      update ${sql.table(table)} set deleted_at = now() - interval '31 days'
      where deleted_at is not null and project_id = ${projectOf(base, code)}::uuid
    `.execute(base.owner)
  }
  await purgeProjectTrash(base.app, projectOf(base, code), trashPurgers(base.storage))
}

describe('сделку перенесли в другой проект', () => {
  it('каждый раздел — у живых записей, и после очистки корзины тоже; вернулась — на месте', async () => {
    const base = await opened('unmapped_moved')
    const party = [...PARTY_FIELDS, ...PARTY_FILES].sort()
    expect(await shown(base, 'alpi')).toEqual(expect.arrayContaining([...DEAL_LINES, ...party]))

    await go(base, 'franch', '2026-01-11T10:00:00Z')
    expect(await shown(base, 'franch')).toEqual([...DEAL_LINES, ...PARTY_FIELDS].sort())
    expect(await shown(base, 'alpi')).toEqual(party)

    await purge(base, 'alpi')
    expect(await shown(base, 'franch')).toEqual([...DEAL_LINES, ...PARTY_FIELDS].sort())

    await go(base, 'alpi', '2026-01-12T10:00:00Z')
    expect(await shown(base, 'alpi')).toEqual([...DEAL_LINES, ...party].sort())
    expect(await shown(base, 'franch')).toEqual(PARTY_FIELDS)
  })
})
