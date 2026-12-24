import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Database } from '@alpi/db'
import { type Kysely, sql } from 'kysely'
import { expect } from 'vitest'
import { createPipedriveClient } from '../../pipedrive-filters/client.ts'
import { type FileStorage, localDiskStorage } from '../../storage/storage.ts'
import { runFiles } from '../files.ts'
import { LOAD_TOKEN } from '../load-fake.ts'
import { type Base, load, NOW, openBase, type Raw, type State, syncOptions } from './load-bench.ts'

// Только для тестов: сделка 1001 с заметкой 4001, задачей 3001, строкой товара 7001 и файлом 5001, которую
// Pipedrive переносит между проектами ALPI и «Франч» (тикет crm-pipedrive-sync/41).

export const DEAL = 1001
export const FILE = 5001
/** Время правки в CRM: новее версий Pipedrive. */
export const EDITED = '2026-01-10T10:00:00Z'
const PDF = new TextEncoder().encode('%PDF-1.4\n% Вигаданий файл\n%%EOF\n')
export const PNG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4)

export interface Bench extends Base {
  storage: FileStorage
}

/** Файл Pipedrive `id` в фейке; по умолчанию — PDF сделки 1001. */
export function addFile({ fake }: Base, id: number, extra: Raw = {}, content = PDF): void {
  fake.extra.files.set(id, {
    id,
    user_id: 601,
    deal_id: DEAL,
    file_name: 'Договір.pdf',
    file_size: content.length,
    remote_location: 's3',
    add_time: '2025-02-03 04:05:06',
    update_time: '2025-02-03 04:05:06',
    active_flag: true,
    ...extra,
  })
  fake.extra.fileContents.set(id, content)
}

/** Загрузка базы `base` и перенос файлов. */
export async function loaded(base: Base): Promise<Bench> {
  expect(await load(base)).not.toBeNull()
  const storage = localDiskStorage(mkdtempSync(join(tmpdir(), 'pipedrive-moved-')))
  const bench = { ...base, storage }
  expect((await files(bench)).failed).toEqual([])
  return bench
}

/** Своя база после загрузки с файлом 5001; `state` и `change` — до неё. */
export async function openMoved(
  name: string,
  state: (state: State) => void,
  change?: (base: Base) => void,
): Promise<Bench> {
  const base = await openBase(name, (own) => {
    // В заметке 4001 фейка — токен: в снимках он лишний.
    own.notes.set(4001, { ...own.notes.get(4001), content: '<p>Нотатка 1</p>' })
    state(own)
  })
  addFile(base, FILE)
  change?.(base)
  return loaded(base)
}

/** Фоновая задача файлов; `share` 0 — доли на Pipedrive у неё нет. */
export const files = (
  base: Bench,
  share = 100,
  { db = base.app, storage = base.storage }: { db?: Kysely<Database>; storage?: FileStorage } = {},
) =>
  runFiles({
    ...syncOptions(base),
    db,
    storage,
    client: (maxTokens) =>
      createPipedriveClient({
        token: LOAD_TOKEN,
        fetch: base.fake.fetch,
        sleep: async () => {},
        now: () => NOW.getTime(),
        maxTokens,
      }),
    share,
    dailyTokens: 1_000_000,
  })

/** Скачивания файлов с последней отметки `fake.mark()`. */
export const downloads = (base: Base) =>
  base.fake.paths().filter((path) => path.endsWith('/download'))

/** Pipedrive переносит сделку в воронку «Франча» или обратно. */
export const move = (
  base: Base,
  to: 'franch' | 'alpi',
  time = '2026-01-11T10:00:00Z',
  deal = DEAL,
) =>
  base.fake.change('deals', deal, {
    ...(to === 'franch' ? { pipeline_id: 2, stage_id: 21 } : { pipeline_id: 1, stage_id: 11 }),
    update_time: time,
  })

export type Linked =
  | 'deal'
  | 'contact'
  | 'organization'
  | 'note'
  | 'task'
  | 'deal_product'
  | 'deal_participant'
  | 'file'

/** id записи CRM по ссылке Pipedrive в проекте; ссылки нет — null. */
export async function linkOf(base: Base, code: string, type: Linked, id: number | string) {
  const { rows } = await sql<{ id: string }>`
    select l.entity_id as id from external_link l join project p on p.id = l.project_id
    where p.code = ${code} and l.entity_type = ${type} and l.external_id = ${String(id)}
  `.execute(base.owner)
  return rows[0]?.id ?? null
}

/** То же; ссылки нет — ошибка. */
export async function idOf(base: Base, code: string, type: Linked, id: number | string) {
  const found = await linkOf(base, code, type, id)
  if (found === null) throw new Error(`нет ссылки ${type}/${id} в ${code}`)
  return found
}

export const projectOf = (base: Base, code: string) =>
  base.projects.find((project) => project.code === code)?.id ?? ''

/**
 * Правка записей сделки сдвигает её «Час оновлення» (триггер deal_touch) на часы базы, а они позже времени
 * теста: Pipedrive переносит сделку после правки, поэтому время сделки — время правки.
 */
export const editedDeal = async (base: Base, code: string, deal = DEAL) =>
  sql`
    update deal set updated_at = ${EDITED}::timestamptz
    where id = ${await idOf(base, code, 'deal', deal)}::uuid
  `.execute(base.owner)

/** Пользователь, который состоит только в проекте `code`. */
export async function outsider(base: Base, code = 'alpi', name = 'Людина ALPI'): Promise<string> {
  const id = `user-${name.length}-${code}`
  await sql`
    insert into "user" (id, name, email) values (${id}, ${name}, ${`${id}@example.test`})
  `.execute(base.owner)
  await sql`
    insert into project_member (project_id, user_id, role_id)
    select r.project_id, ${id}, r.id from role r
    where r.project_id = ${projectOf(base, code)}::uuid and r.template_key = 'manager'
  `.execute(base.owner)
  return id
}

/** Проекты, где состоит пользователь `id`. */
export async function memberships(base: Base, id: string): Promise<string[]> {
  const { rows } = await sql<{ code: string }>`
    select p.code from project_member m join project p on p.id = m.project_id
    where m.user_id = ${id} order by p.code
  `.execute(base.owner)
  return rows.map((row) => row.code)
}
