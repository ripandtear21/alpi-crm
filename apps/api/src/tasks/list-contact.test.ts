import { ROLE_TEMPLATES, type RolePermissions } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { phoneRow } from '../contacts/phones.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createRole } from '../testing/api-key.ts'
import type { TaskListItem } from './list.ts'

// Строка списка задач для экрана «Задачі» (тикет crm-pipedrive-look/36) на настоящем PostgreSQL:
// основные телефон и email человека задачи — только в охвате контактов роли и при праве
// «контакты: смотреть»; признак просрочки — по времени проекта (Europe/Kyiv), как `overdue=true`.
// Имена, номера и адреса — выдуманные.

/** 2026-12-03 22:30 UTC — в Киеве уже пятница 2026-12-04, 00:30. */
const NOW = '2026-12-03T22:30:00.000Z'

const MANAGER = ROLE_TEMPLATES.find((t) => t.key === 'manager')?.permissions as RolePermissions

describe('GET /v1/tasks: телефон и email контакта, просрочка', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let mate: SignedInUser
  let blind: SignedInUser
  let projectA: string
  let typeId: string

  async function insertContact(
    lastName: string,
    fields: {
      createdBy: string
      phones?: [string, boolean][]
      emails?: [string, boolean][]
      deleted?: boolean
      /** Свой id: порядок людей задачи (`contactIds`) — по id. */
      id?: string
    },
  ): Promise<string> {
    const { id } = await h.owner
      .insertInto('contact')
      .values({
        ...(fields.id ? { id: fields.id } : {}),
        project_id: projectA,
        first_name: 'Клієнт',
        last_name: lastName,
        created_by: fields.createdBy,
        deleted_at: fields.deleted ? new Date() : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    for (const [phone, primary] of fields.phones ?? []) {
      await h.owner
        .insertInto('contact_phone')
        .values({ project_id: projectA, contact_id: id, ...phoneRow(phone), is_primary: primary })
        .execute()
    }
    for (const [email, primary] of fields.emails ?? []) {
      await h.owner
        .insertInto('contact_email')
        .values({ project_id: projectA, contact_id: id, email, is_primary: primary })
        .execute()
    }
    return id
  }

  async function insertTask(
    subject: string,
    fields: {
      owner: string
      contactId?: string
      /** Несколько людей задачи (тикет crm-pipedrive-look/48). */
      contactIds?: string[]
      date?: string
      time?: string
      done?: boolean
    },
  ) {
    const { id } = await h.owner
      .insertInto('task')
      .values({
        project_id: projectA,
        type_id: typeId,
        subject,
        start_date: fields.date ?? '2026-12-10',
        end_date: fields.date ?? '2026-12-10',
        start_time: fields.time ?? null,
        owner_id: fields.owner,
        created_by: fields.owner,
        done_at: fields.done ? new Date(NOW) : null,
        done_by: fields.done ? fields.owner : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    for (const contactId of [
      ...(fields.contactId ? [fields.contactId] : []),
      ...(fields.contactIds ?? []),
    ]) {
      await h.owner
        .insertInto('task_contact')
        .values({ project_id: projectA, task_id: id, contact_id: contactId })
        .execute()
    }
  }

  /** Строки списка (все статусы) «в момент» NOW по теме задачи. */
  async function rows(user: SignedInUser): Promise<Map<string, TaskListItem>> {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(NOW))
    try {
      const res = await user.api('GET', '/v1/tasks?limit=200&done=all', { project: projectA })
      const text = await res.text()
      expect(res.status, text).toBe(200)
      const data = (JSON.parse(text) as { data: TaskListItem[] }).data
      return new Map(data.map((row) => [row.subject, row]))
    } finally {
      vi.useRealTimers()
    }
  }

  const contactOf = (row: TaskListItem | undefined) => ({
    phone: row?.contactPhone,
    email: row?.contactEmail,
  })

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_task_list_contact')
    admin = await h.signIn('owner')
    mate = await h.signIn()
    blind = await h.signIn()
    projectA = (await h.createProject(admin, 'Контакти задач')).id
    await h.addMember(projectA, mate.id, 'manager')
    // Роль без права «контакты: смотреть», охват задач и контактов — все: задачи видит, а людей
    // не видит только из-за права, не из-за охвата.
    await h.addMember(projectA, blind.id, 'manager')
    const noContacts = await createRole(h, projectA, {
      ...MANAGER,
      actions: { ...MANAGER.actions, contacts: [] },
      scopes: {
        ...MANAGER.scopes,
        tasks: { read: 'all', write: 'own' },
        contacts: { read: 'all', write: 'own' },
      },
    })
    await h.owner
      .updateTable('project_member')
      .set({ role_id: noContacts })
      .where('project_id', '=', projectA)
      .where('user_id', '=', blind.id)
      .execute()
    typeId = (
      await h.owner
        .insertInto('task_type')
        .values({ project_id: projectA, name: 'Дзвінок', icon: 'call', sort: 100 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id

    // Свой контакт менеджера: основной номер и адрес — не первые по алфавиту.
    const own = await insertContact('Свій', {
      createdBy: mate.id,
      phones: [
        ['+380670000001', false],
        ['+380670000002', true],
      ],
      emails: [
        ['a.own@example.com', false],
        ['b.own@example.com', true],
      ],
    })
    // Контакт администратора без сделок: вне охвата «свои» менеджера.
    const foreign = await insertContact('Чужий', {
      createdBy: admin.id,
      phones: [['+380670000009', true]],
      emails: [['foreign@example.com', true]],
    })
    // Без основного: первый по алфавиту.
    const plain = await insertContact('Без основного', {
      createdBy: admin.id,
      phones: [
        ['+380670000008', false],
        ['+380670000003', false],
      ],
      emails: [
        ['z.plain@example.com', false],
        ['c.plain@example.com', false],
      ],
    })
    const trashed = await insertContact('У кошику', {
      createdBy: mate.id,
      phones: [['+380670000007', true]],
      emails: [['trash@example.com', true]],
      deleted: true,
    })

    // Слитый с другим контактом (тикет crm-intake/01): скрыт при любом охвате.
    const merged = await insertContact('Злитий', {
      createdBy: admin.id,
      phones: [['+380670000006', true]],
      emails: [['merged@example.com', true]],
    })
    await h.owner
      .updateTable('contact')
      .set({ merged_into_id: own, merged_at: new Date() })
      .where('id', '=', merged)
      .execute()

    await insertTask('Своєму клієнту', { owner: mate.id, contactId: own })
    await insertTask('Злитому клієнту', { owner: admin.id, contactId: merged })
    await insertTask('Чужому клієнту', { owner: mate.id, contactId: foreign })
    await insertTask('Без основного', { owner: admin.id, contactId: plain })
    await insertTask('Клієнт у кошику', { owner: mate.id, contactId: trashed })
    await insertTask('Без людей', { owner: mate.id })
    // Просрочка — по времени Киева: «сегодня» уже 2026-12-04.
    await insertTask('Вчорашня відкрита', { owner: mate.id, date: '2026-12-03' })
    await insertTask('Вчорашня виконана', { owner: mate.id, date: '2026-12-03', done: true })
    await insertTask('Сьогодні о 00:10', { owner: mate.id, date: '2026-12-04', time: '00:10' })
    await insertTask('Сьогодні о 10:00', { owner: mate.id, date: '2026-12-04', time: '10:00' })
    await insertTask('Сьогодні на день', { owner: mate.id, date: '2026-12-04' })

    // Несколько людей задачи (тикет crm-pipedrive-look/48): свои id задают их порядок в
    // `contactIds` (по id), номера и адреса — у разных людей.
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
    const silent = await insertContact('Без звʼязку', { createdBy: admin.id, id: id(10) })
    const phoneOnly = await insertContact('Тільки телефон', {
      createdBy: admin.id,
      id: id(11),
      phones: [['+380670000011', true]],
    })
    const mailOnly = await insertContact('Тільки пошта', {
      createdBy: admin.id,
      id: id(12),
      emails: [['only.mail@example.com', true]],
    })
    const both = await insertContact('Обидва', {
      createdBy: admin.id,
      id: id(13),
      phones: [['+380670000013', true]],
      emails: [['both@example.com', true]],
    })
    // Первый по порядку — вне охвата менеджера, второй — свой.
    const foreignFirst = await insertContact('Чужий перший', {
      createdBy: admin.id,
      id: id(1),
      phones: [['+380670000021', true]],
      emails: [['foreign.first@example.com', true]],
    })
    const ownSecond = await insertContact('Свій другий', {
      createdBy: mate.id,
      id: id(2),
      phones: [['+380670000022', true]],
      emails: [['own.second@example.com', true]],
    })
    await insertTask('Перший без звʼязку', { owner: admin.id, contactIds: [both, silent] })
    await insertTask('Телефон і пошта в різних', {
      owner: admin.id,
      contactIds: [mailOnly, phoneOnly],
    })
    await insertTask('Обидва з телефоном', { owner: admin.id, contactIds: [both, phoneOnly] })
    await insertTask('Чужий і свій', { owner: mate.id, contactIds: [ownSecond, foreignFirst] })
  })

  afterAll(async () => {
    await h?.stop()
  })

  it('телефон и email — основные, без основного — первые по алфавиту', async () => {
    const list = await rows(admin)
    expect(contactOf(list.get('Своєму клієнту'))).toEqual({
      phone: '+380670000002',
      email: 'b.own@example.com',
    })
    expect(contactOf(list.get('Чужому клієнту'))).toEqual({
      phone: '+380670000009',
      email: 'foreign@example.com',
    })
    expect(contactOf(list.get('Без основного'))).toEqual({
      phone: '+380670000003',
      email: 'c.plain@example.com',
    })
    expect(contactOf(list.get('Без людей'))).toEqual({ phone: null, email: null })
  })

  it('контакт вне охвата контактов роли — без телефона и email; свой — с ними', async () => {
    const list = await rows(mate)
    expect(contactOf(list.get('Своєму клієнту'))).toEqual({
      phone: '+380670000002',
      email: 'b.own@example.com',
    })
    expect(list.get('Чужому клієнту')).toBeDefined()
    expect(contactOf(list.get('Чужому клієнту'))).toEqual({ phone: null, email: null })
  })

  it('без права «контакты: смотреть» — без телефона и email', async () => {
    const list = await rows(blind)
    expect(list.get('Своєму клієнту')).toBeDefined()
    expect(contactOf(list.get('Своєму клієнту'))).toEqual({ phone: null, email: null })
    expect(contactOf(list.get('Без основного'))).toEqual({ phone: null, email: null })
  })

  it('контакт в корзине или слитый с другим — без телефона и email', async () => {
    const list = await rows(admin)
    expect(list.get('Клієнт у кошику')).toBeDefined()
    expect(contactOf(list.get('Клієнт у кошику'))).toEqual({ phone: null, email: null })
    expect(list.get('Злитому клієнту')).toBeDefined()
    expect(contactOf(list.get('Злитому клієнту'))).toEqual({ phone: null, email: null })
  })

  it('несколько людей: телефон и email — одного человека, первого по порядку `contactIds`, у кого есть телефон или email', async () => {
    const list = await rows(admin)
    // Первый человек без телефона и email — оба берутся у второго.
    expect(contactOf(list.get('Перший без звʼязку'))).toEqual({
      phone: '+380670000013',
      email: 'both@example.com',
    })
    // Телефон есть только у первого (…11), email — только у второго (…12): строка — первого
    // человека, email чужого человека в неё не подмешивается.
    expect(contactOf(list.get('Телефон і пошта в різних'))).toEqual({
      phone: '+380670000011',
      email: null,
    })
    // Первый по порядку (…11) — с телефоном, без email; email второго (…13) не берётся.
    expect(contactOf(list.get('Обидва з телефоном'))).toEqual({
      phone: '+380670000011',
      email: null,
    })
    expect(contactOf(list.get('Чужий і свій'))).toEqual({
      phone: '+380670000021',
      email: 'foreign.first@example.com',
    })
  })

  it('несколько людей: первый вне охвата контактов роли — телефон и email следующего, своего', async () => {
    const list = await rows(mate)
    expect(list.get('Чужий і свій')?.contactIds).toHaveLength(2)
    expect(contactOf(list.get('Чужий і свій'))).toEqual({
      phone: '+380670000022',
      email: 'own.second@example.com',
    })
  })

  it('просрочена — открытая, чей конец прошёл по времени проекта', async () => {
    const list = await rows(admin)
    const overdue = [...list.values()]
      .filter((row) => row.overdue)
      .map((row) => row.subject)
      .sort()
    expect(overdue).toEqual(['Вчорашня відкрита', 'Сьогодні о 00:10'])
    expect(list.get('Вчорашня виконана')?.overdue).toBe(false)
    expect(list.get('Сьогодні на день')?.overdue).toBe(false)
  })

  it('doneAt выполненной задачи — в строке списка', async () => {
    const list = await rows(admin)
    expect(list.get('Вчорашня виконана')?.doneAt).toBe(NOW)
    expect(list.get('Вчорашня відкрита')?.doneAt).toBeNull()
  })
})
