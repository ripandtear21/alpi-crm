import { describe, expect, it } from 'vitest'
import { checkLineSum } from './deal-products.ts'
import {
  classifyImageUrl,
  imageSources,
  matchSum,
  type ProbeRoutes,
  pickChangelogDeals,
  withoutIds,
} from './probe.ts'
import { FAKE_PERSONAL, FAKE_TOKEN, FIELD_KEYS } from './probe-fake.ts'
import { loadsTaskField } from './tasks.ts'
import { editData, NO_ROUTES, probe, probeWith, v1List } from './testing/probe-run.ts'

// Пробный прогон (тикет crm-pipedrive-sync/05) на поддельном Pipedrive: сеть не ходит, данные
// выдуманы, токен выдуман. Сбои и неполный отчёт — probe-incomplete.test.ts.

describe('пробный прогон', () => {
  it('считает сделки по воронкам и статусам, с архивными и удалёнными', async () => {
    const { result, report } = await probe()
    expect(result.stopped).toBeNull()
    expect(result.skipped).toEqual([])
    expect(result.deals?.total).toBe(8)
    expect(result.deals?.byPipeline.get('1')).toEqual({
      open: 2,
      openArchived: 0,
      won: 0,
      lost: 1,
      deleted: 1,
      archived: 0,
    })
    expect(result.deals?.byPipeline.get('2')).toEqual({
      open: 2,
      openArchived: 1,
      won: 1,
      lost: 0,
      deleted: 0,
      archived: 1,
    })
    expect(report).toContain('| ALPI продажі | 1 | нет | 2 | 0 | 0 | 1 | 1 | 0 | 4 |')
    expect(report).toContain('| Франч воронка | 2 | нет | 2 | 1 | 1 | 0 | 0 | 1 | 4 |')
    expect(report).toContain('| **Всего** | | | 4 | 1 | 1 | 1 | 1 | 1 | 8 |')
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
    expect(result.activities).toEqual({ done: 3, undone: 1, deleted: 1 })
    expect(result.leads).toMatchObject({ active: 2, archived: 1 })
    expect(result.files).toEqual({ total: 2, totalBytes: 3048, withNote: 1, inline: 1 })
    expect(result.notes?.total).toBe(4)
    expect(result.users).toEqual({ active: 1, disabled: 1 })
    expect(result.deals).toMatchObject({
      withProducts: 5,
      participantsAbove0: 8,
      participantsAbove1: 1,
      followersAbove0: 8,
      followersAbove1: 1,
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
      dealsWithoutLines: 0,
      variantsWithoutProduct: ['VIP'],
    })
    expect(result.packages?.find((p) => p.name === 'Пакет послуг')).toMatchObject({
      dealsWithValue: 1,
      dealsWithValueAndProducts: 0,
      variantsWithoutProduct: ['Супровід'],
    })
    expect(result.products?.notVariants).toEqual(['Бронь'])
  })

  it('раскладывает поля по группам таблицы: группа, число полей, поля без пары (тикет 34)', async () => {
    const strange = {
      field_code: '9'.repeat(40),
      field_name: 'Невідоме',
      field_type: 'picture',
      is_custom_field: true,
    }
    const { report, summary } = await probeWith(async (path, real) =>
      path === '/api/v2/dealFields'
        ? editData(await real(), (fields) => [...fields, strange])
        : undefined,
    )
    expect(summary).toContain('Группы полей, сделка: Вебинар 1, Pipedrive 2')
    expect(summary).toContain('Группы полей, контакт: Pipedrive 1')
    expect(summary).toContain('Группы полей, организация: Pipedrive 1')
    // «Страница оплаты» есть в таблице, но с другим типом.
    expect(summary).toContain(
      'Полей без пары в таблице групп: 4 — сделка «Страница оплаты» (varchar), сделка «Місто клієнта» (varchar), контакт «Другий телефон» (phone), организация «Тип франшизи» (enum)',
    )
    expect(report).toContain('| сделка | Вебинар | 1 | 1 | Сделка WFP |')
    expect(report).toContain('| сделка | Pipedrive | 2 | 1 | Страница оплаты, Місто клієнта |')
    expect(report).toContain('лягут в «Pipedrive»: 4.')
    expect(report).toContain(`| сделка | Місто клієнта | varchar | \`${FIELD_KEYS.city}\` | 1 |`)
    expect(report).toContain('Не заводятся полями: их типа нет в CRM: 1.')
    expect(report).toContain(`| сделка | Невідоме | picture | \`${strange.field_code}\` | 0 |`)
    // Поля брони и пакетов полями не заводятся: группы у них нет, а раздел свой.
    expect(report).not.toContain('| сделка | Пакет |')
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
    const { result, report, summary, fake } = await probe(50)
    expect(result.stopped).toMatch(/--max-tokens 50/)
    expect(result.budget?.spent).toBeLessThanOrEqual(50)
    expect(fake.requests.length).toBeLessThanOrEqual(5)
    expect(report).toContain('## Не посчитано')
    expect(summary[0]).toMatch(/^Не посчитано: «поля» и все шаги после\. Отчёт неполный/)
    expect(summary[1]).toMatch(/^Прогон остановлен: .*--max-tokens 50/)
  })

  it('ошибка одного шага не останавливает прогон: шаг помечен «не посчитано»', async () => {
    const { result } = await probeWith(async (path) =>
      path === '/v1/leads/archived' ? new Response('{}', { status: 404 }) : undefined,
    )
    expect(result.stopped).toBeNull()
    expect(result.leads).toMatchObject({ active: 2, archived: null })
    expect(result.skipped).toEqual([
      { stage: 'архивные лиды', reason: 'Pipedrive ответил 404 на GET /v1/leads/archived' },
    ])
    expect(result.notes?.total).toBe(4)
  })

  it('картинка совпадает с файлом из /v1/files только по id в адресе файла самого Pipedrive', async () => {
    const { result } = await probeWith(async (path) => {
      if (path === '/v1/files') {
        return v1List([1, 100, 2024, 555].map((id) => ({ id, file_size: 10 })))
      }
      if (path !== '/v1/notes') return undefined
      return v1List([
        // Числа чужого сайта (год, номер, ширина) — не id файлов, хотя такие id есть.
        { id: 6101, content: '<img src="https://cdn.example.org/images/2024/1/a.png?w=100">' },
        // Хост с «pipedrive» в имени — не Pipedrive.
        { id: 6102, content: '<img src="https://pipedrive.example.org/v1/files/100/download">' },
        // Число в запросе адреса Pipedrive — не id файла.
        { id: 6103, content: '<img src="https://x.pipedrive.com/api/v1/files/7/download?f=2024">' },
        { id: 6104, content: '<img src="https://x.pipedrive.com/api/v1/files/555/download">' },
      ])
    })
    expect(result.notes).toMatchObject({ withImg: 4, imagesMatchingFileId: 1 })
  })

  it('нет products_count у сделок — «с товарами» и раздел «Пакет» пишут «не посчитано», а не 0', async () => {
    const { result, report, summary } = await probeWith(async (path, real) => {
      if (path !== '/api/v2/deals' && path !== '/api/v2/deals/archived') return undefined
      return editData(await real(), (deals) => deals.map(({ products_count: _, ...rest }) => rest))
    })
    expect(result.deals).toMatchObject({ withProducts: null, participantsAbove1: 1 })
    expect(result.packages?.find((p) => p.name === 'Пакет')).toMatchObject({
      dealsWithValue: 2,
      dealsWithValueAndProducts: null,
      dealsWithMatchingProduct: null,
    })
    expect(report).toContain('- Сделки с товарами (`products_count > 0`): не посчитано')
    expect(report).toContain('- из них с товарами: не посчитано')
    expect(report).toContain('- из них уже с товаром этого пакета: не посчитано')
    expect(report).not.toContain('- из них с товарами: 0')
    const text = summary.join('\n')
    expect(text).toContain('С товарами: не посчитано')
    expect(text).toContain(
      '«Пакет»: сделок 2, с товарами не посчитано, уже с товаром пакета не посчитано',
    )
  })

  it('дневной лимит (429, ждать часы) останавливает прогон: больше ни одного запроса', async () => {
    const { result, fake, report } = await probeWith(async (path) => {
      if (path !== '/v1/leads') return undefined
      return new Response('{}', { status: 429, headers: { 'retry-after': '7200' } })
    })
    expect(result.stopped).toMatch(/429 на GET \/v1\/leads: исчерпан дневной лимит/)
    expect(result.skipped).toEqual([])
    // Подделка видит все запросы, кроме подменённого: после лидов — ни заметок, ни файлов.
    const paths = fake.requests.map((r) => r.url.pathname)
    expect(paths).toContain('/api/v2/activities')
    expect(paths.some((p) => p.startsWith('/v1/leads') || p === '/v1/files')).toBe(false)
    expect(paths.includes('/v1/notes')).toBe(false)
    expect(result.leads).toEqual({ active: null, archived: null, amounts: null })
    expect(report).toMatch(/- остановлено: .*дневной лимит/)
  })

  it('шаг «сделки» не прошёл — сделок, полей, полей брони и changelog в отчёте нет, а не нули', async () => {
    const { result, report, fake } = await probeWith(async (path) =>
      path === '/api/v2/deals/archived' ? new Response('{}', { status: 404 }) : undefined,
    )
    expect(result.stopped).toBeNull()
    expect(result.skipped).toEqual([
      { stage: 'сделки', reason: 'Pipedrive ответил 404 на GET /api/v2/deals/archived' },
    ])
    expect(result.deals).toBeUndefined()
    expect(result.dealFields).toBeUndefined()
    expect(result.keyFields).toBeUndefined()
    expect(result.packages).toBeUndefined()
    expect(result.changelog).toBeUndefined()
    expect(fake.requests.some((r) => r.url.pathname.endsWith('/changelog'))).toBe(false)
    expect(report).not.toContain('## Поля брони, пакетов и оплаты')
    // Группы — только у прочитанных полей.
    expect(report).toContain('| контакт | Pipedrive | 1 | 1 | Другий телефон |')
    expect(report).not.toMatch(/\| сделка \| (Вебинар|Pipedrive) \|/)
    // Остальные шаги идут дальше.
    expect(result.notes?.total).toBe(4)
  })

  it('открытая сделка из архива Pipedrive — открытая, как у загрузки: в парах и в «открытых без контакта»', async () => {
    const { result, summary } = await probeWith(async (path, real) => {
      if (path !== '/api/v2/deals/archived') return undefined
      return editData(await real(), (deals) => {
        const base = deals.find((d) => d.id === 1008) ?? {}
        return [
          ...deals,
          // Вторая такая же сделка того же контакта, одна без контакта и удалённая.
          { ...base, id: 1009 },
          { ...base, id: 1010, person_id: null },
          { ...base, id: 1011, is_deleted: true },
          // Сделку убрали в архив между чтением двух списков: она уже посчитана.
          { ...base, id: 1001, pipeline_id: 1 },
        ]
      })
    })
    expect(result.deals?.total).toBe(11)
    expect(result.deals?.byPipeline.get('1')).toMatchObject({ open: 2, openArchived: 0 })
    expect(result.deals?.byPipeline.get('2')).toMatchObject({
      open: 4,
      openArchived: 3,
      archived: 2,
    })
    expect(result.deals?.openPairs.get('2')).toEqual({ pairs: 1, deals: 2 })
    expect(result.deals?.withoutContact).toBe(2)
    expect(result.deals?.withoutContactOpen).toBe(2)
    expect(summary.join('\n')).toContain(
      'Сделки: 11 (открытые 6, из них в архиве Pipedrive 3; выигранные 1, проигранные 1, удалённые 1, остальные архивные 2)',
    )
  })

  it('нет participants_count и followers_count у части сделок — каждое пишет «не посчитано», а не 0', async () => {
    const { result, report, summary } = await probeWith(async (path, real) => {
      if (path === '/api/v2/deals') {
        return editData(await real(), (deals) =>
          deals.map(({ participants_count: _, ...rest }) => rest),
        )
      }
      if (path !== '/api/v2/deals/archived') return undefined
      return editData(await real(), (deals) => deals.map(({ followers_count: _, ...rest }) => rest))
    })
    expect(result.deals).toMatchObject({
      withProducts: 5,
      participantsAbove0: null,
      participantsAbove1: null,
      followersAbove0: null,
      followersAbove1: null,
    })
    expect(report).toContain('- Сделки с товарами (`products_count > 0`): 5')
    expect(report).toContain(
      '- Сделки с участниками: `participants_count > 0` — не посчитано, `> 1` (кроме основного контакта) — не посчитано',
    )
    expect(report).toContain(
      '- Сделки с подписчиками: `followers_count > 0` — не посчитано, `> 1` (кроме ответственного) — не посчитано',
    )
    expect(summary.join('\n')).toContain(
      'С товарами: 5; с участниками сверх основного: не посчитано; с подписчиками сверх одного: не посчитано',
    )
  })

  it('шаг «товары каталога» не прошёл — каталог и варианты «Пакета» без товара: «не посчитано»', async () => {
    const { result, report, summary } = await probeWith(async (path) =>
      path === '/api/v2/products' ? new Response('{}', { status: 404 }) : undefined,
    )
    expect(result.products).toEqual({ names: null, notVariants: null })
    expect(result.packages?.find((p) => p.name === 'Пакет')?.variantsWithoutProduct).toBeNull()
    expect(report).toContain('- варианты, которых нет среди товаров каталога: не посчитано')
    expect(report).toContain(
      '## Товары каталога\n\n- всего: не посчитано\n- названия: не посчитано',
    )
    expect(report).toContain('- товары, которых нет среди вариантов полей «Пакет»: не посчитано')
    const text = summary.join('\n')
    expect(text).toContain('товары каталога не посчитано')
    expect(text).toMatch(/«Пакет»: .*вариантов без товара не посчитано/)
  })

  it('шаг «файлы» не прошёл — связь картинок с файлами: «не посчитано», а не 0', async () => {
    const { result, report } = await probeWith(async (path) =>
      path === '/v1/files' ? new Response('{}', { status: 404 }) : undefined,
    )
    expect(result.notes).toMatchObject({
      withImg: 3,
      withImgAndNoteFile: null,
      imagesMatchingFileId: null,
    })
    expect(report).toContain(
      '- из них с файлом в `/v1/files`, привязанным к заметке (`note_id`): не посчитано',
    )
    expect(report).toContain(
      '- картинок, в адресе которых есть id файла из `/v1/files`: не посчитано',
    )
  })

  it('шаг «поля» не прошёл — разделов полей контактов и организаций нет', async () => {
    const { result, report } = await probeWith(async (path) =>
      path === '/api/v2/personFields' ? new Response('{}', { status: 404 }) : undefined,
    )
    expect(result.persons?.total).toBe(3)
    expect(result.personFields).toBeUndefined()
    expect(result.organizationFields).toBeUndefined()
    expect(report).not.toContain('## Поля контактов')
    expect(report).not.toContain('## Поля организаций')
  })

  it('номер записи из пути ошибки не попадает в отчёт и итог', async () => {
    const { result, report, summary } = await probeWith(async (path) =>
      path === '/v1/deals/1001/changelog' ? new Response('{}', { status: 500 }) : undefined,
    )
    expect(result.skipped).toEqual([
      {
        stage: 'changelog сделок',
        reason: 'Pipedrive ответил 500 на GET /v1/deals/{id}/changelog',
      },
    ])
    expect(`${report}\n${summary.join('\n')}`).not.toContain('1001')
  })
})

describe('что CRM переносит с изменениями', () => {
  /** Строки товаров сделки 1003 — свои; у остальных сделок — по обычной строке без скидки. */
  const probeLines = (lines: Array<Record<string, unknown>>) =>
    probeWith(async (path, real) => {
      if (path !== '/api/v2/deals/products') return undefined
      return editData(await real(), (items) =>
        [...new Set(items.map((item) => item.deal_id))].flatMap((dealId) =>
          (dealId === 1003 ? lines : [{ item_price: 100, quantity: 1, sum: 100 }]).map(
            (line, i) => ({ id: i + 1, product_id: 501, deal_id: dealId, ...line }),
          ),
        ),
      )
    })

  it('скидка суммой и отрицательная цена: строки и сделки, без процента и удалённых сделок', async () => {
    const { result, report, summary } = await probe()
    expect(result.lines).toMatchObject({ dealsWanted: 4, dealsRead: 4, unreadable: 0 })
    expect(result.lines?.sums).toEqual({ line: 2, unit: 1, both: 1, none: 1, missing: 1 })
    for (const line of [
      'Строки товаров со скидкой суммой: строк 6, сделок 4',
      'Строки товаров с отрицательной ценой: строк 1, сделок 1',
    ]) {
      expect(summary).toContain(line)
      expect(report).toContain(`- ${line}`)
    }
    expect(summary).toContain(
      'Сумма строки со скидкой суммой сошлась: скидка на всю строку — 2, на единицу — 1, с обоими — 1, ни с одним — 1; нет поля sum — 1',
    )
    expect(report).toContain('| цена × количество − скидка: скидка на всю строку | 2 |')
    expect(report).toContain('| (цена − скидка) × количество: скидка на единицу | 1 |')
    expect(report).toContain('| ни с одним | 1 |')
    expect(report).toContain('| поля `sum` в ответе нет | 1 |')
    expect(report).toContain(
      'если прибавить налог сверх цены, — 1; строк с налогом среди «ни с одним» — 1.',
    )
    expect(report).toContain('Формулы `sum` в документации API Pipedrive нет')
    expect(report).not.toContain('неполные')
  })

  it('ни скидок, ни отрицательных цен — нули', async () => {
    const { summary } = await probeLines([
      { item_price: 100, quantity: 2, discount: 0, discount_type: 'amount', sum: 200 },
      { item_price: 100, quantity: 2, discount: 10, discount_type: 'percentage', sum: 180 },
      // Загрузка округляет цену до копейки: это 0, а не отрицательная цена.
      { item_price: -0.001, quantity: 1, sum: 0 },
    ])
    expect(summary).toContain('Строки товаров со скидкой суммой: строк 0, сделок 0')
    expect(summary).toContain('Строки товаров с отрицательной ценой: строк 0, сделок 0')
    expect(summary).toContain(
      'Сумма строки со скидкой суммой сошлась: скидка на всю строку — 0, на единицу — 0, с обоими — 0, ни с одним — 0; нет поля sum — 0',
    )
  })

  it('строка не той формы прогон не роняет и названа отдельно', async () => {
    const { result, summary } = await probeLines([
      { item_price: 'сто', discount: 10, discount_type: 'amount' },
      { item_price: 10, discount: 1, discount_type: 'amount', sum: 9 },
    ])
    expect(result.stopped).toBeNull()
    expect(summary).toContain('Строки товаров со скидкой суммой: строк 1, сделок 1')
    expect(summary).toContain('Строки товаров не той формы, загрузка их не примет: 1')
  })

  it('товары каждой сделки спрашиваются один раз, пачками по 100', async () => {
    const extra = Array.from({ length: 150 }, (_, i) => 5001 + i)
    const { fake, result } = await probeWith(async (path, real, url) => {
      if (path === '/api/v2/deals/products') {
        const ids = (url.searchParams.get('deal_ids') ?? '').split(',').map(Number)
        return editData(await real(), () =>
          ids.map((id) => ({ id, deal_id: id, product_id: 501, item_price: 100, quantity: 1 })),
        )
      }
      if (path !== '/api/v2/deals/archived') return undefined
      return editData(await real(), (deals) => [
        ...deals,
        ...extra.map((id) => ({ ...deals[0], id, products_count: 1 })),
      ])
    })
    const asked = fake.requests
      .filter((r) => r.url.pathname === '/api/v2/deals/products')
      .map((r) => (r.url.searchParams.get('deal_ids') ?? '').split(',').map(Number))
    expect(asked.map((ids) => ids.length)).toEqual([2, 100, 52])
    expect(asked.flat().sort((a, b) => a - b)).toEqual([1001, 1002, 1003, 1005, ...extra])
    expect(result.lines).toMatchObject({ dealsWanted: 154, dealsRead: 154 })
  })

  it('нет products_count — товары спрашиваются у всех неудалённых сделок, как у загрузки', async () => {
    const { result } = await probeWith(async (path, real) =>
      path === '/api/v2/deals'
        ? editData(await real(), (deals) => deals.map(({ products_count: _, ...d }) => d))
        : undefined,
    )
    expect(result.lines).toMatchObject({ dealsWanted: 5, dealsRead: 5 })
    expect(result.lines?.amountDiscount.lines).toBe(6)
  })

  it('больше 100 меток: 101 — да, 100 — нет, повтор и удалённая сделка не в счёт', async () => {
    const { result, report, summary } = await probe()
    expect(result.deals?.labels).toEqual({ over: 1, max: 101 })
    const line = 'Сделки, у которых больше 100 меток: 1; самое большее меток у одной сделки — 101'
    expect(summary).toContain(line)
    expect(report).toContain(`- ${line}`)
  })

  it('меток не больше 100 — ноль; label_ids прислан не у всех — «не посчитано»', async () => {
    const withLabels = (edit: (d: Record<string, unknown>) => Record<string, unknown>) =>
      probeWith(async (path, real) =>
        path === '/api/v2/deals'
          ? editData(await real(), (deals) => deals.map((d) => (d.id === 1001 ? edit(d) : d)))
          : undefined,
      )
    const none = await withLabels((d) => ({ ...d, label_ids: null }))
    expect(none.summary).toContain(
      'Сделки, у которых больше 100 меток: 0; самое большее меток у одной сделки — 100',
    )
    const unknown = await withLabels(({ label_ids: _, ...d }) => d)
    expect(unknown.summary).toContain('Сделки, у которых больше 100 меток: не посчитано')
  })

  /** Строки итога о суммах; они же — в разделе отчёта. */
  const amountLines = ({ summary, report }: Awaited<ReturnType<typeof probe>>) => {
    const found = summary.filter((line) => line.includes(' с суммой '))
    for (const line of found) expect(report).toContain(`- ${line}`)
    return found
  }
  const OVER = 1_000_000_000_000
  const LIMIT = 999_999_999_999.99

  it('суммы вне пределов CRM: меньше 0 и больше предела — отдельно, у сделок и лидов; 0 и сам предел — нет', async () => {
    const values: Record<string, unknown> = {
      1001: -150,
      1002: OVER,
      1003: 0,
      1004: LIMIT,
      1005: -0.01,
      // Удалённая: в CRM не попадёт.
      1006: -1,
      1007: OVER,
      // Загрузка округляет до копейки: это 0.
      1008: -0.001,
      a1: { amount: -20, currency: 'EUR' },
      a2: { amount: OVER, currency: 'UAH' },
      a4: { amount: LIMIT, currency: 'UAH' },
      a5: { amount: 0, currency: 'UAH' },
      a6: null,
    }
    const leadOf = (id: string) => ({ id, value: values[id] })
    const priced = await probeWith(async (path, real) => {
      if (path === '/v1/leads') return v1List(['a1', 'a2', 'a4', 'a5', 'a6'].map(leadOf))
      // Архивные лиды в CRM не переносятся.
      if (path === '/v1/leads/archived') return v1List([{ id: 'a3', value: { amount: -5 } }])
      if (path !== '/api/v2/deals' && path !== '/api/v2/deals/archived') return undefined
      return editData(await real(), (deals) =>
        deals.map((d) => ({ ...d, value: values[String(d.id)] })),
      )
    })
    expect(amountLines(priced)).toEqual([
      'Сделки с суммой меньше 0: 2',
      'Сделки с суммой больше 999999999999.99: 2',
      'Лиды с суммой меньше 0: 1',
      'Лиды с суммой больше 999999999999.99: 1',
    ])
    expect(priced.report).toContain(
      'у сделки и лида с суммой меньше 0 или больше предела — сумма 0',
    )
    // Лишних запросов нет: те же, что у обычного прогона, кроме подменённых лидов.
    const paths = (run: Awaited<ReturnType<typeof probe>>) =>
      run.fake.requests.map((r) => r.url.pathname).filter((path) => !path.startsWith('/v1/leads'))
    expect(paths(priced)).toEqual(paths(await probe()))
  })

  it('сделка в обоих списках — одна сумма вне пределов; обычные суммы — нули', async () => {
    const both = await probeWith(async (path, real) => {
      if (path === '/api/v2/deals/archived') {
        return editData(await real(), (deals) => [{ ...deals[0], id: 1001, value: -5 }, ...deals])
      }
      if (path !== '/api/v2/deals') return undefined
      return editData(await real(), (deals) =>
        deals.map((d) => (d.id === 1001 ? { ...d, value: -5 } : d)),
      )
    })
    expect(amountLines(both)[0]).toBe('Сделки с суммой меньше 0: 1')
    expect(amountLines(await probe())).toEqual([
      'Сделки с суммой меньше 0: 0',
      'Сделки с суммой больше 999999999999.99: 0',
      'Лиды с суммой меньше 0: 0',
      'Лиды с суммой больше 999999999999.99: 0',
    ])
  })

  it.each([
    ['/api/v2/deals/archived', 'Сделки', 'Лиды'],
    ['/v1/leads', 'Лиды', 'Сделки'],
  ])('шаг %s не прошёл — суммы «не посчитано», а не ноль', async (failed, unknown, known) => {
    const lines = amountLines(
      await probeWith(async (path) =>
        path === failed ? new Response('{}', { status: 404 }) : undefined,
      ),
    )
    expect(lines).toContain(`${unknown} с суммой меньше 0: не посчитано`)
    expect(lines).toContain(`${unknown} с суммой больше 999999999999.99: не посчитано`)
    expect(lines).toContain(`${known} с суммой меньше 0: 0`)
  })

  it('результат, важность и язык задач — по вариантам справочника; чужое — id или «вне справочника»', async () => {
    const { report, summary } = await probe()
    for (const line of [
      'Задачи с результатом, которого CRM не знает: 2 (Відповів — 1; id 999, вне справочника — 1)',
      // «High» загрузка понимает, задача 4 удалена: обе не в счёт.
      'Задачи с важностью, которую CRM не знает: 2 (Терміново — 1; вне справочника — 1)',
      'Задачи с языком, которого CRM не знает, поле «Мова розмови»: 2 (Українська — 1; вне справочника — 1)',
    ]) {
      expect(summary).toContain(line)
      expect(report).toContain(`- ${line}`)
    }
    // «Знает» решает загрузка: начнёт читать эти поля — правило в прогоне надо пересмотреть.
    expect(['outcome', 'custom_fields'].map(loadsTaskField)).toEqual([false, false])
    expect(loadsTaskField('subject')).toBe(true)
  })

  it('результатов и чужой важности нет — ноль; поля языка нет — так и написано', async () => {
    const { summary } = await probeWith(async (path, real) => {
      if (path === '/api/v2/activityFields') {
        return editData(await real(), (fields) =>
          fields.filter((f) => f.field_code !== FIELD_KEYS.taskLanguage),
        )
      }
      if (path !== '/api/v2/activities') return undefined
      return editData(await real(), (tasks) =>
        tasks.map((t, i) => ({
          ...t,
          outcome: null,
          priority: ['low', 263, 'HIGH', null][i],
        })),
      )
    })
    expect(summary).toContain('Задачи с результатом, которого CRM не знает: 0')
    expect(summary).toContain('Задачи с важностью, которую CRM не знает: 0')
    expect(summary).toContain(
      'Задачи с языком, которого CRM не знает: поле с такими словами в названии не найдено (язык, мова, language)',
    )
  })

  it.each([
    ['Языки', true],
    ['Languages', true],
    ['Язык/страна', true],
    ['Мовчання клієнта', false],
    ['Языковая школа', false],
  ])('поле задачи «%s» — поле языка: %s', async (name, found) => {
    const { result } = await probeWith(async (path, real) =>
      path === '/api/v2/activityFields'
        ? editData(await real(), (fields) =>
            fields.map((f) =>
              f.field_code === FIELD_KEYS.taskLanguage ? { ...f, field_name: name } : f,
            ),
          )
        : undefined,
    )
    expect(result.taskVariants?.languages?.map((l) => l.name)).toEqual(found ? [name] : [])
  })

  it('custom_fields пришли не у всех задач — язык неизвестен; пришли без ключа — значения нет', async () => {
    const languages = async (custom: Record<string, unknown>) => {
      const { summary } = await probeWith(async (path, real) =>
        path === '/api/v2/activities'
          ? editData(await real(), (tasks) =>
              tasks.map(({ custom_fields: _, ...t }) => ({ ...t, ...custom })),
            )
          : undefined,
      )
      return summary.filter((line) => /язык/.test(line))
    }
    expect(await languages({})).toEqual([
      'Задачи с языком, которого CRM не знает, поле «Мова розмови»: неизвестно',
      'Число языков неполное: Pipedrive не прислал поле у 3 задач',
    ])
    expect(await languages({ custom_fields: {} })).toEqual([
      'Задачи с языком, которого CRM не знает, поле «Мова розмови»: 0',
    ])
  })

  it('справочник полей задач не прочитан — результаты по id, важность и язык «не посчитано»', async () => {
    const { result, summary } = await probeWith(async (path) =>
      path === '/api/v2/activityFields' ? new Response('{}', { status: 404 }) : undefined,
    )
    expect(result.skipped.map((s) => s.stage)).toEqual(['поля задач'])
    expect(summary).toContain(
      'Задачи с результатом, которого CRM не знает: 2 (id 101, справочник не прочитан — 1; id 999, справочник не прочитан — 1)',
    )
    // Номер важности без справочника не судят: понятный выглядел бы чужим.
    expect(summary).toContain('Задачи с важностью, которую CRM не знает: не посчитано')
    expect(summary).toContain('Задачи с языком, которого CRM не знает: не посчитано')
  })

  it('Pipedrive не прислал outcome и priority — числа неполные, а не 0', async () => {
    const { summary } = await probeWith(async (path, real) =>
      path === '/api/v2/activities'
        ? editData(await real(), (tasks) =>
            tasks.map(({ outcome: _, priority, ...t }) => (t.id === 1 ? { ...t, priority } : t)),
          )
        : undefined,
    )
    expect(summary).toContain('Задачи с результатом, которого CRM не знает: неизвестно')
    expect(summary).toContain('Число результатов неполное: Pipedrive не прислал поле у 3 задач')
    expect(summary).toContain(
      'Задачи с важностью, которую CRM не знает: не меньше 1 (Терміново — 1)',
    )
    expect(summary).toContain('Число важностей неполное: Pipedrive не прислал поле у 2 задач')
    expect(summary[0]).toBe(
      'Pipedrive не прислал поля: outcome (задач: 3), priority (задач: 2). Числа о них — «не посчитано», «неизвестно» или «не меньше», повтор прогона этого не изменит',
    )
  })

  it('список v1 длиннее 1000 страниц дочитывается: ограничивают только токены', async () => {
    let page = 0
    const { result } = await probeWith(async (path) => {
      if (path !== '/v1/notes') return undefined
      page++
      return v1List([{ id: page, content: '' }], page < 1001 ? page : undefined)
    })
    expect(result.skipped).toEqual([])
    expect(result.notes?.total).toBe(1001)
  })

  // Цена всего прогона на поддельных данных — 510 токенов; товары остальных сделок — с 470 до 490.
  it('расход — по ценам документации; товары, архив и поля дороже общего веса', async () => {
    const { result, fake } = await probe(510)
    expect(result.stopped).toBeNull()
    expect(result.budget?.spent).toBe(510)
    const count = (path: string) => fake.requests.filter((r) => r.url.pathname === path).length
    expect(count('/api/v2/activityFields')).toBe(1)
    expect(count('/api/v2/deals/products')).toBe(2)
  })

  it('предел кончился на товарах — «не меньше» и «неизвестно», сделки посчитаны', async () => {
    const { result, report, summary } = await probe(480)
    expect(result.stopped).toMatch(/--max-tokens 480/)
    expect(result.budget?.spent).toBeLessThanOrEqual(480)
    for (const line of [
      'Строки товаров со скидкой суммой: строк не меньше 2, сделок не меньше 2',
      'Строки товаров с отрицательной ценой: строк неизвестно, сделок неизвестно',
      'Числа о строках товаров неполные: товары прочитаны у 2 сделок из 4',
    ]) {
      expect(summary).toContain(line)
      expect(report).toContain(`- ${line}`)
    }
    expect(report).toContain('| ни с одним | неизвестно |')
    expect(summary.join('\n')).toContain('больше 100 меток: 1;')
  })

  it('предел кончился на второй странице задач — числа о задачах неполные', async () => {
    const { result, summary } = await probeWith(
      async (path, real) => {
        if (path !== '/api/v2/activities') return undefined
        const body = (await (await real()).json()) as { data: unknown[] }
        return new Response(
          JSON.stringify({ ...body, additional_data: { next_cursor: 'page-2' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
      NO_ROUTES,
      415,
    )
    expect(result.stopped).toMatch(/activities/)
    expect(result.activities).toBeUndefined()
    expect(summary).toContain(
      'Задачи с результатом, которого CRM не знает: не меньше 2 (Відповів — 1; id 999, вне справочника — 1)',
    )
    expect(summary).toContain(
      'Задачи с важностью, которую CRM не знает: не меньше 2 (Терміново — 1; вне справочника — 1)',
    )
    expect(summary).toContain('Числа о задачах неполные: прочитано задач 3, список не дочитан')
  })

  it('до сделок и задач не дошли — «не посчитано», а не ноль', async () => {
    const { summary, report } = await probe(50)
    for (const line of [
      'Строки товаров со скидкой суммой и с отрицательной ценой: не посчитано',
      'Сделки, у которых больше 100 меток: не посчитано',
      'Задачи с результатом, важностью и языком, которых CRM не знает: не посчитано',
    ]) {
      expect(summary).toContain(line)
      expect(report).toContain(`- ${line}`)
    }
  })
})

describe('сумма строки со скидкой суммой', () => {
  const line = { item_price: 19.99, quantity: 3, discount: 1.5, tax: 0, tax_method: 'none' }
  const match = (fields: Record<string, unknown>) => matchSum({ ...line, ...fields })

  it('скидка на строку, на единицу, с обоими, ни с одним, нет sum', () => {
    expect(match({ sum: 58.47 }).match).toBe('line')
    expect(match({ sum: 55.47 }).match).toBe('unit')
    expect(match({ quantity: 1, sum: 18.49 }).match).toBe('both')
    expect(match({ sum: 59.97 }).match).toBe('none')
    expect(match({}).match).toBe('missing')
    expect(match({ sum: null }).match).toBe('missing')
  })

  it('разница в копейку — округление, в две — уже нет', () => {
    expect(match({ sum: 58.48 }).match).toBe('line')
    expect(match({ sum: 58.49 }).match).toBe('none')
    // 2,02 − 1 = 1,02 против 1,005, то есть 1,01: загрузка (checkLineSum) считает так же.
    const edge = { item_price: 2.02, quantity: 1, discount: 1, discount_type: 'amount', sum: 1.005 }
    expect(match(edge).match).toBe('both')
    const item = { id: 1, deal_id: 1, product_id: 1, ...edge }
    expect(checkLineSum(item)).toEqual({ cents: null, hint: null })
  })

  it('дробное количество: 1,5 — варианты различимы, 0,5 — тоже', () => {
    // 1,5 × 19,99 − 1,5 = 28,485; 1,5 × (19,99 − 1,5) = 27,735.
    expect(match({ quantity: 1.5, sum: 28.49 }).match).toBe('line')
    expect(match({ quantity: 1.5, sum: 27.74 }).match).toBe('unit')
    // 0,5 × 19,99 − 1,5 = 8,495; 0,5 × (19,99 − 1,5) = 9,245.
    expect(match({ quantity: 0.5, sum: 8.5 }).match).toBe('line')
    expect(match({ quantity: 0.5, sum: 9.24 }).match).toBe('unit')
    expect(match({ quantity: 1.5, sum: 38.48 }).match).toBe('none')
  })

  it('налог сверх цены: sum без него и с ним; налог внутри цены sum не меняет', () => {
    const taxed = { tax: 20, tax_method: 'exclusive' }
    expect(match({ ...taxed, sum: 55.47 })).toEqual({ match: 'unit', withTax: false })
    expect(match({ ...taxed, sum: 66.56 })).toEqual({ match: 'unit', withTax: true })
    expect(match({ ...taxed, tax_method: 'inclusive', sum: 66.56 })).toEqual({
      match: 'none',
      withTax: false,
    })
  })
})

describe('маршруты воронок', () => {
  const route = (id: number, projectCode: string, pipelineCode = `pd-${id}`) => ({
    pipedrivePipelineId: id,
    projectId: '0b6f2f3e-8a51-4a39-9d3c-1b2c3d4e5f60',
    projectCode,
    pipelineCode,
  })
  /**
   * Воронки 3 «Архів | старий» и 5 — без сделок, 4 — с двумя открытыми. У контакта 9001 по две
   * открытые сделки в воронках 1 и 2, у 9002 — в воронке 2.
   */
  const extraPipelines = [
    { id: 3, name: 'Архів | старий' },
    { id: 4, name: 'Тестова' },
    { id: 5, name: 'Порожня' },
  ]
  const extraDeals = [
    { id: 2001, person_id: 9001, pipeline_id: 2 },
    { id: 2002, person_id: 9001, pipeline_id: 2 },
    { id: 2003, person_id: 9002, pipeline_id: 2 },
    { id: 2004, person_id: 9002, pipeline_id: 2 },
    { id: 2005, person_id: 9003, pipeline_id: 4 },
    { id: 2006, person_id: null, pipeline_id: 4 },
  ]
  const run = (routes: ProbeRoutes) =>
    probeWith(async (path, real) => {
      if (path === '/api/v2/pipelines') {
        return editData(await real(), (list) => [...list, ...extraPipelines])
      }
      if (path !== '/api/v2/deals') return undefined
      const res = await real()
      // Лишние сделки — один раз, на последней странице списка.
      const body = (await res.clone().json()) as { additional_data: { next_cursor: unknown } }
      if (body.additional_data.next_cursor !== null) return res
      return editData(res, (deals) => [
        ...deals,
        ...extraDeals.map((d) => ({ ...deals[0], custom_fields: {}, ...d, status: 'open' })),
      ])
    }, routes)

  it('маршрут, «нет» и «не переносить» — в столбце; воронка без сделок — с нулями', async () => {
    const { report, summary } = await run({
      list: [route(1, 'alpi'), route(2, 'franch', 'main')],
      skipped: [4],
    })
    expect(report).toContain('| Воронка | id | Маршрут в CRM | Открытые |')
    expect(report).toContain('| ALPI продажі | 1 | alpi, воронка pd-1 | 2 |')
    expect(report).toContain('| Франч воронка | 2 | franch, воронка main | 6 | 1 |')
    expect(report).toContain('| Архів \\| старий | 3 | нет | 0 | 0 | 0 | 0 | 0 | 0 | 0 |')
    expect(report).toContain('| Тестова | 4 | не переносить | 2 | 0 | 0 | 0 | 0 | 0 | 2 |')
    expect(report).toContain('«нет» — маршрут не задан')
    expect(report).toContain('«не переносить» — так решено')
    expect(report).not.toContain('не проверено')
    expect(summary).toContain(
      'Воронки без маршрута, их сделки в CRM не попадут: 2, открытых сделок в них: 0, из них в архиве Pipedrive: 0 («Архів | старий» (id 3) — 0, «Порожня» (id 5) — 0)',
    )
    expect(summary).toContain(
      'Воронки из списка «не переносить»: 1, открытых сделок в них: 2, из них в архиве Pipedrive: 0 («Тестова» (id 4) — 2)',
    )
    for (const line of summary) expect(report).toContain(`- ${line}`)
  })

  it('без маршрута — открытые сделки таких воронок в итоге; все с маршрутом — 0 и без пояснений', async () => {
    const some = await run({ list: [route(1, 'alpi')], skipped: [] })
    expect(some.summary).toContain(
      'Воронки без маршрута, их сделки в CRM не попадут: 4, открытых сделок в них: 8, из них в архиве Pipedrive: 1 («Франч воронка» (id 2) — 6, «Архів | старий» (id 3) — 0, «Тестова» (id 4) — 2, «Порожня» (id 5) — 0)',
    )
    const all = await run({ list: [1, 2, 3, 4, 5].map((id) => route(id, 'alpi')), skipped: [] })
    expect(all.summary).toContain('Воронки без маршрута, их сделки в CRM не попадут: 0')
    expect(all.summary).toContain('Воронки из списка «не переносить»: 0')
    expect(all.report).not.toContain('«нет» — маршрут не задан')
  })

  it('маршруты не прочитаны — «не проверено» и причина, а не «нет»', async () => {
    const { report, summary, result } = await run({ unchecked: 'База CRM не задана. Задайте.' })
    expect(result.stopped).toBeNull()
    expect(report).toContain('| ALPI продажі | 1 | не проверено | 2 |')
    expect(report).toContain('| Порожня | 5 | не проверено | 0 |')
    expect(report).toContain('«не проверено»: База CRM не задана. Задайте.')
    expect(report).not.toMatch(/\| нет \| \d/)
    expect(summary).toContain('Маршруты воронок: не проверено. База CRM не задана. Задайте.')
    expect(summary.join('\n')).not.toContain('без маршрута')
  })

  it('воронка и с маршрутом, и в списке «не переносить» — видно, что оставить надо одно', async () => {
    const { report } = await run({ list: [route(4, 'alpi')], skipped: [4] })
    expect(report).toContain(
      '| Тестова | 4 | alpi, воронка pd-4; она же в списке «не переносить» — оставьте одно | 2 |',
    )
  })

  it('контакт с парами в двух воронках в общем числе — один раз, по воронкам — в каждой', async () => {
    const { report, summary, result } = await run(NO_ROUTES)
    expect(result.deals?.openPairContacts).toBe(2)
    const line =
      'Контакты с двумя и больше открытыми сделками в одной воронке: 2 («ALPI продажі» (id 1) — 1, «Франч воронка» (id 2) — 2; в общем числе контакт из нескольких воронок — один раз)'
    expect(summary).toContain(line)
    expect(report).toContain(`- ${line}`)
    expect(summary.join('\n')).toContain('пары «контакт и воронка» с ≥ 2 открытыми: 3 (сделок 7)')
  })

  it('настройка на воронку, которой в Pipedrive нет, названа; удалённая воронка помечена', async () => {
    const routes = { list: [route(1, 'alpi'), route(99, 'franch')], skipped: [2, 98] }
    const { report, summary } = await probeWith(
      async (path, real) =>
        path === '/api/v2/pipelines'
          ? editData(await real(), (list) => list.map((p) => ({ ...p, is_deleted: p.id === 2 })))
          : undefined,
      routes,
    )
    const line =
      'Настроены, а в Pipedrive таких воронок нет, проверьте номер: id 99 — маршрут franch, воронка pd-99; id 98 — не переносить'
    expect(summary).toContain(line)
    expect(report).toContain(`- ${line}`)
    expect(report).toContain('| Франч воронка (удалена в Pipedrive) | 2 | не переносить | 2 |')
    expect(report).toContain('| ALPI продажі | 1 | alpi, воронка pd-1 | 2 |')

    const known = await run({ list: [route(1, 'alpi')], skipped: [2] })
    expect(known.summary.join('\n')).not.toContain('Настроены, а')
    // Списка воронок нет — судить не по чему.
    const noList = await probeWith(
      async (path) =>
        path === '/api/v2/pipelines' ? new Response('{}', { status: 404 }) : undefined,
      routes,
    )
    expect(noList.summary.join('\n')).not.toContain('Настроены, а')
  })

  it('шаг «сделки» не прошёл — воронки без маршрута названы, открытые сделки «не посчитано»', async () => {
    const { summary } = await probeWith(async (path) =>
      path === '/api/v2/deals' ? new Response('{}', { status: 404 }) : undefined,
    )
    expect(summary).toContain(
      'Воронки без маршрута, их сделки в CRM не попадут: 2, открытых сделок в них: не посчитано («ALPI продажі» (id 1), «Франч воронка» (id 2))',
    )
  })

  it('список воронок не прочитан — это сказано; нет и сделок — «не посчитано»', async () => {
    const noList = await probeWith(async (path) =>
      path === '/api/v2/pipelines' ? new Response('{}', { status: 404 }) : undefined,
    )
    expect(noList.summary.join('\n')).toMatch(
      /Воронки без маршрута, .*: 2, .*список воронок не прочитан, посчитаны только воронки со сделками/,
    )
    const nothing = await probe(20)
    expect(nothing.summary).toContain('Воронки без маршрута: не посчитано')
  })
})

describe('текст ошибки без номеров', () => {
  it('числа в пути — {id}, остальные числа остаются', () => {
    expect(withoutIds('Pipedrive ответил 404 на GET /v1/deals/1234/changelog')).toBe(
      'Pipedrive ответил 404 на GET /v1/deals/{id}/changelog',
    )
    expect(withoutIds('израсходовано 30 из 50, GET /v1/files/77 стоит 20')).toBe(
      'израсходовано 30 из 50, GET /v1/files/{id} стоит 20',
    )
    expect(withoutIds('Pipedrive ответил 404 на GET /api/v2/deals/archived')).toBe(
      'Pipedrive ответил 404 на GET /api/v2/deals/archived',
    )
  })
})

describe('адреса картинок', () => {
  it('оставляет хост и служебные сегменты, id и имена заменяет', () => {
    expect(classifyImageUrl('https://x.pipedrive.com/api/v1/files/42/download?t=abc')).toEqual({
      kind: 'Pipedrive',
      pattern: 'https://x.pipedrive.com/api/v1/files/{число}/download',
      fileId: 42,
    })
    expect(classifyImageUrl('https://img.example.net/Olga%20Ivanova/selfie.JPG').pattern).toBe(
      'https://img.example.net/{…}/{…}.jpg',
    )
    // Расширение — только из списка расширений картинок: `.kim` — часть имени, а не расширение.
    expect(classifyImageUrl('https://img.example.net/photos/olga.kim').pattern).toBe(
      'https://img.example.net/photos/{…}',
    )
    expect(classifyImageUrl('https://img.example.net/a/b.webp').pattern).toBe(
      'https://img.example.net/{…}/{…}.webp',
    )
    expect(classifyImageUrl('cid:abc@mail').kind).toBe('вложение письма')
    expect(classifyImageUrl('/relative/olga.png').kind).toBe('не адрес')
  })

  it('Pipedrive — только домен pipedrive.com и его поддомены; id файла — только число после files', () => {
    for (const src of [
      'https://pipedrive.example.org/v1/files/5/download',
      'https://pipedrive.com.example.org/v1/files/5/download',
      'https://evilpipedrive.com/v1/files/5/download',
      'https://cdn.example.org/images/2024/1/a.png?w=100',
    ]) {
      expect(classifyImageUrl(src)).toMatchObject({ kind: 'внешний сайт', fileId: null })
    }
    expect(classifyImageUrl('https://pipedrive.com/v1/files/5/download')).toMatchObject({
      kind: 'Pipedrive',
      fileId: 5,
    })
    expect(
      classifyImageUrl('https://x.pipedrive.com/api/v1/files/7/download?f=2024'),
    ).toMatchObject({
      fileId: 7,
    })
    expect(classifyImageUrl('https://x.pipedrive.com/img/2024/12/a.png')).toMatchObject({
      kind: 'Pipedrive',
      fileId: null,
    })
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
