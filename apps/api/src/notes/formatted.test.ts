import { randomInt, randomUUID } from 'node:crypto'
import { withProject } from '@alpi/db'
import { fullPermissions, MAX_NOTE_DEPTH, MAX_NOTE_INPUT_LENGTH } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Method, RequestOptions } from '../testing/api-harness.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'
import { filterNoteImages } from './images.ts'
import type { NoteView } from './notes.ts'

// Заметки с форматированием (тикет crm-pipedrive-look/45) на настоящем PostgreSQL, API ходит
// ролью приложения: сессия и ключ API пишут HTML — сервер очищает его по белому списку
// (sanitizeNoteHtml) до проверки длины; простой текст экранируется, переносы — `<br>`; пустая
// после очистки — 400 INVALID_NOTE; картинка остаётся, только если это файл-картинка CRM проекта
// заметки (filterNoteImages). Имена и тексты — выдуманные.

/**
 * Сколько раз работала sanitize-html (находка max-review PR #237: пять очисток на одну запись).
 * Мок — по пути пакета у @alpi/shared: из apps/api пакет sanitize-html не виден (pnpm), и мок по
 * имени не достаёт импорт в packages/shared/src/notes/html.ts. Обёртка зовёт настоящую очистку.
 */
const sanitizeRuns = vi.hoisted(() => ({ count: 0 }))

vi.mock('../../../../packages/shared/node_modules/sanitize-html', async (importOriginal) => {
  const original = (await importOriginal()) as { default: (...args: unknown[]) => string }
  const counted = Object.assign((...args: unknown[]) => {
    sanitizeRuns.count += 1
    return original.default(...args)
  }, original.default)
  return { default: counted }
})

type Client = Pick<KeyClient, 'api'>

describe('заметки с форматированием', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let projectA: string
  let projectB: string
  let key: KeyClient
  let session: Client

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  async function createDeal(projectId = projectA): Promise<string> {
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
        owner_id: admin.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  /** Файл сделки прямо в базе (объекта в хранилище нет: проверке картинок он не нужен). */
  async function createFile(
    dealId: string,
    contentType: string,
    { projectId = projectA, trashed = false } = {},
  ): Promise<string> {
    const id = randomUUID()
    await h.owner
      .insertInto('file')
      .values({
        id,
        project_id: projectId,
        deal_id: dealId,
        name: contentType === 'application/pdf' ? 'договір.pdf' : 'схема.png',
        content_type: contentType,
        size: 100,
        storage_key: `${projectId}/${id}`,
        author_id: admin.id,
        ...(trashed ? { deleted_at: new Date(), deleted_by: admin.id } : {}),
      })
      .execute()
    return id
  }

  /** Файл-картинка контакта или организации проекта A прямо в базе. */
  async function createRecordFile(record: 'contacts' | 'organizations'): Promise<{
    recordId: string
    fileId: string
  }> {
    const { id: recordId } =
      record === 'contacts'
        ? await h.owner
            .insertInto('contact')
            .values({ project_id: projectA, first_name: `Клієнт ${randomInt(1e9)}` })
            .returning('id')
            .executeTakeFirstOrThrow()
        : await h.owner
            .insertInto('organization')
            .values({ project_id: projectA, name: `Організація ${randomInt(1e9)}` })
            .returning('id')
            .executeTakeFirstOrThrow()
    const fileId = randomUUID()
    await h.owner
      .insertInto('file')
      .values({
        id: fileId,
        project_id: projectA,
        ...(record === 'contacts' ? { contact_id: recordId } : { organization_id: recordId }),
        name: 'фото.jpg',
        content_type: 'image/jpeg',
        size: 100,
        storage_key: `${projectA}/${fileId}`,
        author_id: admin.id,
      })
      .execute()
    return { recordId, fileId }
  }

  const img = (dealId: string, fileId: string) =>
    `<img src="/v1/deals/${dealId}/files/${fileId}" alt="схема">`

  async function stored(noteId: string): Promise<string> {
    const row = await h.owner
      .selectFrom('note')
      .select('text')
      .where('id', '=', noteId)
      .executeTakeFirstOrThrow()
    return row.text
  }

  const addNote = (client: Client, dealId: string, text: string) =>
    client.api('POST', `/v1/deals/${dealId}/notes`, { body: { text } })

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_note_html')
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Форматування А')).id
    projectB = (await h.createProject(admin, 'Форматування Б')).id
    key = await createApiKey(h, admin, projectA, await createRole(h, projectA, fullPermissions()))
    session = {
      api: (method: Method, path: string, options: RequestOptions = {}) =>
        admin.api(method, path, { ...options, project: projectA }),
    }
  })

  afterAll(async () => {
    await h?.stop()
  })

  it.each([
    ['сессия', () => session],
    ['ключ API', () => key],
  ])('%s: <b> остаётся, <script> удаляется — в ответе и в базе', async (_name, client) => {
    const dealId = await createDeal()
    const note = await json<NoteView>(
      await addNote(client(), dealId, '<b>Важливо</b><script>alert(1)</script> передзвонити'),
      201,
    )
    expect(note.text).toBe('<b>Важливо</b> передзвонити')
    expect(await stored(note.id)).toBe('<b>Важливо</b> передзвонити')
  })

  it.each([
    ['сессия', () => session, 'PUT'],
    ['ключ API', () => key, 'PATCH'],
  ] as const)('%s: правка тоже очищается', async (_name, client, method) => {
    const dealId = await createDeal()
    const note = await json<NoteView>(await addNote(client(), dealId, 'перший'), 201)
    const updated = await json<NoteView>(
      await client().api(method, `/v1/deals/${dealId}/notes/${note.id}`, {
        body: { text: '<p onclick="x()">другий <a href="javascript:alert(1)">лінк</a></p>' },
      }),
    )
    expect(updated.text).toBe('<p>другий <a>лінк</a></p>')
    expect(await stored(note.id)).toBe('<p>другий <a>лінк</a></p>')
  })

  it('простой текст с < и переносами — экранирован, переносы — <br>', async () => {
    const dealId = await createDeal()
    const note = await json<NoteView>(await addNote(key, dealId, 'ціна < 100 & торг\nзавтра'), 201)
    expect(note.text).toBe('ціна &lt; 100 &amp; торг<br>завтра')
    expect(await stored(note.id)).toBe('ціна &lt; 100 &amp; торг<br>завтра')
  })

  it('простой текст с «<буква» без целого тега ключом — текст не теряется', async () => {
    const dealId = await createDeal()
    for (const [text, html] of [
      ['if a<b then', 'if a&lt;b then'],
      ['x <y\nAT&T;', 'x &lt;y<br>AT&amp;T;'],
    ] as const) {
      const note = await json<NoteView>(await addNote(key, dealId, text), 201)
      expect(note.text, text).toBe(html)
      expect(await stored(note.id), text).toBe(html)
    }
  })

  it('пустая после очистки — 400 INVALID_NOTE', async () => {
    const dealId = await createDeal()
    for (const text of [
      '<script>alert(1)</script>',
      '<p> </p><br>',
      '<img src="https://example.com/a.png">',
    ]) {
      const res = await addNote(session, dealId, text)
      expect(res.status, text).toBe(400)
      expect(await problemOf(res)).toMatchObject({ code: 'INVALID_NOTE' })
    }
  })

  it('предел — 100 000 символов очищенного HTML, украинские буквы; длиннее — 400 с причиной', async () => {
    const dealId = await createDeal()
    const letters = 'ї'.repeat(100_000)
    const plain = await json<NoteView>(await addNote(session, dealId, letters), 201)
    expect(plain.text).toBe(letters)
    // 100 000 символов после очистки — можно, хотя на входе их больше (style удаляется).
    const fits = `<b style="color:red">${'а'.repeat(100_000 - 7)}</b>`
    const ok = await json<NoteView>(await addNote(key, dealId, fits), 201)
    expect(ok.text).toHaveLength(100_000)
    expect(await stored(ok.id)).toHaveLength(100_000)

    const tooLong = {
      code: 'INVALID_NOTE',
      details: { path: 'text', reason: 'too_long', max: 100_000 },
    }
    for (const text of [`${letters}ї`, `<b>${'а'.repeat(100_001 - 7)}</b>`]) {
      const over = await addNote(session, dealId, text)
      expect(over.status).toBe(400)
      expect(await problemOf(over)).toMatchObject(tooLong)
    }
    const input = await addNote(session, dealId, 'x'.repeat(MAX_NOTE_INPUT_LENGTH + 1))
    expect(await problemOf(input)).toMatchObject(tooLong)
  })

  it('картинка из файла сделки этого проекта остаётся; другого проекта, несуществующего, PDF, в корзине — удаляется, текст остаётся', async () => {
    const dealId = await createDeal()
    const otherDeal = await createDeal()
    const dealB = await createDeal(projectB)
    const ours = await createFile(dealId, 'image/png')
    const ofOtherDeal = await createFile(otherDeal, 'image/webp')
    const foreign = await createFile(dealB, 'image/png', { projectId: projectB })
    const pdf = await createFile(dealId, 'application/pdf')
    const trashed = await createFile(dealId, 'image/gif', { trashed: true })
    // SVG — не картинка из ALLOWED_TYPES (files/sniff.ts): проверка по списку, не по `image/%`.
    const svg = await createFile(dealId, 'image/svg+xml')

    const kept = await json<NoteView>(
      await addNote(session, dealId, `<p>схема ${img(dealId, ours)}</p>`),
      201,
    )
    expect(kept.text).toBe(`<p>схема ${img(dealId, ours)}</p>`)
    expect(await stored(kept.id)).toBe(kept.text)

    // Картинка из файла другой записи того же проекта — тоже файл CRM проекта.
    const otherRecord = await json<NoteView>(
      await addNote(key, dealId, `з іншої угоди ${img(otherDeal, ofOtherDeal)}`),
      201,
    )
    expect(otherRecord.text).toBe(`з іншої угоди ${img(otherDeal, ofOtherDeal)}`)

    for (const [name, src] of [
      ['другого проекта', img(dealB, foreign)],
      ['несуществующий', img(dealId, randomUUID())],
      ['PDF', img(dealId, pdf)],
      ['в корзине', img(dealId, trashed)],
      ['SVG', img(dealId, svg)],
      ['путь не той записи', img(otherDeal, ours)],
    ]) {
      const note = await json<NoteView>(await addNote(key, dealId, `<p>текст ${src}</p>`), 201)
      expect(note.text, name).toBe('<p>текст </p>')
      expect(await stored(note.id), name).toBe('<p>текст </p>')
    }
  })

  it('картинки файлов контакта и организации остаются; путь не того раздела — удаляется', async () => {
    const dealId = await createDeal()
    const contact = await createRecordFile('contacts')
    const organization = await createRecordFile('organizations')
    const src = (record: string, file: { recordId: string; fileId: string }) =>
      `<img src="/v1/${record}/${file.recordId}/files/${file.fileId}">`
    const html = `а${src('contacts', contact)}б${src('organizations', organization)}в${src('organizations', contact)}г${src('deals', organization)}д`
    const note = await json<NoteView>(await addNote(session, dealId, html), 201)
    expect(note.text).toBe(`а${src('contacts', contact)}б${src('organizations', organization)}вгд`)
  })

  it('filterNoteImages напрямую: те же случаи в транзакции проекта', async () => {
    const dealId = await createDeal()
    const dealB = await createDeal(projectB)
    const ours = await createFile(dealId, 'image/jpeg')
    const foreign = await createFile(dealB, 'image/png', { projectId: projectB })
    const pdf = await createFile(dealId, 'application/pdf')
    const svg = await createFile(dealId, 'image/svg+xml')
    const html = `<p>а${img(dealId, ours)}б${img(dealB, foreign)}в${img(dealId, randomUUID())}г${img(dealId, pdf)}<img src="https://example.com/a.png">д${img(dealId, svg)}е</p>`

    const viaApp = await withProject(h.appDb, projectA, (trx) =>
      filterNoteImages(trx, projectA, html),
    )
    expect(viaApp).toBe(`<p>а${img(dealId, ours)}бвгде</p>`)
    // Владелец таблиц (перенос из Pipedrive) RLS не видит — проект отбирает сама функция.
    expect(await filterNoteImages(h.owner, projectB, html)).toBe(
      `<p>аб${img(dealB, foreign)}вгде</p>`,
    )
    expect(await filterNoteImages(h.owner, projectA, '<b>без картинок</b>')).toBe(
      '<b>без картинок</b>',
    )
  })

  it('правка ключом пишет в историю прежний и новый очищенный HTML заметки', async () => {
    const dealId = await createDeal()
    const note = await json<NoteView>(await addNote(key, dealId, 'було < 5\nрядок'), 201)
    await json<NoteView>(
      await key.api('PATCH', `/v1/deals/${dealId}/notes/${note.id}`, {
        body: { text: '<i onclick="x()">стало</i><script>alert(1)</script>' },
      }),
    )
    const rows = await h.owner
      .selectFrom('change_log')
      .select(['before', 'after'])
      .where('entity_type', '=', 'note')
      .where('entity_id', '=', note.id)
      .where('field', '=', 'text')
      .execute()
    expect(rows).toEqual([{ before: 'було &lt; 5<br>рядок', after: '<i>стало</i>' }])
  })

  // Находка max-review PR #237: «<b>»×33 333 (~100 КБ, лимит тела его пропускает) проходил пять
  // очисток sanitize-html, и только потом — предел длины; один запрос держал API 12–15 с.
  // Теперь вложенность глубже MAX_NOTE_DEPTH отклоняется до очистки, очистка — одна, длина
  // очищенного HTML проверяется сразу после неё. Бюджет — с запасом на медленный CI.
  describe('пределы входа: вложенность до очистки, одна очистка на запись', () => {
    const BUDGET_MS = 1000

    async function timed(run: () => Promise<Response>): Promise<{ res: Response; ms: number }> {
      sanitizeRuns.count = 0
      const started = performance.now()
      const res = await run()
      return { res, ms: performance.now() - started }
    }

    async function expectRefused(res: Response) {
      expect(res.status).toBe(400)
      expect(await problemOf(res)).toMatchObject({
        code: 'INVALID_NOTE',
        details: { path: 'text' },
      })
    }

    it.each([
      ['сессия, POST', () => session, 'POST'],
      ['ключ API, PATCH', () => key, 'PATCH'],
      ['сессия, PUT', () => session, 'PUT'],
    ] as const)(
      '%s: «<b>»×33 333 (~100 КБ) — 400 быстро, без очистки',
      async (_name, client, method) => {
        const dealId = await createDeal()
        const note = await json<NoteView>(await addNote(client(), dealId, 'перший'), 201)
        const input = '<b>'.repeat(33_333)
        expect(input.length).toBeGreaterThan(99_000)

        const { res, ms } = await timed(() =>
          method === 'POST'
            ? addNote(client(), dealId, input)
            : client().api(method, `/v1/deals/${dealId}/notes/${note.id}`, {
                body: { text: input },
              }),
        )

        await expectRefused(res)
        expect(ms).toBeLessThan(BUDGET_MS)
        expect(sanitizeRuns.count).toBe(0)
        expect(await stored(note.id)).toBe('перший')
      },
    )

    // Находка проверки PR #237: разбор до очистки читал `<![CDATA[` до `]]>` или конца входа,
    // а sanitize-html — как комментарий до первого `>`, и вложенность после CDATA доходила до
    // очистки. Содержимое удалённого `<iframe>` разбор до очистки видит текстом, а очистка
    // разбирает его ещё раз как HTML — там предел держит сама очистка (одна, остановленная).
    it.each([
      ['<![CDATA[ и «<b>»×33 330', `<![CDATA[${'<b>'.repeat(33_330)}`, 0],
      ['<b>a</b><![CDATA[ и «<i>»×33 330', `<b>a</b><![CDATA[${'<i>'.repeat(33_330)}`, 0],
      ['<iframe> и «<b>»×33 330', `<iframe>${'<b>'.repeat(33_330)}`, 1],
    ] as const)('%s — 400 быстро, без лишних очисток', async (_name, input, runs) => {
      const dealId = await createDeal()
      const { res, ms } = await timed(() => addNote(key, dealId, input))
      await expectRefused(res)
      expect(ms).toBeLessThan(BUDGET_MS)
      expect(sanitizeRuns.count).toBe(runs)
    })

    it('вложенность: MAX_NOTE_DEPTH тегов — можно, на один глубже — 400', async () => {
      const dealId = await createDeal()
      const nested = (depth: number) => `${'<b>'.repeat(depth)}текст${'</b>'.repeat(depth)}`
      const fits = await json<NoteView>(await addNote(key, dealId, nested(MAX_NOTE_DEPTH)), 201)
      expect(fits.text).toBe(nested(MAX_NOTE_DEPTH))
      await expectRefused(await addNote(key, dealId, nested(MAX_NOTE_DEPTH + 1)))
      // Пустые элементы и подразумеваемое закрытие вложенность не копят.
      const flat = `${'рядок<br>'.repeat(MAX_NOTE_DEPTH * 2)}<p>а<p>б${'<p>в'.repeat(MAX_NOTE_DEPTH * 2)}`
      expect((await addNote(key, dealId, flat)).status).toBe(201)
      // Простой текст тегами не считается: «<Item>» — не тег белого списка.
      const plain = 'List<Item> '.repeat(MAX_NOTE_DEPTH * 2).trim()
      const text = await json<NoteView>(await addNote(key, dealId, plain), 201)
      expect(text.text).toBe('List&lt;Item&gt; '.repeat(MAX_NOTE_DEPTH * 2).trim())
    })

    it.each([
      ['без вложенности', '<b>x</b>'],
      ['таблицы без закрытия ячеек', '<table><tr><td>x<td>y</table>'],
    ])(
      '300 000 символов %s, длиннее предела после очистки — 400 после одной очистки',
      async (_name, unit) => {
        const dealId = await createDeal()
        const input = unit.repeat(Math.floor(MAX_NOTE_INPUT_LENGTH / unit.length))

        const { res, ms } = await timed(() => addNote(session, dealId, input))

        await expectRefused(res)
        expect(sanitizeRuns.count).toBe(1)
        expect(ms).toBeLessThan(2 * BUDGET_MS)
      },
    )

    it('одна очистка на запись: с картинками проекта и чужими, HTML и простой текст', async () => {
      const dealId = await createDeal()
      const ours = await createFile(dealId, 'image/png')
      const html = `<p onclick="x()">схема ${img(dealId, ours)}${img(dealId, randomUUID())}</p>`

      const created = await timed(() => addNote(key, dealId, html))
      const note = await json<NoteView>(created.res, 201)
      expect(note.text).toBe(`<p>схема ${img(dealId, ours)}</p>`)
      expect(sanitizeRuns.count).toBe(1)

      const edited = await timed(() =>
        key.api('PATCH', `/v1/deals/${dealId}/notes/${note.id}`, {
          body: { text: 'ціна < 100\nзавтра' },
        }),
      )
      expect((await json<NoteView>(edited.res)).text).toBe('ціна &lt; 100<br>завтра')
      expect(sanitizeRuns.count).toBe(1)

      // Пустая после очистки — тоже одна очистка: пустоту проверяет разбор, не вторая очистка.
      const empty = await timed(() => addNote(session, dealId, '<p> </p><script>x</script>'))
      await expectRefused(empty.res)
      expect(sanitizeRuns.count).toBe(1)
    })
  })
})
