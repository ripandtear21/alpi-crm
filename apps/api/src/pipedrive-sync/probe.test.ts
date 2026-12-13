import { describe, expect, it } from 'vitest'
import {
  classifyImageUrl,
  imageSources,
  pickChangelogDeals,
  probePipedrive,
  probeSummary,
  renderProbeReport,
} from './probe.ts'
import { FAKE_PERSONAL, FAKE_TOKEN, FIELD_KEYS, fakePipedrive } from './probe-fake.ts'

// Пробный прогон (тикет crm-pipedrive-sync/05) на поддельном Pipedrive: сеть не ходит, данные
// выдуманы, токен выдуман.

const NOW = new Date('2026-12-13T09:00:00Z')
const noSleep = async () => {}

async function probe(maxTokens = 100_000) {
  const fake = fakePipedrive()
  const result = await probePipedrive({
    token: FAKE_TOKEN,
    maxTokens,
    now: NOW,
    fetch: fake.fetch,
    sleep: noSleep,
  })
  const report = renderProbeReport(result)
  return { fake, result, report, summary: probeSummary(result) }
}

describe('пробный прогон', () => {
  it('считает сделки по воронкам и статусам, с архивными и удалёнными', async () => {
    const { result, report } = await probe()
    expect(result.stopped).toBeNull()
    expect(result.skipped).toEqual([])
    expect(result.deals?.total).toBe(8)
    expect(result.deals?.byPipeline.get('1')).toEqual({
      open: 2,
      won: 0,
      lost: 1,
      deleted: 1,
      archived: 0,
    })
    expect(result.deals?.byPipeline.get('2')).toEqual({
      open: 1,
      won: 1,
      lost: 0,
      deleted: 0,
      archived: 2,
    })
    expect(report).toContain('| ALPI продажі | 2 | 0 | 1 | 1 | 0 | 4 |')
    expect(report).toContain('| Франч воронка | 1 | 1 | 0 | 0 | 2 | 4 |')
    expect(report).toContain('| **Всего** | 3 | 1 | 1 | 1 | 2 | 8 |')
    expect(report).toContain('| ALPI продажі | 1 | 2 | Новий, Оплата |')
  })

  it('находит нарушения правил CRM: без контакта, пары, валюты, без причины, чужие ответственные', async () => {
    const { result, report } = await probe()
    const d = result.deals
    expect(d?.withoutContact).toBe(1)
    expect(d?.withoutContactOpen).toBe(1)
    expect(d?.openPairs.get('1')).toEqual({ pairs: 1, deals: 2 })
    expect(d?.openPairs.has('2')).toBe(false)
    expect(Object.fromEntries(d?.currencies ?? [])).toEqual({ UAH: 4, EUR: 2, USD: 1, PLN: 1 })
    expect(d?.lostWithoutReason).toBe(1)
    expect(d?.unknownOwnerDeals).toBe(1)
    expect(report).toContain('Сделки без контакта: 1 (из них открытых 1)')
    expect(report).toContain('с двумя и больше открытыми сделками: 1 (сделок в них 2)')
    expect(report).toContain('Валюты сделок — вопрос В13: UAH 4, EUR 2, USD 1, PLN 1')
    expect(report).toContain('Проигранные без причины: 1')
    expect(result.persons?.unknownOwners).toBe(1)
  })

  it('считает записи: контакты, организации, задачи, лиды, файлы, заметки, товары, участники', async () => {
    const { result, report } = await probe()
    expect(result.persons).toMatchObject({ total: 3, deleted: 1 })
    expect(result.organizations).toMatchObject({ total: 1 })
    expect(result.activities).toEqual({ done: 2, undone: 1, deleted: 0 })
    expect(result.leads).toEqual({ active: 2, archived: 1 })
    expect(result.files).toEqual({ total: 2, totalBytes: 3048, withNote: 1, inline: 1 })
    expect(result.notes?.total).toBe(4)
    expect(result.users).toEqual({ active: 1, disabled: 1 })
    expect(result.deals).toMatchObject({
      withProducts: 2,
      participantsAbove1: 1,
      followersAbove1: 1,
      countsKnown: true,
    })
    expect(report).toContain('Комментарии заметок: не посчитано')
    expect(report).toContain('- Лиды: активные 2, архивные 1')
  })

  it('считает заполненность полей по воронкам и поля брони, пакетов и оплаты', async () => {
    const { result, report } = await probe()
    const city = result.dealFields?.find((f) => f.name === 'Місто клієнта')
    // Пустая строка у второй сделки — не значение.
    expect(Object.fromEntries(city?.nonEmpty ?? [])).toEqual({ '1': 1 })
    expect(result.dealFields?.some((f) => f.name === 'Назва')).toBe(false)
    expect(report).toContain('| Пакет | enum | 2 | 0 | 0 | 2 |')
    expect(report).toContain('| Сделка WFP | varchar | 0 | 1 | 0 | 1 |')
    expect(report).toContain('| Другий телефон | phone | 1 |')
    expect(report).toContain('| Тип франшизи | enum | 1 |')

    const found = Object.fromEntries(
      (result.keyFields ?? []).map((k) => [k.name, k.matches.map((m) => m.nonEmpty)]),
    )
    expect(found).toEqual({
      Пакет: [2],
      'Пакет послуг': [1],
      'Дата брони': [1],
      'Після броні': [0],
      'Страница оплаты': [0],
      'Дата (страница оплаты)': [],
      'Сделка WFP': [1],
      'Планирует оплату': [],
    })
    expect(report).toContain(
      `| Пакет | пакет (товар) | да | \`${FIELD_KEYS.package}\` | enum | 2 |`,
    )
    expect(report).toContain('| Планирует оплату | оплата (поле 1:1) | нет | — | — | — |')

    const pkg = result.packages?.find((p) => p.name === 'Пакет')
    expect(pkg).toEqual({
      name: 'Пакет',
      key: FIELD_KEYS.package,
      dealsWithValue: 2,
      dealsWithValueAndProducts: 2,
      dealsWithMatchingProduct: 1,
      variantsWithoutProduct: ['VIP'],
    })
    expect(result.packages?.find((p) => p.name === 'Пакет послуг')).toMatchObject({
      dealsWithValue: 1,
      dealsWithValueAndProducts: 0,
      variantsWithoutProduct: ['Супровід'],
    })
    expect(result.products?.notVariants).toEqual(['Бронь'])
  })

  it('читает начало changelog на сделках разных лет — имена полей без значений', async () => {
    const { result, report, fake } = await probe()
    const changelogCalls = fake.requests.filter((r) => r.url.pathname.endsWith('/changelog'))
    expect(changelogCalls).toHaveLength(8)
    expect(result.changelog?.map((c) => c.year)).toEqual([
      '2019',
      '2020',
      '2020',
      '2021',
      '2023',
      '2024',
      '2025',
      '2026',
    ])
    const first = result.changelog?.[0]
    expect(first).toEqual({
      year: '2019',
      entries: 3,
      earliest: '2019-03-02',
      fields: ['stage_id', 'status', 'Місто клієнта'],
      truncated: false,
    })
    expect(report).toContain(
      '| 2019 | 3 | 2019-03-02 | да | да | stage_id, status, Місто клієнта |',
    )
  })

  it('считает заметки с картинками по видам адресов и связь с файлами', async () => {
    const { result, report } = await probe()
    expect(result.notes).toMatchObject({
      withImg: 3,
      withImgAndNoteFile: 1,
      imagesMatchingFileId: 1,
    })
    expect(result.notes?.images.map((p) => [p.kind, p.pattern, p.images])).toEqual(
      expect.arrayContaining([
        ['Pipedrive', 'https://alpicompany.pipedrive.com/api/v1/files/{число}/download', 1],
        ['внешний сайт', 'https://cdn.example.org/photos/{…}/{…}.png', 1],
        ['встроена в заметку', 'data:image/png', 1],
      ]),
    )
    expect(report).toContain('заметок с `<img`: 3')
  })

  it('снимает заголовки лимита и расход прогона', async () => {
    const { result, report, summary, fake } = await probe()
    const names = result.limits.map((h) => h.name)
    expect(names).toEqual([
      'x-daily-requests-left',
      'x-ratelimit-limit',
      'x-ratelimit-remaining',
      'x-ratelimit-reset',
    ])
    expect(result.limits[0]).toEqual({
      name: 'x-daily-requests-left',
      first: '269990',
      last: String(270_000 - 10 * fake.requests.length),
    })
    expect(result.budget?.spent).toBeGreaterThan(0)
    expect(report).toContain('по поясу своего сервера')
    expect(summary.join('\n')).toContain(`Расход прогона: ${result.budget?.spent} токенов`)
  })

  it('в отчёте и итоге нет имён, телефонов, email, названий сделок и организаций, нет токена', async () => {
    const { report, summary } = await probe()
    const text = `${report}\n${summary.join('\n')}`
    for (const value of [...FAKE_PERSONAL, FAKE_TOKEN]) expect(text).not.toContain(value)
    expect(text).not.toMatch(/@example\.com/)
    expect(text).not.toMatch(/\+380/)
  })

  it('делает только GET', async () => {
    const { fake } = await probe()
    expect(fake.requests.length).toBeGreaterThan(10)
    expect(new Set(fake.requests.map((r) => r.method))).toEqual(new Set(['GET']))
  })

  it('останавливается на пределе токенов, отчёт помечен неполным', async () => {
    const { result, report, fake } = await probe(50)
    expect(result.stopped).toMatch(/--max-tokens 50/)
    expect(result.budget?.spent).toBeLessThanOrEqual(50)
    expect(fake.requests.length).toBeLessThanOrEqual(5)
    expect(report).toContain('## Не посчитано')
    expect(probeSummary(result)[0]).toMatch(/^Прогон остановлен: .*--max-tokens 50/)
  })

  it('ошибка одного шага не останавливает прогон: шаг помечен «не посчитано»', async () => {
    const fake = fakePipedrive()
    const failing = (async (input: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(input)).pathname === '/v1/leads/archived') {
        return new Response('{}', { status: 404 })
      }
      return fake.fetch(input, init)
    }) as typeof fetch
    const result = await probePipedrive({
      token: FAKE_TOKEN,
      maxTokens: 100_000,
      now: NOW,
      fetch: failing,
      sleep: noSleep,
    })
    expect(result.stopped).toBeNull()
    expect(result.leads).toEqual({ active: 2, archived: null })
    expect(result.skipped).toEqual([
      { stage: 'архивные лиды', reason: 'Pipedrive ответил 404 на GET /v1/leads/archived' },
    ])
    expect(result.notes?.total).toBe(4)
  })
})

describe('адреса картинок', () => {
  it('оставляет хост и служебные сегменты, id и имена заменяет', () => {
    expect(classifyImageUrl('https://x.pipedrive.com/api/v1/files/42/download?t=abc')).toEqual({
      kind: 'Pipedrive',
      pattern: 'https://x.pipedrive.com/api/v1/files/{число}/download',
      numbers: [42],
    })
    expect(classifyImageUrl('https://img.example.net/Olga%20Ivanova/selfie.JPG').pattern).toBe(
      'https://img.example.net/{…}/{…}.jpg',
    )
    expect(classifyImageUrl('cid:abc@mail').kind).toBe('вложение письма')
    expect(classifyImageUrl('/relative/olga.png').kind).toBe('не адрес')
  })

  it('находит src в разных кавычках и регистре', () => {
    expect(imageSources(`<p>a</p><IMG alt=1 SRC='u1'><img src="u2"/>`)).toEqual(['u1', 'u2'])
  })
})

describe('выбор сделок для changelog', () => {
  it('по одной на год, при многих годах — равномерно, не больше 10', () => {
    const byYear = new Map<string, number[]>(
      Array.from({ length: 15 }, (_, i) => [String(2010 + i), [i * 10, i * 10 + 1]]),
    )
    const picked = pickChangelogDeals(byYear, 10)
    expect(picked).toHaveLength(10)
    expect(new Set(picked.map((p) => p.year)).size).toBe(10)
    expect(picked[0]?.year).toBe('2010')
    expect(picked[9]?.year).toBe('2024')
  })

  it('при немногих годах добирает вторыми сделками года', () => {
    const picked = pickChangelogDeals(
      new Map([
        ['2020', [1, 2, 3]],
        ['2021', [4]],
      ]),
      10,
    )
    expect(picked.map((p) => p.dealId).sort()).toEqual([1, 2, 3, 4])
  })
})
