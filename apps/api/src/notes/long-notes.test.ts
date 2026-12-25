import { randomInt } from 'node:crypto'
import {
  fullPermissions,
  MAX_NOTE_LENGTH,
  MAX_TASK_NOTE_LENGTH,
  NOTE_PREVIEW_LENGTH,
  type Page,
  sanitizeNoteHtml,
} from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MAX_BODY_BYTES } from '../app.ts'
import type { TaskView } from '../tasks/store.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'
import type { TimelinePage } from '../timeline/timeline.ts'
import type { TrashPage } from '../trash/routes.ts'
import type { NoteView } from './notes.ts'
import { isNoteWrite, MAX_NOTE_BODY_BYTES } from './openapi.ts'

// Длинные заметки (тикет crm-deals/24) на настоящем PostgreSQL: тело запроса больше обычного — только
// у записи заметок и задач; списки, лента и корзина отдают начало, весь текст — запрос одной
// заметки с правами записи. Имена и тексты — выдуманные.

const LETTERS = 'ї'.repeat(MAX_NOTE_LENGTH)
const ROWS = '<tr><td>Курс</td><td colspan="2">Ціна</td></tr>'.repeat(200)
const TABLE = `<p>Початок</p><table>${ROWS}</table><p>Кінець</p>`

describe('длинные заметки', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let manager: SignedInUser
  let projectA: string
  let projectB: string
  let key: KeyClient
  let typeId: string
  let dealId: string
  let notes: string

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text.slice(0, 500)).toBe(status)
    return JSON.parse(text) as T
  }

  const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT', path: string, body?: unknown) =>
    admin.api(method, path, { project: projectA, body })

  async function createDeal(projectId: string, ownerId: string): Promise<string> {
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectId, code: `p${randomInt(1e9)}`, name: 'Воронка', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: projectId, pipeline_id: pipeline.id, name: 'Етап', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const contact = await h.owner
      .insertInto('contact')
      .values({ project_id: projectId, first_name: `Клієнт ${randomInt(1e9)}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: projectId,
        title: 'Курс',
        pipeline_id: pipeline.id,
        stage_id: stage.id,
        primary_contact_id: contact.id,
        owner_id: ownerId,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  const task = (note: string) => ({
    typeId,
    subject: 'Дзвінок',
    startDate: '2026-12-24',
    endDate: '2026-12-24',
    ownerId: admin.id,
    dealId,
    note,
  })

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_long_notes')
    admin = await h.signIn('owner')
    manager = await h.signIn()
    projectA = (await h.createProject(admin, 'Довгі А')).id
    projectB = (await h.createProject(admin, 'Довгі Б')).id
    await h.addMember(projectA, manager.id, 'manager')
    key = await createApiKey(h, admin, projectA, await createRole(h, projectA, fullPermissions()))
    typeId = (
      await h.owner
        .insertInto('task_type')
        .values({ project_id: projectA, name: 'Дзвінок (довгі)', icon: 'call', sort: 100 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    dealId = await createDeal(projectA, admin.id)
    notes = `/v1/deals/${dealId}/notes`
  })

  afterAll(async () => {
    await h?.stop()
  })

  describe('предел тела запроса', () => {
    it('заметка в 100 000 украинских букв проходит и в UTF-8, и как \\uXXXX', async () => {
      const created = await json<NoteView>(await call('POST', notes, { text: LETTERS }), 201)
      expect(created).toMatchObject({ text: LETTERS, truncated: false })
      const escaped = `{"text":"${'\\u0457'.repeat(MAX_NOTE_LENGTH)}"}`
      expect(escaped.length).toBeLessThan(MAX_NOTE_BODY_BYTES)
      const res = await h.app.request(notes, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${key.secret}`,
          'content-type': 'application/json',
          'content-length': String(escaped.length),
        },
        body: escaped,
      })
      expect((await json<NoteView>(res, 201)).text).toBe(LETTERS)
    })

    it('больше предела заметок — 413', async () => {
      const res = await call('POST', notes, { text: 'x'.repeat(MAX_NOTE_BODY_BYTES) })
      expect(res.status).toBe(413)
      expect(await problemOf(res)).toEqual({ code: 'PAYLOAD_TOO_LARGE' })
    })

    it('другие пути — прежний предел: сделка, товары, корзина заметки', async () => {
      const big = { padding: 'x'.repeat(MAX_BODY_BYTES) }
      for (const [method, path] of [
        ['PATCH', `/v1/deals/${dealId}`],
        ['POST', `/v1/deals/${dealId}/products`],
        ['PUT', `${notes}/x/pin`],
        ['POST', `${notes}/x/restore`],
        ['POST', '/v1/contacts'],
      ] as const) {
        const res = await call(method, path, big)
        expect(res.status, path).toBe(413)
        expect(await problemOf(res), path).toEqual({ code: 'PAYLOAD_TOO_LARGE' })
      }
    })

    it('приём регистраций — прежний предел, и при похожем на заметку пути', async () => {
      const body = JSON.stringify({ padding: 'x'.repeat(MAX_BODY_BYTES) })
      for (const path of [
        '/intake/registrations',
        '/intake/v1/deals/x/notes',
        '/intake/v1/tasks',
      ]) {
        const res = await h.app.request(path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        })
        expect(res.status, path).toBe(413)
      }
    })

    it('без Content-Length увеличенного предела нет: 200 КБ без входа — 413, дальше обычного предела тело не читается', async () => {
      const size = 200 * 1024
      const chunk = new TextEncoder().encode('x'.repeat(10 * 1024))
      for (const path of ['/v1/deals', notes, '/v1/tasks', '/v1/bulk-jobs']) {
        const send = async (headers: Record<string, string>) => {
          let read = 0
          const body = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (read >= size) return controller.close()
              read += chunk.length
              controller.enqueue(chunk)
            },
          })
          const res = await h.app.request(path, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...headers },
            body,
            duplex: 'half',
          } as RequestInit)
          return { res, read }
        }
        const length = { 'content-length': String(size) }
        // С Transfer-Encoding, и пустым тоже, размер из Content-Length не в счёт.
        for (const headers of [
          {},
          { ...length, 'transfer-encoding': 'chunked' },
          { ...length, 'transfer-encoding': '' },
        ]) {
          const unknown = await send(headers)
          const label = `${path} ${JSON.stringify(headers)}`
          expect(unknown.res.status, label).toBe(413)
          expect(await problemOf(unknown.res), label).toEqual({ code: 'PAYLOAD_TOO_LARGE' })
          expect(unknown.read, label).toBeLessThan(size)
        }
        // Размер объявлен — отказ во входе, тело не читается (одна порция — буфер потока).
        const declared = await send(length)
        expect(declared.res.status, path).toBe(401)
        expect(declared.read, path).toBeLessThanOrEqual(chunk.length)
      }
    })

    it('isNoteWrite: только запись текста заметки', () => {
      for (const record of ['deals', 'contacts', 'organizations']) {
        expect(isNoteWrite('POST', `/v1/${record}/x/notes`)).toBe(true)
        expect(isNoteWrite('PATCH', `/v1/${record}/x/notes/y`)).toBe(true)
        expect(isNoteWrite('PUT', `/v1/${record}/x/notes/y`)).toBe(true)
      }
      expect(isNoteWrite('POST', '/v1/deals/x/notes/y')).toBe(false)
      expect(isNoteWrite('PATCH', '/v1/deals/x/notes')).toBe(false)
      expect(isNoteWrite('POST', '/v1/deals/x/notes/y/restore')).toBe(false)
      expect(isNoteWrite('POST', '/intake/v1/deals/x/notes')).toBe(false)
    })
  })

  describe('лента, список и корзина — начало; вся заметка — отдельно', () => {
    let noteId: string

    beforeAll(async () => {
      const note = await json<NoteView>(
        await call('POST', notes, { text: TABLE, pinned: true }),
        201,
      )
      noteId = note.id
      expect(note.text).toBe(TABLE)
    })

    function expectStart(note: { text: string; truncated: boolean } | undefined) {
      expect(note?.truncated).toBe(true)
      const text = note?.text ?? ''
      expect(text.length).toBeLessThan(NOTE_PREVIEW_LENGTH + 100)
      expect(text.startsWith('<p>Початок</p><table><tr><td>Курс</td>')).toBe(true)
      expect(text.endsWith('</tr></table>')).toBe(true)
      expect(text).not.toContain('Кінець')
      expect(sanitizeNoteHtml(text)).toBe(text)
    }

    it('лента сделки и список заметок (сессия и ключ): начало с закрытыми тегами и truncated', async () => {
      const feed = await json<TimelinePage>(
        await call('GET', `/v1/deals/${dealId}/timeline?type=note`),
      )
      expectStart(feed.data.find((item) => item.id === noteId)?.note)
      const pinned = await json<Page<NoteView>>(await call('GET', `${notes}?pinned=true`))
      expectStart(pinned.data.find((note) => note.id === noteId))
      const byKey = await json<Page<NoteView>>(await key.api('GET', notes))
      expectStart(byKey.data.find((note) => note.id === noteId))
    })

    it('в начале только ссылка с адресом длиннее предела — начало из текста без тегов', async () => {
      const href = `https://example.com/?q=${'a'.repeat(NOTE_PREVIEW_LENGTH)}`
      const link = `<p><a href="${href}">Запис &amp; розмова</a></p><p>далі</p>`
      const note = await json<NoteView>(await call('POST', notes, { text: link }), 201)
      expect(note.text).toBe(link)
      const start = { truncated: true, text: expect.stringMatching(/^Запис &amp; розмова\s+далі$/) }
      const feed = await json<TimelinePage>(
        await call('GET', `/v1/deals/${dealId}/timeline?type=note`),
      )
      expect(feed.data.find((item) => item.id === note.id)?.note).toMatchObject(start)
      const list = await json<Page<NoteView>>(await call('GET', notes))
      expect(list.data.find((item) => item.id === note.id)).toMatchObject(start)
    })

    it('короткая заметка в ленте и списке — целиком, truncated: false', async () => {
      const { id } = await json<NoteView>(await call('POST', notes, { text: 'Коротка' }), 201)
      const feed = await json<TimelinePage>(
        await call('GET', `/v1/deals/${dealId}/timeline?type=note`),
      )
      expect(feed.data.find((item) => item.id === id)?.note).toMatchObject({
        text: 'Коротка',
        truncated: false,
      })
      const list = await json<Page<NoteView>>(await call('GET', notes))
      expect(list.data.find((note) => note.id === id)).toMatchObject({ truncated: false })
    })

    it('GET одной заметки — весь текст, сессией и ключом; ответы правки и закрепления — тоже', async () => {
      for (const res of [
        await call('GET', `${notes}/${noteId}`),
        await key.api('GET', `${notes}/${noteId}`),
        await call('PUT', `${notes}/${noteId}/pin`),
      ]) {
        expect(await json<NoteView>(res)).toMatchObject({
          id: noteId,
          text: TABLE,
          truncated: false,
        })
      }
    })

    it('права те же, что у ленты: чужая сделка, другая запись, другой проект, плохой id, корзина — 404', async () => {
      const code = async (res: Response) => {
        expect(res.status).toBe(404)
        return (await problemOf(res)).code
      }
      const url = `${notes}/${noteId}`
      // Менеджер видит только свои сделки.
      expect(await code(await manager.api('GET', url, { project: projectA }))).toBe(
        'DEAL_NOT_FOUND',
      )
      expect(
        await code(await manager.api('GET', `/v1/deals/${dealId}/timeline`, { project: projectA })),
      ).toBe('DEAL_NOT_FOUND')
      expect(await code(await admin.api('GET', url, { project: projectB }))).toBe('DEAL_NOT_FOUND')
      const other = await createDeal(projectA, admin.id)
      expect(await code(await call('GET', `/v1/deals/${other}/notes/${noteId}`))).toBe(
        'NOTE_NOT_FOUND',
      )
      expect(await code(await call('GET', `${notes}/not-uuid`))).toBe('NOTE_NOT_FOUND')

      const mine = await json<NoteView>(
        await key.api('POST', notes, { body: { text: TABLE } }),
        201,
      )
      expect((await key.api('DELETE', `${notes}/${mine.id}`)).status).toBe(204)
      expect(await code(await call('GET', `${notes}/${mine.id}`))).toBe('NOTE_NOT_FOUND')
      // Название в корзине — начало текста, слова ячеек разделены.
      const trash = await json<TrashPage>(await call('GET', '/v1/trash?type=note'))
      expect(trash.data.find((item) => item.id === mine.id)?.title).toMatch(
        /^Початок Курс Ціна Курс Ціна /,
      )
    })
  })

  describe('заметка задачи', () => {
    it('100 000 украинских букв — создание и правка; 100 001 — 400 по полю note', async () => {
      expect(LETTERS).toHaveLength(MAX_TASK_NOTE_LENGTH)
      const created = await json<TaskView>(await call('POST', '/v1/tasks', task(LETTERS)), 201)
      expect(created.note).toBe(LETTERS)
      const edited = 'є'.repeat(MAX_TASK_NOTE_LENGTH)
      const patched = await json<TaskView>(
        await call('PATCH', `/v1/tasks/${created.id}`, { note: edited }),
      )
      expect(patched.note).toBe(edited)
      for (const res of [
        await call('POST', '/v1/tasks', task(`${LETTERS}ї`)),
        await call('PATCH', `/v1/tasks/${created.id}`, { note: `${LETTERS}ї` }),
      ]) {
        expect(res.status).toBe(400)
        expect(await problemOf(res)).toMatchObject({
          code: 'INVALID_TASK',
          details: { path: 'note' },
        })
      }

      // Правка — в истории целиком.
      const row = await h.owner
        .selectFrom('change_log')
        .select(['before', 'after'])
        .where('entity_id', '=', created.id)
        .where('field', '=', 'note')
        .orderBy('occurred_at', 'desc')
        .executeTakeFirstOrThrow()
      expect(row).toEqual({ before: LETTERS, after: edited })
    })

    it('список задач — начало и noteTruncated, одна задача — целиком', async () => {
      const long = 'ї'.repeat(NOTE_PREVIEW_LENGTH + 1)
      const created = await json<TaskView>(await call('POST', '/v1/tasks', task(long)), 201)
      const short = await json<TaskView>(await call('POST', '/v1/tasks', task('коротка')), 201)
      const { note: _, ...without } = task('')
      const none = await json<TaskView>(await call('POST', '/v1/tasks', without), 201)
      const list = await json<Page<TaskView & { noteTruncated: boolean }>>(
        await call('GET', `/v1/tasks?deal=${dealId}&limit=200`),
      )
      const start = (id: string) => {
        const found = list.data.find((item) => item.id === id)
        return { note: found?.note, noteTruncated: found?.noteTruncated }
      }
      expect(start(created.id)).toEqual({
        note: 'ї'.repeat(NOTE_PREVIEW_LENGTH),
        noteTruncated: true,
      })
      expect(start(short.id)).toEqual({ note: 'коротка', noteTruncated: false })
      expect(start(none.id)).toEqual({ note: null, noteTruncated: false })
      const one = await json<TaskView>(await call('GET', `/v1/tasks/${created.id}`))
      expect(one.note).toBe(long)
    })
  })
})
