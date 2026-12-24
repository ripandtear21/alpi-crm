import { withProject } from '@alpi/db'
import { fullPermissions } from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import type { FileStorage } from '../storage/storage.ts'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
  type Target,
} from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import type { TimelinePage } from '../timeline/timeline.ts'
import { trashAttached } from '../trash/attached.ts'
import { purgeProjectTrash } from '../trash/purge.ts'
import { trashPurgers } from '../trash/purgers.ts'
import type { FileView } from './files.ts'

// Файл-ссылка (тикет crm-deals/23) на настоящем PostgreSQL ролью приложения: название и адрес https
// без содержимого. Хранилище теста отказывает на любой вызов: у ссылки его не должно быть ни при
// создании, ни при удалении, ни в корзине, ни при окончательном стирании. Адреса — example.com.

const LINK = 'https://files.example.com/program?tab=1'

describe('файл-ссылка', () => {
  let h: ApiHarness
  let app: Target
  let admin: SignedInUser
  let stranger: SignedInUser
  let project: string
  let other: string
  let contactId: string
  let counter = 0
  const storageCalls: string[] = []
  const refuse = (call: string) => {
    storageCalls.push(call)
    return Promise.reject(new Error(`хранилище: ${call} у файла-ссылки`))
  }
  const storage: FileStorage = {
    put: () => refuse('put'),
    stream: () => refuse('stream'),
    delete: () => refuse('delete'),
    // Ночная уборка объектов без строки: их нет.
    async *list() {},
  }

  const call = (who: SignedInUser, method: Method, path: string, body?: unknown, of = project) =>
    who.call(app, method, path, { project: of, ...(body === undefined ? {} : { body }) })

  async function send<T>(method: Method, path: string, body?: unknown, status = 200): Promise<T> {
    const res = await call(admin, method, path, body)
    const text = await res.text()
    expect(res.status, `${method} ${path}: ${text}`).toBe(status)
    return (text === '' ? null : JSON.parse(text)) as T
  }

  const createContact = async () =>
    (await send<{ id: string }>('POST', '/v1/contacts', { firstName: `Клієнт ${++counter}` }, 201))
      .id
  const files = () => `/v1/contacts/${contactId}/files`
  /** Список файлов записи по адресу `path`. */
  const listed = async (path = files()) => (await send<{ data: FileView[] }>('GET', path)).data
  const addLink = (name = 'Програма курсу', url = LINK) =>
    send<FileView>('POST', `${files()}/link`, { name, url }, 201)
  const toTrash = (id: string) =>
    withProject(h.appDb, project, (trx) => trashAttached(trx, 'file', id, { actorId: admin.id }))

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_file_link')
    app = createApp({ auth: h.auth, db: h.appDb, storage })
    admin = await h.signIn('owner')
    stranger = await h.signIn()
    project = (await h.createProject(admin, 'Посилання А')).id
    other = (await h.createProject(admin, 'Посилання Б')).id
    const permissions = fullPermissions()
    permissions.scopes.contacts = { read: 'own', write: 'own' }
    await h.owner
      .insertInto('project_member')
      .values({
        project_id: project,
        user_id: stranger.id,
        role_id: await createRole(h, project, permissions),
      })
      .execute()
  }, 180_000)

  beforeEach(async () => {
    storageCalls.length = 0
    contactId = await createContact()
  })

  afterAll(async () => {
    await h?.stop()
  })

  it('создать и прочитать: список и лента с признаком «внешняя» и адресом, без типа и размера', async () => {
    const file = await addLink('  Програма курсу ')
    expect(file).toMatchObject({
      name: 'Програма курсу',
      external: true,
      url: LINK,
      contentType: null,
      size: null,
      authorId: admin.id,
    })
    expect(await listed()).toEqual([file])
    const timeline = await send<TimelinePage>('GET', `/v1/contacts/${contactId}/timeline?type=file`)
    expect(timeline.data.map((item) => item.file)).toEqual([
      { name: 'Програма курсу', url: LINK, contentType: null, size: null },
    ])
  })

  it('адрес не https, с именем или паролем, не адрес, слишком длинный; пустое название — 400', async () => {
    const urls = [
      'http://files.example.com/a',
      'javascript:alert(1)',
      'data:text/html,1',
      'ftp://files.example.com/a',
      '//files.example.com/a',
      'files.example.com/a',
      'https://user@files.example.com/a',
      'https://user:secret@files.example.com/a',
      'https://:secret@files.example.com/a',
      'https://',
      `https://files.example.com/${'a'.repeat(2048)}`,
      '',
      null,
      5,
    ]
    for (const url of urls) {
      const res = await call(admin, 'POST', `${files()}/link`, { name: 'Файл', url })
      expect(res.status, String(url)).toBe(400)
      expect(await problemOf(res)).toEqual(pathError('INVALID_FILE', 'url'))
    }
    for (const name of ['', '   ', undefined, 'а'.repeat(256)]) {
      const res = await call(admin, 'POST', `${files()}/link`, { name, url: LINK })
      expect(res.status, String(name)).toBe(400)
      expect(await problemOf(res)).toEqual(pathError('INVALID_FILE', 'name'))
    }
    expect(await listed()).toEqual([])
  })

  it('скачать через CRM нельзя: 409, хранилище не тронуто', async () => {
    const file = await addLink()
    const res = await call(admin, 'GET', `${files()}/${file.id}`)
    expect(res.status).toBe(409)
    expect(await problemOf(res)).toMatchObject({ code: 'FILE_IS_LINK' })
    expect(res.headers.get('location')).toBeNull()
    expect(storageCalls).toEqual([])
  })

  it('права: чужой контакт — 404, другой проект — 404; ключ API прикладывает ссылку от своего имени', async () => {
    const file = await addLink()
    for (const [method, path, body] of [
      ['GET', files(), undefined],
      ['GET', `${files()}/${file.id}`, undefined],
      ['POST', `${files()}/link`, { name: 'Файл', url: LINK }],
      ['DELETE', `${files()}/${file.id}`, undefined],
    ] as const) {
      expect((await call(stranger, method, path, body)).status, `${method} ${path}`).toBe(404)
      expect((await call(admin, method, path, body, other)).status, `${method} ${path}`).toBe(404)
    }
    const role = await createRole(h, project, fullPermissions())
    const key = await createApiKey(h, admin, project, role)
    const byKey = await key.call(app, 'POST', `${files()}/link`, {
      body: { name: 'Файл', url: LINK },
    })
    expect(byKey.status).toBe(201)
    const added = (await byKey.json()) as FileView
    expect(added).toMatchObject({ url: LINK, authorId: null, authorApiKeyId: key.id })
    expect(new Set((await listed()).map((f) => f.id))).toEqual(new Set([file.id, added.id]))
  })

  it('удаление, корзина с возвратом, окончательное стирание и очистка через 30 дней не обращаются к хранилищу', async () => {
    const [removed, returned, purged, expired] = [
      await addLink('Видалений'),
      await addLink('Повернутий'),
      await addLink('Стертий'),
      await addLink('Прострочений'),
    ]
    await send('DELETE', `${files()}/${removed.id}`, undefined, 204)
    for (const file of [returned, purged, expired]) await toTrash(file.id)
    expect(await listed()).toEqual([])
    expect(await send<FileView>('POST', `${files()}/${returned.id}/restore`)).toEqual(returned)
    await send('DELETE', `${files()}/${purged.id}/permanent`, undefined, 204)
    await sql`
      update file set deleted_at = deleted_at - interval '31 days' where id = ${expired.id}
    `.execute(h.owner)
    await purgeProjectTrash(h.appDb, project, trashPurgers(storage))
    const left = await h.owner
      .selectFrom('file')
      .select('id')
      .where('contact_id', '=', contactId)
      .execute()
    expect(left.map((row) => row.id)).toEqual([returned.id])
    expect(storageCalls).toEqual([])
  })

  it('слияние переносит ссылку, откат возвращает; окончательное удаление контакта стирает её', async () => {
    const file = await addLink()
    const survivor = await createContact()
    const { merge } = await send<{ merge: { id: string } }>(
      'POST',
      `/v1/contacts/${survivor}/merge`,
      { merge_contact_id: contactId },
    )
    expect(await listed(`/v1/contacts/${survivor}/files`)).toEqual([file])
    await send('POST', `/v1/merges/${merge.id}/undo`)
    expect(await listed(`/v1/contacts/${survivor}/files`)).toEqual([])
    expect(await listed()).toEqual([file])

    await send('DELETE', `/v1/contacts/${contactId}`, undefined, 204)
    await send('DELETE', `/v1/contacts/${contactId}/permanent`, undefined, 204)
    expect(
      await h.owner.selectFrom('file').select('id').where('id', '=', file.id).execute(),
    ).toEqual([])
    expect(storageCalls).toEqual([])
  })
})
