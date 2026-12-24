import { randomInt } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { withProject } from '@alpi/db'
import { fullPermissions, type RolePermissions } from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createApp } from '../app.ts'
import type { FileView } from '../files/files.ts'
import type { NoteView } from '../notes/notes.ts'
import { type FileStorage, localDiskStorage } from '../storage/storage.ts'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
  type Target,
} from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'
import type { TimelinePage } from '../timeline/timeline.ts'
import { type AttachedType, trashAttached } from './attached.ts'
import { purgeProjectTrash, TRASH_RETENTION_DAYS } from './purge.ts'
import { trashPurgers } from './purgers.ts'
import type { TrashPage } from './routes.ts'

// Корзина заметок и файлов (тикет crm-history/02): в корзину кладёт откат (здесь — прямо
// функцией trashAttached, как движок отката) и удаление заметки ключом (тикет crm-history/12), в
// корзине их не видно в ленте, списках и по id, файл не скачивается; корзина показывает их тому,
// кто видит запись, с автором удаления — пользователем или ключом; вернуть — «корзина: изменять»
// (со строкой истории `deletedAt`), стереть — «корзина: удалять» (файл — вместе с объектом
// хранилища), через 30 дней стирает задача очистки. Удаление руками стирает сразу. Строки истории
// заметки стирает триггер базы вместе с заметкой. Настоящий PostgreSQL (API ходит ролью
// приложения) и настоящий каталог хранилища. Имена — вымышленные.

const DAY_MS = 24 * 60 * 60 * 1000
const text = (value: string) => new TextEncoder().encode(value)

describe('корзина заметок и файлов', () => {
  let h: ApiHarness
  let app: Target
  let storage: FileStorage
  let base: string
  let root: string
  let admin: SignedInUser
  let adminName: string
  let projectA: string
  let projectB: string
  /** Менеджер: охват «свои», без корзины. */
  let manager: SignedInUser
  /** «Керівник»: охват «все», корзина — смотреть и изменять, без «удалять». */
  let head: SignedInUser
  /** Своя роль: сделки «свои», корзина — смотреть и изменять. */
  let ownTrash: SignedInUser
  let key: KeyClient
  let keyName: string
  /** Ключ проекта B: внешний ключ корзины не принимает его для заметки A. */
  let keyB: KeyClient
  let stageA: { pipeline: string; stage: string }
  let stageB: { pipeline: string; stage: string }

  async function createStage(projectId: string) {
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectId, code: `p${randomInt(1e9)}`, name: 'Воронка', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: projectId, pipeline_id: pipeline.id, name: 's1', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { pipeline: pipeline.id, stage: stage.id }
  }

  async function createDeal(projectId: string, ownerId: string | null) {
    const stage = projectId === projectA ? stageA : stageB
    const contact = await h.owner
      .insertInto('contact')
      .values({
        project_id: projectId,
        first_name: `Клієнт ${randomInt(1e9)}`,
        created_by: ownerId,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const deal = await h.owner
      .insertInto('deal')
      .values({
        project_id: projectId,
        title: 'Курс',
        pipeline_id: stage.pipeline,
        stage_id: stage.stage,
        primary_contact_id: contact.id,
        owner_id: ownerId,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return deal.id
  }

  async function memberWithRole(projectId: string, permissions: RolePermissions) {
    const user = await h.signIn()
    const roleId = await createRole(h, projectId, permissions)
    await h.owner
      .insertInto('project_member')
      .values({ project_id: projectId, user_id: user.id, role_id: roleId })
      .execute()
    return user
  }

  const call = (
    user: SignedInUser,
    method: Method,
    url: string,
    project = projectA,
    body?: unknown,
  ) => user.call(app, method, url, { project, body })

  async function json<T>(res: Response, status = 200): Promise<T> {
    expect(res.status).toBe(status)
    return (await res.json()) as T
  }

  async function addNote(dealId: string, by: SignedInUser | KeyClient = admin, project = projectA) {
    const res =
      'email' in by
        ? await call(by, 'POST', `/v1/deals/${dealId}/notes`, project, { text: 'Передзвонити' })
        : await by.call(app, 'POST', `/v1/deals/${dealId}/notes`, { body: { text: 'Від ключа' } })
    return json<NoteView>(res, 201)
  }

  function upload(user: SignedInUser, dealId: string, project: string, to: Target) {
    const target: Target = {
      request: (input, init) => {
        const headers = new Headers(init.headers)
        headers.set('content-type', 'application/octet-stream')
        return to.request(input, { ...init, headers, body: text('вміст файлу') })
      },
    }
    return user.call(target, 'POST', `/v1/deals/${dealId}/files?name=a.txt`, { project })
  }

  const addFile = async (dealId: string, project = projectA) =>
    json<FileView>(await upload(admin, dealId, project, app), 201)

  /** В корзину — как движок отката: функцией, в транзакции проекта. */
  const toTrash = (
    type: AttachedType,
    id: string,
    project = projectA,
    by: string | null = admin.id,
  ) =>
    withProject(
      h.appDb,
      project,
      async (trx) => (await trashAttached(trx, type, id, { actorId: by })) !== null,
    )

  async function trashIds(user: SignedInUser, type: 'note' | 'file', project = projectA) {
    const page = await json<TrashPage>(
      await call(user, 'GET', `/v1/trash?type=${type}&limit=200`, project),
    )
    return page.data.map((item) => item.id)
  }

  async function timelineIds(dealId: string, project = projectA) {
    const page = await json<TimelinePage>(
      await call(admin, 'GET', `/v1/deals/${dealId}/timeline?limit=200`, project),
    )
    return page.data.map((item) => item.id)
  }

  async function storedFiles(): Promise<string[]> {
    const entries = await readdir(root, { recursive: true, withFileTypes: true })
    return entries
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
  }

  const rowExists = async (table: 'note' | 'file', id: string) =>
    (await h.owner.selectFrom(table).select('id').where('id', '=', id).executeTakeFirst()) !==
    undefined

  /** Строки истории заметки `id` (служебным подключением, мимо RLS). */
  const noteHistory = (id: string) =>
    h.owner
      .selectFrom('change_log')
      .select(['field', 'before', 'after', 'actor_id', 'actor_api_key_id'])
      .where('entity_type', '=', 'note')
      .where('entity_id', '=', id)
      .orderBy('recorded_at')
      .execute()

  /** Операции, затронувшие заметку `id` (history_operation_record, тикет crm-history/01). */
  const noteOperations = async (id: string) =>
    (
      await h.owner
        .selectFrom('history_operation_record')
        .select('operation_id')
        .where('entity_type', '=', 'note')
        .where('entity_id', '=', id)
        .execute()
    )
      .map((row) => row.operation_id)
      .sort()

  /** Ключ правит свою заметку `noteId` сделки `dealId`. */
  async function keyEdit(dealId: string, noteId: string, text: string) {
    const res = await key.call(app, 'PATCH', `/v1/deals/${dealId}/notes/${noteId}`, {
      body: { text },
    })
    expect(res.status, await res.text()).toBe(200)
  }

  /** Ключ удаляет свою заметку: 204, как прежде. */
  async function keyDelete(dealId: string, noteId: string) {
    const res = await key.call(app, 'DELETE', `/v1/deals/${dealId}/notes/${noteId}`)
    expect(res.status, await res.text()).toBe(204)
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_note_file_trash')
    base = await mkdtemp(path.join(tmpdir(), 'alpi-trash-'))
    root = path.join(base, 'storage')
    await mkdir(root)
    storage = localDiskStorage(root)
    app = createApp({ auth: h.auth, db: h.appDb, storage })
    admin = await h.signIn('owner')
    adminName = (
      await h.owner
        .selectFrom('user')
        .select('name')
        .where('id', '=', admin.id)
        .executeTakeFirstOrThrow()
    ).name
    projectA = (await h.createProject(admin, 'Кошик А')).id
    projectB = (await h.createProject(admin, 'Кошик Б')).id
    stageA = await createStage(projectA)
    stageB = await createStage(projectB)
    manager = await h.signIn()
    head = await h.signIn()
    await h.addMember(projectA, manager.id, 'manager')
    await h.addMember(projectA, head.id, 'head')
    const own = fullPermissions()
    own.scopes.deals = { read: 'own', write: 'own' }
    own.actions.trash = ['view', 'edit']
    ownTrash = await memberWithRole(projectA, own)
    key = await createApiKey(h, admin, projectA, await createRole(h, projectA, fullPermissions()))
    keyName = (
      await h.owner
        .selectFrom('api_key')
        .select('name')
        .where('id', '=', key.id)
        .executeTakeFirstOrThrow()
    ).name
    keyB = await createApiKey(h, admin, projectB, await createRole(h, projectB, fullPermissions()))
  })

  afterAll(async () => {
    await h?.stop()
    if (base) await rm(base, { recursive: true, force: true })
  })

  describe('изоляция проектов', () => {
    it('корзина и лента B не видят заметок и файлов корзины A без фильтра в коде; вернуть из B — 404', async () => {
      const dealA = await createDeal(projectA, null)
      const dealB = await createDeal(projectB, null)
      const note = await addNote(dealA)
      const file = await addFile(dealA)
      expect(await toTrash('note', note.id)).toBe(true)
      expect(await toTrash('file', file.id)).toBe(true)

      expect(await trashIds(admin, 'note', projectB)).toEqual([])
      expect(await trashIds(admin, 'file', projectB)).toEqual([])
      expect(await timelineIds(dealB, projectB)).toEqual([])
      // RLS: в транзакции B строк корзины A нет, и положить их в корзину из B нельзя.
      const seen = await withProject(h.appDb, projectB, (trx) =>
        Promise.all([
          trx.selectFrom('note').select('id').where('deleted_at', 'is not', null).execute(),
          trx.selectFrom('file').select('id').where('deleted_at', 'is not', null).execute(),
        ]),
      )
      expect(seen).toEqual([[], []])
      expect(await toTrash('note', note.id, projectB)).toBe(false)

      // Вернуть заметку A из контекста B: и через свою сделку B, и через сделку A — 404.
      const viaB = await call(
        admin,
        'POST',
        `/v1/deals/${dealB}/notes/${note.id}/restore`,
        projectB,
      )
      expect(viaB.status).toBe(404)
      expect(await problemOf(viaB)).toEqual({ code: 'NOTE_NOT_FOUND' })
      const viaA = await call(
        admin,
        'POST',
        `/v1/deals/${dealA}/notes/${note.id}/restore`,
        projectB,
      )
      expect(viaA.status).toBe(404)
      expect(await problemOf(viaA)).toEqual({ code: 'DEAL_NOT_FOUND' })
      expect(
        (await call(admin, 'POST', `/v1/deals/${dealB}/files/${file.id}/restore`, projectB)).status,
      ).toBe(404)
      expect(await trashIds(admin, 'note')).toContain(note.id)
    })

    it('история заметки и ключ, положивший её в корзину, в контексте B не видны без фильтра в коде; ключ B заметке A не подставить', async () => {
      const dealA = await createDeal(projectA, null)
      const note = await addNote(dealA, key)
      await keyEdit(dealA, note.id, 'Секрет проєкту А')
      await keyDelete(dealA, note.id)
      expect((await noteHistory(note.id)).map((row) => row.field)).toEqual(['text', 'deletedAt'])

      // RLS: запросы без условия на проект.
      const seen = await withProject(h.appDb, projectB, (trx) =>
        Promise.all([
          trx.selectFrom('change_log').select('id').where('entity_type', '=', 'note').execute(),
          trx
            .selectFrom('note')
            .select('id')
            .where('deleted_by_api_key_id', 'is not', null)
            .execute(),
        ]),
      )
      expect(seen).toEqual([[], []])
      const inA = await withProject(h.appDb, projectA, (trx) =>
        trx
          .selectFrom('note')
          .select('deleted_by_api_key_id')
          .where('id', '=', note.id)
          .executeTakeFirst(),
      )
      expect(inA).toEqual({ deleted_by_api_key_id: key.id })

      // Составной внешний ключ: ключ другого проекта автором удаления не записать.
      await expect(
        h.owner
          .updateTable('note')
          .set({ deleted_by_api_key_id: keyB.id })
          .where('id', '=', note.id)
          .execute(),
      ).rejects.toThrow(/note_deleted_by_api_key_fkey/)
    })
  })

  describe('заметка в корзине', () => {
    it('не видна в ленте и в списках сессии и ключа, по id — 404; возвращается и снова видна', async () => {
      const deal = await createDeal(projectA, null)
      const note = await addNote(deal, key)
      expect(await toTrash('note', note.id)).toBe(true)
      // Второй раз — уже в корзине.
      expect(await toTrash('note', note.id)).toBe(false)

      const listed = async () =>
        (
          await json<{ data: NoteView[] }>(await call(admin, 'GET', `/v1/deals/${deal}/notes`))
        ).data.map((n) => n.id)
      const listedByKey = async () =>
        (
          await json<{ data: NoteView[] }>(await key.call(app, 'GET', `/v1/deals/${deal}/notes`))
        ).data.map((n) => n.id)
      expect(await listed()).not.toContain(note.id)
      expect(await listedByKey()).not.toContain(note.id)
      expect(await timelineIds(deal)).not.toContain(note.id)
      const url = `/v1/deals/${deal}/notes/${note.id}`
      for (const res of [
        await key.call(app, 'PATCH', url, { body: { text: 'Нове' } }),
        await key.call(app, 'DELETE', url),
        await call(admin, 'PUT', url, projectA, { text: 'Нове' }),
        await call(admin, 'DELETE', url),
      ]) {
        expect(res.status).toBe(404)
        expect(await problemOf(res)).toEqual({ code: 'NOTE_NOT_FOUND' })
      }
      expect(await rowExists('note', note.id)).toBe(true)

      // Корзина: со ссылкой на сделку, кто положил.
      const page = await json<TrashPage>(await call(admin, 'GET', '/v1/trash?type=note&limit=200'))
      const item = page.data.find((i) => i.id === note.id)
      expect(item).toMatchObject({
        type: 'note',
        title: 'Від ключа',
        deletedByName: adminName,
        record: { type: 'deal', id: deal },
      })
      expect(
        new Date(item?.purgeAt ?? 0).getTime() - new Date(item?.deletedAt ?? 0).getTime(),
      ).toBe(TRASH_RETENTION_DAYS * DAY_MS)

      const restored = await call(admin, 'POST', `${url}/restore`)
      expect(await json<NoteView>(restored)).toMatchObject({ id: note.id, text: 'Від ключа' })
      expect(await listed()).toContain(note.id)
      expect(await listedByKey()).toContain(note.id)
      expect(await timelineIds(deal)).toContain(note.id)
      expect(await trashIds(admin, 'note')).not.toContain(note.id)
      // Живую заметку «вернуть» нельзя.
      expect((await call(admin, 'POST', `${url}/restore`)).status).toBe(404)
    })

    it('название в корзине — начало текста заметки в одну строку, до 120 символов', async () => {
      const deal = await createDeal(projectA, null)
      const long = `Статус:\n  дзвінок   о 18:00\tsss ${'х'.repeat(200)}`
      const res = await call(admin, 'POST', `/v1/deals/${deal}/notes`, projectA, { text: long })
      const note = await json<NoteView>(res, 201)
      expect(await toTrash('note', note.id)).toBe(true)
      const page = await json<TrashPage>(await call(admin, 'GET', '/v1/trash?type=note&limit=200'))
      const expected = `Статус: дзвінок о 18:00 sss ${'х'.repeat(200)}`.slice(0, 120)
      expect(page.data.find((i) => i.id === note.id)?.title).toBe(expected)
    })

    it('название заметки с форматированием — текст без разметки, ссылки на символы раскрыты (crm-pipedrive-look/45)', async () => {
      const deal = await createDeal(projectA, null)
      const html =
        '<p><b>Ціна</b> &lt; 100 &amp; <a href="https://example.com">торг</a></p>' +
        '<ul><li>пункт</li></ul>'
      const res = await call(admin, 'POST', `/v1/deals/${deal}/notes`, projectA, { text: html })
      const note = await json<NoteView>(res, 201)
      expect(await toTrash('note', note.id)).toBe(true)
      const page = await json<TrashPage>(await call(admin, 'GET', '/v1/trash?type=note&limit=200'))
      expect(page.data.find((i) => i.id === note.id)?.title).toBe('Ціна < 100 & торг • пункт')
    })

    it('название заметки режется по символам, а не по половинкам эмодзи', async () => {
      const deal = await createDeal(projectA, null)
      const text = `${'х'.repeat(119)}😀кінець`
      const res = await call(admin, 'POST', `/v1/deals/${deal}/notes`, projectA, { text })
      const note = await json<NoteView>(res, 201)
      expect(await toTrash('note', note.id)).toBe(true)
      const page = await json<TrashPage>(await call(admin, 'GET', '/v1/trash?type=note&limit=200'))
      expect(page.data.find((i) => i.id === note.id)?.title).toBe(`${'х'.repeat(119)}😀`)
    })

    it('через 30 дней задача очистки стирает заметку окончательно, раньше — нет', async () => {
      const deal = await createDeal(projectA, null)
      const note = await addNote(deal)
      expect(await toTrash('note', note.id)).toBe(true)
      const live = await addNote(deal)
      const purgers = trashPurgers(storage)

      await purgeProjectTrash(h.appDb, projectA, purgers, new Date(Date.now() + 29 * DAY_MS))
      expect(await rowExists('note', note.id)).toBe(true)
      const deleted = await purgeProjectTrash(
        h.appDb,
        projectA,
        purgers,
        new Date(Date.now() + (TRASH_RETENTION_DAYS + 1) * DAY_MS),
      )
      expect(deleted.note).toBeGreaterThanOrEqual(1)
      expect(await rowExists('note', note.id)).toBe(false)
      // Живая заметка не тронута.
      expect(await rowExists('note', live.id)).toBe(true)
    })
  })

  describe('файл в корзине', () => {
    it('не скачивается и не виден; возвращается; окончательное удаление убирает и объект хранилища', async () => {
      const deal = await createDeal(projectA, null)
      const file = await addFile(deal)
      const object = path.join(projectA, file.id)
      expect(await storedFiles()).toContain(object)
      expect(await toTrash('file', file.id)).toBe(true)

      const url = `/v1/deals/${deal}/files/${file.id}`
      const download = await call(admin, 'GET', url)
      expect(download.status).toBe(404)
      expect(await problemOf(download)).toEqual({ code: 'FILE_NOT_FOUND' })
      expect((await call(admin, 'DELETE', url)).status).toBe(404)
      const files = await json<{ data: FileView[] }>(
        await call(admin, 'GET', `/v1/deals/${deal}/files`),
      )
      expect(files.data.map((f) => f.id)).not.toContain(file.id)
      expect(await timelineIds(deal)).not.toContain(file.id)
      // Объект в хранилище остаётся, пока файл в корзине.
      expect(await storedFiles()).toContain(object)
      const page = await json<TrashPage>(await call(admin, 'GET', '/v1/trash?type=file&limit=200'))
      expect(page.data.find((i) => i.id === file.id)).toMatchObject({
        type: 'file',
        title: 'a.txt',
        record: { type: 'deal', id: deal },
      })

      expect(await json<FileView>(await call(admin, 'POST', `${url}/restore`))).toMatchObject({
        id: file.id,
      })
      expect((await call(admin, 'GET', url)).status).toBe(200)

      // Живой файл «стереть из корзины» нельзя.
      expect((await call(admin, 'DELETE', `${url}/permanent`)).status).toBe(404)
      expect(await toTrash('file', file.id)).toBe(true)
      expect((await call(admin, 'DELETE', `${url}/permanent`)).status).toBe(204)
      expect(await rowExists('file', file.id)).toBe(false)
      expect(await storedFiles()).not.toContain(object)
    })

    it('задача очистки через 30 дней стирает файл вместе с объектом хранилища', async () => {
      const deal = await createDeal(projectA, null)
      const file = await addFile(deal)
      const object = path.join(projectA, file.id)
      expect(await toTrash('file', file.id)).toBe(true)
      await purgeProjectTrash(
        h.appDb,
        projectA,
        trashPurgers(storage),
        new Date(Date.now() + (TRASH_RETENTION_DAYS + 1) * DAY_MS),
      )
      expect(await rowExists('file', file.id)).toBe(false)
      expect(await storedFiles()).not.toContain(object)
    })
  })

  describe('права и охват', () => {
    it('без «корзина: изменять» вернуть нельзя, без «удалять» — стереть; чужая сделка вне охвата не видна', async () => {
      const deal = await createDeal(projectA, null)
      const note = await addNote(deal)
      expect(await toTrash('note', note.id)).toBe(true)
      const url = `/v1/deals/${deal}/notes/${note.id}`

      // Менеджер без корзины: ни списка, ни восстановления.
      expect((await call(manager, 'GET', '/v1/trash?type=note')).status).toBe(403)
      const denied = await call(manager, 'POST', `${url}/restore`)
      expect(denied.status).toBe(403)
      expect(await problemOf(denied)).toEqual({ code: 'PERMISSION_DENIED' })
      // «Керівник»: изменять есть, удалять — нет.
      expect((await call(head, 'DELETE', `${url}/permanent`)).status).toBe(403)
      expect(await rowExists('note', note.id)).toBe(true)
      expect((await call(head, 'POST', `${url}/restore`)).status).toBe(200)

      // Своя роль «сделки — свои»: заметка сделки коллеги в корзине не видна и не возвращается.
      const foreignDeal = await createDeal(projectA, manager.id)
      const ownDeal = await createDeal(projectA, ownTrash.id)
      const foreign = await addNote(foreignDeal)
      const own = await addNote(ownDeal)
      expect(await toTrash('note', foreign.id)).toBe(true)
      expect(await toTrash('note', own.id)).toBe(true)
      const seen = await trashIds(ownTrash, 'note')
      expect(seen).toContain(own.id)
      expect(seen).not.toContain(foreign.id)
      const outOfScope = await call(
        ownTrash,
        'POST',
        `/v1/deals/${foreignDeal}/notes/${foreign.id}/restore`,
      )
      expect(outOfScope.status).toBe(404)
      expect(await problemOf(outOfScope)).toEqual({ code: 'DEAL_NOT_FOUND' })
      expect(
        (await call(ownTrash, 'POST', `/v1/deals/${ownDeal}/notes/${own.id}/restore`)).status,
      ).toBe(200)
    })

    it('заметка сделки, которая сама в корзине, в корзине заметок не показывается', async () => {
      const deal = await createDeal(projectA, null)
      const note = await addNote(deal)
      expect(await toTrash('note', note.id)).toBe(true)
      expect((await call(admin, 'DELETE', `/v1/deals/${deal}`)).status).toBe(204)
      expect(await trashIds(admin, 'note')).not.toContain(note.id)
      expect((await call(admin, 'POST', `/v1/deals/${deal}/notes/${note.id}/restore`)).status).toBe(
        404,
      )
    })
  })

  describe('удаление заметки ключом — в корзину (тикет crm-history/12)', () => {
    it('ключ удаляет свою заметку: 204, заметка в корзине с ключом-автором удаления, не видна в списке и ленте, в истории `deletedAt`; корзина показывает имя ключа', async () => {
      const deal = await createDeal(projectA, null)
      const note = await addNote(deal, key)

      await keyDelete(deal, note.id)

      const row = await h.owner
        .selectFrom('note')
        .select(['deleted_at', 'deleted_by', 'deleted_by_api_key_id'])
        .where('id', '=', note.id)
        .executeTakeFirstOrThrow()
      expect(row.deleted_at).not.toBeNull()
      expect(row).toMatchObject({ deleted_by: null, deleted_by_api_key_id: key.id })
      const listed = await json<{ data: NoteView[] }>(
        await key.call(app, 'GET', `/v1/deals/${deal}/notes`),
      )
      expect(listed.data.map((n) => n.id)).not.toContain(note.id)
      expect(await timelineIds(deal)).not.toContain(note.id)
      // Второе удаление той же заметки — её уже не видно.
      expect((await key.call(app, 'DELETE', `/v1/deals/${deal}/notes/${note.id}`)).status).toBe(404)

      expect(await noteHistory(note.id)).toEqual([
        {
          field: 'deletedAt',
          before: null,
          after: new Date(row.deleted_at ?? 0).toISOString(),
          actor_id: null,
          actor_api_key_id: key.id,
        },
      ])
      const page = await json<TrashPage>(await call(admin, 'GET', '/v1/trash?type=note&limit=200'))
      expect(page.data.find((i) => i.id === note.id)).toMatchObject({
        type: 'note',
        title: 'Від ключа',
        deletedByName: keyName,
        record: { type: 'deal', id: deal },
      })
    })
  })

  describe('восстановление заметки — в историю', () => {
    it('возврат удалённой ключом заметки пишет `deletedAt` «время → null» с автором-пользователем и снимает ключ-автора удаления', async () => {
      const deal = await createDeal(projectA, null)
      const note = await addNote(deal, key)
      await keyDelete(deal, note.id)
      const deletedAt = (await noteHistory(note.id))[0]?.after

      const res = await call(admin, 'POST', `/v1/deals/${deal}/notes/${note.id}/restore`)
      expect(await json<NoteView>(res)).toMatchObject({ id: note.id })

      expect(await noteHistory(note.id)).toEqual([
        expect.objectContaining({ field: 'deletedAt', actor_api_key_id: key.id }),
        {
          field: 'deletedAt',
          before: deletedAt,
          after: null,
          actor_id: admin.id,
          actor_api_key_id: null,
        },
      ])
      expect(
        await h.owner
          .selectFrom('note')
          .select(['deleted_at', 'deleted_by', 'deleted_by_api_key_id'])
          .where('id', '=', note.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ deleted_at: null, deleted_by: null, deleted_by_api_key_id: null })
    })

    it('возврат заметки, которую положил откат, тоже пишет `deletedAt` «время → null»', async () => {
      const deal = await createDeal(projectA, null)
      const note = await addNote(deal)
      expect(await toTrash('note', note.id)).toBe(true)
      const { deleted_at } = await h.owner
        .selectFrom('note')
        .select('deleted_at')
        .where('id', '=', note.id)
        .executeTakeFirstOrThrow()

      expect((await call(head, 'POST', `/v1/deals/${deal}/notes/${note.id}/restore`)).status).toBe(
        200,
      )

      expect(await noteHistory(note.id)).toEqual([
        {
          field: 'deletedAt',
          before: new Date(deleted_at ?? 0).toISOString(),
          after: null,
          actor_id: head.id,
          actor_api_key_id: null,
        },
      ])
    })
  })

  describe('текст не живёт дольше заметки', () => {
    /** Заметка ключа с правкой: в истории — строка `text` с прежним текстом. */
    async function editedKeyNote(deal: string) {
      const note = await addNote(deal, key)
      await keyEdit(deal, note.id, 'Новий текст ключа')
      expect(await noteHistory(note.id)).toEqual([
        expect.objectContaining({ field: 'text', before: 'Від ключа', after: 'Новий текст ключа' }),
      ])
      // Запросы ключа: создание и правка.
      const operations = await noteOperations(note.id)
      expect(operations).toHaveLength(2)
      return { note, operations }
    }

    it('окончательное удаление из корзины стирает строки истории заметки; операции, затронувшие её, остаются', async () => {
      const deal = await createDeal(projectA, null)
      const { note, operations } = await editedKeyNote(deal)
      await keyDelete(deal, note.id)
      const withDelete = await noteOperations(note.id)
      expect(withDelete).toEqual(expect.arrayContaining(operations))
      expect(withDelete).toHaveLength(3)

      const res = await call(admin, 'DELETE', `/v1/deals/${deal}/notes/${note.id}/permanent`)
      expect(res.status, await res.text()).toBe(204)

      expect(await rowExists('note', note.id)).toBe(false)
      expect(await noteHistory(note.id)).toEqual([])
      expect(await noteOperations(note.id)).toEqual(withDelete)
    })

    it('удаление заметки человеком — корзина, история цела; окончательное удаление стирает и её (тикет crm-deals/30)', async () => {
      const deal = await createDeal(projectA, null)
      const { note, operations } = await editedKeyNote(deal)

      expect((await call(admin, 'DELETE', `/v1/deals/${deal}/notes/${note.id}`)).status).toBe(204)
      expect(await rowExists('note', note.id)).toBe(true)
      expect(await noteHistory(note.id)).toMatchObject([
        { field: 'text', before: 'Від ключа', actor_api_key_id: key.id },
        { field: 'deletedAt', before: null, actor_id: admin.id, actor_api_key_id: null },
      ])
      expect(await noteOperations(note.id)).toEqual(operations)

      const purged = await call(admin, 'DELETE', `/v1/deals/${deal}/notes/${note.id}/permanent`)
      expect(purged.status).toBe(204)
      expect(await rowExists('note', note.id)).toBe(false)
      expect(await noteHistory(note.id)).toEqual([])
      expect(await noteOperations(note.id)).toEqual(operations)
    })

    it('окончательное удаление сделки с заметкой стирает историю заметки; операция остаётся', async () => {
      const deal = await createDeal(projectA, null)
      const { note, operations } = await editedKeyNote(deal)

      expect((await call(admin, 'DELETE', `/v1/deals/${deal}`)).status).toBe(204)
      expect((await call(admin, 'DELETE', `/v1/deals/${deal}/permanent`)).status).toBe(204)

      expect(await rowExists('note', note.id)).toBe(false)
      expect(await noteHistory(note.id)).toEqual([])
      expect(await noteOperations(note.id)).toEqual(operations)
    })
  })

  describe('обычное удаление', () => {
    it('заметка руками (своя и чужая заметка ключа) — в корзине (тикет crm-deals/30); файл руками стирается сразу', async () => {
      const deal = await createDeal(projectA, null)
      const byUser = await addNote(deal)
      const byKey = await addNote(deal, key)
      const file = await addFile(deal)

      expect((await call(admin, 'DELETE', `/v1/deals/${deal}/notes/${byUser.id}`)).status).toBe(204)
      expect((await call(admin, 'DELETE', `/v1/deals/${deal}/notes/${byKey.id}`)).status).toBe(204)
      expect((await call(admin, 'DELETE', `/v1/deals/${deal}/files/${file.id}`)).status).toBe(204)

      expect(await rowExists('note', byUser.id)).toBe(true)
      expect(await rowExists('note', byKey.id)).toBe(true)
      expect(await rowExists('file', file.id)).toBe(false)
      expect(await storedFiles()).not.toContain(path.join(projectA, file.id))
      const notes = await trashIds(admin, 'note')
      expect(notes).toContain(byUser.id)
      expect(notes).toContain(byKey.id)
      expect(await trashIds(admin, 'file')).not.toContain(file.id)
    })
  })

  // Тикет crm-build/28: запрос человека, которого отключили на ходу, откатывается — строка файла и
  // его содержимое остаются вместе или не остаются вовсе.
  describe('содержимое файла и исход запроса', () => {
    const disable = async (userId: string) =>
      expect(
        (await admin.api('POST', `/members/${userId}/disable`, { project: projectA })).status,
      ).toBe(200)

    /** Запрос `start` к файлу `fileId` ждёт его строку; пока ждёт, `userId` отключают. */
    async function disabledMeanwhile(
      userId: string,
      fileId: string,
      start: () => Promise<Response>,
    ): Promise<Response> {
      let pending: Promise<Response> | undefined
      await h.owner.transaction().execute(async (trx) => {
        await trx.selectFrom('file').select('id').where('id', '=', fileId).forUpdate().execute()
        pending = start()
        await expect
          .poll(async () => {
            const { rows } = await sql<{ n: number }>`
              select count(*)::int as n from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'`.execute(h.owner)
            return rows[0]?.n
          })
          .toBe(1)
        await disable(userId)
      })
      return pending as Promise<Response>
    }

    it.each([
      ['удаления', ''],
      ['окончательного удаления из корзины', '/permanent'],
    ])('отключили во время %s: 403, файл и содержимое на месте', async (_label, suffix) => {
      const user = await memberWithRole(projectA, fullPermissions())
      const deal = await createDeal(projectA, null)
      const file = await addFile(deal)
      const url = `/v1/deals/${deal}/files/${file.id}`
      if (suffix) expect(await toTrash('file', file.id)).toBe(true)
      const res = await disabledMeanwhile(user.id, file.id, () =>
        call(user, 'DELETE', `${url}${suffix}`),
      )
      expect(res.status).toBe(403)
      if (suffix) expect((await call(admin, 'POST', `${url}/restore`)).status).toBe(200)
      const download = await call(admin, 'GET', url)
      expect(download.status).toBe(200)
      expect(await download.text()).toBe('вміст файлу')
    })

    it('отключили во время загрузки: 403, ни строки, ни содержимого', async () => {
      const user = await memberWithRole(projectA, fullPermissions())
      const deal = await createDeal(projectA, null)
      const before = await storedFiles()
      let stored = 0
      const slow = createApp({
        auth: h.auth,
        db: h.appDb,
        storage: {
          ...storage,
          async put(objectKey, content) {
            await storage.put(objectKey, content)
            stored = (await storedFiles()).length
            await disable(user.id)
          },
        },
      })
      expect((await upload(user, deal, projectA, slow)).status).toBe(403)
      expect(stored).toBe(before.length + 1)
      expect(await storedFiles()).toEqual(before)
      expect(await json(await call(admin, 'GET', `/v1/deals/${deal}/files`))).toEqual({
        data: [],
        next_cursor: null,
      })
    })

    it('хранилище не стёрло содержимое: файл удалён, ответ прежний, сбой — в журнале процесса', async () => {
      const deal = await createDeal(projectA, null)
      const file = await addFile(deal)
      const broken = createApp({
        auth: h.auth,
        db: h.appDb,
        storage: { ...storage, delete: () => Promise.reject(new Error('сховище не відповідає')) },
      })
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const res = await admin.call(broken, 'DELETE', `/v1/deals/${deal}/files/${file.id}`, {
          project: projectA,
        })
        expect(res.status).toBe(204)
        expect(logged).toHaveBeenCalledTimes(1)
      } finally {
        logged.mockRestore()
      }
      expect(await rowExists('file', file.id)).toBe(false)
    })

    it('контакт восстановили, пока очистка его ждала: он цел, а просроченный файл стёрт с содержимым', async () => {
      const deal = await createDeal(projectA, null)
      const file = await addFile(deal)
      expect(await toTrash('file', file.id)).toBe(true)
      const { primary_contact_id: contact } = await h.owner
        .selectFrom('deal')
        .select('primary_contact_id')
        .where('id', '=', deal)
        .executeTakeFirstOrThrow()
      const url = `/v1/contacts/${contact}`
      expect((await call(admin, 'DELETE', `${url}?deals=keep`)).status).toBe(204)
      const object = path.join(projectA, file.id)
      let purging: Promise<unknown> | undefined
      await h.owner.transaction().execute(async (trx) => {
        await sql`update contact set deleted_at = null, deleted_by = null
          where id = ${contact}`.execute(trx)
        await sql`update deal set primary_contact_id = ${contact}, trashed_contact_id = null
          where id = ${deal}`.execute(trx)
        purging = purgeProjectTrash(
          h.appDb,
          projectA,
          trashPurgers(storage),
          new Date(Date.now() + (TRASH_RETENTION_DAYS + 1) * DAY_MS),
        )
        await expect
          .poll(async () => {
            const { rows } = await sql<{ n: number }>`
              select count(*)::int as n from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'`.execute(h.owner)
            return rows[0]?.n
          })
          .toBe(1)
        // Строка файла уже удалена, но не зафиксирована: содержимое ещё на месте.
        expect(await storedFiles()).toContain(object)
      })
      await purging
      expect(await rowExists('file', file.id)).toBe(false)
      expect(await storedFiles()).not.toContain(object)
      expect(await json(await call(admin, 'GET', `/v1/deals/${deal}`))).toMatchObject({
        primaryContactId: contact,
      })
    })

    it('очистка корзины откатилась — содержимое файлов на месте', async () => {
      const deal = await createDeal(projectA, null)
      const file = await addFile(deal)
      expect(await toTrash('file', file.id)).toBe(true)
      const purgers = new Map([
        ...trashPurgers(storage),
        ['сбой', { purgeExpired: () => Promise.reject(new Error('сбой очистки')) }] as const,
      ])
      await expect(
        purgeProjectTrash(
          h.appDb,
          projectA,
          purgers,
          new Date(Date.now() + (TRASH_RETENTION_DAYS + 1) * DAY_MS),
        ),
      ).rejects.toThrow('сбой очистки')
      expect(await rowExists('file', file.id)).toBe(true)
      expect(await storedFiles()).toContain(path.join(projectA, file.id))
    })
  })
})
