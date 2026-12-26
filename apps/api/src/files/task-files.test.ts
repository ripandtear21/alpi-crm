import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setPipedriveMirror, withProject } from '@alpi/db'
import { fullPermissions, type Page, type RolePermissions } from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import { UNDO_REGISTRY } from '../history/bulk-undo/registry.ts'
import type { UndoProgress } from '../history/routes.ts'
import { planRecords, type UndoStarted, undoContext } from '../history/undo/engine.ts'
import { loadMemberAccess } from '../roles/access.ts'
import { localDiskStorage } from '../storage/storage.ts'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
  type Target,
} from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { bulkOperations } from '../testing/bulk.ts'
import { problemOf } from '../testing/problem.ts'
import { purgeProjectTrash, TRASH_RETENTION_DAYS } from '../trash/purge.ts'
import { trashPurgers } from '../trash/purgers.ts'
import type { TrashPage } from '../trash/routes.ts'
import type { FileView } from './files.ts'

// Файлы задачи (тикет crm-pipedrive-sync/46): приложить, увидеть, скачать, убрать в корзину и вернуть —
// по праву на саму задачу; чужой проект и чужая задача — 404; ключ API; задача в корзине и стёртая;
// события и отмена изменений ключа. Настоящий PostgreSQL (API ходит ролью приложения) и настоящий
// каталог хранилища. Имена и содержимое — выдуманные.

const CONTENT = 'вигаданий вміст'
const LINK = { name: 'Програма', url: 'https://files.example.com/program' }
const DAY_MS = 24 * 60 * 60 * 1000

describe('файлы задачи', () => {
  let h: ApiHarness
  let app: Target
  let root: string
  let admin: SignedInUser
  let project: string
  let other: string
  let key: KeyClient
  let counter = 0

  type Caller = SignedInUser | KeyClient

  function permissions(change: (p: RolePermissions) => void = () => {}): RolePermissions {
    const p = fullPermissions()
    change(p)
    return p
  }

  /** Новый участник проекта с правами `change` поверх полных. */
  async function member(change?: (p: RolePermissions) => void): Promise<SignedInUser> {
    const user = await h.signIn()
    const role_id = await createRole(h, project, permissions(change))
    await h.owner
      .insertInto('project_member')
      .values({ project_id: project, user_id: user.id, role_id })
      .execute()
    return user
  }

  /** Задача проекта с ответственным `ownerId`. */
  async function task(ownerId = admin.id, projectId = project): Promise<string> {
    const n = ++counter
    const type = await h.owner
      .selectFrom('task_type')
      .select('id')
      .where('project_id', '=', projectId)
      .limit(1)
      .executeTakeFirstOrThrow()
    const row = await h.owner
      .insertInto('task')
      .values({
        project_id: projectId,
        type_id: type.id,
        subject: `Дзвінок ${n}`,
        start_date: '2026-12-10',
        end_date: '2026-12-10',
        owner_id: ownerId,
        created_by: admin.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  const call = (who: Caller, method: Method, url: string, body?: unknown, projectId = project) =>
    who.call(app, method, url, { project: projectId, ...(body === undefined ? {} : { body }) })

  async function json<T>(answer: Response | Promise<Response>, status = 200): Promise<T> {
    const res = await answer
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  /** Загрузка: тело запроса — сам файл. */
  function upload(who: Caller, taskId: string, projectId = project): Promise<Response> {
    const target: Target = {
      request: (input, init) => {
        const headers = new Headers(init.headers)
        headers.set('content-type', 'application/octet-stream')
        return app.request(input, { ...init, headers, body: CONTENT })
      },
    }
    return who.call(target, 'POST', `${filesOf(taskId)}?name=a.txt`, { project: projectId })
  }

  const filesOf = (taskId: string) => `/v1/tasks/${taskId}/files`
  const addFile = (who: Caller, taskId: string) => json<FileView>(upload(who, taskId), 201)
  const addLink = (who: Caller, taskId: string) =>
    json<FileView>(call(who, 'POST', `${filesOf(taskId)}/link`, LINK), 201)

  const listed = async (who: Caller, taskId: string) =>
    (await json<Page<FileView>>(call(who, 'GET', filesOf(taskId)))).data.map((file) => file.id)

  const trashed = async (who: Caller) =>
    (await json<TrashPage>(call(who, 'GET', '/v1/trash?type=file&limit=200'))).data

  const row = (id: string) =>
    h.owner
      .selectFrom('file')
      .select(['task_id', 'deleted_at', 'deleted_by', 'deleted_by_api_key_id'])
      .where('id', '=', id)
      .executeTakeFirst()

  /** Объекты хранилища проекта. */
  const stored = async () =>
    (await readdir(root, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)

  const refusal = async (answer: Response | Promise<Response>) => {
    const res = await answer
    return { status: res.status, code: (await problemOf(res)).code }
  }
  const DENIED = { status: 403, code: 'PERMISSION_DENIED' }
  const NO_TASK = { status: 404, code: 'TASK_NOT_FOUND' }
  const NO_FILE = { status: 404, code: 'FILE_NOT_FOUND' }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_task_files')
    root = await mkdtemp(path.join(tmpdir(), 'alpi-task-files-'))
    app = createApp({ auth: h.auth, db: h.appDb, storage: localDiskStorage(root) })
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Файли задач А')).id
    other = (await h.createProject(admin, 'Файли задач Б')).id
    for (const id of [project, other]) {
      await h.owner
        .insertInto('task_type')
        .values({ project_id: id, name: 'Дзвінок (файли)', icon: 'call', sort: 100 })
        .execute()
    }
    key = await createApiKey(h, admin, project, await createRole(h, project, fullPermissions()))
  })

  afterAll(async () => {
    await h?.stop()
    if (root) await rm(root, { recursive: true, force: true })
  })

  it('человек: приложить, скачать, убрать в корзину, вернуть и стереть вместе с содержимым', async () => {
    const id = await task()
    const file = await addFile(admin, id)
    expect(file).toMatchObject({ name: 'a.txt', contentType: 'text/plain', authorId: admin.id })
    expect(await row(file.id)).toMatchObject({ task_id: id })
    const link = await addLink(admin, id)
    expect(await listed(admin, id)).toEqual([link.id, file.id])
    const url = `${filesOf(id)}/${file.id}`
    const download = await call(admin, 'GET', url)
    expect(download.headers.get('content-disposition')).toContain('attachment')
    expect(await download.text()).toBe(CONTENT)

    expect((await call(admin, 'DELETE', url)).status).toBe(204)
    expect(await row(file.id)).toMatchObject({
      deleted_at: expect.any(Date),
      deleted_by: admin.id,
      deleted_by_api_key_id: null,
    })
    expect(await listed(admin, id)).toEqual([link.id])
    expect(await refusal(call(admin, 'GET', url))).toEqual(NO_FILE)
    expect((await trashed(admin)).find((item) => item.id === file.id)).toMatchObject({
      type: 'file',
      title: 'a.txt',
      record: { type: 'task', id },
    })
    expect(await stored()).toContain(file.id)

    expect(await json(call(admin, 'POST', `${url}/restore`))).toEqual(file)
    expect((await call(admin, 'GET', url)).status).toBe(200)
    // Живой файл окончательно не стереть.
    expect(await refusal(call(admin, 'DELETE', `${url}/permanent`))).toEqual(NO_FILE)
    expect((await call(admin, 'DELETE', url)).status).toBe(204)
    expect((await call(admin, 'DELETE', `${url}/permanent`)).status).toBe(204)
    expect(await row(file.id)).toBeUndefined()
    expect(await stored()).not.toContain(file.id)
  })

  it('история: корзина и возврат — строками файла с автором', async () => {
    const id = await task()
    const { id: file } = await addLink(admin, id)
    await call(admin, 'DELETE', `${filesOf(id)}/${file}`)
    await call(key, 'POST', `${filesOf(id)}/${file}/restore`)
    const rows = await h.owner
      .selectFrom('change_log')
      .select(['field', 'actor_id', 'actor_api_key_id'])
      .where('entity_type', '=', 'file')
      .where('entity_id', '=', file)
      .orderBy('recorded_at')
      .execute()
    expect(rows).toEqual([
      { field: 'deletedAt', actor_id: admin.id, actor_api_key_id: null },
      { field: 'deletedAt', actor_id: null, actor_api_key_id: key.id },
    ])
  })

  describe('права — как на саму задачу', () => {
    it('«смотреть» — читает и скачивает, но не прикладывает и не убирает', async () => {
      const id = await task()
      const file = await addFile(admin, id)
      const viewer = await member((p) => {
        p.actions.tasks = ['view']
      })
      expect(await listed(viewer, id)).toEqual([file.id])
      expect((await call(viewer, 'GET', `${filesOf(id)}/${file.id}`)).status).toBe(200)
      expect(await refusal(upload(viewer, id))).toEqual(DENIED)
      expect(await refusal(call(viewer, 'POST', `${filesOf(id)}/link`, LINK))).toEqual(DENIED)
      expect(await refusal(call(viewer, 'DELETE', `${filesOf(id)}/${file.id}`))).toEqual(DENIED)
      expect(await listed(admin, id)).toEqual([file.id])
    })

    it('без права на задачи — ни списка, ни файла в корзине, хотя сделки видны', async () => {
      const id = await task()
      const file = await addLink(admin, id)
      expect((await call(admin, 'DELETE', `${filesOf(id)}/${file.id}`)).status).toBe(204)
      const seller = await member((p) => {
        p.actions.tasks = []
      })
      expect(await refusal(call(seller, 'GET', filesOf(id)))).toEqual(DENIED)
      expect((await trashed(seller)).map((item) => item.id)).not.toContain(file.id)
      expect((await trashed(admin)).map((item) => item.id)).toContain(file.id)
    })

    it('охват «свои»: файлы чужой задачи — 404 и не видны в корзине; свои — видны', async () => {
      const own = await member((p) => {
        p.scopes.tasks = { read: 'own', write: 'own' }
      })
      const [foreign, mine] = [await task(), await task(own.id)]
      const files = { foreign: await addLink(admin, foreign), mine: await addLink(admin, mine) }
      const url = `${filesOf(foreign)}/${files.foreign.id}`
      expect(await listed(own, mine)).toEqual([files.mine.id])
      expect(await refusal(call(own, 'GET', filesOf(foreign)))).toEqual(NO_TASK)
      expect(await refusal(call(own, 'GET', url))).toEqual(NO_TASK)
      expect(await refusal(upload(own, foreign))).toEqual(NO_TASK)
      expect(await refusal(call(own, 'DELETE', url))).toEqual(NO_TASK)
      // Файл чужой задачи не достать через свою.
      const through = `${filesOf(mine)}/${files.foreign.id}`
      expect(await refusal(call(own, 'GET', through))).toEqual(NO_FILE)
      expect(await refusal(call(own, 'DELETE', through))).toEqual(NO_FILE)
      for (const [id, file] of [
        [foreign, files.foreign],
        [mine, files.mine],
      ] as const) {
        expect((await call(admin, 'DELETE', `${filesOf(id)}/${file.id}`)).status).toBe(204)
      }
      expect(await refusal(call(own, 'POST', `${url}/restore`))).toEqual(NO_TASK)
      const seen = (await trashed(own)).map((item) => item.id)
      expect(seen).toContain(files.mine.id)
      expect(seen).not.toContain(files.foreign.id)
    })

    it('видит все, меняет свои: чужую читает, приложить, убрать и вернуть — 403', async () => {
      const narrow = await member((p) => {
        p.scopes.tasks = { read: 'all', write: 'own' }
      })
      const id = await task()
      const [file, gone] = [await addLink(admin, id), await addLink(admin, id)]
      expect((await call(admin, 'DELETE', `${filesOf(id)}/${gone.id}`)).status).toBe(204)
      expect(await listed(narrow, id)).toEqual([file.id])
      expect(await refusal(upload(narrow, id))).toEqual(DENIED)
      expect(await refusal(call(narrow, 'DELETE', `${filesOf(id)}/${file.id}`))).toEqual(DENIED)
      const restore = `${filesOf(id)}/${gone.id}/restore`
      expect(await refusal(call(narrow, 'POST', restore))).toEqual(DENIED)
    })

    it('«изменять» без «удалять»: свой файл убирает, чужой — нет; корзина закрыта', async () => {
      const editor = await member((p) => {
        p.actions.tasks = ['view', 'edit']
        p.actions.trash = []
      })
      const id = await task()
      const [own, human] = [await addFile(editor, id), await addLink(admin, id)]
      expect(await refusal(call(editor, 'DELETE', `${filesOf(id)}/${human.id}`))).toEqual(DENIED)
      expect((await call(editor, 'DELETE', `${filesOf(id)}/${own.id}`)).status).toBe(204)
      const url = `${filesOf(id)}/${own.id}`
      expect(await refusal(call(editor, 'POST', `${url}/restore`))).toEqual(DENIED)
      expect(await refusal(call(editor, 'DELETE', `${url}/permanent`))).toEqual(DENIED)
    })
  })

  it('чужой проект: каждое действие — 404, строк в его контексте нет', async () => {
    const id = await task()
    const file = await addFile(admin, id)
    const url = `${filesOf(id)}/${file.id}`
    const before = await stored()
    expect(await refusal(call(admin, 'GET', filesOf(id), undefined, other))).toEqual(NO_TASK)
    expect(await refusal(upload(admin, id, other))).toEqual(NO_TASK)
    for (const [method, tail] of [
      ['GET', ''],
      ['DELETE', ''],
      ['POST', '/restore'],
      ['DELETE', '/permanent'],
    ] as const) {
      expect(await refusal(call(admin, method, `${url}${tail}`, undefined, other))).toEqual(NO_TASK)
    }
    const foreign = await createApiKey(
      h,
      admin,
      other,
      await createRole(h, other, fullPermissions()),
    )
    expect(await refusal(foreign.call(app, 'GET', filesOf(id)))).toEqual(NO_TASK)
    // Row-level security: запрос без условия на проект.
    const seen = await withProject(h.appDb, other, (trx) =>
      trx.selectFrom('file').select('id').where('task_id', 'is not', null).execute(),
    )
    expect(seen).toEqual([])
    expect(await stored()).toEqual(before)
    expect(await listed(admin, id)).toEqual([file.id])
  })

  it('ключ API: приложить, скачать, убрать и вернуть; автор — ключ, стереть окончательно не может', async () => {
    const id = await task()
    const file = await addFile(key, id)
    expect(file).toMatchObject({ authorId: null, authorApiKeyId: key.id })
    const url = `${filesOf(id)}/${file.id}`
    expect(await (await call(key, 'GET', url)).text()).toBe(CONTENT)
    expect((await call(key, 'DELETE', url)).status).toBe(204)
    expect(await row(file.id)).toMatchObject({ deleted_by: null, deleted_by_api_key_id: key.id })
    expect(await refusal(call(key, 'DELETE', `${url}/permanent`))).toEqual({
      status: 403,
      code: 'API_KEY_NOT_ALLOWED',
    })
    expect(await json(call(key, 'POST', `${url}/restore`))).toEqual(file)
    expect(await listed(key, id)).toEqual([file.id])
  })

  it('проект в зеркале: читать можно, менять — 409', async () => {
    const id = await task()
    const file = await addFile(admin, id)
    const mirror = { status: 409, code: 'PROJECT_MIRROR_READ_ONLY' }
    await setPipedriveMirror(h.owner, project, true)
    try {
      expect(await refusal(upload(admin, id))).toEqual(mirror)
      expect(await refusal(call(admin, 'POST', `${filesOf(id)}/link`, LINK))).toEqual(mirror)
      expect(await refusal(call(admin, 'DELETE', `${filesOf(id)}/${file.id}`))).toEqual(mirror)
      expect(await listed(admin, id)).toEqual([file.id])
      expect((await call(admin, 'GET', `${filesOf(id)}/${file.id}`)).status).toBe(200)
    } finally {
      await setPipedriveMirror(h.owner, project, false)
    }
  })

  describe('задача и её файлы вместе', () => {
    it('задача в корзине — файлов не видно нигде; вернулась — они на месте', async () => {
      const id = await task()
      const [file, gone] = [await addFile(admin, id), await addLink(admin, id)]
      expect((await call(admin, 'DELETE', `${filesOf(id)}/${gone.id}`)).status).toBe(204)
      expect((await call(admin, 'DELETE', `/v1/tasks/${id}`)).status).toBe(204)
      expect(await refusal(call(admin, 'GET', filesOf(id)))).toEqual(NO_TASK)
      expect(await refusal(call(admin, 'GET', `${filesOf(id)}/${file.id}`))).toEqual(NO_TASK)
      expect(await refusal(upload(admin, id))).toEqual(NO_TASK)
      expect((await trashed(admin)).map((item) => item.id)).not.toContain(gone.id)
      expect((await call(admin, 'POST', `/v1/tasks/${id}/restore`)).status).toBe(200)
      expect(await listed(admin, id)).toEqual([file.id])
      expect((await trashed(admin)).map((item) => item.id)).toContain(gone.id)
    })

    it('задачу стёрли — файлов нет, содержимое убирает ночная очистка; чужие файлы целы', async () => {
      const [id, neighbour] = [await task(), await task()]
      const [file, kept] = [await addFile(admin, id), await addFile(admin, neighbour)]
      expect((await call(admin, 'DELETE', `/v1/tasks/${id}`)).status).toBe(204)
      expect((await call(admin, 'DELETE', `/v1/tasks/${id}/permanent`)).status).toBe(204)
      expect(await row(file.id)).toBeUndefined()
      const later = new Date(Date.now() + (TRASH_RETENTION_DAYS + 1) * DAY_MS)
      await purgeProjectTrash(h.appDb, project, trashPurgers(localDiskStorage(root)), later)
      expect(await stored()).not.toContain(file.id)
      expect(await stored()).toContain(kept.id)
      expect(await listed(admin, neighbour)).toEqual([kept.id])
    })

    it('стёрли задачу с файлом Pipedrive, который раньше убрал человек, — удаление помнит ссылка (тикет crm-pipedrive-sync/45)', async () => {
      const id = await task()
      const byHuman = await addFile(admin, id)
      const byKey = await addFile(admin, id)
      const bySync = await addFile(admin, id)
      const kept = await addFile(admin, id)
      await h.owner
        .insertInto('external_link')
        .values(
          [byHuman, byKey, bySync, kept].map((file, i) => ({
            project_id: project,
            entity_type: 'file',
            entity_id: file.id,
            source: 'pipedrive',
            external_id: String(9001 + i),
          })),
        )
        .execute()
      for (const [who, file] of [
        [admin, byHuman],
        [key, byKey],
      ] as const) {
        expect((await call(who, 'DELETE', `${filesOf(id)}/${file.id}`)).status).toBe(204)
      }
      await h.owner
        .updateTable('file')
        .set({ deleted_at: new Date() })
        .where('id', '=', bySync.id)
        .execute()
      expect((await call(admin, 'DELETE', `/v1/tasks/${id}`)).status).toBe(204)
      expect((await call(admin, 'DELETE', `/v1/tasks/${id}/permanent`)).status).toBe(204)
      const links = await h.owner
        .selectFrom('external_link')
        .select(['entity_id', 'removed_version'])
        .where('project_id', '=', project)
        .where('entity_type', '=', 'file')
        .where('external_id', 'like', '900%')
        .execute()
      expect(links).toHaveLength(4)
      const remembered = links.flatMap((link) => (link.removed_version ? [link.entity_id] : []))
      expect(remembered.sort()).toEqual([byHuman.id, byKey.id].sort())
    })

    it('через 30 дней очистка стирает файл из корзины и задачу, которую убрал человек, с файлом', async () => {
      const [id, whole] = [await task(), await task()]
      const [file, inside] = [await addFile(admin, id), await addFile(admin, whole)]
      expect((await call(admin, 'DELETE', `${filesOf(id)}/${file.id}`)).status).toBe(204)
      expect((await call(admin, 'DELETE', `/v1/tasks/${whole}`)).status).toBe(204)
      const purgers = trashPurgers(localDiskStorage(root))
      const after = (days: number) => new Date(Date.now() + days * DAY_MS)
      await purgeProjectTrash(h.appDb, project, purgers, after(TRASH_RETENTION_DAYS - 1))
      expect([await row(file.id), await row(inside.id)]).not.toContain(undefined)
      await purgeProjectTrash(h.appDb, project, purgers, after(TRASH_RETENTION_DAYS + 1))
      expect([await row(file.id), await row(inside.id)]).toEqual([undefined, undefined])
      expect(await stored()).not.toContain(file.id)
      expect((await call(admin, 'GET', `/v1/tasks/${id}`)).status).toBe(200)
    })
  })

  it('события файла задачи — с id задачи', async () => {
    const id = await task()
    const file = await addLink(admin, id)
    await call(admin, 'DELETE', `${filesOf(id)}/${file.id}`)
    await call(admin, 'POST', `${filesOf(id)}/${file.id}/restore`)
    const { rows } = await sql<{ type: string; task: string | null; deal: string | null }>`
      select type, body -> 'data' ->> 'task_id' as task, body -> 'data' ->> 'deal_id' as deal
      from webhook_event where entity_id = ${file.id}
    `.execute(h.owner)
    expect(new Set(rows.map((event) => event.type))).toEqual(
      new Set(['file.created', 'file.trashed', 'file.restored']),
    )
    expect(rows.map((event) => [event.task, event.deal])).toEqual(rows.map(() => [id, null]))
  })

  describe('отмена изменений ключа', () => {
    const newKey = async () =>
      createApiKey(h, admin, project, await createRole(h, project, fullPermissions()))

    it('приложенный файл — в корзину, убранный возвращается, пропущенный в корзине назван со своей задачей', async () => {
      const own = await newKey()
      const id = await task()
      const human = await addLink(admin, id)
      const later = await addLink(admin, id)
      const added = await addLink(own, id)
      expect((await call(own, 'DELETE', `${filesOf(id)}/${human.id}`)).status).toBe(204)
      // После ключа файл вернул человек, а убрал другой ключ: отмена его не трогает.
      const url = `${filesOf(id)}/${later.id}`
      expect((await call(own, 'DELETE', url)).status).toBe(204)
      expect((await call(admin, 'POST', `${url}/restore`)).status).toBe(200)
      expect((await call(key, 'DELETE', url)).status).toBe(204)
      const ops = bulkOperations(h, [], project)
      const { bulkJobId, undoId } = await json<UndoStarted>(
        admin.call(ops.app, 'POST', `/v1/api-keys/${own.id}/undo`, {
          project,
          body: {
            from: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
            to: new Date(Date.now() + 60_000).toISOString(),
          },
        }),
        202,
      )
      await ops.run(bulkJobId)
      expect(await listed(admin, id)).toEqual([human.id])
      expect(await row(added.id)).toMatchObject({ deleted_by: admin.id })
      const { items } = await json<UndoProgress>(
        admin.call(ops.app, 'GET', `/v1/history/undos/${undoId}?limit=200`, { project }),
      )
      const skipped = items.filter((item) => item.outcome === 'skipped')
      expect(skipped).toMatchObject([
        {
          entityType: 'file',
          entityId: later.id,
          reason: 'TRASHED_AFTER',
          trash: { parent: { entityType: 'task', entityId: id } },
        },
      ])
    })

    it('файл задачи вне охвата того, кто отменяет, — пропуск NO_PERMISSION', async () => {
      const own = await newKey()
      const narrow = await member((p) => {
        p.scopes.tasks = { read: 'all', write: 'own' }
      })
      const [foreign, mine] = [await task(), await task(narrow.id)]
      const refs = [await addLink(own, foreign), await addLink(own, mine)].map((file) => ({
        entityType: 'file',
        entityId: file.id,
      }))
      const operations = await h.owner
        .selectFrom('history_operation')
        .select('id')
        .where('api_key_id', '=', own.id)
        .execute()
      const plans = await withProject(h.appDb, project, async (trx) => {
        const access = await loadMemberAccess(trx, narrow.id)
        if (!access) throw new Error('не участник проекта')
        const ctx = await undoContext(trx, randomUUID(), narrow.id, access)
        const ids = operations.map((operation) => operation.id)
        const undone = { rows: new Set<string>(), stale: new Set<string>() }
        const options = { lock: false, undone }
        return planRecords(trx, UNDO_REGISTRY, ctx, ids, refs, options)
      })
      const planned = new Map(plans.map((plan) => [plan.ref.entityId, plan]))
      expect(refs.map((ref) => planned.get(ref.entityId)?.action.kind)).toEqual(['none', 'trash'])
      const refused = planned.get(refs[0]?.entityId ?? '')
      expect(refused?.items.map((item) => item.reason)).toEqual(['NO_PERMISSION'])
    })
  })
})
