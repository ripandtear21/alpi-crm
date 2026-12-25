import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ContactView } from '../contacts/contacts.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import type { SearchResponse } from './search.ts'

// Поиск по двум знакам не различает регистр — ни у кириллицы, ни у латиницы. Подстрока и похожие
// слова ищутся у него порознь (match.ts, textCandidates; тикет crm-build/26), поэтому запросы — из
// середины слова: начало слова нашли бы и похожие слова, и потеря подстроки осталась бы незамечена.
// Имена вымышленные.

/** \u212A — знак кельвина: строчная у него тоже «k». */
const KELVIN = 'Eri\u212Aa'
const NAMES = [
  ...['Соломія', 'СОЛОМІЯ', 'сОлОмІя'],
  ...['Заїзд', 'ЗАЇЗД', 'зАїЗд'],
  ...['Дієз', 'ДІЄЗ', 'дІєЗ'],
  ...['Ягґер', 'ЯГҐЕР', 'яГґЕр'],
  ...['Мар’яна', 'МАР’ЯНА', "Мар'яна", "МАР'ЯНА"],
  ...['Артём', 'АРТЁМ'],
  ...['Erika', 'ERIKA', 'eRiKa', KELVIN],
]
const having = (part: string) => NAMES.filter((name) => name.toLowerCase().includes(part))
const PARTS = ['мі', 'їз', 'іє', 'гґ', 'р’', "р'", 'тё', 'ар', 'ik']
const CASES: [string, string[]][] = PARTS.map((part) => [part, having(part)])
// Апостроф — не буква: запрос похож на каждое слово, которое начинается с «я».
CASES.push(['’я', NAMES.filter((name) => /(^|['’])я/i.test(name))])

/** Запрос всеми сочетаниями строчных и заглавных. */
const spellings = (part: string) => {
  const [first = '', second = ''] = part
  const cases = (ch: string) => [ch.toLowerCase(), ch.toUpperCase()]
  return [...new Set(cases(first).flatMap((a) => cases(second).map((b) => a + b)))]
}

describe('поиск по двум знакам', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_two_characters')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Два знаки')).id
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: project, code: 'main', name: 'Продаж', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    for (const name of NAMES) {
      const contact = await h.owner
        .insertInto('contact')
        .values({ project_id: project, first_name: name })
        .returning('id')
        .executeTakeFirstOrThrow()
      await h.owner.insertInto('organization').values({ project_id: project, name }).execute()
      await h.owner
        .insertInto('deal')
        .values({
          project_id: project,
          title: name,
          pipeline_id: pipeline.id,
          stage_id: stage.id,
          amount: 0,
          primary_contact_id: contact.id,
        })
        .execute()
    }
  })

  afterAll(async () => {
    await h?.stop()
  })

  async function read<T>(path: string): Promise<T> {
    const res = await admin.api('GET', path, { project })
    expect(res.status, path).toBe(200)
    return (await res.json()) as T
  }

  it.each(CASES)('«%s» — шапка, окна и контакты находят %j', async (part, names) => {
    const wanted = [...names].sort()
    // Пустой ответ и отрезанный десятью строками ничего не проверили бы.
    expect(wanted.length).toBeGreaterThan(1)
    expect(wanted.length).toBeLessThanOrEqual(10)
    for (const q of [...spellings(part), ...(part === 'ik' ? ['i\u212A'] : [])]) {
      const asked = encodeURIComponent(q)
      const header = await read<SearchResponse>(`/v1/search?q=${asked}`)
      const window = await read<SearchResponse>(`/v1/search?deals_by_contact=true&q=${asked}`)
      const contacts = await read<ContactView[]>(`/v1/contacts?limit=50&q=${asked}`)
      expect(
        {
          contacts: header.contacts.items.map((hit) => hit.firstName).sort(),
          organizations: header.organizations.items.map((hit) => hit.name).sort(),
          deals: header.deals.items.map((hit) => hit.title).sort(),
          window: window.deals.items.map((hit) => hit.title).sort(),
          list: contacts.map((contact) => contact.firstName).sort(),
        },
        `«${q}»`,
      ).toEqual({
        contacts: wanted,
        organizations: wanted,
        deals: wanted,
        window: wanted,
        list: wanted,
      })
    }
  })
})
