import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setPipedriveMirror } from '@alpi/db'
import {
  fullPermissions,
  IDEMPOTENCY_KEY_HEADER,
  type Page,
  type RolePermissions,
} from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import { localDiskStorage } from '../storage/storage.ts'
import {
  type ApiHarness,
  type Method,
  ORIGIN,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'
import type { TimelinePage } from '../timeline/timeline.ts'
import type { TrashPage } from '../trash/routes.ts'
import type { FileView } from './files.ts'
import { MAX_FILE_BYTES } from './openapi.ts'

// Файлы по ключу API (тикет crm-integrations-api/30): список, скачать, приложить, ссылка, корзина и
// возврат — с правами роли и в проекте ключа; автор файла — ключ, и после отзыва ключа тоже; повтор с
// тем же Idempotency-Key второго файла не создаёт. Настоящий PostgreSQL (API ходит ролью приложения)
// и настоящий каталог хранилища. Имена и содержимое — выдуманные.

const CONTENT = 'вигаданий вміст'

const SECTIONS = ['deals', 'contacts', 'organizations'] as const
type Section = (typeof SECTIONS)[number]

describe('файлы по ключу API', () => {
  let h: ApiHarness
  let app: ReturnType<typeof createApp>
  let root: string
  let admin: SignedInUser
  let projectA: string
  let projectB: string
  let full: KeyClient
  /** Смотрит всё, ничего не меняет. */
  let viewer: KeyClient
  /** «Изменять» без «удалять» и без корзины. */
  let editor: KeyClient
  /** Видит всё, меняет только «свои» записи — у ключа их нет. */
  let narrow: KeyClient
  let keyB: KeyClient
  let counter = 0

  function permissions(change: (p: RolePermissions) => void = () => {}): RolePermissions {
    const p = fullPermissions()
    change(p)
    return p
  }

  const keyWith = async (project: string, p: RolePermissions, name?: string) =>
    createApiKey(h, admin, project, await createRole(h, project, p), name)

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  /** Записи проекта с ответственным `owner`: сделка, её контакт и организация. */
  async function records(project = projectA): Promise<Record<Section, string>> {
    const n = ++counter
    const insert = async (table: 'organization' | 'contact' | 'pipeline', values: object) =>
      (
        await h.owner
          .insertInto(table)
          .values({ project_id: project, ...values } as never)
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id
    const organizations = await insert('organization', { name: `Організація ${n}` })
    const contacts = await insert('contact', { first_name: `Клієнт ${n}`, owner_id: admin.id })
    const pipeline = await insert('pipeline', { code: `f${n}`, name: `Воронка ${n}`, position: n })
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: pipeline, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const deal = await h.owner
      .insertInto('deal')
      .values({
        project_id: project,
        title: `Угода ${n}`,
        pipeline_id: pipeline,
        stage_id: stage.id,
        primary_contact_id: contacts,
        owner_id: admin.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { deals: deal.id, contacts, organizations }
  }

  const call = (key: KeyClient, method: Method, url: string, body?: unknown) =>
    key.call(app, method, url, { body })

  /** Загрузка: тело запроса — сам файл. */
  function upload(
    key: KeyClient,
    url: string,
    body: string | Uint8Array<ArrayBuffer> = CONTENT,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    return Promise.resolve(
      app.request(`${ORIGIN}${url}`, {
        method: 'POST',
        headers: {
          origin: ORIGIN,
          authorization: `Bearer ${key.secret}`,
          'content-type': 'application/octet-stream',
          ...headers,
        },
        body,
      }),
    )
  }

  const filesOf = (section: Section, id: string) => `/v1/${section}/${id}/files`

  async function addFile(key: KeyClient, url: string, name = 'програма.txt'): Promise<FileView> {
    return json(await upload(key, `${url}?name=${encodeURIComponent(name)}`), 201)
  }

  /** Файл администратора у записи. */
  async function adminLink(url: string): Promise<FileView> {
    const body = { name: 'Файл людини', url: 'https://files.example.com/a' }
    return json(await admin.call(app, 'POST', `${url}/link`, { project: projectA, body }), 201)
  }

  const listed = async (key: KeyClient, url: string) =>
    (await json<Page<FileView>>(await call(key, 'GET', url))).data.map((f) => f.id)

  const fileRow = (id: string) =>
    h.owner
      .selectFrom('file')
      .select([
        'author_id',
        'author_api_key_id',
        'deleted_at',
        'deleted_by',
        'deleted_by_api_key_id',
      ])
      .where('id', '=', id)
      .executeTakeFirst()

  /** Сколько файлов лежит в хранилище. */
  const stored = async () =>
    (await readdir(root, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).length

  const refusal = async (res: Response) => ({ status: res.status, ...(await problemOf(res)) })
  const denied = { status: 403, code: 'PERMISSION_DENIED' }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_files_api_key')
    root = await mkdtemp(path.join(tmpdir(), 'alpi-key-files-'))
    app = createApp({ auth: h.auth, db: h.appDb, storage: localDiskStorage(root) })
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Файли А')).id
    projectB = (await h.createProject(admin, 'Файли Б')).id
    full = await keyWith(projectA, permissions(), 'Вигадана інтеграція')
    viewer = await keyWith(
      projectA,
      permissions((p) => {
        for (const section of SECTIONS) p.actions[section] = ['view']
      }),
    )
    editor = await keyWith(
      projectA,
      permissions((p) => {
        for (const section of SECTIONS) p.actions[section] = ['view', 'edit']
        p.actions.trash = []
      }),
    )
    narrow = await keyWith(
      projectA,
      permissions((p) => {
        p.scopes.deals = { read: 'all', write: 'own' }
        p.scopes.contacts = { read: 'all', write: 'own' }
      }),
    )
    keyB = await keyWith(projectB, permissions())
  })

  afterAll(async () => {
    await h?.stop()
    if (root) await rm(root, { recursive: true, force: true })
  })

  it.each(SECTIONS)(
    '%s: приложить, увидеть в списке и ленте с названием ключа, скачать, убрать в корзину и вернуть',
    async (section) => {
      const id = (await records())[section]
      const url = filesOf(section, id)
      const file = await addFile(full, url)
      expect(file).toMatchObject({
        name: 'програма.txt',
        external: false,
        contentType: 'text/plain',
        size: new TextEncoder().encode(CONTENT).length,
        warning: false,
        authorId: null,
        authorApiKeyId: full.id,
        authorName: 'Вигадана інтеграція',
      })
      expect(await json(await call(full, 'GET', url))).toEqual({ data: [file], next_cursor: null })
      const timeline = await json<TimelinePage>(
        await admin.call(app, 'GET', `/v1/${section}/${id}/timeline?type=file`, {
          project: projectA,
        }),
      )
      expect(timeline.data).toEqual([
        expect.objectContaining({
          id: file.id,
          actorId: null,
          actorApiKeyId: full.id,
          actorName: 'Вигадана інтеграція',
        }),
      ])
      const download = await call(full, 'GET', `${url}/${file.id}`)
      expect(download.status).toBe(200)
      expect(download.headers.get('content-disposition')).toContain('attachment')
      expect(await download.text()).toBe(CONTENT)

      expect((await call(full, 'DELETE', `${url}/${file.id}`)).status).toBe(204)
      expect(await fileRow(file.id)).toMatchObject({
        deleted_at: expect.any(Date),
        deleted_by: null,
        deleted_by_api_key_id: full.id,
      })
      expect(await listed(full, url)).toEqual([])
      expect((await call(full, 'GET', `${url}/${file.id}`)).status).toBe(404)
      const trash = await json<TrashPage>(
        await admin.call(app, 'GET', '/v1/trash?type=file', { project: projectA }),
      )
      expect(trash.data.find((item) => item.id === file.id)).toMatchObject({
        deletedByName: 'Вигадана інтеграція',
      })

      expect(await json(await call(full, 'POST', `${url}/${file.id}/restore`))).toEqual(file)
      expect(await listed(full, url)).toEqual([file.id])
      expect(await fileRow(file.id)).toMatchObject({
        deleted_at: null,
        deleted_by_api_key_id: null,
      })
      expect(await refusal(await call(full, 'POST', `${url}/${file.id}/restore`))).toEqual({
        status: 404,
        code: 'FILE_NOT_FOUND',
      })
      const history = await h.owner
        .selectFrom('change_log')
        .select(['field', 'before', 'after', 'actor_id', 'actor_api_key_id'])
        .where('entity_type', '=', 'file')
        .where('entity_id', '=', file.id)
        .orderBy('recorded_at')
        .execute()
      const at = expect.any(String)
      const byKey = { field: 'deletedAt', actor_id: null, actor_api_key_id: full.id }
      expect(history).toEqual([
        { ...byKey, before: null, after: at },
        { ...byKey, before: at, after: null },
      ])
    },
  )

  it('ссылка на файл — от имени ключа; скачать её через CRM нельзя', async () => {
    const url = filesOf('deals', (await records()).deals)
    const link = await json<FileView>(
      await call(full, 'POST', `${url}/link`, {
        name: 'Програма',
        url: 'https://files.example.com/program',
      }),
      201,
    )
    expect(link).toMatchObject({ external: true, authorId: null, authorApiKeyId: full.id })
    expect(await refusal(await call(full, 'GET', `${url}/${link.id}`))).toMatchObject({
      status: 409,
      code: 'FILE_IS_LINK',
    })
  })

  it('пределы и предупреждение — те же, что у человека', async () => {
    const url = filesOf('deals', (await records()).deals)
    const before = await stored()
    expect(await refusal(await upload(full, `${url}?name=empty.txt`, ''))).toMatchObject({
      status: 422,
      code: 'FILE_EMPTY',
    })
    const big = new Uint8Array(MAX_FILE_BYTES + 1)
    expect(await refusal(await upload(full, `${url}?name=big.bin`, big))).toEqual({
      status: 413,
      code: 'FILE_TOO_LARGE',
      details: { maxBytes: MAX_FILE_BYTES },
    })
    expect(await refusal(await upload(full, url))).toMatchObject({
      status: 400,
      code: 'INVALID_FILE',
    })
    expect(await stored()).toBe(before)
    // Опасный вид — предупреждение, а не отказ (тикет crm-integrations-api/22).
    expect(await addFile(full, url, 'setup.exe')).toMatchObject({ warning: true })
  })

  it('список — страницами: новые сверху, курсор продолжает; неверный курсор — 400', async () => {
    const url = filesOf('contacts', (await records()).contacts)
    const added: string[] = []
    for (const name of ['1.txt', '2.txt', '3.txt'])
      added.unshift((await addFile(full, url, name)).id)
    const first = await json<Page<FileView>>(await call(full, 'GET', `${url}?limit=2`))
    expect(first.data.map((f) => f.id)).toEqual(added.slice(0, 2))
    const cursor = encodeURIComponent(first.next_cursor ?? '')
    const rest = await json<Page<FileView>>(
      await call(full, 'GET', `${url}?limit=2&cursor=${cursor}`),
    )
    expect(rest.data.map((f) => f.id)).toEqual(added.slice(2))
    expect(rest.next_cursor).toBeNull()
    expect((await call(full, 'GET', `${url}?cursor=не-курсор`)).status).toBe(400)
  })

  describe('права роли ключа', () => {
    it.each(SECTIONS)(
      '%s: «смотреть» — читает и скачивает, но не прикладывает и не убирает',
      async (section) => {
        const url = filesOf(section, (await records())[section])
        const file = await addFile(full, url)
        expect(await listed(viewer, url)).toEqual([file.id])
        expect((await call(viewer, 'GET', `${url}/${file.id}`)).status).toBe(200)
        expect(await refusal(await upload(viewer, `${url}?name=a.txt`))).toEqual(denied)
        const link = { name: 'Файл', url: 'https://files.example.com/a' }
        expect(await refusal(await call(viewer, 'POST', `${url}/link`, link))).toEqual(denied)
        expect(await refusal(await call(viewer, 'DELETE', `${url}/${file.id}`))).toEqual(denied)
        expect(await listed(full, url)).toEqual([file.id])
      },
    )

    it('«изменять» без «удалять»: свой файл убирает, файл человека и другого ключа — нет; корзина закрыта', async () => {
      const url = filesOf('deals', (await records()).deals)
      const own = await addFile(editor, url)
      const human = await adminLink(url)
      const other = await addFile(full, url)
      for (const file of [human, other]) {
        expect(await refusal(await call(editor, 'DELETE', `${url}/${file.id}`))).toEqual(denied)
      }
      expect((await call(editor, 'DELETE', `${url}/${own.id}`)).status).toBe(204)
      expect(await refusal(await call(editor, 'POST', `${url}/${own.id}/restore`))).toEqual(denied)
      expect(new Set(await listed(full, url))).toEqual(new Set([human.id, other.id]))
    })

    it('запись вне охвата изменения: читать можно, приложить, убрать и вернуть — 403', async () => {
      const url = filesOf('deals', (await records()).deals)
      const file = await addFile(full, url)
      const trashed = await addFile(full, url)
      expect((await call(full, 'DELETE', `${url}/${trashed.id}`)).status).toBe(204)
      expect(await listed(narrow, url)).toEqual([file.id])
      expect(await refusal(await upload(narrow, `${url}?name=a.txt`))).toEqual(denied)
      expect(await refusal(await call(narrow, 'DELETE', `${url}/${file.id}`))).toEqual(denied)
      expect(await refusal(await call(narrow, 'POST', `${url}/${trashed.id}/restore`))).toEqual(
        denied,
      )
    })

    it('ключ другого проекта: каждое действие — 404', async () => {
      const url = filesOf('deals', (await records()).deals)
      const file = await addFile(full, url)
      const before = await stored()
      expect((await call(keyB, 'GET', url)).status).toBe(404)
      expect((await upload(keyB, `${url}?name=a.txt`)).status).toBe(404)
      for (const [method, tail] of [
        ['GET', ''],
        ['DELETE', ''],
        ['POST', '/restore'],
      ] as const) {
        expect((await call(keyB, method, `${url}/${file.id}${tail}`)).status, tail).toBe(404)
      }
      expect(await stored()).toBe(before)
      expect(await listed(full, url)).toEqual([file.id])
    })

    it('стереть окончательно ключ не может', async () => {
      const url = filesOf('deals', (await records()).deals)
      const file = await addFile(full, url)
      expect((await call(full, 'DELETE', `${url}/${file.id}`)).status).toBe(204)
      expect(await refusal(await call(full, 'DELETE', `${url}/${file.id}/permanent`))).toEqual({
        status: 403,
        code: 'API_KEY_NOT_ALLOWED',
      })
      expect(await fileRow(file.id)).toMatchObject({ deleted_by_api_key_id: full.id })
    })
  })

  it('проект в зеркале: чтение — да, запись — 409, в хранилище ничего нового', async () => {
    const project = (await h.createProject(admin, 'Файли у дзеркалі')).id
    const key = await keyWith(project, permissions())
    const url = filesOf('deals', (await records(project)).deals)
    const file = await addFile(key, url)
    const trashed = await addFile(key, url)
    expect((await call(key, 'DELETE', `${url}/${trashed.id}`)).status).toBe(204)
    await setPipedriveMirror(h.owner, project, true)
    const before = await stored()
    const mirror = { status: 409, code: 'PROJECT_MIRROR_READ_ONLY' }
    expect(await refusal(await upload(key, `${url}?name=a.txt`))).toEqual(mirror)
    const link = { name: 'Файл', url: 'https://files.example.com/a' }
    expect(await refusal(await call(key, 'POST', `${url}/link`, link))).toEqual(mirror)
    expect(await refusal(await call(key, 'DELETE', `${url}/${file.id}`))).toEqual(mirror)
    expect(await refusal(await call(key, 'POST', `${url}/${trashed.id}/restore`))).toEqual(mirror)
    expect(await stored()).toBe(before)
    expect(await listed(key, url)).toEqual([file.id])
    expect((await call(key, 'GET', `${url}/${file.id}`)).status).toBe(200)
  })

  describe('повтор с тем же Idempotency-Key', () => {
    const idempotent = () => ({ [IDEMPOTENCY_KEY_HEADER]: randomUUID() })

    it('тот же файл — тот же ответ, вторая строка и второй объект не появляются; другой файл или имя — 422', async () => {
      const url = `${filesOf('deals', (await records()).deals)}?name=a.txt`
      const headers = idempotent()
      const before = await stored()
      const first = await json<FileView>(await upload(full, url, CONTENT, headers), 201)
      const again = await upload(full, url, CONTENT, headers)
      expect(again.headers.get('idempotent-replayed')).toBe('true')
      expect(await json(again, 201)).toEqual(first)
      const reused = { status: 422, code: 'IDEMPOTENCY_KEY_REUSED' }
      // Та же длина, другое содержимое.
      const other = `${CONTENT.slice(0, -1)}х`
      expect(await refusal(await upload(full, url, other, headers))).toEqual(reused)
      expect(await refusal(await upload(full, `${url}2`, CONTENT, headers))).toEqual(reused)
      expect(await refusal(await upload(full, url, '', headers))).toEqual(reused)
      expect(await listed(full, url)).toEqual([first.id])
      expect(await stored()).toBe(before + 1)
    })

    it('два одинаковых запроса сразу — один файл', async () => {
      const url = `${filesOf('deals', (await records()).deals)}?name=a.txt`
      const headers = idempotent()
      const before = await stored()
      const answers = await Promise.all(
        [1, 2].map(async () => json<FileView>(await upload(full, url, CONTENT, headers), 201)),
      )
      expect(answers[1]).toEqual(answers[0])
      expect(await stored()).toBe(before + 1)
    })

    it('отказ загрузки не запоминается: исправленный запрос с тем же значением проходит', async () => {
      const url = `${filesOf('deals', (await records()).deals)}?name=a.txt`
      const headers = idempotent()
      expect((await upload(full, url, '', headers)).status).toBe(422)
      const file = await json<FileView>(await upload(full, url, CONTENT, headers), 201)
      expect(await listed(full, url)).toEqual([file.id])
    })

    it('ссылка и возврат из корзины повторяются без второго действия', async () => {
      const url = filesOf('deals', (await records()).deals)
      const link = () =>
        full.call(app, 'POST', `${url}/link`, {
          body: { name: 'Файл', url: 'https://files.example.com/a' },
          headers,
        })
      const headers = idempotent()
      const first = await json<FileView>(await link(), 201)
      expect(await json(await link(), 201)).toEqual(first)
      expect(await listed(full, url)).toEqual([first.id])
      expect((await call(full, 'DELETE', `${url}/${first.id}`)).status).toBe(204)
      const back = idempotent()
      for (const _ of [1, 2]) {
        const res = await full.call(app, 'POST', `${url}/${first.id}/restore`, { headers: back })
        expect(await json(res)).toEqual(first)
      }
    })
  })

  it('ключ отозван: файл, автор и отметка корзины остаются; человек стирает файл ключа сразу', async () => {
    const key = await keyWith(projectA, permissions(), 'Відкликана інтеграція')
    const url = filesOf('deals', (await records()).deals)
    const [file, trashed] = [await addFile(key, url), await addFile(key, url)]
    expect((await call(key, 'DELETE', `${url}/${trashed.id}`)).status).toBe(204)
    const revoked = await admin.api('POST', `/v1/api-keys/${key.id}/revoke`, { project: projectA })
    expect(revoked.status).toBe(200)
    expect((await call(key, 'GET', url)).status).toBe(401)
    const list = await json<Page<FileView>>(
      await admin.call(app, 'GET', url, { project: projectA }),
    )
    expect(list.data).toEqual([
      expect.objectContaining({
        id: file.id,
        authorApiKeyId: key.id,
        authorName: 'Відкликана інтеграція',
      }),
    ])
    expect(await fileRow(trashed.id)).toMatchObject({ deleted_by_api_key_id: key.id })
    const removed = await admin.call(app, 'DELETE', `${url}/${file.id}`, { project: projectA })
    expect(removed.status).toBe(204)
    expect(await fileRow(file.id)).toBeUndefined()
  })
})
