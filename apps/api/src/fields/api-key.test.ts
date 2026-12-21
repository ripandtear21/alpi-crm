import { randomUUID } from 'node:crypto'
import {
  type FieldDefinitionSummary,
  type FieldEntity,
  type FieldGroupSummary,
  fullPermissions,
  type RolePermissions,
} from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { pathError, problemFields } from '../testing/problem.ts'

// Описания полей и групп по ключу API (тикет crm-integrations-api/01) на настоящем PostgreSQL,
// API ходит ролью приложения: что видит роль ключа, скрытые группы, изоляция проектов, закрытые
// для ключа маршруты изменения, описание OpenAPI. Названия — выдуманные.

const ENTITIES = ['deal', 'contact', 'organization'] as const satisfies FieldEntity[]

/** Полные права, кроме того, что меняет `change`. */
function permissions(change: (p: RolePermissions) => void = () => {}): RolePermissions {
  const p = fullPermissions()
  change(p)
  return p
}

describe('описания полей по ключу API', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let projectA: string
  let projectB: string
  /** Группы и поля проекта A: у каждой сущности — открытая и скрытая от роли `limited`. */
  const openGroup = {} as Record<FieldEntity, FieldGroupSummary>
  const hiddenGroup = {} as Record<FieldEntity, FieldGroupSummary>
  const openField = {} as Record<FieldEntity, FieldDefinitionSummary>
  const hiddenField = {} as Record<FieldEntity, FieldDefinitionSummary>
  let archivedField: FieldDefinitionSummary
  let hiddenArchivedField: FieldDefinitionSummary
  let fieldB: FieldDefinitionSummary
  let groupB: FieldGroupSummary
  /** Ключи проекта A: все права; скрытые группы; только «сделки: смотреть»; без прав на поля. */
  let full: KeyClient
  let limited: KeyClient
  let dealsOnly: KeyClient
  /** Не видит контактов, и группа полей контакта у роли скрыта. */
  let noContacts: KeyClient
  let noContactsRole: string
  /** Ключ проекта B со всеми правами. */
  let keyB: KeyClient

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  /** Отказ целиком: статус и тело без общей части. */
  async function refusal(res: Response) {
    return { status: res.status, body: problemFields(await res.json(), res.status) }
  }

  const NOT_FOUND = { status: 404, body: { code: 'NOT_FOUND' } }
  const DENIED = { status: 403, body: { code: 'PERMISSION_DENIED' } }
  const NOT_ALLOWED = { status: 403, body: { code: 'API_KEY_NOT_ALLOWED' } }

  const asAdmin = (method: Method, path: string, body?: unknown, project = projectA) =>
    admin.api(method, `/v1${path}`, { project, body })

  const createGroup = async (entity: FieldEntity, nameUk: string, project = projectA) =>
    json<FieldGroupSummary>(
      await asAdmin('POST', '/field-groups', { entity, nameUk }, project),
      201,
    )

  const createField = async (
    group: FieldGroupSummary,
    code: string,
    input: Record<string, unknown> = {},
    project = projectA,
  ) =>
    json<FieldDefinitionSummary>(
      await asAdmin(
        'POST',
        '/fields',
        { groupId: group.id, nameUk: `Поле ${code}`, code, type: 'text', ...input },
        project,
      ),
      201,
    )

  const archive = async (field: FieldDefinitionSummary) =>
    json<FieldDefinitionSummary>(await asAdmin('POST', `/fields/${field.id}/archive`))

  const fields = async (key: KeyClient, query: string) =>
    json<FieldDefinitionSummary[]>(await key.api('GET', `/v1/fields?${query}`))
  const groups = async (key: KeyClient, entity: FieldEntity) =>
    json<FieldGroupSummary[]>(await key.api('GET', `/v1/field-groups?entity=${entity}`))

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_fields_api_key')
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Проєкт А')).id
    projectB = (await h.createProject(admin, 'Проєкт Б')).id

    for (const entity of ENTITIES) {
      openGroup[entity] = await createGroup(entity, 'Відкрита')
      hiddenGroup[entity] = await createGroup(entity, 'Таємна')
      openField[entity] = await createField(openGroup[entity], `${entity}_format`, {
        nameRu: 'Формат',
        type: 'single_option',
        options: [{ nameUk: 'Групові', nameRu: 'Групповые' }, { nameUk: 'Індивідуальні' }],
      })
      hiddenField[entity] = await createField(hiddenGroup[entity], `${entity}_secret`)
    }
    archivedField = await archive(await createField(openGroup.deal, 'deal_old'))
    hiddenArchivedField = await archive(await createField(hiddenGroup.deal, 'deal_old_secret'))
    groupB = await createGroup('deal', 'Група Б', projectB)
    fieldB = await createField(groupB, 'b_note', {}, projectB)

    const key = async (projectId: string, p: RolePermissions) =>
      createApiKey(h, admin, projectId, await createRole(h, projectId, p))
    full = await key(projectA, permissions())
    limited = await key(
      projectA,
      permissions((p) => {
        p.fieldGroups = Object.fromEntries(ENTITIES.map((e) => [hiddenGroup[e].id, 'hidden']))
      }),
    )
    dealsOnly = await key(
      projectA,
      permissions((p) => {
        for (const resource of Object.keys(p.actions) as (keyof typeof p.actions)[]) {
          p.actions[resource] = resource === 'deals' ? ['view'] : []
        }
        p.standalone = []
      }),
    )
    noContactsRole = await createRole(
      h,
      projectA,
      permissions((p) => {
        p.actions.contacts = []
        p.fieldGroups = { [hiddenGroup.contact.id]: 'hidden' }
      }),
    )
    noContacts = await createApiKey(h, admin, projectA, noContactsRole)
    keyB = await key(projectB, permissions())
  })

  afterAll(async () => {
    await h?.stop()
  })

  describe('чтение', () => {
    it('ключ с правом «сделки: смотреть» получает поля сделок с кодом, типом, группой и вариантами', async () => {
      const list = await fields(dealsOnly, 'entity=deal')
      expect(list.map((f) => f.code)).toEqual(['deal_format', 'deal_secret'])
      expect(list[0]).toMatchObject({
        id: openField.deal.id,
        entity: 'deal',
        groupId: openGroup.deal.id,
        nameUk: 'Поле deal_format',
        nameRu: 'Формат',
        type: 'single_option',
        pipelines: 'all',
        required: { mode: 'none' },
        archivedAt: null,
        options: [
          {
            id: openField.deal.options[0]?.id,
            nameUk: 'Групові',
            nameRu: 'Групповые',
            archivedAt: null,
          },
          {
            id: openField.deal.options[1]?.id,
            nameUk: 'Індивідуальні',
            nameRu: null,
            archivedAt: null,
          },
        ],
      })
      expect(await groups(dealsOnly, 'deal')).toEqual([openGroup.deal, hiddenGroup.deal])
    })

    it('ответ ключу — тот же, что сессии: списки, архивные, одно поле, группы', async () => {
      for (const entity of ENTITIES) {
        for (const path of [
          `/fields?entity=${entity}`,
          `/fields?entity=${entity}&includeArchived=false`,
          `/fields?entity=${entity}&includeArchived=true`,
          `/fields/${openField[entity].id}`,
          `/field-groups?entity=${entity}`,
        ]) {
          const session = await json(await asAdmin('GET', path))
          expect({ path, body: await json(await full.api('GET', `/v1${path}`)) }).toEqual({
            path,
            body: session,
          })
        }
      }
    })

    it('архивные поля — только с includeArchived=true; по id архивное поле читается', async () => {
      expect((await fields(full, 'entity=deal')).map((f) => f.id)).not.toContain(archivedField.id)
      const all = await fields(full, 'entity=deal&includeArchived=true')
      expect(all.find((f) => f.id === archivedField.id)?.archivedAt).toEqual(expect.any(String))
      expect(
        await json<FieldDefinitionSummary>(await full.api('GET', `/v1/fields/${archivedField.id}`)),
      ).toEqual(archivedField)
    })

    it('сбой построения индекса: ключ видит indexState «failed» без текста ошибки, сессия — с текстом', async () => {
      // Свой проект: поле с ошибкой не должно попасть в списки других тестов.
      const project = (await h.createProject(admin, 'Проєкт зі збоєм')).id
      const key = await createApiKey(h, admin, project, await createRole(h, project, permissions()))
      const group = await createGroup('deal', 'Відкрита', project)
      const { id } = await createField(group, 'budget', { isFrequentlyFiltered: true }, project)
      // Так ставит ошибку фоновая задача (jobs/field-index.ts): текст базы как есть.
      const indexError = 'insert into "custom_value" violates check constraint "custom_value_kind"'
      await h.owner
        .updateTable('field_definition')
        .set({ index_state: 'failed', index_error: indexError })
        .where('id', '=', id)
        .execute()

      for (const path of [
        `/fields/${id}`,
        '/fields?entity=deal',
        '/fields?entity=deal&includeArchived=true',
      ]) {
        const session = await json(await asAdmin('GET', path, undefined, project))
        const [seen] = [session].flat() as FieldDefinitionSummary[]
        expect({ path, ...seen }).toMatchObject({ path, id, indexState: 'failed', indexError })

        const res = await key.api('GET', `/v1${path}`)
        const text = await res.text()
        expect(text).not.toContain('custom_value')
        // Остальное — ровно то же, что у сессии.
        const expected = { ...seen, indexError: null }
        expect({ path, body: JSON.parse(text) }).toEqual({
          path,
          body: Array.isArray(session) ? [expected] : expected,
        })
      }
    })

    it('неверный запрос — 400 с путём к параметру, одинаково ключу и сессии', async () => {
      for (const [path, field] of [
        ['/fields?entity=deal&entity=contact', 'entity'],
        ['/fields?entity=deal&includeArchived=true&includeArchived=true', 'includeArchived'],
        ['/field-groups?entity=deal&entity=contact', 'entity'],
        ['/fields', 'entity'],
        ['/fields?entity=lead', 'entity'],
        ['/fields?entity=lead&includeArchived=1', 'entity'],
        ['/fields?entity=deal&includeArchived=1', 'includeArchived'],
        ['/field-groups', 'entity'],
        ['/field-groups?entity=lead', 'entity'],
      ] as const) {
        const expected = { path, status: 400, body: pathError('INVALID_INPUT', field) }
        expect({ path, ...(await refusal(await full.api('GET', `/v1${path}`))) }).toEqual(expected)
        expect({ path, ...(await refusal(await asAdmin('GET', path))) }).toEqual(expected)
      }
    })
  })

  describe('права роли ключа', () => {
    it('без права «смотреть» сущность — 403 на список, поле и группы', async () => {
      for (const entity of ['contact', 'organization'] as const) {
        for (const path of [
          `/fields?entity=${entity}`,
          `/fields/${openField[entity].id}`,
          `/field-groups?entity=${entity}`,
        ]) {
          expect({ path, ...(await refusal(await dealsOnly.api('GET', `/v1${path}`))) }).toEqual({
            path,
            ...DENIED,
          })
        }
      }
    })

    it('скрытая группа: её и её полей нет ни в группах, ни в списках, в том числе архивных', async () => {
      for (const entity of ENTITIES) {
        expect(await groups(limited, entity)).toEqual([openGroup[entity]])
        for (const query of [`entity=${entity}`, `entity=${entity}&includeArchived=true`]) {
          const res = await limited.api('GET', `/v1/fields?${query}`)
          const text = await res.text()
          expect(res.status).toBe(200)
          expect((JSON.parse(text) as FieldDefinitionSummary[]).map((f) => f.id)).toEqual(
            entity === 'deal' && query.includes('includeArchived')
              ? [openField.deal.id, archivedField.id]
              : [openField[entity].id],
          )
          // Ни id группы, ни кода поля — нигде в ответе.
          expect(text).not.toContain(hiddenGroup[entity].id)
          expect(text).not.toContain('secret')
        }
      }
    })

    it('поле скрытой группы по id — 404, ответ не отличить от несуществующего поля', async () => {
      const absent = await refusal(await limited.api('GET', `/v1/fields/${randomUUID()}`))
      expect(absent).toEqual(NOT_FOUND)
      for (const field of [...ENTITIES.map((e) => hiddenField[e]), hiddenArchivedField]) {
        const res = await limited.api('GET', `/v1/fields/${field.id}`)
        expect({ code: field.code, ...(await refusal(res)) }).toEqual({
          code: field.code,
          ...absent,
        })
      }
      // Поле есть: ключ, от роли которого группа не скрыта, его читает.
      expect(
        await json<FieldDefinitionSummary>(
          await full.api('GET', `/v1/fields/${hiddenField.deal.id}`),
        ),
      ).toEqual(hiddenField.deal)
    })

    it('скрытая группа сущности, которую роль не видит, — тоже 404, а не 403, ключу и сессии', async () => {
      const member = await h.signIn()
      await h.addMember(projectA, member.id)
      await h.owner
        .updateTable('project_member')
        .set({ role_id: noContactsRole })
        .where('project_id', '=', projectA)
        .where('user_id', '=', member.id)
        .execute()
      for (const [who, read] of [
        ['ключ', (id: string) => noContacts.api('GET', `/v1/fields/${id}`)],
        ['сессия', (id: string) => member.api('GET', `/v1/fields/${id}`, { project: projectA })],
      ] as const) {
        expect({ who, ...(await refusal(await read(hiddenField.contact.id))) }).toEqual({
          who,
          ...NOT_FOUND,
        })
        expect({ who, ...(await refusal(await read(openField.contact.id))) }).toEqual({
          who,
          ...DENIED,
        })
      }
    })

    it('id не в формате UUID — 404', async () => {
      expect(await refusal(await full.api('GET', '/v1/fields/order'))).toEqual(NOT_FOUND)
    })
  })

  it('изоляция: поле и группа проекта A ключу проекта B не видны', async () => {
    for (const field of [openField.deal, hiddenField.contact, archivedField]) {
      expect(await refusal(await keyB.api('GET', `/v1/fields/${field.id}`))).toEqual(NOT_FOUND)
    }
    expect(await fields(keyB, 'entity=deal&includeArchived=true')).toEqual([fieldB])
    expect(await groups(keyB, 'deal')).toEqual([groupB])
    for (const entity of ['contact', 'organization'] as const) {
      expect(await fields(keyB, `entity=${entity}&includeArchived=true`)).toEqual([])
      expect(await groups(keyB, entity)).toEqual([])
    }
    expect(await refusal(await full.api('GET', `/v1/fields/${fieldB.id}`))).toEqual(NOT_FOUND)
  })

  it('изменение полей, вариантов и групп ключом со всеми правами — 403 API_KEY_NOT_ALLOWED, ничего не меняется', async () => {
    const state = async () => [
      await json(await asAdmin('GET', '/fields?entity=deal&includeArchived=true')),
      await json(await asAdmin('GET', '/field-groups?entity=deal')),
    ]
    const before = await state()
    const field = `/fields/${openField.deal.id}`
    const optionIds = openField.deal.options.map((o) => o.id)
    const group = `/field-groups/${openGroup.deal.id}`
    const requests: [Method, string, unknown?][] = [
      [
        'POST',
        '/fields',
        { groupId: openGroup.deal.id, nameUk: 'Нове', code: 'new', type: 'text' },
      ],
      ['PUT', '/fields/order', { groupId: openGroup.deal.id, ids: [openField.deal.id] }],
      ['PUT', field, { nameUk: 'Інша назва' }],
      ['POST', `${field}/archive`],
      ['POST', `/fields/${archivedField.id}/restore`],
      ['DELETE', field],
      ['POST', `${field}/options`, { nameUk: 'Новий' }],
      ['PUT', `${field}/options/order`, { ids: [...optionIds].reverse() }],
      ['PUT', `${field}/options/${optionIds[0]}`, { nameUk: 'Інший' }],
      ['POST', '/field-groups', { entity: 'deal', nameUk: 'Нова' }],
      [
        'PUT',
        '/field-groups/order',
        { entity: 'deal', ids: [hiddenGroup.deal.id, openGroup.deal.id] },
      ],
      ['PUT', group, { nameUk: 'Інша' }],
      ['DELETE', group],
    ]
    for (const [method, path, body] of requests) {
      const request = `${method} ${path}`
      const res = await full.api(method, `/v1${path}`, { body })
      expect({ request, ...(await refusal(res)) }).toEqual({ request, ...NOT_ALLOWED })
    }
    expect(await state()).toEqual(before)
  })

  it('описание OpenAPI: ровно три маршрута чтения с примерами', async () => {
    type Operation = {
      parameters?: { name: string; required?: boolean }[]
      responses: Record<string, { content?: Record<string, { example?: unknown }> }>
    }
    const doc = await json<{ paths: Record<string, Record<string, Operation>> }>(
      await h.app.request('http://localhost/v1/openapi.json', {}),
    )
    const described = Object.entries(doc.paths)
      .filter(([path]) => /^\/(fields|field-groups)(\/|$)/.test(path))
      .flatMap(([path, methods]) =>
        Object.entries(methods).map(([method, operation]) => ({
          route: `${method} ${path}`,
          parameters: operation.parameters?.map((p) => [p.name, p.required ?? false]),
          example: operation.responses['200']?.content?.['application/json']?.example,
        })),
      )
    expect(described.sort((a, b) => (a.route < b.route ? -1 : 1))).toEqual([
      { route: 'get /field-groups', parameters: [['entity', true]], example: expect.anything() },
      {
        route: 'get /fields',
        parameters: [
          ['entity', true],
          ['includeArchived', false],
        ],
        example: expect.anything(),
      },
      { route: 'get /fields/{id}', parameters: [['id', true]], example: expect.anything() },
    ])
  })
})
