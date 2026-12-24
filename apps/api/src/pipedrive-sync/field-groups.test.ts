import type { FieldDefinitionSummary, FieldGroupSummary } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import {
  FIELD_GROUPS,
  type FieldGroupTable,
  PIPEDRIVE_FIELD_GROUP,
  tableGroup,
} from './field-groups.ts'
import {
  crmFieldType,
  isPurchaseField,
  type PdField,
  PURCHASE_FIELDS,
  syncProjectFields,
} from './fields.ts'

// Группы полей как в Pipedrive (тикет crm-pipedrive-sync/34): таблица «поле → группа», группы новых
// полей, ручная раскладка и права ролей. Значения и ключи выдуманы, названия полей — из таблицы.

type Entity = 'deal' | 'contact' | 'organization'
const ENTITIES: Entity[] = ['deal', 'contact', 'organization']

describe('таблица групп', () => {
  const rows = ENTITIES.flatMap((entity) =>
    Object.entries(FIELD_GROUPS[entity]).flatMap(([group, types]) =>
      Object.entries(types).flatMap(([type, names]) =>
        names.map((name) => ({ entity, group, type, name })),
      ),
    ),
  )

  it('каждое поле находит свою группу: повторов названия с типом нет, типы CRM знает', () => {
    expect(rows).toHaveLength(155)
    for (const { entity, group, type, name } of rows) {
      expect(tableGroup(entity, { name, type }), `${entity} ${name} ${type}`).toBe(group)
      expect(crmFieldType(type), type).not.toBeNull()
    }
  })

  it('порядок групп — как в Pipedrive; полей брони и пакетов нет', () => {
    expect(Object.keys(FIELD_GROUPS.deal)).toEqual([
      'Резюме',
      'ВПК',
      'Квалификация',
      'Franch AI',
      'Встреча',
      'Вебинар',
      'Курс',
      'Метки',
      'Разное',
    ])
    expect(Object.keys(FIELD_GROUPS.contact)).toEqual(['Франч'])
    expect(Object.keys(FIELD_GROUPS.organization)).toEqual(['Компания', 'Разное'])
    expect(PURCHASE_FIELDS.length).toBeGreaterThan(0)
    expect(rows.filter((r) => isPurchaseField(r.entity, r.name))).toEqual([])
    // «Тип закриття» — обычное поле.
    expect(tableGroup('deal', { name: 'Тип закриття', type: 'set' })).toBe('Franch AI')
  })

  it('одно название с разными типами — разные группы; у другой записи и с другим типом пары нет', () => {
    expect(tableGroup('deal', { name: 'Локация', type: 'text' })).toBe('Квалификация')
    expect(tableGroup('deal', { name: 'Локация', type: 'address' })).toBe('Franch AI')
    expect(tableGroup('deal', { name: 'Локация', type: 'varchar' })).toBeNull()
    expect(tableGroup('contact', { name: 'Локация', type: 'text' })).toBeNull()
    expect(tableGroup('deal', { name: 'Комментарий', type: 'text' })).toBe('Квалификация')
    expect(tableGroup('contact', { name: 'Комментарий', type: 'text' })).toBe('Франч')
    expect(tableGroup('deal', { name: 'Форма', type: 'toString' })).toBeNull()
  })

  it('лишние пробелы в названии не мешают, регистр различается', () => {
    expect(tableGroup('deal', { name: ' UTM  Source ', type: 'text' })).toBe('Метки')
    expect(tableGroup('deal', { name: 'utm source', type: 'text' })).toBeNull()
  })

  it('подходят две строки — пары нет', () => {
    const table: FieldGroupTable = {
      deal: { Перша: { text: ['Опис', 'Нотатка'] }, Друга: { text: ['Опис'] } },
      contact: {},
      organization: {},
    }
    expect(tableGroup('deal', { name: 'Опис', type: 'text' }, table)).toBeNull()
    expect(tableGroup('deal', { name: 'Нотатка', type: 'text' }, table)).toBe('Перша')
  })
})

describe('группы новых полей', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let counter = 0

  const field = (name: string, type: string): PdField => {
    counter += 1
    return {
      key: `e${counter.toString(16).padStart(39, '0')}`,
      name,
      type,
      options: [],
      important: false,
      pipelines: 'all',
    }
  }

  /** Проход полей: значения есть у всех полей `fields`, кроме `empty`. */
  const sync = (projectId: string, entity: Entity, fields: PdField[], empty: PdField[] = []) =>
    syncProjectFields(
      h.appDb,
      projectId,
      entity,
      fields,
      new Set(fields.filter((f) => !empty.includes(f)).map((f) => f.key)),
    )

  /** Группы проекта по порядку с названиями их полей. */
  async function layout(projectId: string, entity: Entity = 'deal') {
    const groups = await h.owner
      .selectFrom('field_group')
      .select(['id', 'name_uk'])
      .where('project_id', '=', projectId)
      .where('entity', '=', entity)
      .orderBy('position')
      .execute()
    const fields = await h.owner
      .selectFrom('field_definition')
      .select(['group_id', 'name_uk'])
      .where('project_id', '=', projectId)
      .where('entity', '=', entity)
      .orderBy('position')
      .execute()
    return groups.map((g) => [
      g.name_uk,
      fields.filter((f) => f.group_id === g.id).map((f) => f.name_uk),
    ])
  }

  async function api<T>(
    who: SignedInUser,
    projectId: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<T> {
    const res = await who.api(method, path, { project: projectId, body })
    const text = await res.text()
    expect(res.status, `${method} ${path}: ${text}`).toBeLessThan(300)
    return (text ? JSON.parse(text) : undefined) as T
  }
  const groupsOf = (who: SignedInUser, projectId: string, entity: Entity = 'deal') =>
    api<FieldGroupSummary[]>(who, projectId, 'GET', `/v1/field-groups?entity=${entity}`)
  const fieldsOf = (who: SignedInUser, projectId: string, entity: Entity = 'deal') =>
    api<FieldDefinitionSummary[]>(who, projectId, 'GET', `/v1/fields?entity=${entity}`)
  const groupId = async (projectId: string, name: string) =>
    (await groupsOf(admin, projectId)).find((g) => g.nameUk === name)?.id ?? ''
  /** Администратор переносит поле `name` в группу `group`. */
  async function move(projectId: string, name: string, group: string) {
    const found = (await fieldsOf(admin, projectId)).find((f) => f.nameUk === name)
    await api(admin, projectId, 'PUT', `/v1/fields/${found?.id}`, {
      groupId: await groupId(projectId, group),
    })
  }
  /** Администратор переименовывает группу `from`. */
  const rename = async (projectId: string, from: string, nameUk: string) =>
    api(admin, projectId, 'PUT', `/v1/field-groups/${await groupId(projectId, from)}`, { nameUk })
  /** Участник проекта с ролью менеджера, у которой доступ к группам — `fieldGroups`. */
  async function memberWith(projectId: string, fieldGroups: Record<string, 'read' | 'hidden'>) {
    const user = await h.signIn()
    const template = await h.owner
      .selectFrom('role')
      .select('permissions')
      .where('project_id', '=', projectId)
      .where('template_key', '=', 'manager')
      .executeTakeFirstOrThrow()
    const role = await h.owner
      .insertInto('role')
      .values({
        project_id: projectId,
        name: `Роль ${++counter}`,
        permissions: JSON.stringify({ ...(template.permissions as object), fieldGroups }),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await h.addMember(projectId, user.id, 'manager')
    await h.owner
      .updateTable('project_member')
      .set({ role_id: role.id })
      .where('project_id', '=', projectId)
      .where('user_id', '=', user.id)
      .execute()
    return user
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_sync_field_groups_test')
    admin = await h.signIn('owner')
  })

  afterAll(async () => {
    await h?.stop()
  })

  const project = async (name: string) => (await h.createProject(admin, name)).id

  it('поля трёх записей — в своих группах, в порядке таблицы и Pipedrive; без пары — «Pipedrive»; пустой группы нет', async () => {
    const id = await project('Групи')
    const other = await project('Групи, інший')
    const deals = [
      field('Bitrix ID', 'double'),
      field('Колір авто', 'varchar'),
      field('Форма', 'text'),
      field('Локация', 'address'),
      field('Девайс', 'varchar'),
      field('URL', 'text'),
      field('Локация', 'text'),
      field('Пакет', 'enum'),
      field('Дата очікування', 'date'),
    ]
    const device = deals.filter((f) => f.name === 'Девайс')
    const report = await sync(id, 'deal', deals, device)
    expect(report.created).toHaveLength(7)
    expect(report.groupRestricted).toEqual([])
    expect(await layout(id)).toEqual([
      ['Резюме', ['Дата очікування']],
      ['Квалификация', ['Локация']],
      ['Franch AI', ['Локация']],
      ['Метки', ['Форма', 'URL']],
      ['Разное', ['Bitrix ID']],
      ['Pipedrive', ['Колір авто']],
    ])
    await sync(id, 'contact', [field('Комментарий', 'text'), field('Telegram', 'varchar')])
    expect(await layout(id, 'contact')).toEqual([
      ['Франч', ['Комментарий']],
      ['Pipedrive', ['Telegram']],
    ])
    await sync(id, 'organization', [field('rs_utm_term', 'varchar'), field('VIP', 'enum')])
    expect(await layout(id, 'organization')).toEqual([
      ['Компания', ['VIP']],
      ['Разное', ['rs_utm_term']],
    ])
    // Проекты не смешиваются.
    expect(await layout(other)).toEqual([])
    // Поле пакета не заводится — и группа «Pipedrive» ради него тоже.
    await sync(other, 'deal', [...deals.slice(0, 1), field('Пакет послуг', 'enum')])
    expect(await layout(other)).toEqual([['Разное', ['Bitrix ID']]])
    expect(await layout(id)).toHaveLength(6)
  })

  it('группа с таким названием уже есть — поле в ней, вторая не создаётся; новые — после неё', async () => {
    const id = await project('Групи, своя')
    await api(admin, id, 'POST', '/v1/field-groups', { entity: 'deal', nameUk: 'Метки' })
    await sync(id, 'deal', [field('Форма', 'text'), field('Score', 'double')])
    expect(await layout(id)).toEqual([
      ['Метки', ['Форма']],
      ['Franch AI', ['Score']],
    ])
  })

  it('повтор: перенесённое поле и переименованная группа целы, второй группы нет, новое поле — в переименованной', async () => {
    const id = await project('Групи, повтор')
    const fields = [
      field('Форма', 'text'),
      field('URL', 'text'),
      field('URLs', 'text'),
      field('Score', 'double'),
      field('Колір авто', 'varchar'),
    ]
    await sync(id, 'deal', fields)
    await move(id, 'URL', 'Franch AI')
    await move(id, 'Колір авто', 'Метки')
    await api(admin, id, 'PUT', `/v1/field-groups/${await groupId(id, 'Метки')}`, {
      nameUk: 'Мітки заявок',
    })
    const manual = [
      ['Franch AI', ['URL', 'Score']],
      ['Мітки заявок', ['Форма', 'URLs', 'Колір авто']],
      ['Pipedrive', []],
    ]
    const again = await sync(id, 'deal', fields)
    expect(again.created).toEqual([])
    expect(await layout(id)).toEqual(manual)

    // Новое поле той же группы Pipedrive и новое без пары.
    await sync(id, 'deal', [...fields, field('fbp', 'text'), field('Розмір', 'varchar')])
    expect(await layout(id)).toEqual([
      ['Franch AI', ['URL', 'Score']],
      ['Мітки заявок', ['Форма', 'URLs', 'Колір авто', 'fbp']],
      ['Pipedrive', ['Розмір']],
    ])
  })

  it('проект, загруженный до тикета: поля остаются в «Pipedrive», новое — в своей группе', async () => {
    const id = await project('Групи, раніше')
    const fields = [field('Форма', 'text'), field('URL', 'text')]
    await sync(id, 'deal', fields)
    await h.owner
      .updateTable('field_group')
      .set({ name_uk: PIPEDRIVE_FIELD_GROUP })
      .where('project_id', '=', id)
      .execute()
    await sync(id, 'deal', [...fields, field('fbp', 'text')])
    expect(await layout(id)).toEqual([
      ['Pipedrive', ['Форма', 'URL']],
      ['Метки', ['fbp']],
    ])
  })

  it('права: новая группа видна роли, как видна новая «Pipedrive»; поля скрытой группы роль не видит', async () => {
    const id = await project('Групи, права')
    await sync(id, 'deal', [
      field('Форма', 'text'),
      field('Score', 'double'),
      field('Колір авто', 'varchar'),
    ])
    const open = await memberWith(id, {})
    expect((await groupsOf(open, id)).map((g) => g.nameUk)).toEqual([
      'Franch AI',
      'Метки',
      'Pipedrive',
    ])
    const closed = await memberWith(id, { [await groupId(id, 'Метки')]: 'hidden' })
    expect((await groupsOf(closed, id)).map((g) => g.nameUk)).toEqual(['Franch AI', 'Pipedrive'])
    expect((await fieldsOf(closed, id)).map((f) => f.nameUk).sort()).toEqual([
      'Score',
      'Колір авто',
    ])
  })

  it.each(['hidden', 'read'] as const)(
    'права: «Pipedrive» ограничена роли (%s) — новое поле остаётся в «Pipedrive» и не становится доступнее',
    async (access) => {
      const id = await project(`Групи, обмежено ${access}`)
      const old = [
        field('Колір авто', 'varchar'),
        field('Score', 'double'),
        field('Bitrix ID', 'double'),
      ]
      await sync(id, 'deal', old)
      const common = await groupId(id, 'Pipedrive')
      const member = await memberWith(id, {
        [common]: access,
        [await groupId(id, 'Franch AI')]: 'hidden',
      })
      // «Метки» ещё нет; «Franch AI» закрыта роли не меньше, чем «Pipedrive»; «Разное» открыта.
      const [form, city] = [field('Форма', 'text'), field('Город', 'varchar')]
      const report = await sync(id, 'deal', [...old, form, city])
      expect(report.groupRestricted).toEqual([form.key])
      expect(await layout(id)).toEqual([
        ['Franch AI', ['Score', 'Город']],
        ['Разное', ['Bitrix ID']],
        ['Pipedrive', ['Колір авто', 'Форма']],
      ])
      const seen = (await fieldsOf(member, id)).map((f) => f.nameUk).sort()
      expect(seen).toEqual(['Bitrix ID', ...(access === 'hidden' ? [] : ['Колір авто', 'Форма'])])

      // Группу переименовали: права роли на неё те же, и новое поле по-прежнему под ними.
      await api(admin, id, 'PUT', `/v1/field-groups/${common}`, { nameUk: 'Інше' })
      const url = field('URL', 'text')
      const renamed = await sync(id, 'deal', [...old, form, city, url])
      expect(renamed.groupRestricted).toEqual([url.key])
      expect((await layout(id))[2]).toEqual(['Інше', ['Колір авто', 'Форма', 'URL']])
    },
  )

  it.each(
    (['hidden', 'read'] as const).flatMap((access) => [
      {
        access,
        entity: 'deal' as const,
        old: [field('Форма', 'text'), field('Score', 'double')],
        fresh: field('Девайс', 'varchar'),
        groups: ['Franch AI', 'Метки'],
      },
      {
        access,
        entity: 'organization' as const,
        old: [field('VIP', 'enum')],
        fresh: field('rs_utm_term', 'varchar'),
        groups: ['Компания'],
      },
    ]),
  )(
    'права: роли ограничены все группы ($entity, $access), «Pipedrive» нет — новые поля в уже имеющейся группе',
    async ({ access, entity, old, fresh, groups }) => {
      const id = await project(`Групи, закрито все ${entity} ${access}`)
      await sync(id, entity, old)
      const ids = (await groupsOf(admin, id, entity)).map((g) => g.id)
      const member = await memberWith(id, Object.fromEntries(ids.map((g) => [g, access])))
      const strange = field('Розмір', 'varchar')
      const report = await sync(id, entity, [...old, fresh, strange])
      expect(report.created).toHaveLength(2)
      expect(report.groupRestricted).toEqual([fresh.key, strange.key])
      expect((await layout(id, entity)).map(([name]) => name)).toEqual(groups)
      expect((await groupsOf(member, id, entity)).map((g) => g.id)).toEqual(
        access === 'hidden' ? [] : ids,
      )
      expect(await fieldsOf(member, id, entity)).toHaveLength(
        access === 'hidden' ? 0 : old.length + 2,
      )
    },
  )

  it('права: у ролей закрыты разные группы — поле в самой закрытой для них; открыта хоть одна — своя группа', async () => {
    const id = await project('Групи, різні ролі')
    const old = [field('Score', 'double'), field('Форма', 'text')]
    await sync(id, 'deal', old)
    const [franch, tags] = [await groupId(id, 'Franch AI'), await groupId(id, 'Метки')]
    await memberWith(id, {})
    await memberWith(id, { [tags]: 'hidden' })
    const device = field('Девайс', 'varchar')
    expect((await sync(id, 'deal', [...old, device])).groupRestricted).toEqual([])
    const course = await groupId(id, 'Курс')
    expect(course).not.toBe('')

    await memberWith(id, { [franch]: 'read', [tags]: 'read', [course]: 'hidden' })
    const reader = await memberWith(id, { [franch]: 'read', [tags]: 'hidden', [course]: 'hidden' })
    const [other, strange] = [field('Bitrix ID', 'double'), field('Розмір', 'varchar')]
    const report = await sync(id, 'deal', [...old, device, other, strange])
    expect(report.groupRestricted).toEqual([other.key, strange.key])
    expect(await layout(id)).toEqual([
      ['Franch AI', ['Score']],
      ['Метки', ['Форма']],
      ['Курс', ['Девайс', 'Bitrix ID', 'Розмір']],
    ])
    expect((await fieldsOf(reader, id)).map((f) => f.nameUk)).toEqual(['Score'])
  })

  it('права: ограничены все группы и есть «Pipedrive» — новое поле в самой закрытой', async () => {
    const id = await project('Групи, закрито з Pipedrive')
    const old = [field('Score', 'double'), field('Колір авто', 'varchar')]
    await sync(id, 'deal', old)
    await memberWith(id, {
      [await groupId(id, 'Franch AI')]: 'hidden',
      [await groupId(id, 'Pipedrive')]: 'read',
    })
    const [form, strange] = [field('Форма', 'text'), field('Розмір', 'varchar')]
    const report = await sync(id, 'deal', [...old, form, strange])
    expect(report.groupRestricted).toEqual([form.key])
    expect(await layout(id)).toEqual([
      ['Franch AI', ['Score', 'Форма']],
      ['Pipedrive', ['Колір авто', 'Розмір']],
    ])

    // Другой роли «Pipedrive» ограничена, а «Franch AI» открыта: туда поле уже нельзя.
    await memberWith(id, { [await groupId(id, 'Pipedrive')]: 'read' })
    const url = field('URL', 'text')
    const next = await sync(id, 'deal', [...old, form, strange, url])
    expect(next.groupRestricted).toEqual([url.key])
    expect((await layout(id))[1]).toEqual(['Pipedrive', ['Колір авто', 'Розмір', 'URL']])
  })

  it('переименованная «Pipedrive» без полей без пары находится, вторая не создаётся', async () => {
    const id = await project('Групи, Pipedrive інакше')
    const old = [field('Форма', 'text'), field('Колір авто', 'varchar')]
    await sync(id, 'deal', old)
    await move(id, 'Колір авто', 'Метки')
    await rename(id, 'Pipedrive', 'Інше')
    const fields = [...old, field('Розмір', 'varchar')]
    await sync(id, 'deal', fields)
    expect(await layout(id)).toEqual([
      ['Метки', ['Форма', 'Колір авто']],
      ['Інше', ['Розмір']],
    ])
    // Второе переименование: прежнее название — в журнале.
    await rename(id, 'Інше', 'Решта')
    await sync(id, 'deal', [...fields, field('Вага', 'varchar')])
    expect((await layout(id))[1]).toEqual(['Решта', ['Розмір', 'Вага']])
  })

  it('права: прежнее название носили две группы — новое поле в той, что носила его раньше', async () => {
    const id = await project('Групи, назва двічі')
    const old = [field('Девайс', 'varchar'), field('Форма', 'text')]
    await sync(id, 'deal', old)
    const member = await memberWith(id, { [await groupId(id, 'Метки')]: 'hidden' })
    await rename(id, 'Метки', 'Мітки')
    await rename(id, 'Курс', 'Метки')
    await rename(id, 'Метки', 'Курсы')
    await sync(id, 'deal', [...old, field('fbp', 'text')])
    expect(await layout(id)).toEqual([
      ['Курсы', ['Девайс']],
      ['Мітки', ['Форма', 'fbp']],
    ])
    expect((await fieldsOf(member, id)).map((f) => f.nameUk)).toEqual(['Девайс'])
  })

  it('загруженный до тикета проект с переименованной «Pipedrive»: новые поля — в своих группах и в ней', async () => {
    const id = await project('Групи, раніше інакше')
    const old = [field('Форма', 'text'), field('URL', 'text')]
    await sync(id, 'deal', old)
    await h.owner
      .updateTable('field_group')
      .set({ name_uk: PIPEDRIVE_FIELD_GROUP })
      .where('project_id', '=', id)
      .execute()
    await rename(id, 'Pipedrive', 'Інше')
    await sync(id, 'deal', [...old, field('fbp', 'text'), field('Розмір', 'varchar')])
    expect(await layout(id)).toEqual([
      ['Інше', ['Форма', 'URL', 'Розмір']],
      ['Метки', ['fbp']],
    ])
  })

  it('«Pipedrive» не занимает переименованную группу таблицы', async () => {
    const id = await project('Групи, чужа')
    const form = field('Форма', 'text')
    await sync(id, 'deal', [form])
    await rename(id, 'Метки', 'Маркетинг')
    // В Pipedrive поле переименовали: пары у него больше нет.
    const renamed = { ...form, name: 'Форма заявки' }
    await sync(id, 'deal', [renamed, field('Розмір', 'varchar'), field('URL', 'text')])
    expect(await layout(id)).toEqual([
      ['Маркетинг', ['Форма заявки', 'URL']],
      ['Pipedrive', ['Розмір']],
    ])
  })
})
