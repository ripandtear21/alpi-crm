import { describe, expect, it } from 'vitest'
import {
  isNoteEmpty,
  MAX_NOTE_DEPTH,
  MAX_NOTE_INPUT_LENGTH,
  MAX_NOTE_SPAN,
  NOTE_PREVIEW_LENGTH,
  noteHtmlFromInput,
  notePreview,
  noteToPlainText,
  sanitizeNoteHtml,
  textStart,
} from './html.ts'

// Таблицы и длинные заметки (тикет crm-deals/24): каноничный вид таблицы, чужая разметка внутри
// ячеек, объединение ячеек, испорченные и вложенные таблицы, время очистки, текст без разметки и
// начало заметки. Тексты выдуманные.

const DEAL = '0b6f1c1e-4c1a-4d6e-9a43-2f1f4f6c0a11'
const FILE = '5d2e7a90-1b3c-4f5e-8a7b-9c0d1e2f3a4b'
const OUR_IMAGE = `/v1/deals/${DEAL}/files/${FILE}`

/** Очистка с проверкой: повторная очистка результат не меняет. */
function clean(html: string): string {
  const once = sanitizeNoteHtml(html)
  expect(sanitizeNoteHtml(once), `повторная очистка ${JSON.stringify(once)}`).toBe(once)
  return once
}

const cell = (html: string) => `<table><tr><td>${html}</td></tr></table>`

describe('таблица сохраняется', () => {
  it('строки, ячейки, заголовки; thead — ячейками th, tbody и пробелы между тегами убраны', () => {
    expect(
      clean(`<table>
        <thead><tr><td>Курс</td><th>Ціна</th></tr></thead>
        <tbody><tr><td>Англійська</td><td>300 €</td></tr></tbody>
        <tfoot><tr><td>Разом</td><td>300 €</td></tr></tfoot>
      </table>`),
    ).toBe(
      '<table><tr><th>Курс</th><th>Ціна</th></tr>' +
        '<tr><td>Англійська</td><td>300 €</td></tr><tr><td>Разом</td><td>300 €</td></tr></table>',
    )
  })

  it('стили, классы, размеры и чужие атрибуты убраны, форматирование в ячейке остаётся', () => {
    expect(
      clean(
        '<table border="1" width="900" class="x" style="width:900px" cellpadding="4"><colgroup><col width="100"></colgroup>' +
          '<tr height="40" bgcolor="red"><td width="100" align="left" data-x="1" id="a" nowrap>' +
          '<b>жирний</b> <span style="color:red">і</span> <a href="https://example.com" target="_blank">лінк</a></td></tr></table>',
      ),
    ).toBe(cell('<b>жирний</b> і <a href="https://example.com">лінк</a>'))
  })

  it('текст до и после таблицы, div вокруг и внутри ячейки', () => {
    expect(
      clean('<div>до</div><table><tr><td><div>а</div><div>б</div></td></tr></table>після'),
    ).toBe(`до${cell('а<br>б')}після`)
  })

  it('вход только с таблицей — HTML, а не простой текст', () => {
    expect(noteHtmlFromInput('<table><tr><td>x')).toBe(cell('x'))
  })
})

describe('опасное внутри ячейки', () => {
  it.each([
    ['<script>', 'а<script>alert(1)</script>', 'а'],
    ['<style>', '<style>td{display:none}</style>а', 'а'],
    ['обработчик', '<p onclick="alert(1)" onmouseover="x()">а</p>', '<p>а</p>'],
    ['стиль', '<b style="background:url(javascript:alert(1))">а</b>', '<b>а</b>'],
    ['ссылка javascript:', '<a href="java\tscript:alert(1)">а</a>', '<a>а</a>'],
    ['ссылка data:', '<a href="data:text/html,x">а</a>', '<a>а</a>'],
    ['чужая картинка', 'а<img src="https://example.com/a.png" onerror="alert(1)">', 'а'],
    ['картинка javascript:', 'а<img src="javascript:alert(1)">', 'а'],
    ['<iframe>', 'а<iframe src="https://example.com"></iframe>', 'а'],
    ['<svg onload>', 'а<svg onload="alert(1)"><circle/></svg>', 'а'],
    ['<form> и <input>', 'а<form action="https://example.com"><input value="x"></form>', 'а'],
    ['картинка CRM', `<img src="${OUR_IMAGE}" onerror="x()">`, `<img src="${OUR_IMAGE}">`],
  ])('%s', (_name, input, expected) => {
    expect(clean(cell(input))).toBe(cell(expected))
  })

  it('обработчик и стиль на самих table, tr, td, th', () => {
    expect(
      clean(
        '<table onclick="x()"><tr onmouseover="x()"><td onclick="x()" style="position:fixed">а</td><th onfocus="x()">б</th></tr></table>',
      ),
    ).toBe('<table><tr><td>а</td><th>б</th></tr></table>')
  })
})

describe('объединение ячеек', () => {
  it.each([
    ['2', '2'],
    [' 3 ', '3'],
    ['007', '7'],
    [String(MAX_NOTE_SPAN), String(MAX_NOTE_SPAN)],
    ['101', '100'],
    ['999999999999999999999999', '100'],
    ['1', null],
    ['0', null],
    ['-5', null],
    ['2.5', null],
    ['1e9', null],
    ['2" onclick="x()', '2'],
    ['100%', null],
  ])('colspan и rowspan «%s» → %s', (value, expected) => {
    for (const name of ['colspan', 'rowspan']) {
      expect(clean(`<table><tr><td ${name}="${value}">а</td></tr></table>`)).toBe(
        `<table><tr><td${expected === null ? '' : ` ${name}="${expected}"`}>а</td></tr></table>`,
      )
    }
  })

  it('много огромных объединений — места сетки ограничены на всю заметку', () => {
    const html = clean(
      `<table><tr>${'<td colspan="100" rowspan="100">а</td>'.repeat(50)}</tr></table>`,
    )
    expect(html.match(/<td/g)).toHaveLength(50)
    expect(html.match(/span=/g)).toHaveLength(2)
    const wide = clean(`<table><tr>${'<td colspan="100">а</td>'.repeat(4_000)}</tr></table>`)
    expect(wide.match(/colspan/g)).toHaveLength(100)
  })
})

describe('испорченные и вложенные таблицы: структура цела, слова не слипаются', () => {
  it.each([
    [
      'незакрытая',
      '<table><tr><td>а<td>б<tr><td>в',
      '<table><tr><td>а</td><td>б</td></tr><tr><td>в</td></tr></table>',
    ],
    [
      'без tr',
      '<table><td>а</td><td>б</td></table>',
      '<table><tr><td>а</td><td>б</td></tr></table>',
    ],
    ['ячейки без таблицы', '<tr><td>а</td><td>б</td></tr>', 'а<br>б'],
    ['закрытие без открытия', 'а</td></tr></table>б', 'аб'],
    [
      'подпись',
      '<table><caption>Ціни</caption><tr><td>а</td></tr></table>',
      '<table><tr><td>Ціни</td></tr><tr><td>а</td></tr></table>',
    ],
    [
      'текст между строками',
      '<table>x<tr><td>а</td></tr>y</table>',
      '<table><tr><td>x</td></tr><tr><td>а</td></tr><tr><td>y</td></tr></table>',
    ],
    [
      'строка внутри жирного',
      '<table><b><tr><td>а</td><td>б</td></tr></b></table>',
      '<table><tr><td><b></b></td></tr><tr><td>а</td><td>б</td></tr></table>',
    ],
    [
      'абзацы и ячейки без закрытия',
      '<table><tr><td><p>A<td><p>B<tr><td><p>C<th><p>D</table>E',
      '<table><tr><td><p>A</p></td><td><p>B</p></td></tr><tr><td><p>C</p></td><th><p>D</p></th></tr></table>E',
    ],
    [
      'список, цитата и начертание в ячейках без закрытия',
      '<table><thead><tr><td><b><i>A<td>B<tbody><tr><td><ul><li>C<td><blockquote>D</table>',
      '<table><tr><th><b><i>A</i></b></th><th>B</th></tr>' +
        '<tr><td><ul><li>C</li></ul></td><td><blockquote>D</blockquote></td></tr></table>',
    ],
    [
      'содержимое после ячейки внутри незакрытого абзаца',
      '<table><tr><td><p>A<td>B</td>C</p></td><td>D</td></tr></table>',
      '<table><tr><td><p>A</p></td><td>B</td><td>C</td><td>D</td></tr></table>',
    ],
    ['пустая', 'а<table></table><table><tr></tr></table>б', 'аб'],
    ['вложенная', cell(`x${cell('y')}z`), cell(`x${cell('y')}z`)],
    ['вложенная прямо в таблицу', `<table>${cell('y')}</table>`, cell(cell('y'))],
    ['вложенная незакрытая', '<table><tr><td>а<table><tr><td>б', cell(`а${cell('б')}`)],
  ])('%s', (_name, input, expected) => {
    expect(clean(input)).toBe(expected)
  })

  it('глубже предела вложенности — отказ, на пределе — можно', () => {
    // Таблица, строка и ячейка — три уровня.
    const nested = (n: number) => `${'<table><tr><td>'.repeat(n)}x${'</td></tr></table>'.repeat(n)}`
    const fits = Math.floor(MAX_NOTE_DEPTH / 3)
    expect(noteHtmlFromInput(nested(fits))).toBe(nested(fits))
    expect(noteHtmlFromInput(nested(fits + 1))).toBeNull()
  })

  it('недостающие ячейки углубляют результат: глубже предела — отказ, иначе заметку можно сохранить снова', () => {
    const deep = (n: number) => `${'<b>'.repeat(n)}<table>x`
    const html = noteHtmlFromInput(deep(MAX_NOTE_DEPTH - 3))
    expect(html).toContain('<table><tr><td>x</td></tr></table>')
    expect(noteHtmlFromInput(html ?? '')).toBe(html)
    expect(noteHtmlFromInput(deep(MAX_NOTE_DEPTH - 2))).toBeNull()
  })

  it('таблица без текста — пустая заметка', () => {
    expect(isNoteEmpty('<table><tr><td> </td><td><br></td></tr></table>')).toBe(true)
    expect(isNoteEmpty(cell('а'))).toBe(false)
  })
})

describe('текст таблицы без разметки', () => {
  it('ячейки — через табуляцию, строки — с новой строки, абзац в ячейке строку не рвёт', () => {
    const table = (cells: string[][]) =>
      `<table>${cells.map((row) => `<tr>${row.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</table>`
    expect(
      noteToPlainText(
        `до${table([
          ['а', 'б'],
          ['в', 'г'],
        ])}після`,
      ),
    ).toBe('до\nа\tб\nв\tг\nпісля')
    expect(
      noteToPlainText(
        table([
          ['<p>а</p>', '<p>б</p><p>в</p>'],
          ['', 'г'],
        ]),
      ),
    ).toBe('а\tб\nв\n\tг')
    expect(noteToPlainText(table([['а', table([['б', 'в']]), 'г']]))).toBe('а\tб\tв\tг')
  })
})

describe('начало заметки (notePreview)', () => {
  it('короткая — целиком', () => {
    const html = 'а'.repeat(NOTE_PREVIEW_LENGTH)
    expect(notePreview(html)).toEqual({ text: html, truncated: false })
  })

  it('предел — в кодовых точках: эмодзи не режется', () => {
    expect(notePreview('😀'.repeat(NOTE_PREVIEW_LENGTH)).truncated).toBe(false)
    const { text, truncated } = notePreview('😀'.repeat(NOTE_PREVIEW_LENGTH + 1))
    expect({ text, truncated }).toEqual({ text: '😀'.repeat(NOTE_PREVIEW_LENGTH), truncated: true })
    expect(textStart('абв', 2)).toEqual({ text: 'аб', truncated: true })
  })

  // Обрыв в любом месте: в теге, в адресе, в ссылке на символ, в ячейке.
  it('обрыв посреди разметки — теги закрыты, обрывков нет', () => {
    const tail =
      '<b>x &amp; y</b> <a href="https://example.com/a?b=1&amp;c=2">лінк</a><table><tr><td colspan="2">комірка</td></tr></table>'
    for (let at = 1; at < tail.length; at++) {
      const lead = 'а'.repeat(NOTE_PREVIEW_LENGTH - at)
      const { text, truncated } = notePreview(`${lead}${tail}`)
      expect(truncated).toBe(true)
      expect(sanitizeNoteHtml(text)).toBe(text)
      const rest = noteToPlainText(text).slice(lead.length)
      expect(noteToPlainText(tail).startsWith(rest.trim()), `${at}: ${rest}`).toBe(true)
    }
  })
})

// Порог — с большим запасом на медленный CI: рост квадратичный дал бы здесь минуты. Рост проверяет
// отношение времени на полном и на четвертном входе.
describe('время очистки на худшем вводе растёт линейно', { timeout: 60_000 }, () => {
  const repeat = (unit: string, length: number) => unit.repeat(Math.floor(length / unit.length))
  const NESTED = `${'<table><tr><td>x'.repeat(33)}${'</table>'.repeat(33)}`

  it.each<[string, (n: number) => string]>([
    ['ячейки без закрытия', (n) => `<table>${repeat('<td>', n)}`],
    ['незакрытый абзац в ячейках', (n) => repeat('<table><tr><td><p>x<td><p>y</table>', n)],
    ['ячейки без таблицы', (n) => repeat('<td>', n)],
    ['строки', (n) => `<table>${repeat('<tr><td>x</td></tr>', n)}</table>`],
    ['самые вложенные таблицы подряд', (n) => repeat(NESTED, n)],
    ['строка в глубине', (n) => `${'<b>'.repeat(96)}<table>${repeat('<tr><td>x', n)}`],
    ['объединения', (n) => `<table><tr>${repeat('<td colspan=999999999>x', n)}`],
    ['цифры объединения', (n) => `<table><tr><td colspan="${'9'.repeat(n)}">x`],
    ['закрытия без открытия', (n) => `<table>${repeat('</p></td></table>', n)}`],
    ['чужие картинки', (n) => `<table><tr><td>${repeat('аб<img src=x>', n)}`],
    ['абзацы', (n) => `<table><tr><td>${repeat('<p>x', n)}`],
  ])('%s', (_name, build) => {
    const run = (length: number) => {
      const input = build(length)
      const started = Date.now()
      const html = noteHtmlFromInput(input)
      if (html !== null) noteToPlainText(html)
      return Date.now() - started
    }
    run(20_000)
    const quarter = Math.min(run(MAX_NOTE_INPUT_LENGTH / 4), run(MAX_NOTE_INPUT_LENGTH / 4))
    const full = Math.min(run(MAX_NOTE_INPUT_LENGTH), run(MAX_NOTE_INPUT_LENGTH))
    expect(full).toBeLessThan(5_000)
    // Линейно — в 4 раза, квадратично — в 16; 20 мс — шум маленьких замеров.
    expect(full).toBeLessThan(quarter * 10 + 20)
  })
})
