import { fullPermissions, type PipelineAccess, type Scope } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ContactView } from '../contacts/contacts.ts'
import type { ContactListItem } from '../contacts/list.ts'
import type { SearchResponse } from '../search/search.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import type { BoardDeal, DealsPage } from './board.ts'

// Сортировка, отбор и поиск по контакту при каждом сочетании охватов сделок и контактов (тикет
// crm-build/26) на настоящем PostgreSQL. Эти запросы собирают охват контактов каждый по-своему, а
// правило одно (contacts/scope.ts): что видно, говорит сам список — имя контакта в строке сделки и
// список контактов, — а порядок, отбор и поиск обязаны ему соответствовать. Контакт вне охвата не
// влияет ни на что: его сделка стоит как пустая, а под условие по контакту не подходит, и под «не
// містить» тоже. Имена вымышленные.

/** Первая буква имени своя у каждого контакта: порядок не зависит от правил сравнения строк. */
const LETTERS = 'АБВГДЕЖЗИКЛМНОПРСТУФХЦЧШЩЮЯ'
const SCOPES = ['own', 'team', 'all'] as const

describe('список сделок и поиск: охват контактов у каждой роли', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let me: SignedInUser
  let project: string
  /** Воронка, открытая роли со списком воронок. */
  let openPipeline: string
  /** Контакты в корзине: в списке сделок названы, а отбор и поиск их не находят. */
  const trashed = new Set<string>()

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_contact_scope_lists')
    admin = await h.signIn('owner')
    me = await h.signIn()
    const mate = await h.signIn()
    const other = await h.signIn()
    project = (await h.createProject(admin, 'Охвати')).id
    for (const user of [me, mate, other]) await h.addMember(project, user.id)
    await h.addTeam(project, 'Команда', mate.id, [me.id])

    const stages: { pipeline_id: string; stage_id: string }[] = []
    for (const code of ['open', 'closed']) {
      const pipeline = await h.owner
        .insertInto('pipeline')
        .values({ project_id: project, code, name: `Воронка ${code}`, position: 50 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const stage = await h.owner
        .insertInto('stage')
        .values({ project_id: project, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      stages.push({ pipeline_id: pipeline.id, stage_id: stage.id })
    }
    openPipeline = stages[0]?.pipeline_id ?? ''

    let made = 0
    /** Каждый третий — с «ко» в имени: таких не больше десяти, поиск показывает всех. */
    const contact = async (createdBy: string | null, extra: object = {}) => {
      const letter = LETTERS[made]
      if (letter === undefined) throw new Error('букв не хватило')
      const name = `${letter}${made % 3 === 0 ? 'кон' : 'лар'}`
      made += 1
      const { id } = await h.owner
        .insertInto('contact')
        .values({ project_id: project, first_name: name, created_by: createdBy, ...extra })
        .returning('id')
        .executeTakeFirstOrThrow()
      return id
    }
    const deal = async (owner: string | null, contactId: string | null, pipeline = 0) => {
      const where = stages[pipeline]
      if (!where) throw new Error('нет воронки')
      const { id } = await h.owner
        .insertInto('deal')
        .values({
          project_id: project,
          title: 'Угода',
          ...where,
          amount: 0,
          owner_id: owner,
          primary_contact_id: contactId,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      return id
    }

    // Чья сделка × кто создал её контакт — в обеих воронках.
    for (const pipeline of [0, 1]) {
      for (const owner of [null, me.id, mate.id, other.id]) {
        await deal(owner, await contact(other.id), pipeline)
      }
      for (const creator of [me.id, mate.id]) {
        await deal(other.id, await contact(creator), pipeline)
      }
    }
    // Контакт чужой сделки — участник моей.
    const guest = await contact(other.id)
    await deal(other.id, guest)
    await h.owner
      .insertInto('deal_participant')
      .values({ project_id: project, deal_id: await deal(me.id, null), contact_id: guest })
      .execute()
    // Контакт из корзины и слитый — у живых сделок, как после переноса из Pipedrive.
    for (const [creator, owner] of [
      [me.id, other.id],
      [other.id, other.id],
      [other.id, me.id],
    ] as const) {
      const id = await contact(creator, { deleted_at: new Date(), deleted_by: admin.id })
      trashed.add(id)
      await deal(owner, id)
    }
    const merged = await contact(me.id, { merged_into_id: guest, merged_at: new Date() })
    await deal(me.id, merged)
    // Без сделок.
    for (const creator of [me.id, mate.id, other.id]) await contact(creator)
    // Равные ключи: две сделки одного контакта.
    const shared = await contact(me.id)
    await deal(me.id, shared)
    await deal(other.id, shared)
  }, 60_000)

  afterAll(async () => {
    await h?.stop()
  })

  type Read = <T>(path: string) => Promise<T>

  function reader(api: SignedInUser['api'], options: { project?: string }): Read {
    return async <T>(path: string) => {
      const res = await api('GET', path, options)
      const text = await res.text()
      expect(res.status, `${path}: ${text}`).toBe(200)
      return JSON.parse(text) as T
    }
  }

  async function roleOf(deals: Scope, contacts: Scope, pipelines: PipelineAccess) {
    const permissions = fullPermissions()
    permissions.scopes.deals = { read: deals, write: deals }
    permissions.scopes.contacts = { read: contacts, write: contacts }
    permissions.pipelines = pipelines
    return createRole(h, project, permissions)
  }

  const idsOf = (rows: readonly { id: string }[]) => rows.map((row) => row.id).sort()
  const LIST = '/v1/deals?status=any&archived=any&limit=200'

  /**
   * Порядок, отбор и поиск — по тому, что показывают списки; возвращает имена сделок. Счётчик, список
   * контактов и поиск клиента по имени ключу API не открыты (`key`).
   */
  async function check(read: Read, key = false): Promise<(string | null)[]> {
    const deals = (await read<DealsPage>(LIST)).data
    const byId = (a: BoardDeal, b: BoardDeal) => (a.id < b.id ? -1 : 1)
    const named = deals.filter((d) => d.contactName !== null)
    const empty = deals.filter((d) => d.contactName === null)
    const byName = (a: BoardDeal, b: BoardDeal) => {
      const [x, y] = [a.contactName ?? '', b.contactName ?? '']
      return x < y ? -1 : x > y ? 1 : byId(a, b)
    }
    const order = [...named].sort(byName)
    const last = [...empty].sort(byId)
    const sorted = async (direction: string) =>
      (await read<DealsPage>(`${LIST}&sort=contact:${direction}`)).data.map((d) => d.id)
    expect(await sorted('asc')).toEqual([...order, ...last].map((d) => d.id))
    expect(await sorted('desc')).toEqual(
      [...[...order].reverse(), ...[...last].reverse()].map((d) => d.id),
    )

    const known = named.filter((d) => !trashed.has(d.primaryContactId ?? ''))
    const fits = (name: string | null) => (name ?? '').toLowerCase().includes('ко')
    for (const [op, expected] of [
      ['contains', known.filter((d) => fits(d.contactName))],
      ['not_contains', known.filter((d) => !fits(d.contactName))],
    ] as const) {
      const filter = encodeURIComponent(
        JSON.stringify({ and: [{ field: 'contact.name', op, value: 'ко' }] }),
      )
      const found = await read<DealsPage>(`${LIST}&filter=${filter}`)
      expect(idsOf(found.data), op).toEqual(idsOf(expected))
      // Вместе с сортировкой по контакту, по одной сделке на странице: курсор не теряет и не
      // повторяет сделок, в том числе двух с одним контактом.
      const byContact = [...expected].sort(byName).map((d) => d.id)
      // Вторая страница есть у каждой роли человека; ключу открыта только общая очередь.
      if (!key && op === 'not_contains') expect(byContact.length).toBeGreaterThan(1)
      for (const [direction, order] of [
        ['asc', byContact],
        ['desc', [...byContact].reverse()],
      ] as const) {
        const seen: string[] = []
        let cursor = ''
        do {
          const page = await read<DealsPage>(
            `/v1/deals?status=any&archived=any&limit=1&filter=${filter}&sort=contact:${direction}${cursor}`,
          )
          seen.push(...page.data.map((d) => d.id))
          cursor =
            page.next_cursor === null ? '' : `&cursor=${encodeURIComponent(page.next_cursor)}`
        } while (cursor !== '' && seen.length <= order.length)
        expect(seen, `${op}, ${direction}`).toEqual(order)
      }
      if (key) continue
      const { count } = await read<{ count: number }>(
        `/v1/deals/count?status=any&archived=any&filter=${filter}`,
      )
      expect(count, op).toBe(expected.length)
    }

    // Поиск показывает не больше десяти: подходящих меньше.
    const wanted = idsOf(known.filter((deal) => fits(deal.contactName)))
    expect(wanted.length).toBeLessThanOrEqual(10)
    for (const q of ['ко', 'КО'].map(encodeURIComponent)) {
      const windows = await read<SearchResponse>(`/v1/search?deals_by_contact=true&q=${q}`)
      expect(idsOf(windows.deals.items)).toEqual(wanted)
      if (key) continue
      const all = (await read<{ data: ContactListItem[] }>('/v1/contacts/list?limit=200')).data
      const people = idsOf(all.filter((contact) => fits(contact.firstName)))
      expect(idsOf(await read<ContactView[]>(`/v1/contacts?limit=200&q=${q}`))).toEqual(people)
      const header = await read<SearchResponse>(`/v1/search?q=${q}`)
      expect(idsOf(header.contacts.items)).toEqual(people)
    }
    return deals.map((d) => d.contactName)
  }

  for (const deals of SCOPES) {
    for (const contacts of SCOPES) {
      for (const limited of [false, true]) {
        it(`сделки ${deals}, контакты ${contacts}, ${limited ? 'одна воронка' : 'все воронки'}`, async () => {
          await h.owner
            .updateTable('project_member')
            .set({ role_id: await roleOf(deals, contacts, limited ? [openPipeline] : 'all') })
            .where('project_id', '=', project)
            .where('user_id', '=', me.id)
            .execute()
          const names = await check(reader(me.api, { project }))
          // Проверка не пустая: имена видны, а при охвате контактов уже охвата сделок — не все.
          expect(names.some((name) => name !== null)).toBe(true)
          const hidden = names.filter((name) => name === null).length
          const everything = SCOPES.indexOf(contacts) >= SCOPES.indexOf(deals)
          // Без имени и так: сделка без контакта и сделка со слитым — обе мои и в открытой воронке.
          if (everything) expect(hidden).toBe(2)
          else expect(hidden).toBeGreaterThan(2)
        })
      }
    }
  }

  it.each(SCOPES)('ключ API: сделки все, контакты %s', async (contacts) => {
    const role = await roleOf('all', contacts, 'all')
    const names = await check(reader((await createApiKey(h, admin, project, role)).api, {}), true)
    expect(names.some((name) => name !== null)).toBe(true)
    if (contacts !== 'all') expect(names.filter((name) => name === null).length).toBeGreaterThan(2)
  })
})
