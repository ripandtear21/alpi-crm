import { fullPermissions, type Page } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'
import type { TimelinePage } from '../timeline/timeline.ts'
import type { NoteVersion, NoteView } from './notes.ts'

// Чужая заметка (тикет crm-deals/30; .scratch/crm-mvp/spec.md, 13.0.5, пункт 26) на настоящем
// PostgreSQL, API ходит ролью приложения: правит и удаляет её тот, у кого право «удалять» у записи
// и доступ к ней; автор прежний, рядом — кто и когда изменил, прежние тексты — в истории заметки;
// удаление человеком кладёт её в корзину. Имена и тексты — выдуманные.

describe('чужая заметка', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let projectA: string
  let projectB: string
  /** «Керівник»: видит всё, с правом «удалять». */
  let head: SignedInUser
  /** «Менеджери»: охват «свои», права «удалять» нет. */
  let author: SignedInUser
  let colleague: SignedInUser
  /** Право «удалять» есть, охват — «свои». */
  let ownScope: SignedInUser
  /** Право «удалять» есть, видит все сделки, меняет только свои. */
  let readsAll: SignedInUser
  let key: KeyClient
  let place: { pipeline: string; stage: string }
  let counter = 0

  const call = (
    user: SignedInUser,
    method: Method,
    path: string,
    body?: unknown,
    project = projectA,
  ) => user.api(method, path, { project, ...(body === undefined ? {} : { body }) })

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  /** Сделка с ответственным `ownerId`; null — общая очередь: её видят и меняют все. */
  async function deal(ownerId: string | null): Promise<string> {
    const contact = await h.owner
      .insertInto('contact')
      .values({ project_id: projectA, first_name: `Клієнт ${++counter}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: projectA,
        title: `Угода ${counter}`,
        pipeline_id: place.pipeline,
        stage_id: place.stage,
        primary_contact_id: contact.id,
        owner_id: ownerId,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  /** Заметка `text` автора `user` у записи `record` (путь раздела и id). */
  async function note(user: SignedInUser, record: string, text = 'Перший текст') {
    const created = await json<NoteView>(
      await call(user, 'POST', `/v1/${record}/notes`, { text }),
      201,
    )
    return { ...created, path: `/v1/${record}/notes/${created.id}` }
  }

  const history = (user: SignedInUser, path: string, query = '') =>
    call(user, 'GET', `${path}/history${query}`)

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_foreign_notes')
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Нотатки А')).id
    projectB = (await h.createProject(admin, 'Нотатки Б')).id
    head = await h.signIn()
    author = await h.signIn()
    colleague = await h.signIn()
    ownScope = await h.signIn()
    readsAll = await h.signIn()
    await h.addMember(projectA, head.id, 'head')
    await h.addMember(projectB, head.id, 'head')
    await h.addMember(projectA, author.id)
    await h.addMember(projectA, colleague.id)
    for (const [user, read] of [
      [ownScope, 'own'],
      [readsAll, 'all'],
    ] as const) {
      const permissions = fullPermissions()
      for (const resource of ['deals', 'contacts'] as const) {
        permissions.scopes[resource] = { read, write: 'own' }
      }
      await h.owner
        .insertInto('project_member')
        .values({
          project_id: projectA,
          user_id: user.id,
          role_id: await createRole(h, projectA, permissions),
        })
        .execute()
    }
    for (const [user, name] of [
      [head, 'Олена Керівна'],
      [author, 'Богдана Авторка'],
    ] as const) {
      await h.owner.updateTable('user').set({ name }).where('id', '=', user.id).execute()
    }
    key = await createApiKey(
      h,
      admin,
      projectA,
      await createRole(h, projectA, fullPermissions()),
      'Інтеграція нотаток',
    )
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectA, code: 'fn', name: 'Воронка', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: projectA, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    place = { pipeline: pipeline.id, stage: stage.id }
  }, 180_000)

  afterAll(async () => {
    await h?.stop()
  })

  describe('кто правит', () => {
    it('право «удалять» и доступ к записи: автор прежний, рядом кто и когда изменил — в заметке, списке и ленте', async () => {
      const dealId = await deal(null)
      const created = await note(author, `deals/${dealId}`)
      expect(created).toMatchObject({ editedAt: null, editedByName: null })

      const edited = await json<NoteView>(
        await call(head, 'PUT', created.path, { text: 'Виправлений текст' }),
      )
      expect(edited).toMatchObject({
        id: created.id,
        text: 'Виправлений текст',
        authorId: author.id,
        authorName: 'Богдана Авторка',
        createdAt: created.createdAt,
        editedByName: 'Олена Керівна',
      })
      expect(Date.parse(edited.editedAt ?? '')).toBeGreaterThanOrEqual(
        Date.parse(created.createdAt),
      )
      const list = await json<Page<NoteView>>(
        await call(author, 'GET', `/v1/deals/${dealId}/notes`),
      )
      expect(list.data).toMatchObject([edited])
      const timeline = await json<TimelinePage>(
        await call(author, 'GET', `/v1/deals/${dealId}/timeline?type=note`),
      )
      expect(timeline.data).toMatchObject([
        {
          id: created.id,
          actorId: author.id,
          actorName: 'Богдана Авторка',
          note: {
            text: 'Виправлений текст',
            editedAt: edited.editedAt,
            editedByName: 'Олена Керівна',
          },
        },
      ])
    })

    it('контакт и организация — то же по их праву «удалять»', async () => {
      const contact = await json<{ id: string }>(
        await call(author, 'POST', '/v1/contacts', { firstName: 'Ірина' }),
        201,
      )
      const organization = await json<{ id: string }>(
        await call(author, 'POST', '/v1/organizations', { name: 'ТОВ Вигадка' }),
        201,
      )
      for (const record of [`contacts/${contact.id}`, `organizations/${organization.id}`]) {
        const { path } = await note(author, record)
        expect(
          await json<NoteView>(await call(head, 'PUT', path, { text: 'Нове' })),
          record,
        ).toMatchObject({ text: 'Нове', authorId: author.id, editedByName: 'Олена Керівна' })
      }
    })

    it('без права «удалять» — 403 и текст прежний, даже если тело негодное', async () => {
      const { path } = await note(author, `deals/${await deal(null)}`)
      for (const text of ['Підміна', '']) {
        const res = await call(colleague, 'PUT', path, { text })
        // Негодный текст отвергается раньше поиска заметки; права на запись у коллеги есть.
        expect(res.status, text).toBe(text === '' ? 400 : 403)
      }
      expect((await call(colleague, 'DELETE', path)).status).toBe(403)
      expect(await json<NoteView>(await call(author, 'GET', path))).toMatchObject({
        text: 'Перший текст',
        editedAt: null,
      })
    })

    it('право «удалять» без доступа к записи — 404', async () => {
      const { path } = await note(author, `deals/${await deal(author.id)}`)
      expect((await call(ownScope, 'PUT', path, { text: 'Підміна' })).status).toBe(404)
      expect((await call(ownScope, 'DELETE', path)).status).toBe(404)
      expect((await history(ownScope, path)).status).toBe(404)
      const open = await note(author, `deals/${await deal(null)}`)
      expect((await call(ownScope, 'PUT', open.path, { text: 'Доступна' })).status).toBe(200)
    })

    it('запись видна, но не в охвате изменения — 403: права «удалять» мало', async () => {
      const { path } = await note(author, `deals/${await deal(author.id)}`)
      expect((await call(readsAll, 'GET', path)).status).toBe(200)
      expect((await call(readsAll, 'PUT', path, { text: 'Підміна' })).status).toBe(403)
      expect((await call(readsAll, 'DELETE', path)).status).toBe(403)
      expect(await json<NoteView>(await call(author, 'GET', path))).toMatchObject({
        text: 'Перший текст',
        editedAt: null,
      })
    })

    it('право «удалять» без «изменять»: свою заметку автор правит и удаляет, как чужую; ключу этого мало', async () => {
      const permissions = fullPermissions()
      permissions.actions.deals = ['view', 'delete']
      const roleId = await createRole(h, projectA, permissions)
      const remover = await h.signIn()
      await h.owner
        .insertInto('project_member')
        .values({ project_id: projectA, user_id: remover.id, role_id: roleId })
        .execute()
      const narrow = await createApiKey(h, admin, projectA, roleId, 'Без права змінювати')
      const dealId = await deal(null)
      // Добавить заметку без права «изменять» нельзя: свои они с тех пор, когда право ещё было.
      const own = async (by: { author_id: string | null; author_api_key_id?: string }) => {
        const { id } = await h.owner
          .insertInto('note')
          .values({ project_id: projectA, deal_id: dealId, text: 'Перший текст', ...by })
          .returning('id')
          .executeTakeFirstOrThrow()
        return `/v1/deals/${dealId}/notes/${id}`
      }
      const foreign = await note(author, `deals/${dealId}`)
      for (const path of [foreign.path, await own({ author_id: remover.id })]) {
        const saved = await json<NoteView>(await call(remover, 'PUT', path, { text: 'Нове' }))
        expect(saved.text).toBe('Нове')
        expect((await call(remover, 'DELETE', path)).status).toBe(204)
      }
      const ofKey = await own({ author_id: null, author_api_key_id: narrow.id })
      expect((await narrow.api('PATCH', ofKey, { body: { text: 'Нове' } })).status).toBe(403)
      expect((await narrow.api('DELETE', ofKey)).status).toBe(403)
    })

    it('другой проект заметки не видит', async () => {
      const { path } = await note(author, `deals/${await deal(null)}`)
      await call(author, 'PUT', path, { text: 'Другий' })
      const foreign = [
        await call(head, 'PUT', path, { text: 'Підміна' }, projectB),
        await call(head, 'DELETE', path, undefined, projectB),
        await call(head, 'GET', `${path}/history`, undefined, projectB),
      ]
      expect(foreign.map((res) => res.status)).toEqual([404, 404, 404])
    })

    it('ключ API чужую заметку не меняет и не удаляет и с правом «удалять»; свою меняет', async () => {
      const record = `deals/${await deal(null)}`
      const { path } = await note(author, record)
      const edit = await key.api('PATCH', path, { body: { text: 'Підміна' } })
      expect(edit.status).toBe(403)
      expect((await problemOf(edit)).code).toBe('PERMISSION_DENIED')
      expect((await key.api('DELETE', path)).status).toBe(403)

      const own = await json<NoteView>(
        await key.api('POST', `/v1/${record}/notes`, { body: { text: 'Від інтеграції' } }),
        201,
      )
      const ownPath = `/v1/${record}/notes/${own.id}`
      expect(
        await json<NoteView>(await key.api('PATCH', ownPath, { body: { text: 'Ще раз' } })),
      ).toMatchObject({ editedByName: 'Інтеграція нотаток' })
      // Человек с правом «удалять» правит и заметку ключа: автор — по-прежнему ключ.
      expect(
        await json<NoteView>(await call(head, 'PUT', ownPath, { text: 'Від людини' })),
      ).toMatchObject({ authorApiKeyId: key.id, editedByName: 'Олена Керівна' })
    })
  })

  describe('прежние тексты', () => {
    it('новые правки сверху, с автором правки; тот же текст — не правка; страницы без повторов', async () => {
      const { path } = await note(author, `deals/${await deal(null)}`, 'Один')
      expect(await json<Page<NoteVersion>>(await history(author, path))).toEqual({
        data: [],
        next_cursor: null,
      })
      await call(author, 'PUT', path, { text: 'Два' })
      const second = await json<NoteView>(await call(head, 'PUT', path, { text: 'Три' }))
      const same = await json<NoteView>(await call(author, 'PUT', path, { text: 'Три' }))
      expect(same).toMatchObject({ editedAt: second.editedAt, editedByName: 'Олена Керівна' })

      const all = await json<Page<NoteVersion>>(await history(author, path))
      expect(all.data.map(({ text, changedByName }) => [text, changedByName])).toEqual([
        ['Два', 'Олена Керівна'],
        ['Один', 'Богдана Авторка'],
      ])
      const first = await json<Page<NoteVersion>>(await history(author, path, '?limit=1'))
      const rest = await json<Page<NoteVersion>>(
        await history(
          author,
          path,
          `?limit=1&cursor=${encodeURIComponent(first.next_cursor ?? '')}`,
        ),
      )
      expect([...first.data, ...rest.data]).toEqual(all.data)
      expect(rest.next_cursor).toBeNull()
      for (const query of ['?limit=0', '?cursor=x']) {
        expect((await history(author, path, query)).status, query).toBe(400)
      }
    })

    it('ключу API история закрыта и у своей заметки: маршрут только для сессии', async () => {
      const record = `deals/${await deal(null)}`
      const own = await json<NoteView>(
        await key.api('POST', `/v1/${record}/notes`, { body: { text: 'Від інтеграції' } }),
        201,
      )
      const foreign = await note(author, record, 'Від людини')
      for (const id of [own.id, foreign.id]) {
        const path = `/v1/${record}/notes/${id}`
        expect((await key.api('GET', path)).status).toBe(200)
        const refused = await key.api('GET', `${path}/history`)
        expect(refused.status).toBe(403)
        expect((await problemOf(refused)).code).toBe('API_KEY_NOT_ALLOWED')
      }
    })

    it('заметка чужой сделки: история закрыта вместе с ней', async () => {
      const { path } = await note(author, `deals/${await deal(author.id)}`, 'Таємне')
      await call(author, 'PUT', path, { text: 'Відкрите' })
      expect((await history(colleague, path)).status).toBe(404)
    })
  })

  describe('корзина', () => {
    it('удалил человек — заметка в корзине с его именем, вернуть может тот, кто вправе; автор и правка целы', async () => {
      const record = `deals/${await deal(null)}`
      const { id, path } = await note(author, record)
      const edited = await json<NoteView>(await call(head, 'PUT', path, { text: 'Виправлено' }))
      expect((await call(head, 'DELETE', path)).status).toBe(204)
      expect((await call(head, 'DELETE', path)).status).toBe(404)
      expect((await call(author, 'GET', path)).status).toBe(404)
      expect((await history(author, path)).status).toBe(404)
      const timeline = await json<TimelinePage>(await call(author, 'GET', `/v1/${record}/timeline`))
      expect(timeline.data.filter((item) => item.kind === 'note')).toEqual([])

      const trash = await json<Page<{ id: string; title: string; deletedByName: string }>>(
        await call(head, 'GET', '/v1/trash?type=note'),
      )
      expect(trash.data.find((item) => item.id === id)).toMatchObject({
        title: 'Виправлено',
        deletedByName: 'Олена Керівна',
      })
      expect((await call(author, 'POST', `${path}/restore`)).status).toBe(403)
      expect((await call(head, 'POST', `${path}/restore`)).status).toBe(200)
      expect(await json<NoteView>(await call(author, 'GET', path))).toMatchObject({
        text: 'Виправлено',
        authorId: author.id,
        editedAt: edited.editedAt,
        editedByName: 'Олена Керівна',
      })
      expect((await json<Page<NoteVersion>>(await history(author, path))).data).toHaveLength(1)
    })

    it('свою заметку автор тоже кладёт в корзину', async () => {
      const { id, path } = await note(author, `deals/${await deal(null)}`)
      expect((await call(author, 'DELETE', path)).status).toBe(204)
      const row = await h.owner
        .selectFrom('note')
        .select(['deleted_at', 'deleted_by', 'deleted_by_api_key_id'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
      expect(row).toMatchObject({ deleted_by: author.id, deleted_by_api_key_id: null })
      expect(row.deleted_at).not.toBeNull()
    })
  })
})
