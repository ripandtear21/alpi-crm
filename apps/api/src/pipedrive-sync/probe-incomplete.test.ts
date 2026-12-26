import { describe, expect, it } from 'vitest'
import {
  type ProbeResult,
  probeGaps,
  probePipedrive,
  probeReportName,
  renderProbeReport,
} from './probe.ts'
import { FAKE_PERSONAL, FAKE_TOKEN, fakePipedrive } from './probe-fake.ts'
import { editData, NO_ROUTES, probe, probeWith, v1List } from './testing/probe-run.ts'

// Пробный прогон запускают один раз (тикет crm-pipedrive-sync/33): сбой Pipedrive он пережидает, а
// неполный отчёт не выглядит полным.

const PRODUCTS = '/api/v2/deals/products'
const status = (code: number, headers: Record<string, string> = {}) =>
  new Response('{}', { status: code, headers })

describe('товары у сделки есть, а строк Pipedrive не прислал', () => {
  it('пустой ответ — сделки не прочитаны: «неизвестно», а не 0', async () => {
    const { result, report, summary } = await probeWith(async (path, real) =>
      path === PRODUCTS ? editData(await real(), () => []) : undefined,
    )
    expect(result.lines).toMatchObject({ dealsWanted: 4, dealsRead: 0, dealsSilent: 4 })
    for (const line of [
      'Строки товаров со скидкой суммой: строк неизвестно, сделок неизвестно',
      'Числа о строках товаров неполные: товары прочитаны у 0 сделок из 4',
      'Сделки, у которых товары есть, а строк Pipedrive не прислал: 4',
    ]) {
      expect(summary).toContain(line)
      expect(report).toContain(`- ${line}`)
    }
    expect(summary[0]).toMatch(/^Не посчитано: строки товаров \(сделок: 4\)\. Отчёт неполный/)
    expect(report).toContain('- строки товаров: у 4 сделок `products_count` больше 0')
    // Пакет сверяется по тем же строкам.
    expect(report).toContain('- из них уже с товаром этого пакета: неизвестно')
    expect(summary.join('\n')).toContain(
      '«Пакет»: сделок 2, с товарами 2, уже с товаром пакета неизвестно',
    )
  })

  it('не пришли строки одной сделки — остальные посчитаны, числа «не меньше»', async () => {
    const { result, summary } = await probeWith(async (path, real) =>
      path === PRODUCTS
        ? editData(await real(), (items) => items.filter((item) => item.deal_id !== 1002))
        : undefined,
    )
    expect(result.lines).toMatchObject({ dealsWanted: 4, dealsRead: 3, dealsSilent: 1 })
    expect(summary).toContain(
      'Строки товаров со скидкой суммой: строк не меньше 5, сделок не меньше 3',
    )
    expect(summary.join('\n')).toContain('уже с товаром пакета не меньше 1')
    expect(probeGaps(result)).toEqual(['строки товаров (сделок: 1)'])
  })

  it('products_count не прислан — пустой ответ значит «товаров нет»', async () => {
    const { result, summary, report } = await probeWith(async (path, real) =>
      path === '/api/v2/deals'
        ? editData(await real(), (deals) => deals.map(({ products_count: _, ...d }) => d))
        : undefined,
    )
    // У сделки 1004 товаров нет: спросили, ответ пуст, она прочитана.
    expect(result.lines).toMatchObject({ dealsWanted: 5, dealsRead: 5, dealsSilent: 0 })
    expect(probeGaps(result)).toEqual([])
    // Поля нет — это сказано первой строкой, но прогон полный.
    const line =
      'Pipedrive не прислал поля: products_count (сделок: 6). Числа о них — «не посчитано», «неизвестно» или «не меньше», повтор прогона этого не изменит'
    expect(summary[0]).toBe(line)
    expect(report.split('\n')[2]).toBe(`**${line}.**`)
    expect(summary).toContain(
      'Справочно: сделки, где строк товаров пришло меньше, чем в products_count, — неизвестно',
    )
  })

  it('нет и шага, и полей — сначала «Не посчитано»; полный ответ — ни одной из строк', async () => {
    const { summary } = await probeWith(async (path, real) => {
      if (path === '/v1/leads') return status(404)
      if (path !== '/api/v2/deals/archived') return undefined
      return editData(await real(), (deals) =>
        deals.map(({ participants_count: _, followers_count: __, label_ids: ___, ...d }) => d),
      )
    })
    expect(summary[0]).toMatch(/^Не посчитано: лиды\./)
    expect(summary[1]).toMatch(
      /^Pipedrive не прислал поля: participants_count \(сделок: 2\), followers_count \(сделок: 2\), label_ids \(сделок: 2\)\. /,
    )
    const full = await probe()
    expect(full.summary[0]).toMatch(/^Сделки: 8/)
    expect(full.report).not.toContain('не прислал поля')
  })

  it('строк пришло меньше, чем products_count, — справочное число, прогон полный', async () => {
    const line = 'Справочно: сделки, где строк товаров пришло меньше, чем в products_count, — '
    expect((await probe()).summary).toContain(`${line}0`)
    // У сделки 1003 products_count — 5, приходят две строки.
    const { result, report, summary } = await probeWith(async (path, real) =>
      path === PRODUCTS
        ? editData(await real(), (items) =>
            items.filter((item) => item.deal_id !== 1003 || Number(item.id) < 5),
          )
        : undefined,
    )
    expect(result.lines).toMatchObject({ dealsRead: 4, dealsSilent: 0, dealsFewer: 1 })
    expect(summary).toContain(`${line}1`)
    expect(report).toContain(`- ${line}1`)
    expect(probeGaps(result)).toEqual([])
  })

  it('строка без deal_id — среди нечитаемых, её сделка — без строк', async () => {
    const { result, summary } = await probeWith(async (path, real) =>
      path === PRODUCTS
        ? editData(await real(), (items) =>
            items.map(({ deal_id, ...item }) => (deal_id === 1005 ? item : { ...item, deal_id })),
          )
        : undefined,
    )
    expect(result.lines).toMatchObject({ dealsRead: 3, dealsSilent: 1, unreadable: 1 })
    expect(summary).toContain('Строки товаров не той формы, загрузка их не примет: 1')
  })
})

describe('сбой Pipedrive посередине', () => {
  it.each([
    ['500', () => status(500)],
    ['обрыв сети', () => Promise.reject(new TypeError('fetch failed'))],
    ['оборванный ответ', () => new Response('{"success":tr', { status: 200 })],
  ])(
    '%s два раза, потом ответ — прогон полный, паузы растут, повторы в расходе',
    async (_, fail) => {
      const clean = await probe()
      let left = 2
      const { result, summary, waits } = await probeWith(async (path) =>
        path === '/api/v2/activities' && left-- > 0 ? fail() : undefined,
      )
      expect(probeGaps(result)).toEqual([])
      expect(result.activities).toEqual({ done: 3, undone: 1, deleted: 1 })
      expect(waits).toEqual([2000, 4000])
      expect(result.budget?.spent).toBe((clean.result.budget?.spent ?? 0) + 20)
      expect(summary[0]).toMatch(/^Сделки: 8/)
    },
  )

  it('500 на второй странице заметок без конца — остальное посчитано, «Не посчитано» первой строкой', async () => {
    let calls = 0
    const { result, report, summary, waits } = await probeWith(async (path) => {
      if (path !== '/v1/notes') return undefined
      return ++calls === 1 ? v1List([{ id: 1, content: '' }], 1) : status(500)
    })
    expect(calls).toBe(6)
    expect(waits).toEqual([2000, 4000, 8000, 16_000])
    expect(result.stopped).toBeNull()
    expect(result.notes).toBeUndefined()
    expect(result.files?.total).toBe(2)
    const line = 'Не посчитано: заметки. Отчёт неполный, причины — в его разделе «Не посчитано»'
    expect(summary[0]).toBe(line)
    // Сразу под заголовком отчёта.
    expect(report.split('\n')[2]).toBe(`**${line}.**`)
    expect(report).toContain('- заметки: Pipedrive ответил 500 на GET /v1/notes')
  })

  it('404 не повторяется', async () => {
    let calls = 0
    const { result } = await probeWith(async (path) => {
      if (path !== '/v1/leads/archived') return undefined
      calls++
      return status(404)
    })
    expect(calls).toBe(1)
    expect(probeGaps(result)).toEqual(['архивные лиды'])
  })

  it('429 пять раз подряд — остановка: запросов больше нет, посчитанное осталось', async () => {
    let calls = 0
    const { result, summary, fake } = await probeWith(async (path) => {
      if (path !== '/v1/leads') return undefined
      calls++
      return status(429, { 'x-ratelimit-reset': '1' })
    })
    expect(calls).toBe(5)
    expect(result.stopped).toMatch(/429 на GET \/v1\/leads 5 раз подряд/)
    expect(fake.requests.some((r) => /^\/v1\/(files|notes)/.test(r.url.pathname))).toBe(false)
    expect(result.activities).toBeDefined()
    expect(summary[0]).toMatch(/^Не посчитано: «лиды» и все шаги после\./)
  })

  it('полный прогон: строки «Не посчитано» нет ни в итоге, ни в отчёте', async () => {
    const { result, report, summary } = await probe()
    expect(probeGaps(result)).toEqual([])
    expect(summary.join('\n')).not.toContain('Не посчитано')
    expect(report).not.toContain('Не посчитано')
  })
})

describe('обрыв самого прогона', () => {
  it('ошибка прогона не уносит посчитанного; её текст — только в ходе прогона', async () => {
    const { result, report, summary, log } = await probeWith(async (path, real) => {
      if (path !== '/v1/files') return undefined
      const res = await real()
      // Не ошибка Pipedrive: ломается чтение уже полученного ответа.
      Object.defineProperty(res, 'ok', {
        get: () => {
          throw new RangeError('Тарас Шевчук')
        },
      })
      return res
    })
    expect(result.stopped).toBe('внутренняя ошибка прогона (RangeError)')
    expect(result.deals?.total).toBe(8)
    expect(summary[0]).toMatch(/^Не посчитано: «файлы» и все шаги после\./)
    expect(`${report}\n${summary.join('\n')}`).not.toContain('Тарас')
    expect(log).toContain('Внутренняя ошибка прогона: Тарас Шевчук')
  })

  it('перед каждым шагом отдаёт посчитанное: неполным и без персональных данных', async () => {
    const saved: Array<{ step: string | null; report: string; deals: boolean }> = []
    const result = await probePipedrive({
      token: FAKE_TOKEN,
      maxTokens: 100_000,
      now: new Date('2026-12-13T09:00:00Z'),
      routes: NO_ROUTES,
      fetch: fakePipedrive().fetch,
      sleep: async () => {},
      save: async (partial: ProbeResult) => {
        const report = renderProbeReport(partial)
        saved.push({ step: partial.step, report, deals: partial.deals !== undefined })
      },
    })
    expect(result).toMatchObject({ stopped: null, step: null })
    expect(saved.map((s) => s.step)).toEqual([
      'пользователи',
      'воронки и этапы',
      'поля',
      'товары каталога',
      'сделки',
      'товары сделок с пакетом',
      'changelog сделок',
      'контакты',
      'организации',
      'поля задач',
      'задачи',
      'лиды',
      'архивные лиды',
      'файлы',
      'товары остальных сделок',
      'заметки',
    ])
    expect(saved.at(5)?.deals).toBe(true)
    for (const { step, report } of saved) {
      expect(report).toContain(`**Не посчитано: «${step}» и все шаги после. Отчёт неполный`)
      expect(report).toContain('- остановлено: прогон оборвался или ещё идёт')
      for (const value of FAKE_PERSONAL) expect(report).not.toContain(value)
    }
  })
})

describe('заметки читаются по странице', () => {
  it('числа складываются по страницам; заметка с двумя картинками одного вида — одна', async () => {
    const image = (n: number) => `<img src="https://cdn.example.org/photos/${n}/a.png">`
    const notes = [
      { id: 6001, content: `${image(1)}${image(2)}<img src="cid:a@mail">` },
      { id: 6002, content: '' },
      { id: 6003, content: image(3) },
    ]
    // Как у Pipedrive, страница — по `start`: клиент начинает её с прочитанной записи (тикет 49).
    const { result } = await probeWith(async (path, _real, url) => {
      if (path !== '/v1/notes') return undefined
      const start = Number(url.searchParams.get('start'))
      const next = start + 2
      return v1List(notes.slice(start, next), next < notes.length ? next : undefined)
    })
    expect(result.notes).toMatchObject({ total: 3, withImg: 2, withImgAndNoteFile: 1 })
    expect(result.notes?.images).toEqual([
      expect.objectContaining({ kind: 'внешний сайт', images: 3, notes: 2 }),
      expect.objectContaining({ kind: 'вложение письма', images: 1, notes: 1 }),
    ])
  })
})

describe('имя отчёта', () => {
  it('с временем начала по UTC: два прогона за день — два файла', async () => {
    const { result, report } = await probe()
    const at = (time: string) => ({ ...result, startedAt: new Date(time) })
    expect(probeReportName(at('2026-12-13T09:05:07Z'))).toBe('probe-2026-12-13-090507.md')
    expect(probeReportName(at('2026-12-13T21:05:07Z'), true)).toBe(
      'probe-2026-12-13-210507.partial.md',
    )
    expect(report).toMatch(/^# Пробный прогон Pipedrive — \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC\n/)
  })
})
