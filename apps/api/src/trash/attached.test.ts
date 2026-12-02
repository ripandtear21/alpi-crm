import { randomInt } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { withProject } from '@alpi/db'
import { fullPermissions, type RolePermissions } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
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

// Корзина заметок и файлов (тикет crm-history/02): в корзину кладёт только откат (здесь — прямо
// функцией trashAttached, как движок отката), в корзине их не видно в ленте, списках и по id,
// файл не скачивается; корзина показывает их тому, кто видит запись; вернуть — «корзина:
// изменять», стереть — «корзина: удалять» (файл — вместе с объектом хранилища), через 30 дней
// стирает задача очистки. Обычное удаление руками и ключом стирает сразу. Настоящий PostgreSQL
// (API ходит ролью приложения) и настоящий каталог хранилища. Имена — вымышленные.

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

  async function addFile(dealId: string, project = projectA) {
    const target: Target = {
      request: (input, init) => {
        const headers = new Headers(init.headers)
        headers.set('content-type', 'application/octet-stream')
        return app.request(input, { ...init, headers, body: text('вміст файлу') })
      },
    }
    const res = await admin.call(target, 'POST', `/v1/deals/${dealId}/files?name=a.txt`, {
      project,
    })
    return json<FileView>(res, 201)
  }

  /** В корзину — как движок отката: функцией, в транзакции проекта. */
  const toTrash = (
    type: AttachedType,
    id: string,
    project = projectA,
    by: string | null = admin.id,
  ) => withProject(h.appDb, project, (trx) => trashAttached(trx, type, id, by))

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
      const files = await json<FileView[]>(await call(admin, 'GET', `/v1/deals/${deal}/files`))
      expect(files.map((f) => f.id)).not.toContain(file.id)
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

  describe('обычное удаление', () => {
    it('заметка руками и ключом, файл руками — стираются сразу, в корзину не попадают', async () => {
      const deal = await createDeal(projectA, null)
      const byUser = await addNote(deal)
      const byKey = await addNote(deal, key)
      const file = await addFile(deal)

      expect((await call(admin, 'DELETE', `/v1/deals/${deal}/notes/${byUser.id}`)).status).toBe(204)
      expect((await key.call(app, 'DELETE', `/v1/deals/${deal}/notes/${byKey.id}`)).status).toBe(
        204,
      )
      expect((await call(admin, 'DELETE', `/v1/deals/${deal}/files/${file.id}`)).status).toBe(204)

      expect(await rowExists('note', byUser.id)).toBe(false)
      expect(await rowExists('note', byKey.id)).toBe(false)
      expect(await rowExists('file', file.id)).toBe(false)
      expect(await storedFiles()).not.toContain(path.join(projectA, file.id))
      const notes = await trashIds(admin, 'note')
      expect(notes).not.toContain(byUser.id)
      expect(notes).not.toContain(byKey.id)
      expect(await trashIds(admin, 'file')).not.toContain(file.id)
    })
  })
})
