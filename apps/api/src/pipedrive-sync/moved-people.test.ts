import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createApp } from '../app.ts'
import type { FileView } from '../files/files.ts'
import type { NoteView } from '../notes/notes.ts'
import {
  type ApiHarness,
  type SignedInUser,
  startApiHarness,
  type Target,
} from '../testing/api-harness.ts'
import type { TimelinePage } from '../timeline/timeline.ts'
import { runPoll } from './poll.ts'
import { runReconcile } from './reconcile.ts'
import { setRoute } from './routes.ts'
import { fakePipedrive } from './testing/fake-pipedrive.ts'
import { syncOptions } from './testing/load-bench.ts'
import {
  addFile,
  type Bench,
  downloads,
  EDITED,
  editedDeal,
  files,
  idOf,
  linkOf,
  loaded,
  memberships,
  move,
  outsider,
  PNG,
  projectOf,
} from './testing/moved-deal.ts'

// Переезд сделки глазами API (тикет crm-pipedrive-sync/41): файл, удалённый запросом
// `DELETE /v1/deals/:id/files/:fileId`, не возвращается, а людей прежнего проекта новый не называет.
// Настоящий PostgreSQL против поддельного Pipedrive, данные выдуманные. У каждого теста — своя сделка
// ALPI: 1001 с файлом 5001, 1003 с картинкой 5003 в заметке 4003, 1005 с людьми.

vi.setConfig({ testTimeout: 120_000 })

const IMAGE = '<p>Фото</p><img src="https://app.pipedrive.com/v1/files/5003/download">'

let h: ApiHarness
let base: Bench
let app: Target
let admin: SignedInUser

beforeAll(async () => {
  h = await startApiHarness('alpi_test_moved_people')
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
  fake.state.leads.clear()
  const { notes } = fake.state
  notes.set(4001, { ...notes.get(4001), content: '<p>Нотатка 1</p>' })
  notes.set(4003, { ...notes.get(4003), content: IMAGE })
  const archive = mkdtempSync(join(tmpdir(), 'pipedrive-people-'))
  const own = { owner: h.owner, app: h.appDb, appUrl: h.appUrl, archive, projects, fake }
  // Файлы 5001 и 5003 Pipedrive показывает среди изменённых при каждом запуске задачи.
  const update_time = '2026-12-14 09:00:00'
  addFile(own, 5001, { update_time })
  addFile(own, 5003, { deal_id: 1003, file_name: 'Фото.png', update_time }, PNG)
  addFile(own, 5005, { deal_id: 1005 })
  base = await loaded(own)
  app = createApp({ auth: h.auth, db: h.appDb, storage: base.storage })
}, 180_000)

afterAll(async () => {
  await h?.stop()
})

const mirror = (on: boolean) =>
  h.owner.updateTable('project').set({ pipedrive_mirror: on }).execute()

async function get<T>(code: string, path: string): Promise<T> {
  const res = await admin.call(app, 'GET', path, { project: projectOf(base, code) })
  expect(res.status, path).toBe(200)
  return (await res.json()) as T
}

/** Человек удаляет файл сделки ALPI через API. */
async function remove(deal: number, file: number) {
  const dealId = await idOf(base, 'alpi', 'deal', deal)
  const path = `/v1/deals/${dealId}/files/${await idOf(base, 'alpi', 'file', file)}`
  // Зеркало — только для чтения (middleware/mirror-mode.ts): запрос проходит, пока проект не в зеркале.
  await mirror(false)
  const res = await admin.call(app, 'DELETE', path, { project: projectOf(base, 'alpi') })
  await mirror(true)
  expect(res.status).toBeLessThan(300)
}

/** Живые строки файла Pipedrive `id` во всех проектах. */
async function copies(id: number): Promise<number> {
  const { rows } = await sql<{ id: string }>`
    select f.id from external_link l join file f on f.id::text = l.entity_id
    where l.entity_type = 'file' and l.external_id = ${String(id)} and f.deleted_at is null
  `.execute(h.owner)
  return rows.length
}

async function go(to: 'franch' | 'alpi', time: string, deal: number) {
  move(base, to, time, deal)
  await runPoll(syncOptions(base))
  await files(base)
}

describe('файл удалён через API', () => {
  it.each([
    ['файл сделки', 1001, 5001],
    ['картинка заметки', 1003, 5003],
  ])('%s не возвращается ни на месте, ни после переезда и обратно', async (_, deal, file) => {
    expect(await copies(file)).toBe(1)
    await remove(deal, file)
    expect(await copies(file)).toBe(0)
    base.fake.mark()
    await files(base)
    expect(await copies(file)).toBe(0)
    let day = 11
    for (const to of ['franch', 'alpi', 'franch'] as const) {
      await go(to, `2026-01-${day++}T10:00:00Z`, deal)
      await runReconcile(syncOptions(base))
      await files(base)
      expect(await copies(file), to).toBe(0)
      const { data } = await get<{ data: FileView[] }>(
        to,
        `/v1/deals/${await idOf(base, to, 'deal', deal)}/files`,
      )
      expect(data).toEqual([])
    }
    expect(downloads(base)).toEqual([])
  })
})

describe('люди прежнего проекта', () => {
  /** Что видно у сделки 1005 в проекте: заметка, файл и их строки ленты. */
  async function shown(code: string) {
    const deal = `/v1/deals/${await idOf(base, code, 'deal', 1005)}`
    const notes = await get<{ data: NoteView[] }>(code, `${deal}/notes`)
    const list = await get<{ data: FileView[] }>(code, `${deal}/files`)
    const line = async (kind: 'note' | 'file') =>
      (await get<TimelinePage>(code, `${deal}/timeline?type=${kind}`)).data[0]
    return {
      text: notes.data[0]?.text,
      editedAt: notes.data[0]?.editedAt,
      editor: notes.data[0]?.editedByName,
      file: list.data[0]?.name,
      author: list.data[0]?.authorName,
      lineEditedAt: (await line('note'))?.note?.editedAt,
      lineEditor: (await line('note'))?.note?.editedByName,
      lineAuthor: (await line('file'))?.actorName,
    }
  }
  const doneTask = async (code: string) => {
    const { rows } = await sql<{ at: Date | null; by: string | null }>`
      select done_at as at, done_by as by from task
      where deleted_at is null and id::text = ${await linkOf(base, code, 'task', 3005)}
    `.execute(h.owner)
    return rows[0] && { at: rows[0].at?.toISOString(), by: rows[0].by }
  }

  it('не участник нового проекта — без имени; текст, правка и выполнение остаются', async () => {
    const id = await outsider(base)
    await sql`
      update note set text = '<p>Від людини</p>', edited_by = ${id},
        edited_at = ${EDITED}::timestamptz, updated_at = ${EDITED}::timestamptz
      where id = ${await idOf(base, 'alpi', 'note', 4005)}::uuid
    `.execute(h.owner)
    await sql`
      update task set done_at = ${EDITED}::timestamptz, done_by = ${id},
        updated_at = ${EDITED}::timestamptz
      where id = ${await idOf(base, 'alpi', 'task', 3005)}::uuid
    `.execute(h.owner)
    await sql`
      update file set author_id = ${id} where id = ${await idOf(base, 'alpi', 'file', 5005)}::uuid
    `.execute(h.owner)
    await editedDeal(base, 'alpi', 1005)
    const at = new Date(EDITED).toISOString()
    const own = {
      text: '<p>Від людини</p>',
      editedAt: at,
      editor: 'Людина ALPI',
      file: 'Договір.pdf',
      author: 'Людина ALPI',
      lineEditedAt: at,
      lineEditor: 'Людина ALPI',
      lineAuthor: 'Людина ALPI',
    }
    expect(await shown('alpi')).toEqual(own)
    expect(await doneTask('alpi')).toEqual({ at, by: id })
    // Его отключили: в своём проекте имя у прежних записей остаётся.
    await h.owner
      .updateTable('project_member')
      .set({ disabled_at: new Date() })
      .where('user_id', '=', id)
      .execute()
    expect(await shown('alpi')).toEqual(own)

    await go('franch', '2026-01-21T10:00:00Z', 1005)
    const unnamed = { editor: null, author: null, lineEditor: null, lineAuthor: null }
    expect(await shown('franch')).toEqual({ ...own, ...unnamed })
    expect(await doneTask('franch')).toEqual({ at, by: null })
    expect(await memberships(base, id)).toEqual(['alpi'])

    await go('alpi', '2026-01-22T10:00:00Z', 1005)
    expect(await shown('alpi')).toEqual(own)
    expect(await doneTask('alpi')).toEqual({ at, by: id })
    expect(await memberships(base, id)).toEqual(['alpi'])
  })
})
