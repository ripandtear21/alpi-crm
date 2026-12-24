import { fullPermissions, type RolePermissions } from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import type { TimelinePage } from '../timeline/timeline.ts'
import { purgeProjectTrash } from '../trash/purge.ts'
import { TRASH_PURGERS } from '../trash/purgers.ts'
import type { ContactCardView, ContactView } from './contacts.ts'
import type { ContactListPage } from './list.ts'
import { CONTACT_INFO_KEY } from './pipedrive-info.ts'

// Должность, день рождения и блок «Из Pipedrive» контакта (тикет crm-deals/23) на настоящем
// PostgreSQL, API ходит ролью приложения: запись, чтение, очистка, история, список, фильтр,
// выгрузка; права на всех путях чтения; слияние с откатом; окончательное удаление. Имена, метки и
// мессенджеры — выдуманные.

type Client = SignedInUser | KeyClient

/** Полные права, кроме того, что меняет `change`. */
function permissions(change: (p: RolePermissions) => void = () => {}): RolePermissions {
  const p = fullPermissions()
  change(p)
  return p
}

const q = (field: string, op: string, value?: unknown) =>
  encodeURIComponent(
    JSON.stringify({ and: [{ field, op, ...(value === undefined ? {} : { value }) }] }),
  )

describe('должность, день рождения и блок «Из Pipedrive»', () => {
  let h: ApiHarness
  let admin: SignedInUser
  /** Все права, но контакты — только свои: чужих нет ни одного. */
  let stranger: SignedInUser
  /** Все права, кроме контактов. */
  let blind: SignedInUser
  /** Все права, но группа своих полей контакта скрыта. */
  let limited: SignedInUser
  let project: string
  let other: string
  let stage: { pipelineId: string; stageId: string }
  let key: KeyClient
  let counter = 0
  let pipedriveId = 100

  async function send<T>(
    who: Client,
    method: Method,
    path: string,
    body?: unknown,
    status = 200,
  ): Promise<T> {
    const res = await who.api(method, path, { project, ...(body === undefined ? {} : { body }) })
    const text = await res.text()
    expect(res.status, `${method} ${path}: ${text}`).toBe(status)
    return (text === '' ? null : JSON.parse(text)) as T
  }

  const create = (body: Record<string, unknown> = {}) =>
    send<ContactCardView>(
      admin,
      'POST',
      '/v1/contacts',
      { firstName: `Вигадана ${++counter}`, ...body },
      201,
    )
  const card = (id: string, who: Client = admin) =>
    send<ContactCardView>(who, 'GET', `/v1/contacts/${id}`)

  /** Данные Pipedrive контакта (или сделки) `recordId` — как их запишет загрузка. */
  async function pipedrive(
    recordId: string,
    data: unknown,
    projectId = project,
    type: 'contact' | 'deal' = 'contact',
  ): Promise<string> {
    const external = String(++pipedriveId)
    await h.owner
      .insertInto('external_link')
      .values({
        project_id: projectId,
        entity_type: type,
        entity_id: recordId,
        source: 'pipedrive',
        external_id: external,
      })
      .execute()
    await h.owner
      .insertInto('pipedrive_unmapped')
      .values({
        project_id: projectId,
        entity_type: type,
        entity_id: external,
        data: JSON.stringify(data),
      })
      .execute()
    return external
  }
  const info = (labels: string[], ...messengers: [string | null, string][]) => ({
    [CONTACT_INFO_KEY]: {
      labels,
      messengers: messengers.map(([label, value]) => ({ label, value })),
    },
  })

  async function member(change: (p: RolePermissions) => void): Promise<SignedInUser> {
    const user = await h.signIn()
    const roleId = await createRole(h, project, permissions(change))
    await h.owner
      .insertInto('project_member')
      .values({ project_id: project, user_id: user.id, role_id: roleId })
      .execute()
    return user
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_contact_pipedrive_fields')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Поля А')).id
    other = (await h.createProject(admin, 'Поля Б')).id
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: project, code: 'fields', name: 'Воронка', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const row = await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    stage = { pipelineId: pipeline.id, stageId: row.id }
    const { id: group } = await send<{ id: string }>(
      admin,
      'POST',
      '/v1/field-groups',
      { entity: 'contact', nameUk: 'Закрита' },
      201,
    )
    await send(
      admin,
      'POST',
      '/v1/fields',
      { groupId: group, nameUk: 'Таємне', code: 'taiemne', type: 'text' },
      201,
    )
    stranger = await member((p) => {
      p.scopes.contacts = { read: 'own', write: 'own' }
    })
    blind = await member((p) => {
      p.actions.contacts = []
    })
    limited = await member((p) => {
      p.fieldGroups[group] = 'hidden'
    })
    key = await createApiKey(h, admin, project, await createRole(h, project, permissions()))
  }, 180_000)

  afterAll(async () => {
    await h?.stop()
  })

  describe('поля', () => {
    it('записать, прочитать, очистить — сессией и ключом; история — днём без времени', async () => {
      for (const who of [admin, key]) {
        const { id } = await send<ContactView>(
          who,
          'POST',
          '/v1/contacts',
          { firstName: 'Олена', jobTitle: '  Директорка ', birthday: '1990-03-25' },
          201,
        )
        expect(await card(id, who)).toMatchObject({
          jobTitle: 'Директорка',
          birthday: '1990-03-25',
          fromPipedrive: null,
        })
        const changed = await send<ContactView>(who, 'PATCH', `/v1/contacts/${id}`, {
          jobTitle: 'Методистка',
          birthday: '1991-01-01',
        })
        expect(changed).toMatchObject({ jobTitle: 'Методистка', birthday: '1991-01-01' })
        await send(who, 'PATCH', `/v1/contacts/${id}`, { jobTitle: '', birthday: null })
        expect(await card(id, who)).toMatchObject({ jobTitle: null, birthday: null })
        // Правка другого поля эти не трогает и в историю их не пишет.
        await send(who, 'PATCH', `/v1/contacts/${id}`, { lastName: 'Тестова' })
        const history = await h.owner
          .selectFrom('change_log')
          .select(['field', 'before', 'after'])
          .where('entity_id', '=', id)
          .where('field', 'in', ['jobTitle', 'birthday'])
          .orderBy('occurred_at')
          .orderBy('field')
          .execute()
        expect(history.map((r) => [r.field, r.before, r.after]).sort()).toEqual(
          [
            ['birthday', '1990-03-25', '1991-01-01'],
            ['jobTitle', 'Директорка', 'Методистка'],
            ['birthday', '1991-01-01', null],
            ['jobTitle', 'Методистка', null],
          ].sort(),
        )
      }
    })

    it('неверный день, год вне границ, слишком длинная должность — 400 с полем, ничего не записано', async () => {
      const { id } = await create({ jobTitle: 'Директорка', birthday: '1990-03-25' })
      const refusals: [Record<string, unknown>, string][] = [
        [{ birthday: '1990-02-30' }, 'birthday'],
        [{ birthday: '0026-03-25' }, 'birthday'],
        [{ birthday: '3000-01-01' }, 'birthday'],
        [{ birthday: '25.03.1990' }, 'birthday'],
        [{ birthday: '1990-03-25T00:00:00Z' }, 'birthday'],
        [{ birthday: '' }, 'birthday'],
        [{ jobTitle: 'а'.repeat(256) }, 'jobTitle'],
      ]
      for (const [body, path] of refusals) {
        for (const [method, url] of [
          ['PATCH', `/v1/contacts/${id}`],
          ['POST', '/v1/contacts'],
        ] as const) {
          const res = await admin.api(method, url, {
            project,
            body: method === 'POST' ? { firstName: 'Ні', ...body } : body,
          })
          expect(res.status, JSON.stringify(body)).toBe(400)
          expect(await problemOf(res)).toEqual(pathError('INVALID_CONTACT', path))
        }
      }
      expect(await card(id)).toMatchObject({ jobTitle: 'Директорка', birthday: '1990-03-25' })
    })

    it('часовой пояс процесса день не сдвигает', async () => {
      const { id } = await create({ birthday: '1990-03-25' })
      const before = process.env.TZ
      try {
        for (const zone of ['America/Los_Angeles', 'Pacific/Kiritimati', 'Europe/Kyiv']) {
          process.env.TZ = zone
          expect((await card(id)).birthday, zone).toBe('1990-03-25')
          const page = await send<ContactListPage>(admin, 'GET', '/v1/contacts/list?limit=200')
          expect(page.data.find((row) => row.id === id)?.birthday, zone).toBe('1990-03-25')
          const saved = await send<ContactView>(admin, 'PATCH', `/v1/contacts/${id}`, {
            birthday: '1990-03-25',
          })
          expect(saved.birthday, zone).toBe('1990-03-25')
        }
      } finally {
        if (before === undefined) delete process.env.TZ
        else process.env.TZ = before
      }
      expect(
        await h.owner
          .selectFrom('change_log')
          .select('id')
          .where('entity_id', '=', id)
          .where('field', '=', 'birthday')
          .execute(),
      ).toEqual([])
    })
  })

  describe('список, фильтр, выгрузка', () => {
    const mark = 'Списковий'
    let ids: Record<'march' | 'april' | 'empty', string>

    beforeAll(async () => {
      const at = async (lastName: string, body: Record<string, unknown>) =>
        (await create({ firstName: mark, lastName, ...body })).id
      ids = {
        march: await at('Березень', { jobTitle: 'Директорка школи', birthday: '1990-03-25' }),
        april: await at('Квітень', { jobTitle: 'Методист', birthday: '1990-04-01' }),
        empty: await at('Порожній', {}),
      }
    })

    async function found(field: string, op: string, value?: unknown): Promise<string[]> {
      const filter = encodeURIComponent(
        JSON.stringify({
          and: [
            { field: 'name', op: 'starts_with', value: mark },
            { field, op, ...(value === undefined ? {} : { value }) },
          ],
        }),
      )
      const page = await send<ContactListPage>(admin, 'GET', `/v1/contacts/list?filter=${filter}`)
      const names = Object.entries(ids)
      return page.data.map((row) => names.find(([, id]) => id === row.id)?.[0] ?? row.id).sort()
    }

    it('день рождения: точный день, сравнения, «між», «порожньо», относительная дата', async () => {
      // 25 марта 1990 года — переход на летнее время: сутки короче 24 часов.
      expect(await found('birthday', 'eq', '1990-03-25')).toEqual(['march'])
      expect(await found('birthday', 'eq', '1990-03-24')).toEqual([])
      expect(await found('birthday', 'neq', '1990-03-25')).toEqual(['april', 'empty'])
      expect(await found('birthday', 'lt', '1990-04-01')).toEqual(['march'])
      expect(await found('birthday', 'lte', '1990-04-01')).toEqual(['april', 'march'])
      expect(await found('birthday', 'gt', '1990-03-25')).toEqual(['april'])
      expect(await found('birthday', 'gte', '1990-03-25')).toEqual(['april', 'march'])
      expect(await found('birthday', 'between', ['1990-03-25', '1990-03-31'])).toEqual(['march'])
      expect(await found('birthday', 'empty')).toEqual(['empty'])
      expect(await found('birthday', 'not_empty')).toEqual(['april', 'march'])
      expect(await found('birthday', 'lt', { relative: 'today' })).toEqual(['april', 'march'])
      expect(await found('birthday', 'eq', { relative: 'today' })).toEqual([])
      expect(await found('birthday', 'neq', { relative: 'today' })).toEqual([
        'april',
        'empty',
        'march',
      ])
    })

    it('должность: текст без учёта регистра и «порожньо»', async () => {
      expect(await found('jobTitle', 'contains', 'ДИРЕКТОР')).toEqual(['march'])
      expect(await found('jobTitle', 'not_contains', 'директор')).toEqual(['april'])
      expect(await found('jobTitle', 'empty')).toEqual(['empty'])
    })

    it('список отдаёт поля строки, выгрузка — столбцы с заголовками uk и ru', async () => {
      const page = await send<ContactListPage>(
        admin,
        'GET',
        `/v1/contacts/list?filter=${q('name', 'eq', `${mark} Березень`)}`,
      )
      expect(page.data).toMatchObject([{ jobTitle: 'Директорка школи', birthday: '1990-03-25' }])
      for (const [lang, header] of [
        ['uk', "Ім'я,Посада,День народження"],
        ['ru', 'Имя,Должность,День рождения'],
      ] as const) {
        const res = await admin.api(
          'GET',
          `/v1/contacts/export.csv?columns=name,jobTitle,birthday&lang=${lang}&filter=${q('name', 'starts_with', mark)}&sort=name:asc`,
          { project },
        )
        const text = (await res.text()).replaceAll(';', ',')
        expect(res.status, text).toBe(200)
        expect(text).toContain(header)
        expect(text).toContain(`${mark} Березень,Директорка школи,1990-03-25`)
      }
    })
  })

  describe('права', () => {
    const SECRET = /Секретна посада|1987-06-05|Секретна мітка|@sekret/
    let contactId: string
    let dealId: string
    let taskId: string

    beforeAll(async () => {
      contactId = (
        await create({
          jobTitle: 'Секретна посада',
          birthday: '1987-06-05',
          custom: { taiemne: 'Приховане значення' },
        })
      ).id
      await pipedrive(contactId, info(['Секретна мітка'], ['telegram', '@sekret']))
      const deal = await send<{ id: string }>(
        admin,
        'POST',
        '/v1/deals',
        { title: 'Угода з контактом', ...stage, contactId },
        201,
      )
      dealId = deal.id
      const type = await h.owner
        .selectFrom('task_type')
        .select('id')
        .where('project_id', '=', project)
        .executeTakeFirst()
      const typeId =
        type?.id ??
        (
          await h.owner
            .insertInto('task_type')
            .values({ project_id: project, name: 'Дзвінок', icon: 'call' })
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id
      taskId = (
        await send<{ id: string }>(
          admin,
          'POST',
          '/v1/tasks',
          { typeId, subject: 'Подзвонити', contactIds: [contactId] },
          201,
        )
      ).id
    })

    it('без контакта в охвате или без права на контакты: карточки, списка, выгрузки, истории и поиска нет', async () => {
      for (const [who, status] of [
        [stranger, 404],
        [blind, 403],
      ] as const) {
        for (const path of [
          `/v1/contacts/${contactId}`,
          `/v1/contacts/${contactId}/timeline`,
          `/v1/contacts/${contactId}/files`,
          `/v1/contacts/${contactId}/merges`,
        ]) {
          const res = await who.api('GET', path, { project })
          expect(res.status, path).toBe(status)
          expect(await res.text(), path).not.toMatch(SECRET)
        }
      }
      for (const path of [
        '/v1/contacts/list?limit=200',
        '/v1/contacts/export.csv?columns=name,jobTitle,birthday&lang=uk',
        `/v1/contacts/list?filter=${q('birthday', 'eq', '1987-06-05')}`,
        `/v1/contacts/list?filter=${q('jobTitle', 'starts_with', 'Секретна')}`,
        '/v1/search?q=%D0%A1%D0%B5%D0%BA%D1%80%D0%B5%D1%82%D0%BD%D0%B0',
        `/v1/deals/${dealId}`,
        `/v1/deals/${dealId}/timeline`,
        `/v1/tasks/${taskId}`,
        '/v1/tasks?include=names',
      ]) {
        for (const who of [stranger, blind]) {
          const res = await who.api('GET', path, { project })
          expect([200, 400, 403, 404], path).toContain(res.status)
          expect(await res.text(), path).not.toMatch(SECRET)
        }
      }
    })

    it('перебор фильтром сделок и задач контакт вне охвата не выдаёт: ни «порожньо», ни «не є», ни сравнения', async () => {
      const conditions: [string, string, unknown?][] = [
        ['contact.birthday', 'eq', '1987-06-05'],
        ['contact.birthday', 'neq', '1900-01-01'],
        ['contact.birthday', 'gte', '1980-01-01'],
        ['contact.birthday', 'between', ['1980-01-01', '1990-01-01']],
        ['contact.birthday', 'lt', { relative: 'today' }],
        ['contact.birthday', 'not_empty'],
        ['contact.jobTitle', 'starts_with', 'Секретна'],
        ['contact.jobTitle', 'not_contains', 'інше'],
        ['contact.jobTitle', 'not_empty'],
      ]
      const pages = [
        ['/v1/deals', () => dealId],
        ['/v1/tasks', () => taskId],
      ] as const
      for (const [path, id] of pages) {
        const listed = async (who: Client, [field, op, value]: [string, string, unknown?]) =>
          (
            await send<{ data: { id: string }[] }>(
              who,
              'GET',
              `${path}?limit=200&filter=${q(field, op, value)}`,
            )
          ).data.some((row) => row.id === id())
        for (const condition of conditions) {
          const label = `${path} ${JSON.stringify(condition)}`
          expect(await listed(admin, condition), label).toBe(true)
          expect(await listed(stranger, condition), label).toBe(false)
          expect(await listed(blind, condition), label).toBe(false)
        }
        // «Порожньо» не говорит, что поле заполнено: такой контакт не отвечает вовсе.
        for (const field of ['contact.birthday', 'contact.jobTitle']) {
          for (const who of [admin, stranger, blind]) {
            expect(await listed(who, [field, 'empty']), `${path} ${field}`).toBe(false)
          }
        }
      }
    })

    it('скрытая группа: блок показывает метки и мессенджеры, но не значения других разделов и не id', async () => {
      const { id } = await create()
      const external = await pipedrive(id, {
        contact_info: {
          labels: ['Вебінар'],
          labelIds: [77],
          messengers: [{ label: 'viber', value: '+380670000077', id: 501, primary: true }],
          owner: 'Прихований власник',
        },
        standard_fields: { phones: ['не номер'] },
        custom_fields: { a1b2c3: 'Приховане значення' },
      })
      for (const who of [admin, limited, key]) {
        const body = await card(id, who)
        expect(body.fromPipedrive).toEqual({
          labels: ['Вебінар'],
          messengers: [{ label: 'viber', value: '+380670000077' }],
        })
        expect(JSON.stringify(body.fromPipedrive)).not.toMatch(/Прихован|a1b2c3|77]|501/)
      }
      expect(JSON.stringify(await card(id, limited))).not.toMatch(/taiemne|Приховане|a1b2c3/)
      expect(external).not.toBe('')
      // Правка возвращает ту же карточку: блок не пропадает с экрана.
      expect(
        (await send<ContactCardView>(admin, 'PATCH', `/v1/contacts/${id}`, { lastName: 'Я' }))
          .fromPipedrive,
      ).toEqual({ labels: ['Вебінар'], messengers: [{ label: 'viber', value: '+380670000077' }] })
      // В списке и поиске блока нет: метки — только в карточке.
      for (const path of ['/v1/contacts/list?limit=200', '/v1/contacts?limit=200']) {
        expect(JSON.stringify(await send(admin, 'GET', path)), path).not.toMatch(
          /fromPipedrive|Вебінар/,
        )
      }
    })

    it('данные другого проекта в блок не попадают; пустой и испорченный раздел — блока нет', async () => {
      const { id } = await create()
      await pipedrive(id, info(['Чужа мітка']), other)
      expect((await card(id)).fromPipedrive).toBeNull()
      await pipedrive(id, info([]))
      await pipedrive(id, { contact_info: 'не объект' })
      await pipedrive(id, { contact_info: { labels: 'не список', messengers: [{ value: 5 }] } })
      expect((await card(id)).fromPipedrive).toBeNull()
    })

    it('негодный элемент раздела пропускается, остальные видны', async () => {
      const { id } = await create()
      await pipedrive(id, {
        contact_info: {
          labels: ['Школа', '', 7, null, 'Партнер'],
          messengers: [
            { label: 'telegram', value: '@dobra' },
            { label: 'viber' },
            'рядок',
            { label: 5, value: 'skype-1' },
          ],
        },
      })
      expect((await card(id)).fromPipedrive).toEqual({
        labels: ['Школа', 'Партнер'],
        messengers: [
          { label: 'telegram', value: '@dobra' },
          { label: null, value: 'skype-1' },
        ],
      })
    })

    it('событие о контакте несёт только id: ни должности, ни дня рождения', async () => {
      const { rows } = await sql<{ data: string }>`
        select to_jsonb(e)::text as data from webhook_event e where e.project_id = ${project}::uuid
      `.execute(h.owner)
      expect(rows.length).toBeGreaterThan(0)
      for (const row of rows) expect(row.data).not.toMatch(SECRET)
    })
  })

  describe('слияние и окончательное удаление', () => {
    const merge = (survivor: string, merged: string) =>
      send<{ merge: { id: string }; contact: ContactView }>(
        admin,
        'POST',
        `/v1/contacts/${survivor}/merge`,
        { merge_contact_id: merged },
      )

    it('пустое берётся из второго, разное — остаётся своё; метки и мессенджеры объединяются; откат возвращает всё', async () => {
      const survivor = (await create({ jobTitle: 'Директорка' })).id
      const merged = (await create({ jobTitle: 'Методист', birthday: '1985-12-31' })).id
      await pipedrive(survivor, info(['Школа', 'VIP'], ['telegram', '@perша']))
      await pipedrive(merged, info(['VIP', 'Франшиза'], ['telegram', '@perша'], [null, 'skype-2']))
      const before = [await card(survivor), await card(merged)]
      const preview = await send<{ survivor: ContactView; merged: ContactView; fields: unknown[] }>(
        admin,
        'POST',
        `/v1/contacts/${survivor}/merge/preview`,
        { merge_contact_id: merged },
      )
      expect(preview.fields).toContainEqual({ field: 'birthday', value: '1985-12-31' })
      expect(preview.fields).not.toContainEqual(expect.objectContaining({ field: 'jobTitle' }))
      expect(preview.merged).toMatchObject({ jobTitle: 'Методист', birthday: '1985-12-31' })

      const result = await merge(survivor, merged)
      expect(await card(survivor)).toMatchObject({
        jobTitle: 'Директорка',
        birthday: '1985-12-31',
        fromPipedrive: {
          labels: ['Школа', 'VIP', 'Франшиза'],
          messengers: [
            { label: 'telegram', value: '@perша' },
            { label: null, value: 'skype-2' },
          ],
        },
      })
      const timeline = await send<TimelinePage>(
        admin,
        'GET',
        `/v1/contacts/${survivor}/timeline?type=change`,
      )
      expect(timeline.data.map((item) => item.change)).toContainEqual(
        expect.objectContaining({ field: 'birthday', before: null, after: '1985-12-31' }),
      )

      const undone = await send<{ skipped: unknown[] }>(
        admin,
        'POST',
        `/v1/merges/${result.merge.id}/undo`,
      )
      expect(undone.skipped).toEqual([])
      const same = ({ updatedAt: _, ...rest }: ContactCardView) => rest
      expect([await card(survivor), await card(merged)].map(same)).toEqual(before.map(same))
    })

    it('окончательное удаление стирает метки и мессенджеры контакта и слитых в него, день рождения — и из истории', async () => {
      const survivor = (await create({ birthday: '1980-01-02' })).id
      const merged = (await create({ birthday: '1981-01-02' })).id
      const nested = (await create({ jobTitle: 'Стерта посада' })).id
      const kept = (await create()).id
      const external = [
        await pipedrive(survivor, info(['Перша'])),
        await pipedrive(merged, info(['Друга'])),
        await pipedrive(nested, info(['Третя'])),
      ]
      const keptExternal = await pipedrive(kept, info(['Жива']))
      await merge(merged, nested)
      await merge(survivor, merged)
      expect((await card(survivor)).fromPipedrive?.labels.sort()).toEqual([
        'Друга',
        'Перша',
        'Третя',
      ])
      await send(admin, 'DELETE', `/v1/contacts/${survivor}`, undefined, 204)
      const rows = async () =>
        (
          await h.owner
            .selectFrom('pipedrive_unmapped')
            .select('entity_id')
            .where('project_id', '=', project)
            .where('entity_id', 'in', [...external, keptExternal])
            .execute()
        ).map((row) => row.entity_id)
      // В корзине всё ещё на месте: восстановление вернёт контакт целиком.
      expect(await rows()).toHaveLength(4)

      await send(
        admin,
        'DELETE',
        `/v1/contacts/${survivor.toUpperCase()}/permanent`,
        undefined,
        204,
      )
      expect(await rows()).toEqual([keptExternal])
      const ids = [survivor, merged, nested]
      const left = await sql<{ n: number }>`
        select (select count(*) from contact where id = any(${ids}::uuid[]))::int
          + (select count(*) from change_log where entity_id = any(${ids}::uuid[]))::int as n
      `.execute(h.owner)
      expect(left.rows[0]?.n).toBe(0)
      expect((await card(kept)).fromPipedrive?.labels).toEqual(['Жива'])
    })

    it('окончательное удаление сделки стирает служебные строки её и слитых в неё, id в адресе — в любом регистре', async () => {
      const createDeal = async (title: string) =>
        (await send<{ id: string }>(admin, 'POST', '/v1/deals', { title, ...stage }, 201)).id
      const [survivor, merged, nested, kept] = [
        await createDeal('Перша'),
        await createDeal('Друга'),
        await createDeal('Третя'),
        await createDeal('Жива'),
      ]
      const external: string[] = []
      for (const id of [survivor, merged, nested]) {
        external.push(await pipedrive(id, { custom_fields: { a1: 'Вигадане' } }, project, 'deal'))
      }
      const keptExternal = await pipedrive(kept, { custom_fields: {} }, project, 'deal')
      for (const [to, from] of [
        [merged, nested],
        [survivor, merged],
      ]) {
        await send(admin, 'POST', `/v1/deals/${to}/merge`, { merge_deal_id: from })
      }
      await send(admin, 'DELETE', `/v1/deals/${survivor}`, undefined, 204)
      await send(admin, 'DELETE', `/v1/deals/${survivor.toUpperCase()}/permanent`, undefined, 204)
      const rows = await h.owner
        .selectFrom('pipedrive_unmapped')
        .select('entity_id')
        .where('entity_type', '=', 'deal')
        .where('entity_id', 'in', [...external, keptExternal])
        .execute()
      expect(rows).toEqual([{ entity_id: keptExternal }])
    })

    it('очистка корзины через 30 дней стирает то же самое', async () => {
      const survivor = (await create({ birthday: '1980-01-02' })).id
      const merged = (await create()).id
      const external = [
        await pipedrive(survivor, info(['Перша'])),
        await pipedrive(merged, info(['Друга'])),
      ]
      await merge(survivor, merged)
      await send(admin, 'DELETE', `/v1/contacts/${survivor}`, undefined, 204)
      await sql`
        update contact set deleted_at = deleted_at - interval '31 days' where id = ${survivor}
      `.execute(h.owner)
      await purgeProjectTrash(h.appDb, project, TRASH_PURGERS)
      expect(
        await h.owner
          .selectFrom('pipedrive_unmapped')
          .select('entity_id')
          .where('entity_id', 'in', external)
          .execute(),
      ).toEqual([])
    })
  })
})
