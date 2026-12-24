import { randomInt, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { withProject } from '@alpi/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import type { FileView } from '../files/files.ts'
import { MAX_FILE_BYTES } from '../files/openapi.ts'
import { describeOperation } from '../history/operation.ts'
import type { NoteView } from '../notes/notes.ts'
import { localDiskStorage } from '../storage/storage.ts'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
  type Target,
} from '../testing/api-harness.ts'
import { problemOf } from '../testing/problem.ts'
import type { TimelineItem, TimelinePage } from './timeline.ts'

// Заметки, файлы и лента сделки, контакта и организации (тикет crm-deals/07): изоляция проектов,
// права и охват, проверки загрузки и скачивания, порядок и курсор ленты — на настоящем
// PostgreSQL (API ходит ролью приложения) и настоящем каталоге хранилища. Имена — вымышленные.

const text = (value: string) => new TextEncoder().encode(value)

describe('заметки, файлы и лента', () => {
  let h: ApiHarness
  let app: Target
  /** Каталог, внутри которого — только каталог хранилища `root`. */
  let base: string
  let root: string
  let admin: SignedInUser
  let projectA: string
  let projectB: string
  let manager1: SignedInUser
  let manager2: SignedInUser
  /** «Керівник»: всё в проекте, с правом удалять. */
  let head: SignedInUser
  let stageA: { pipeline: string; stage: string }

  async function createDeal(projectId: string, ownerId: string | null, stage = stageA) {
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
    return { deal: deal.id, contact: contact.id }
  }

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

  const call = (user: SignedInUser, method: Method, url: string, project: string, body?: unknown) =>
    user.call(app, method, url, { project, body })

  /** Загрузка: тело — сами байты файла, как fetch(url, { body: file }). */
  function upload(
    user: SignedInUser,
    url: string,
    project: string,
    content: Uint8Array,
    contentLength?: number,
  ) {
    const target: Target = {
      request: (input, init) => {
        const headers = new Headers(init.headers)
        headers.set('content-type', 'application/octet-stream')
        if (contentLength !== undefined) headers.set('content-length', String(contentLength))
        return app.request(input, { ...init, headers, body: content })
      },
    }
    return user.call(target, 'POST', url, { project })
  }

  async function storedFiles(): Promise<string[]> {
    const entries = await readdir(root, { recursive: true, withFileTypes: true })
    return entries
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
      .sort()
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_records')
    base = await mkdtemp(path.join(tmpdir(), 'alpi-files-'))
    root = path.join(base, 'storage')
    await mkdir(root)
    app = createApp({ auth: h.auth, db: h.appDb, storage: localDiskStorage(root) })
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Записи А')).id
    projectB = (await h.createProject(admin, 'Записи Б')).id
    manager1 = await h.signIn()
    manager2 = await h.signIn()
    head = await h.signIn()
    await h.addMember(projectA, manager1.id, 'manager')
    await h.addMember(projectA, manager2.id, 'manager')
    await h.addMember(projectA, head.id, 'head')
    stageA = await createStage(projectA)
  })

  afterAll(async () => {
    await h?.stop()
    if (base) await rm(base, { recursive: true, force: true })
  })

  describe('изоляция проектов', () => {
    it('заметки и файлы проекта A не видны в B; файл A не скачать с заголовком B, зная id', async () => {
      const a = await createDeal(projectA, manager1.id)
      const stageB = await createStage(projectB)
      const b = await createDeal(projectB, null, stageB)
      const note = await call(manager1, 'POST', `/v1/deals/${a.deal}/notes`, projectA, {
        text: 'Секрет проєкту А',
      })
      expect(note.status).toBe(201)
      const uploaded = await upload(
        manager1,
        `/v1/deals/${a.deal}/files?name=a.txt`,
        projectA,
        text('файл А'),
      )
      expect(uploaded.status).toBe(201)
      const file = (await uploaded.json()) as FileView

      // Запись A с заголовком B: её нет.
      for (const url of [
        `/v1/deals/${a.deal}/notes`,
        `/v1/deals/${a.deal}/files`,
        `/v1/deals/${a.deal}/files/${file.id}`,
        `/v1/deals/${a.deal}/timeline`,
      ]) {
        const res = await call(admin, 'GET', url, projectB)
        expect(res.status, url).toBe(404)
        expect(await problemOf(res)).toEqual({ code: 'DEAL_NOT_FOUND' })
      }
      // Своя запись B и id файла A: файла нет.
      const foreign = await call(admin, 'GET', `/v1/deals/${b.deal}/files/${file.id}`, projectB)
      expect(foreign.status).toBe(404)
      expect(await problemOf(foreign)).toEqual({ code: 'FILE_NOT_FOUND' })
      expect(
        (await call(admin, 'DELETE', `/v1/deals/${b.deal}/files/${file.id}`, projectB)).status,
      ).toBe(404)
      expect(
        await (await call(admin, 'GET', `/v1/deals/${b.deal}/notes`, projectB)).json(),
      ).toEqual({ data: [], next_cursor: null })
      // Ссылка из B на запись A не пройдёт и мимо API: составной внешний ключ и RLS.
      await expect(
        withProject(h.appDb, projectB, (trx) =>
          trx
            .insertInto('note')
            .values({ project_id: projectB, deal_id: a.deal, text: 'x', author_id: admin.id })
            .execute(),
        ),
      ).rejects.toThrow(/note_deal_fkey/)
      const seen = await withProject(h.appDb, projectB, (trx) =>
        Promise.all([
          trx.selectFrom('note').select('id').execute(),
          trx.selectFrom('file').select('id').execute(),
        ]),
      )
      expect(seen).toEqual([[], []])
      // Ключ объекта начинается с id проекта.
      expect(await storedFiles()).toContain(path.join(projectA, file.id))
    })
  })

  describe('права и охват', () => {
    it('менеджер «свои» не читает и не добавляет заметки и файлы сделки коллеги — 404', async () => {
      const { deal } = await createDeal(projectA, manager1.id)
      const before = await storedFiles()
      expect(
        (await call(manager1, 'POST', `/v1/deals/${deal}/notes`, projectA, { text: 'Моя' })).status,
      ).toBe(201)
      for (const url of [`/v1/deals/${deal}/notes`, `/v1/deals/${deal}/files`]) {
        expect((await call(manager2, 'GET', url, projectA)).status, url).toBe(404)
      }
      expect((await call(manager2, 'GET', `/v1/deals/${deal}/timeline`, projectA)).status).toBe(404)
      const add = await call(manager2, 'POST', `/v1/deals/${deal}/notes`, projectA, { text: 'x' })
      expect(add.status).toBe(404)
      const file = await upload(manager2, `/v1/deals/${deal}/files?name=a.txt`, projectA, text('x'))
      expect(file.status).toBe(404)
      expect(await storedFiles()).toEqual(before)
      // Зная id файла, его не скачать ни через сделку коллеги, ни через свою.
      const theirs = (await (
        await upload(manager1, `/v1/deals/${deal}/files?name=a.zip`, projectA, text('PK\x03\x04'))
      ).json()) as FileView
      const own = await createDeal(projectA, manager2.id)
      for (const [through, code] of [
        [deal, 'DEAL_NOT_FOUND'],
        [own.deal, 'FILE_NOT_FOUND'],
      ]) {
        const url = `/v1/deals/${through}/files/${theirs.id}`
        const download = await call(manager2, 'GET', url, projectA)
        expect(download.status, code).toBe(404)
        expect(await problemOf(download)).toEqual({ code })
      }
    })

    it('чужую заметку менеджер не меняет и не удаляет — 403; автор меняет, «удалять» меняет и удаляет', async () => {
      // Сделка общей очереди: её видят и меняют оба менеджера.
      const { deal } = await createDeal(projectA, null)
      const created = await call(manager2, 'POST', `/v1/deals/${deal}/notes`, projectA, {
        text: '  Перший дзвінок  ',
      })
      expect(created.status).toBe(201)
      const note = (await created.json()) as NoteView
      expect(note).toMatchObject({ text: 'Перший дзвінок', authorId: manager2.id })

      const url = `/v1/deals/${deal}/notes/${note.id}`
      const edit = await call(manager1, 'PUT', url, projectA, { text: 'Підміна' })
      expect(edit.status).toBe(403)
      expect(await problemOf(edit)).toEqual({ code: 'PERMISSION_DENIED' })
      expect((await call(manager1, 'DELETE', url, projectA)).status).toBe(403)
      // Руководитель с правом «удалять» меняет и чужую, автор прежний (тикет crm-deals/30).
      const byHead = await call(head, 'PUT', url, projectA, { text: 'Уточнено' })
      expect(byHead.status).toBe(200)
      expect((await byHead.json()) as NoteView).toMatchObject({
        text: 'Уточнено',
        authorId: manager2.id,
        editedAt: expect.any(String),
      })

      const own = await call(manager2, 'PUT', url, projectA, { text: 'Другий дзвінок' })
      expect(own.status).toBe(200)
      expect((await own.json()) as NoteView).toMatchObject({ text: 'Другий дзвінок' })
      expect((await call(manager2, 'PUT', url, projectA, { text: ' ' })).status).toBe(400)

      expect((await call(head, 'DELETE', url, projectA)).status).toBe(204)
      expect((await call(head, 'DELETE', url, projectA)).status).toBe(404)

      // Свою заметку автор удаляет сам.
      const second = (await (
        await call(manager1, 'POST', `/v1/deals/${deal}/notes`, projectA, { text: 'Моя' })
      ).json()) as NoteView
      expect(
        (await call(manager1, 'DELETE', `/v1/deals/${deal}/notes/${second.id}`, projectA)).status,
      ).toBe(204)
    })

    it('чужой файл менеджер не удаляет — 403; автор и «удалять» удаляют вместе с объектом', async () => {
      const { deal } = await createDeal(projectA, null)
      const files: FileView[] = []
      for (let i = 0; i < 2; i++) {
        const res = await upload(
          manager2,
          `/v1/deals/${deal}/files?name=f${i}.txt`,
          projectA,
          text('x'),
        )
        expect(res.status).toBe(201)
        files.push((await res.json()) as FileView)
      }
      const [mine, other] = files as [FileView, FileView]
      const url = (file: FileView) => `/v1/deals/${deal}/files/${file.id}`
      expect((await call(manager1, 'DELETE', url(mine), projectA)).status).toBe(403)
      expect((await call(manager2, 'DELETE', url(mine), projectA)).status).toBe(204)
      expect((await call(head, 'DELETE', url(other), projectA)).status).toBe(204)
      const left = await storedFiles()
      for (const file of files) expect(left).not.toContain(path.join(projectA, file.id))
      expect((await call(manager2, 'GET', url(mine), projectA)).status).toBe(404)
    })

    it('контакт и организация: заметки и файлы по их правам', async () => {
      const { contact } = await createDeal(projectA, manager1.id)
      const organization = await h.owner
        .insertInto('organization')
        .values({ project_id: projectA, name: 'ТОВ Тест' })
        .returning('id')
        .executeTakeFirstOrThrow()
      for (const url of [`/v1/contacts/${contact}`, `/v1/organizations/${organization.id}`]) {
        const added = await call(manager1, 'POST', `${url}/notes`, projectA, { text: 'Нотатка' })
        expect(added.status, url).toBe(201)
        const file = await upload(manager1, `${url}/files?name=a.txt`, projectA, text('x'))
        expect(file.status, url).toBe(201)
        const page = (await (
          await call(manager1, 'GET', `${url}/timeline`, projectA)
        ).json()) as TimelinePage
        expect(page.data.map((i) => i.kind).sort()).toEqual(['file', 'note'])
      }
      // Контакт чужой сделки и не созданный им — не «свой» для второго менеджера.
      expect((await call(manager2, 'GET', `/v1/contacts/${contact}/notes`, projectA)).status).toBe(
        404,
      )
      // У организаций охвата нет: видит каждый с правом на организации.
      expect(
        (await call(manager2, 'GET', `/v1/organizations/${organization.id}/notes`, projectA))
          .status,
      ).toBe(200)
    })
  })

  describe('загрузка и скачивание', () => {
    it('25 МБ — принят; 25 МБ + 1 байт — 413 и без файла на диске', async () => {
      const { deal } = await createDeal(projectA, manager1.id)
      const url = `/v1/deals/${deal}/files?name=big.txt`
      const before = await storedFiles()

      const exact = await upload(manager1, url, projectA, new Uint8Array(MAX_FILE_BYTES).fill(0x61))
      expect(exact.status).toBe(201)
      const big = (await exact.json()) as FileView
      expect(big).toMatchObject({
        name: 'big.txt',
        contentType: 'text/plain',
        size: MAX_FILE_BYTES,
      })

      const over = new Uint8Array(MAX_FILE_BYTES + 1).fill(0x61)
      // Без Content-Length: отказ по счёту байт потока.
      const streamed = await upload(manager1, url, projectA, over)
      expect(streamed.status).toBe(413)
      expect(await problemOf(streamed)).toEqual({
        code: 'FILE_TOO_LARGE',
        details: { maxBytes: MAX_FILE_BYTES },
      })
      // С Content-Length: отказ до чтения тела.
      expect((await upload(manager1, url, projectA, over, over.byteLength)).status).toBe(413)

      expect(await storedFiles()).toEqual([...before, path.join(projectA, big.id)].sort())
      const list = (await (
        await call(manager1, 'GET', `/v1/deals/${deal}/files`, projectA)
      ).json()) as { data: FileView[] }
      expect(list.data.map((f) => f.id)).toEqual([big.id])
    })

    it('PDF — application/pdf при любом имени; пустой файл и файл без имени — отказ', async () => {
      const { deal } = await createDeal(projectA, manager1.id)
      const pdf = await upload(
        manager1,
        `/v1/deals/${deal}/files?name=invoice.html`,
        projectA,
        text('%PDF-1.7\n%âãÏÓ\n'),
      )
      expect(pdf.status).toBe(201)
      expect(((await pdf.json()) as FileView).contentType).toBe('application/pdf')
      // Пустой файл не принимается и в хранилище не остаётся.
      const before = await storedFiles()
      expect(
        (await upload(manager1, `/v1/deals/${deal}/files?name=a.txt`, projectA, new Uint8Array(0)))
          .status,
      ).toBe(422)
      expect(await storedFiles()).toEqual(before)
      expect((await upload(manager1, `/v1/deals/${deal}/files`, projectA, text('x'))).status).toBe(
        400,
      )
    })

    it('скачивание — вложением, с nosniff и тем же содержимым', async () => {
      const { deal } = await createDeal(projectA, manager1.id)
      const content = text('імʼя;телефон\nОлена;+380671234567\n')
      const res = await upload(
        manager1,
        `/v1/deals/${deal}/files?name=${encodeURIComponent('Клієнти "весна".csv')}`,
        projectA,
        content,
      )
      expect(res.status).toBe(201)
      const file = (await res.json()) as FileView
      expect(file).toMatchObject({ name: 'Клієнти "весна".csv', contentType: 'text/csv' })

      const download = await call(manager1, 'GET', `/v1/deals/${deal}/files/${file.id}`, projectA)
      expect(download.status).toBe(200)
      expect(download.headers.get('content-type')).toBe('text/csv')
      expect(download.headers.get('x-content-type-options')).toBe('nosniff')
      expect(download.headers.get('content-security-policy')).toContain('sandbox')
      expect(download.headers.get('content-disposition')).toBe(
        `attachment; filename="_______ _______.csv"; filename*=UTF-8''${encodeURIComponent('Клієнти "весна".csv')}`,
      )
      expect(new Uint8Array(await download.arrayBuffer())).toEqual(content)
    })

    /** Загружает файл в сделку и скачивает его обратно. */
    async function roundTrip(deal: string, name: string, content: Uint8Array) {
      const url = `/v1/deals/${deal}/files`
      const query = `?name=${encodeURIComponent(name)}`
      const res = await upload(manager1, `${url}${query}`, projectA, content)
      expect(res.status, name).toBe(201)
      const file = (await res.json()) as FileView
      const download = await call(manager1, 'GET', `${url}/${file.id}`, projectA)
      expect(download.status, name).toBe(200)
      return { file, download }
    }

    /** Заголовки, с которыми браузер скачивает файл, а не открывает страницей. */
    function expectNeverPage(download: Response, name: string) {
      expect(download.headers.get('content-disposition'), name).toMatch(/^attachment; /)
      expect(download.headers.get('x-content-type-options'), name).toBe('nosniff')
      expect(download.headers.get('content-security-policy'), name).toBe(
        "default-src 'none'; sandbox",
      )
      expect(download.headers.get('content-type'), name).not.toMatch(/html|xml|svg|script/)
    }

    it('любой вид принят и скачивается тем же содержимым (тикет crm-deals/26)', async () => {
      const { deal } = await createDeal(projectA, manager1.id)
      const body = Array.from({ length: 200 }, (_, i) => i)
      const at4 = (box: string) => [0, 0, 0, 24, ...text(box), ...body]
      for (const [name, content] of [
        ['дзвінок.mp3', [...text('ID3'), 3, 0, ...body]],
        ['запис.wav', [...text('RIFF'), 1, 0, 0, 0, ...text('WAVEfmt '), ...body]],
        ['урок.mp4', at4('ftypisom')],
        ['IMG_0001.HEIC', at4('ftypheic')],
        ['архів.zip', [0x50, 0x4b, 3, 4, ...body]],
        ['договір.doc', [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, ...body]],
        ['ціни.xls', [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 1, ...body]],
        ['дані.xyz', [0, 1, 2, 3]],
      ] as const) {
        const { file, download } = await roundTrip(deal, name, Uint8Array.from(content))
        expect(file, name).toMatchObject({
          name,
          contentType: 'application/octet-stream',
          size: content.length,
        })
        expectNeverPage(download, name)
        expect([...new Uint8Array(await download.arrayBuffer())], name).toEqual([...content])
      }
    })

    it('страница, сценарий и картинка со страницей внутри: принимаются, страницей не открываются, в заметку не встают', async () => {
      const { deal } = await createDeal(projectA, manager1.id)
      const page = '<!DOCTYPE html><html><body><script>alert(1)</script></body></html>'
      const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
      const addImage = async (fileId: string) => {
        const img = `<img src="/v1/deals/${deal}/files/${fileId}">`
        const res = await call(manager1, 'POST', `/v1/deals/${deal}/notes`, projectA, {
          text: `<p>фото ${img}</p>`,
        })
        expect(res.status).toBe(201)
        return { img, note: (await res.json()) as NoteView }
      }
      for (const [name, content] of [
        ['сторінка.html', text(page)],
        ['фото.jpg', text(page)],
        [
          'лого.svg',
          text('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
        ],
        ['запуск.js', text('alert(1)')],
        ['знімок.png', Uint8Array.from([...png, ...text(page)])],
        // Страница — за первыми 64 КБ.
        ['велике.png', Uint8Array.from([...png, ...new Uint8Array(70_000), ...text(page)])],
      ] as const) {
        const { file, download } = await roundTrip(deal, name, content)
        expect(file, name).toMatchObject({ name, contentType: 'application/octet-stream' })
        expectNeverPage(download, name)
        expect(download.headers.get('content-type'), name).toBe('application/octet-stream')
        expect(new Uint8Array(await download.arrayBuffer()), name).toEqual(content)
        expect((await addImage(file.id)).note.text, name).toBe('<p>фото </p>')
      }
      // Обычная картинка в заметке остаётся.
      const { file } = await roundTrip(deal, 'схема.png', Uint8Array.from([...png, 1, 2, 3, 4]))
      expect(file.contentType).toBe('image/png')
      const { img, note } = await addImage(file.id)
      expect(note.text).toBe(`<p>фото ${img}</p>`)
    })

    it('файл сразу двух видов (PDF и страница) — тоже только вложением', async () => {
      const { deal } = await createDeal(projectA, manager1.id)
      const { file, download } = await roundTrip(
        deal,
        'рахунок.html',
        text('%PDF-1.7\n<html><script>alert(1)</script></html>'),
      )
      expect(file.contentType).toBe('application/pdf')
      expectNeverPage(download, file.name)
    })

    it('посторонний вид в базе: в заголовок он не попадает, в заметку файл не встаёт', async () => {
      const { deal } = await createDeal(projectA, manager1.id)
      const { file } = await roundTrip(deal, 'стара.jpg', text('<html></html>'))
      for (const type of ['text/html', 'image/svg+xml', 'application/xhtml+xml', 'image/png; x']) {
        await h.owner
          .updateTable('file')
          .set({ content_type: type })
          .where('id', '=', file.id)
          .execute()
        const url = `/v1/deals/${deal}`
        const download = await call(manager1, 'GET', `${url}/files/${file.id}`, projectA)
        expectNeverPage(download, type)
        expect(download.headers.get('content-type'), type).toBe('application/octet-stream')
        await download.body?.cancel()
        const note = await call(manager1, 'POST', `${url}/notes`, projectA, {
          text: `<p>фото <img src="${url}/files/${file.id}"></p>`,
        })
        expect(((await note.json()) as NoteView).text, type).toBe('<p>фото </p>')
      }
    })

    it('имя ../../x не выходит за каталог хранилища', async () => {
      const { deal } = await createDeal(projectA, manager1.id)
      const before = await storedFiles()
      const res = await upload(
        manager1,
        `/v1/deals/${deal}/files?name=${encodeURIComponent('../../x')}`,
        projectA,
        text('x'),
      )
      expect(res.status).toBe(201)
      const file = (await res.json()) as FileView
      expect(file.name).toBe('x')
      expect(await storedFiles()).toEqual([...before, path.join(projectA, file.id)].sort())
      // За пределами каталога хранилища ничего не появилось.
      expect(await readdir(base)).toEqual(['storage'])
      expect((await readdir(root)).every((name) => /^[0-9a-f-]{36}$/.test(name))).toBe(true)
    })
  })

  describe('лента', () => {
    it('изменения, заметки и файлы — по времени; фильтр по типу; курсор без повторов', async () => {
      const { deal } = await createDeal(projectA, manager1.id)
      const note = (await (
        await call(manager1, 'POST', `/v1/deals/${deal}/notes`, projectA, { text: 'Нотатка' })
      ).json()) as NoteView
      const file = (await (
        await upload(manager1, `/v1/deals/${deal}/files?name=a.txt`, projectA, text('x'))
      ).json()) as FileView
      // Изменения: одно раньше заметки, одно позже файла, три — в одну и ту же микросекунду.
      const at = (offsetMs: number) => new Date(Date.parse(note.createdAt) + offsetMs)
      const change = (field: string, occurredAt: Date) => ({
        project_id: projectA,
        entity_type: 'deal',
        entity_id: deal,
        actor_id: manager1.id,
        field,
        before: JSON.stringify('було'),
        after: JSON.stringify('стало'),
        occurred_at: occurredAt,
      })
      const same = at(-60_000)
      await h.owner
        .insertInto('change_log')
        .values([
          change('title', at(-120_000)),
          change('amount', same),
          change('currency', same),
          change('stageId', same),
          change('ownerId', at(3_600_000)),
        ])
        .execute()
      // Чужая запись в журнале — не в ленте этой сделки.
      await h.owner
        .insertInto('change_log')
        .values({
          ...change('title', at(0)),
          entity_id: (await createDeal(projectA, manager1.id)).deal,
        })
        .execute()

      const page = async (query: string) => {
        const res = await call(manager1, 'GET', `/v1/deals/${deal}/timeline${query}`, projectA)
        expect(res.status, query).toBe(200)
        return (await res.json()) as TimelinePage
      }
      const full = await page('')
      expect(full.next_cursor).toBe(null)
      const times = full.data.map((i) => Date.parse(i.occurredAt))
      expect(times).toEqual([...times].sort((a, b) => b - a))
      expect(full.data.map((i) => i.kind)).toEqual([
        'change',
        // Файл загружен после заметки.
        'file',
        'note',
        'change',
        'change',
        'change',
        'change',
      ])
      expect(full.data[0]).toMatchObject({
        kind: 'change',
        actorId: manager1.id,
        change: { field: 'ownerId', before: 'було', after: 'стало' },
      })
      expect(full.data.find((i) => i.kind === 'note')).toMatchObject({
        id: note.id,
        note: { text: 'Нотатка' },
      })
      expect(full.data.find((i) => i.kind === 'file')).toMatchObject({
        id: file.id,
        file: { name: 'a.txt', contentType: 'text/plain', size: 1 },
      })

      const notesOnly = await page('?type=note')
      expect(notesOnly.data.map((i) => i.id)).toEqual([note.id])
      const changesAndFiles = await page('?type=change,file')
      expect(new Set(changesAndFiles.data.map((i) => i.kind))).toEqual(new Set(['change', 'file']))
      expect(changesAndFiles.data).toHaveLength(6)

      // По две строки: курсор проходит и через три строки с одним временем.
      const seen: TimelineItem[] = []
      let cursor: string | null = null
      do {
        const next: TimelinePage = await page(
          `?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
        )
        expect(next.data.length).toBeLessThanOrEqual(2)
        seen.push(...next.data)
        cursor = next.next_cursor
      } while (cursor)
      expect(seen.map((i) => i.id)).toEqual(full.data.map((i) => i.id))

      for (const bad of ['?type=payment', '?cursor=abc', '?limit=0']) {
        expect(
          (await call(manager1, 'GET', `/v1/deals/${deal}/timeline${bad}`, projectA)).status,
          bad,
        ).toBe(400)
      }
    })
    it('изменение отката — с операцией: вид, откаченная операция и её действие (тикет crm-history/07)', async () => {
      const { deal } = await createDeal(projectA, manager1.id)
      const job = await h.owner
        .insertInto('bulk_job')
        .values({
          project_id: projectA,
          initiator_id: manager1.id,
          action: 'deals.archive',
          selection: JSON.stringify({ ids: [deal] }),
          status: 'done',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const bulkId = randomUUID()
      const undoId = randomUUID()
      const change = (actorId: string, before: string | null, after: string | null) => ({
        project_id: projectA,
        entity_type: 'deal',
        entity_id: deal,
        actor_id: actorId,
        field: 'archivedAt',
        before: JSON.stringify(before),
        after: JSON.stringify(after),
      })
      // Массовый архив, затем его откат: строки истории получают operation_id триггером из
      // описания операции в транзакции.
      await withProject(h.appDb, projectA, async (trx) => {
        await describeOperation(trx, {
          kind: 'bulk',
          id: bulkId,
          bulkJobId: job.id,
          actorId: manager1.id,
        })
        await trx
          .insertInto('change_log')
          .values(change(manager1.id, null, '2026-11-01T10:00:00.000Z'))
          .execute()
      })
      await withProject(h.appDb, projectA, async (trx) => {
        await describeOperation(trx, {
          kind: 'undo',
          id: undoId,
          actorId: head.id,
          bulkJobId: null,
          target: { operationId: bulkId },
        })
        await trx
          .insertInto('change_log')
          .values(change(head.id, '2026-11-01T10:00:00.000Z', null))
          .execute()
      })
      // Ручная правка — без операции.
      await h.owner
        .insertInto('change_log')
        .values(change(manager1.id, null, null))
        .execute()

      const res = await call(manager1, 'GET', `/v1/deals/${deal}/timeline?type=change`, projectA)
      expect(res.status).toBe(200)
      const { data } = (await res.json()) as TimelinePage
      const undone = data.find((i) => i.change?.operation?.kind === 'undo')
      expect(undone).toMatchObject({
        actorId: head.id,
        change: {
          field: 'archivedAt',
          operation: { id: undoId, kind: 'undo', undoOf: { id: bulkId, action: 'deals.archive' } },
        },
      })
      expect(data.find((i) => i.change?.operation?.kind === 'bulk')?.change?.operation).toEqual({
        id: bulkId,
        kind: 'bulk',
        undoOf: null,
      })
      expect(data.filter((i) => i.change?.operation === undefined)).toHaveLength(1)
    })
  })

  describe('задачи в ленте (тикет crm-tasks/06)', () => {
    async function taskType(): Promise<string> {
      const { id } = await h.owner
        .insertInto('task_type')
        .values({ project_id: projectA, name: `Дзвінок ${randomInt(1e9)}`, icon: 'call' })
        .returning('id')
        .executeTakeFirstOrThrow()
      return id
    }

    async function insertTask(
      typeId: string,
      ownerId: string,
      subject: string,
      links: { deal?: string; organization?: string; contacts?: string[] } = {},
    ): Promise<string> {
      const { id } = await h.owner
        .insertInto('task')
        .values({
          project_id: projectA,
          type_id: typeId,
          subject,
          start_date: '2026-12-03',
          start_time: '10:00',
          end_date: '2026-12-03',
          end_time: '10:30',
          owner_id: ownerId,
          created_by: ownerId,
          deal_id: links.deal ?? null,
          organization_id: links.organization ?? null,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      if (links.contacts?.length) {
        await h.owner
          .insertInto('task_contact')
          .values(
            links.contacts.map((contactId) => ({
              project_id: projectA,
              task_id: id,
              contact_id: contactId,
            })),
          )
          .execute()
      }
      return id
    }

    /** Отметить выполненной прямо в базе, от имени `who`. */
    async function markDone(taskId: string, who: string, result: string | null = null) {
      await h.owner
        .updateTable('task')
        .set({ done_at: new Date(), done_by: who, result })
        .where('id', '=', taskId)
        .execute()
    }

    async function timelineOf(user: SignedInUser, url: string, query = '') {
      const res = await call(user, 'GET', `${url}/timeline${query}`, projectA)
      expect(res.status, `${url}${query}`).toBe(200)
      return ((await res.json()) as TimelinePage).data
    }

    it('выполненная задача сделки — запись task с автором выполнения и результатом; фильтр task — только задачи', async () => {
      const { deal } = await createDeal(projectA, manager1.id)
      const typeId = await taskType()
      const done = await insertTask(typeId, manager1.id, 'Передзвонити', { deal })
      const open = await insertTask(typeId, manager1.id, 'Ще не зроблено', { deal })
      const otherDeal = (await createDeal(projectA, manager1.id)).deal
      const foreign = await insertTask(typeId, manager1.id, 'Інша угода', { deal: otherDeal })
      await markDone(foreign, manager1.id)
      const note = await call(manager1, 'POST', `/v1/deals/${deal}/notes`, projectA, {
        text: 'Нотатка',
      })
      expect(note.status).toBe(201)

      const closed = await call(manager1, 'POST', `/v1/tasks/${done}/complete`, projectA, {
        result: 'connected',
      })
      expect(closed.status).toBe(200)

      const all = await timelineOf(manager1, `/v1/deals/${deal}`)
      const tasks = all.filter((i) => i.kind === 'task')
      expect(tasks).toHaveLength(1)
      expect(tasks[0]).toMatchObject({
        kind: 'task',
        id: done,
        actorId: manager1.id,
        actorName: expect.any(String),
        task: {
          state: 'done',
          subject: 'Передзвонити',
          type: { icon: 'call' },
          startDate: '2026-12-03',
          startTime: '10:00',
          result: 'connected',
          doneAt: tasks[0]?.occurredAt,
        },
      })
      expect(all.map((i) => i.id)).not.toContain(open)
      expect(all.map((i) => i.id)).not.toContain(foreign)
      expect(all.some((i) => i.kind === 'note')).toBe(true)

      const only = await timelineOf(manager1, `/v1/deals/${deal}`, '?type=task')
      expect(only.map((i) => [i.kind, i.id])).toEqual([['task', done]])
    })

    it('выполненная задача без даты: дата в ленте — null, а не пустая строка (crm-tasks/16)', async () => {
      const { deal } = await createDeal(projectA, manager1.id)
      const undated = await insertTask(await taskType(), manager1.id, 'Колись', { deal })
      await h.owner
        .updateTable('task')
        .set({ start_date: null, start_time: null, end_date: null, end_time: null })
        .where('id', '=', undated)
        .execute()
      await markDone(undated, manager1.id)
      const [item] = await timelineOf(manager1, `/v1/deals/${deal}`, '?type=task')
      expect(item).toMatchObject({
        id: undated,
        task: { state: 'done', startDate: null, startTime: null },
      })
    })

    it('удалённая задача — запись task «удалена» с тем, кто удалил', async () => {
      const { deal } = await createDeal(projectA, manager1.id)
      const typeId = await taskType()
      const removed = await insertTask(typeId, manager1.id, 'Скасована зустріч', { deal })
      expect((await call(head, 'DELETE', `/v1/tasks/${removed}`, projectA)).status).toBe(204)

      const tasks = await timelineOf(manager1, `/v1/deals/${deal}`, '?type=task')
      expect(tasks).toHaveLength(1)
      expect(tasks[0]).toMatchObject({
        id: removed,
        actorId: head.id,
        task: { state: 'deleted', subject: 'Скасована зустріч', doneAt: null, result: null },
      })
    })

    it('задача вне охвата чтения задач в ленту не попадает, в охвате «все» — попадает', async () => {
      const { deal } = await createDeal(projectA, manager1.id)
      const typeId = await taskType()
      const mine = await insertTask(typeId, manager1.id, 'Моя', { deal })
      const colleagues = await insertTask(typeId, manager2.id, 'Колеги', { deal })
      const colleaguesRemoved = await insertTask(typeId, manager2.id, 'Колеги, у кошику', { deal })
      await markDone(mine, manager1.id, 'completed')
      await markDone(colleagues, manager2.id, 'no_answer')
      expect((await call(head, 'DELETE', `/v1/tasks/${colleaguesRemoved}`, projectA)).status).toBe(
        204,
      )

      // Менеджер с охватом задач «свои» видит сделку, но не задачи коллеги — ни выполненную, ни
      // удалённую.
      const own = await timelineOf(manager1, `/v1/deals/${deal}`, '?type=task')
      expect(own.map((i) => i.id)).toEqual([mine])
      const ownAll = await timelineOf(manager1, `/v1/deals/${deal}`)
      expect(ownAll.map((i) => i.id)).not.toContain(colleagues)
      expect(ownAll.map((i) => i.id)).not.toContain(colleaguesRemoved)
      // «Керівник» (охват «все») видит все три.
      const all = await timelineOf(head, `/v1/deals/${deal}`, '?type=task')
      expect(all.map((i) => i.id).sort()).toEqual([mine, colleagues, colleaguesRemoved].sort())

      // Роль без права «задачи: смотреть», но с охватом задач «все» и правом на сделки: сделку
      // видит, задач в её ленте — ни одной.
      const blind = await h.signIn()
      const { id: roleId } = await h.owner
        .insertInto('role')
        .values({
          project_id: projectA,
          name: `Без задач ${randomInt(1e9)}`,
          permissions: JSON.stringify({
            actions: { deals: ['view'], contacts: ['view'], tasks: [] },
            scopes: { deals: { read: 'all', write: 'all' }, tasks: { read: 'all', write: 'all' } },
          }),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await h.owner
        .insertInto('project_member')
        .values({ project_id: projectA, user_id: blind.id, role_id: roleId })
        .execute()
      expect(await timelineOf(blind, `/v1/deals/${deal}`, '?type=task')).toEqual([])
      const blindAll = await timelineOf(blind, `/v1/deals/${deal}`)
      expect(blindAll.filter((i) => i.kind === 'task')).toEqual([])
    })

    it('контакт и организация: в ленте их выполненные задачи', async () => {
      const { contact } = await createDeal(projectA, manager1.id)
      const organization = await h.owner
        .insertInto('organization')
        .values({ project_id: projectA, name: 'ТОВ Задачі' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const typeId = await taskType()
      const forContact = await insertTask(typeId, manager1.id, 'Людині', { contacts: [contact] })
      const forOrganization = await insertTask(typeId, manager1.id, 'Організації', {
        organization: organization.id,
      })
      // Задача другого человека и другой организации — не в их лентах.
      const otherContact = (await createDeal(projectA, manager1.id)).contact
      const otherOrganization = await h.owner
        .insertInto('organization')
        .values({ project_id: projectA, name: 'ТОВ Інша' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const foreign = await insertTask(typeId, manager1.id, 'Чужа', {
        contacts: [otherContact],
        organization: otherOrganization.id,
      })
      await markDone(forContact, manager1.id)
      await markDone(forOrganization, manager1.id)
      await markDone(foreign, manager1.id)

      const contactTasks = await timelineOf(manager1, `/v1/contacts/${contact}`, '?type=task')
      expect(contactTasks.map((i) => i.id)).toEqual([forContact])
      const organizationTasks = await timelineOf(
        manager1,
        `/v1/organizations/${organization.id}`,
        '?type=task',
      )
      expect(organizationTasks.map((i) => i.id)).toEqual([forOrganization])
    })

    // Числа чипов «Історії» (тикет crm-pipedrive-look/33): в первой странице ленты, по всей
    // записи и независимо от фильтра `type`; корзина не считается, задачи — выполненные в охвате.
    describe('счётчики чипов «Історії»', () => {
      async function pageOf(user: SignedInUser, url: string, query = '') {
        const res = await call(user, 'GET', `${url}/timeline${query}`, projectA)
        expect(res.status, `${url}${query}`).toBe(200)
        return (await res.json()) as TimelinePage
      }

      async function addNote(url: string, value: string): Promise<NoteView> {
        const res = await call(manager1, 'POST', `${url}/notes`, projectA, { text: value })
        expect(res.status).toBe(201)
        return (await res.json()) as NoteView
      }

      async function addFile(url: string, name: string): Promise<FileView> {
        const res = await upload(manager1, `${url}/files?name=${name}`, projectA, text('x'))
        expect(res.status).toBe(201)
        return (await res.json()) as FileView
      }

      it('сделка: заметки, файлы и выполненные задачи без корзины; задачи — в охвате чтения', async () => {
        const { deal } = await createDeal(projectA, manager1.id)
        const url = `/v1/deals/${deal}`
        await addNote(url, 'Перша')
        await addNote(url, 'Друга')
        // Корзина ставится прямо в базе: строка жива, но с `deleted_at`.
        const trashedNote = await addNote(url, 'У кошик')
        await h.owner
          .updateTable('note')
          .set({ deleted_at: new Date(), deleted_by: manager1.id })
          .where('id', '=', trashedNote.id)
          .execute()
        await addFile(url, 'a.txt')
        const trashedFile = await addFile(url, 'b.txt')
        await h.owner
          .updateTable('file')
          .set({ deleted_at: new Date(), deleted_by: manager1.id })
          .where('id', '=', trashedFile.id)
          .execute()
        // Удалённая пользователем заметка тоже не считается.
        const erased = await addNote(url, 'Стерта')
        const gone = await call(manager1, 'DELETE', `${url}/notes/${erased.id}`, projectA)
        expect(gone.status).toBe(204)
        await h.owner
          .insertInto('change_log')
          .values({
            project_id: projectA,
            entity_type: 'deal',
            entity_id: deal,
            actor_id: manager1.id,
            field: 'title',
            before: JSON.stringify('було'),
            after: JSON.stringify('стало'),
            occurred_at: new Date(),
          })
          .execute()

        const typeId = await taskType()
        const mine = await insertTask(typeId, manager1.id, 'Моя виконана', { deal })
        await markDone(mine, manager1.id)
        const colleagues = await insertTask(typeId, manager2.id, 'Колеги виконана', { deal })
        await markDone(colleagues, manager2.id)
        await insertTask(typeId, manager1.id, 'Ще відкрита', { deal })
        const doneTrashed = await insertTask(typeId, manager1.id, 'Виконана, у кошику', { deal })
        await markDone(doneTrashed, manager1.id)
        expect((await call(head, 'DELETE', `/v1/tasks/${doneTrashed}`, projectA)).status).toBe(204)
        const openTrashed = await insertTask(typeId, manager1.id, 'Відкрита, у кошику', { deal })
        expect((await call(head, 'DELETE', `/v1/tasks/${openTrashed}`, projectA)).status).toBe(204)

        // Менеджер с охватом задач «свои»: задача коллеги не считается.
        expect((await pageOf(manager1, url)).counts).toEqual({ note: 2, task: 1, file: 1 })
        // «Керівник» (охват «все») — обе выполненные; удалённые в корзину — нет.
        expect((await pageOf(head, url)).counts).toEqual({ note: 2, task: 2, file: 1 })

        // Роль без права «задачи: смотреть», но с охватом задач «все» и правом на сделки: сделку
        // видит, задач в числе — ноль (как и в её ленте).
        const blind = await h.signIn()
        const { id: roleId } = await h.owner
          .insertInto('role')
          .values({
            project_id: projectA,
            name: `Без задач ${randomInt(1e9)}`,
            permissions: JSON.stringify({
              actions: { deals: ['view'], contacts: ['view'], tasks: [] },
              scopes: {
                deals: { read: 'all', write: 'all' },
                tasks: { read: 'all', write: 'all' },
              },
            }),
          })
          .returning('id')
          .executeTakeFirstOrThrow()
        await h.owner
          .insertInto('project_member')
          .values({ project_id: projectA, user_id: blind.id, role_id: roleId })
          .execute()
        expect((await pageOf(blind, url)).counts).toEqual({ note: 2, task: 0, file: 1 })

        // Фильтр `type` отбирает строки, но не числа.
        for (const query of ['?type=note', '?type=change', '?type=task,file']) {
          expect((await pageOf(manager1, url, query)).counts, query).toEqual({
            note: 2,
            task: 1,
            file: 1,
          })
        }

        // Числа — только у первой страницы.
        const first = await pageOf(manager1, url, '?limit=1')
        expect(first.counts).toEqual({ note: 2, task: 1, file: 1 })
        expect(first.next_cursor).not.toBeNull()
        const cursor = encodeURIComponent(first.next_cursor ?? '')
        const second = await pageOf(manager1, url, `?limit=1&cursor=${cursor}`)
        expect(second.data).toHaveLength(1)
        expect(second).not.toHaveProperty('counts')
      })

      it('контакт и организация — числа своей записи; пустая запись — нули', async () => {
        const { contact } = await createDeal(projectA, manager1.id)
        const otherContact = (await createDeal(projectA, manager1.id)).contact
        const organizationOf = async (name: string) =>
          (
            await h.owner
              .insertInto('organization')
              .values({ project_id: projectA, name })
              .returning('id')
              .executeTakeFirstOrThrow()
          ).id
        const organization = await organizationOf('ТОВ Лічильники')
        const empty = await organizationOf('ТОВ Порожня')
        const contactUrl = `/v1/contacts/${contact}`
        const organizationUrl = `/v1/organizations/${organization}`
        await addNote(contactUrl, 'Людині')
        await addFile(contactUrl, 'c.txt')
        await addNote(organizationUrl, 'Організації 1')
        await addNote(organizationUrl, 'Організації 2')
        await addFile(organizationUrl, 'o1.txt')
        await addFile(organizationUrl, 'o2.txt')
        await addFile(organizationUrl, 'o3.txt')
        // Заметка другого человека — не в числах этого.
        await addNote(`/v1/contacts/${otherContact}`, 'Іншій людині')

        const typeId = await taskType()
        const forContacts = await insertTask(typeId, manager1.id, 'Двом людям', {
          contacts: [contact, otherContact],
        })
        await markDone(forContacts, manager1.id)
        const forOrganization = await insertTask(typeId, manager1.id, 'Організації', {
          organization,
        })
        await markDone(forOrganization, manager1.id)
        await insertTask(typeId, manager1.id, 'Відкрита', { organization })

        expect((await pageOf(manager1, contactUrl)).counts).toEqual({ note: 1, task: 1, file: 1 })
        expect((await pageOf(manager1, organizationUrl)).counts).toEqual({
          note: 2,
          task: 1,
          file: 3,
        })
        expect((await pageOf(manager1, `/v1/organizations/${empty}`)).counts).toEqual({
          note: 0,
          task: 0,
          file: 0,
        })
      })
    })
  })
})
