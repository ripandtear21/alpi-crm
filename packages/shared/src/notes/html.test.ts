import sanitizeHtml from 'sanitize-html'
import { describe, expect, it } from 'vitest'
import {
  isCleanNoteEmpty,
  isNoteEmpty,
  MAX_NOTE_DEPTH,
  noteHtmlFromInput,
  noteImageRefs,
  noteImageSrc,
  noteToPlainText,
  parseNoteImageSrc,
  plainTextToNoteHtml,
  readNoteHtml,
  readNoteInput,
  sanitizeNoteHtml,
  sanitizeNoteInput,
} from './html.ts'

// Очистка HTML заметки (тикет crm-pipedrive-look/45): белый список, картинки только из файлов CRM,
// простой текст, текст без разметки. Каждый результат очистки проверяется и на неподвижность:
// повторная очистка его не меняет.

const DEAL = '0b6f1c1e-4c1a-4d6e-9a43-2f1f4f6c0a11'
const FILE = '5d2e7a90-1b3c-4f5e-8a7b-9c0d1e2f3a4b'
const OUR_IMAGE = `/v1/deals/${DEAL}/files/${FILE}`

/** Опасное в очищенном HTML: теги вне белого списка с исполняемым содержимым, on*, javascript:. */
const DANGEROUS =
  /<(script|img|svg|style|math|iframe|noscript|textarea|template)|\son\w+\s*=|javascript:/i

/** Очистка с проверкой неподвижности результата. */
function clean(html: string): string {
  const once = sanitizeNoteHtml(html)
  expect(sanitizeNoteHtml(once), `повторная очистка ${JSON.stringify(once)}`).toBe(once)
  return once
}

describe('sanitizeNoteHtml: опасное удаляется', () => {
  it.each([
    ['<script>', 'до<script>alert(1)</script>після', 'допісля'],
    ['<style>', 'до<style>p{color:red}</style>після', 'допісля'],
    ['<iframe>', 'до<iframe src="https://example.com"></iframe>після', 'допісля'],
    ['<object>', 'до<object data="x.swf"></object>після', 'допісля'],
    ['<svg onload>', 'до<svg onload="alert(1)"><circle r="1"/></svg>після', 'допісля'],
    ['<img src onerror>', 'до<img src="x" onerror="alert(1)">після', 'допісля'],
    ['атрибуты on*', '<p onclick="alert(1)" onmouseover="x()">текст</p>', '<p>текст</p>'],
    ['style и class', '<b style="color:red" class="big">жирний</b>', '<b>жирний</b>'],
    ['ссылка javascript:', '<a href="javascript:alert(1)">клік</a>', '<a>клік</a>'],
    [
      'ссылка javascript: с регистром и пробелами',
      '<a href=" JaVaScRiPt:alert(1)">клік</a>',
      '<a>клік</a>',
    ],
    [
      'ссылка javascript: через ссылки на символы',
      '<a href="&#106;avascript:alert(1)">клік</a>',
      '<a>клік</a>',
    ],
    ['ссылка data:', '<a href="data:text/html,<script>alert(1)</script>">клік</a>', '<a>клік</a>'],
    ['ссылка vbscript:', '<a href="vbscript:msgbox(1)">клік</a>', '<a>клік</a>'],
    ['javascript: с &#x61;', '<a href="jav&#x61;script:alert(1)">клік</a>', '<a>клік</a>'],
    ['javascript&colon;', '<a href="javascript&colon;alert(1)">клік</a>', '<a>клік</a>'],
    ['java<TAB>script:', '<a href="java\tscript:alert(1)">клік</a>', '<a>клік</a>'],
    ['java&#9;script:', '<a href="java&#9;script:alert(1)">клік</a>', '<a>клік</a>'],
    ['&#1;javascript:', '<a href="&#1;javascript:alert(1)">клік</a>', '<a>клік</a>'],
    ['ссылка без схемы //host', '<a href="//example.com">клік</a>', '<a>клік</a>'],
    ['относительная ссылка', '<a href="/settings">клік</a>', '<a>клік</a>'],
    ['ссылка без схемы', '<a href="example.com">клік</a>', '<a>клік</a>'],
    ['ссылка ftp:', '<a href="ftp://example.com">клік</a>', '<a>клік</a>'],
    ['комментарий', 'до<!-- <script>alert(1)</script> -->після', 'допісля'],
    ['form и input', '<form action="/x"><input value="v">текст</form>', 'текст'],
    [
      'meta refresh',
      '<meta http-equiv="refresh" content="0;url=https://example.com">текст',
      'текст',
    ],
  ])('%s', (_name, input, expected) => {
    expect(clean(input)).toBe(expected)
  })

  it('текст внутри удалённых тегов остаётся, кроме script и style', () => {
    expect(clean('<div><span>один</span> <font color="red">два</font></div>')).toContain('один')
    expect(clean('<span>один</span> <font color="red">два</font>')).toBe('один два')
    expect(clean('<h1>Заголовок</h1>')).toContain('Заголовок')
    expect(clean('<table><tr><td>клітинка</td></tr></table>')).toContain('клітинка')
  })

  // Мутационный XSS и испорченная разметка: в результате нет ни одного опасного тега или
  // атрибута, а повторная очистка его не меняет (clean это проверяет).
  it.each([
    [
      'noscript с title',
      '<noscript><p title="</noscript><img src=x onerror=alert(1)>"></p></noscript>',
    ],
    ['svg со style', '<svg><style><img src=x onerror=alert(1)></style></svg>'],
    ['math и style', '<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>'],
    ['вложенный script', '<scr<script>ipt>alert(1)</scr</script>ipt>'],
    ['незакрытый script', '<script>alert(1)'],
    ['textarea', '<textarea><img src=x onerror=alert(1)></textarea>'],
    ['template', '<template><img src=x onerror=alert(1)></template>'],
    ['атрибут без кавычек', '<b onmouseover=alert(1)>x</b>'],
    ['лишняя кавычка в атрибуте', '<a href="https://example.com/" onclick="x()"">л</a>'],
    ['обратная кавычка', '<img src=`x` onerror=alert(1)>'],
    ['CDATA', '<![CDATA[<img src=x onerror=alert(1)>]]>'],
  ])('%s — без опасного', (_name, input) => {
    expect(clean(input)).not.toMatch(DANGEROUS)
  })

  it('незакрытые теги закрываются', () => {
    expect(clean('<b><i>x')).toBe('<b><i>x</i></b>')
    expect(clean('<ul><li>один<li>два</ul>')).toBe('<ul><li>один</li><li>два</li></ul>')
  })

  it('экранирует текст: результат не открывает новых тегов', () => {
    expect(clean('1 &lt; 2 &amp;&amp; 3 &gt; 2')).toBe('1 &lt; 2 &amp;&amp; 3 &gt; 2')
    expect(clean('&lt;script&gt;alert(1)&lt;/script&gt;')).toBe(
      '&lt;script&gt;alert(1)&lt;/script&gt;',
    )
    expect(clean('<b title="&quot;><script>">x</b>')).toBe('<b>x</b>')
  })
})

describe('sanitizeNoteHtml: белый список сохраняется', () => {
  it.each([
    ['b', '<b>жирний</b>'],
    ['strong', '<strong>жирний</strong>'],
    ['i', '<i>курсив</i>'],
    ['em', '<em>курсив</em>'],
    ['u', '<u>підкреслений</u>'],
    ['s', '<s>закреслений</s>'],
    ['strike', '<strike>закреслений</strike>'],
    ['маркированный список', '<ul><li>один</li><li>два</li></ul>'],
    ['нумерованный список', '<ol><li>один</li><li>два</li></ol>'],
    ['абзацы', '<p>перший</p><p>другий</p>'],
    ['перенос строки', 'рядок<br>рядок'],
    ['цитата', '<blockquote>цитата</blockquote>'],
    ['ссылка https', '<a href="https://example.com/a?b=1&amp;c=2">посилання</a>'],
    ['ссылка http', '<a href="http://example.com">посилання</a>'],
    ['ссылка mailto', '<a href="mailto:info@example.com">лист</a>'],
    ['ссылка tel', '<a href="tel:+380441234567">дзвінок</a>'],
    ['вложенное', '<p><b><i>жирний курсив</i></b> і <a href="https://example.com">лінк</a></p>'],
  ])('%s', (_name, html) => {
    expect(clean(html)).toBe(html)
  })

  it('у ссылки остаётся только href', () => {
    expect(
      clean(
        '<a href="https://example.com" target="_top" rel="opener" name="x" onclick="y()">л</a>',
      ),
    ).toBe('<a href="https://example.com">л</a>')
  })

  it('br в любой записи — каноничный <br>', () => {
    expect(clean('a<br/>b<br />c<BR>d')).toBe('a<br>b<br>c<br>d')
  })
})

describe('div — строка редактора', () => {
  // Блок div — одна строка: перенос ставится между соседними строками, пустой div с <br> (Enter в
  // contentEditable Chromium) — одна пустая строка, пустой div без <br> и пробелы между блоками не
  // видны. Находка max-review PR #237: `a<div><br></div><div>b</div>` давало `a<br><br><br>b`.
  it.each([
    ['Enter, Enter в редакторе', 'a<div><br></div><div>b</div>', 'a<br><br>b'],
    ['строка, потом текст', '<div>b</div>c', 'b<br>c'],
    ['текст, потом строка', 'a<div>b</div>', 'a<br>b'],
    ['две строки', '<div>a</div><div>b</div>', 'a<br>b'],
    ['две пустые строки', 'a<div><br></div><div><br></div><div>b</div>', 'a<br><br><br>b'],
    ['br в конце строки не даёт пустой строки', '<div>x<br></div><div>y</div>', 'x<br>y'],
    ['два br в строке — пустая строка', '<div>x<br><br></div><div>y</div>', 'x<br><br>y'],
    ['пустой div без br не виден', 'a<div></div>b', 'a<br>b'],
    ['пробелы между блоками (Pipedrive)', '<div>a</div>\n  <div>b</div>', 'a<br>b'],
    ['вложенные div', '<div><div>a</div></div><div>b</div>', 'a<br>b'],
    ['начертание в строках', '<div><b>a</b></div><div><i>b</i></div>', '<b>a</b><br><i>b</i>'],
    ['div внутри b', '<b>a<div>c</div></b>d', '<b>a<br>c</b><br>d'],
    ['b вокруг строк', '<b><div>a</div><div>b</div></b>', '<b>a<br>b</b>'],
    ['после абзаца перенос не нужен', '<p>a</p><div>b</div>c', '<p>a</p>b<br>c'],
    [
      'строки в пункте списка',
      '<ul><li><div>a</div><div>b</div></li></ul>',
      '<ul><li>a<br>b</li></ul>',
    ],
    [
      'картинка — содержимое строки',
      `<div><img src="${OUR_IMAGE}" alt=""></div><div>b</div>`,
      `<img src="${OUR_IMAGE}" alt=""><br>b`,
    ],
    [
      'ссылки на символы не раскрываются',
      '<div>a &lt; b</div><div>&amp;</div>',
      'a &lt; b<br>&amp;',
    ],
  ])('%s', (_name, input, expected) => {
    expect(clean(input)).toBe(expected)
  })

  it('Enter, Enter — в тексте без разметки одна пустая строка', () => {
    expect(noteToPlainText('a<div><br></div><div>b</div>')).toBe('a\n\nb')
  })
})

describe('длинные серии пробелов и переносов — линейное время', { timeout: 30_000 }, () => {
  // Находка max-review PR #237: обрезка хвоста `/(?:\s|<br>)+$/` проверяла серию заново с каждого
  // её символа — 30 000 пробелов посреди текста — 7,6 с на вызов, а вход API — до 100 000
  // символов. Бюджет с запасом на медленный CI; квадратичный вариант тратит на эти входы минуты.
  // Сама sanitize-html линейна, но не быстра: ~10 мкс на тег, поэтому <br> — 25 000, а не 100 000.
  const BUDGET_MS = 2000

  function timed<T>(run: () => T): { result: T; ms: number } {
    const started = Date.now()
    const result = run()
    return { result, ms: Date.now() - started }
  }

  it('100 000 пробелов посреди текста', () => {
    const input = `a${' '.repeat(100_000)}b`
    const { result, ms } = timed(() => sanitizeNoteHtml(input))
    expect(result).toBe(input)
    expect(ms).toBeLessThan(BUDGET_MS)
  })

  it('25 000 <br> посреди текста (100 000 символов)', () => {
    const input = `a${'<br>'.repeat(25_000)}b`
    const { result, ms } = timed(() => sanitizeNoteHtml(input))
    expect(result).toBe(input)
    expect(ms).toBeLessThan(BUDGET_MS)
  })

  it('запись заметки: 25 000 переносов строк простым текстом', () => {
    const input = `a${'\n'.repeat(25_000)}b`
    const { result, ms } = timed(() => noteHtmlFromInput(input))
    expect(result).toBe(`a${'<br>'.repeat(25_000)}b`)
    expect(ms).toBeLessThan(BUDGET_MS)
  })

  it('края по-прежнему обрезаются: пробелы и <br> вперемешку', () => {
    expect(clean(' \n<br> <br/>a <br> b<br>\t<br> ')).toBe('a <br> b')
    expect(clean('<br><br>')).toBe('')
    expect(clean(`${' '.repeat(100_000)}a${'<br>'.repeat(25_000)}`)).toBe('a')
  })
})

describe('картинки — только файлы CRM', () => {
  it('img с путём файла CRM остаётся с src и alt, без onerror и прочего', () => {
    expect(
      clean(`<img src="${OUR_IMAGE}" alt="x" onerror="alert(1)" width="900" style="x" title="t">`),
    ).toBe(`<img src="${OUR_IMAGE}" alt="x">`)
  })

  it.each(['deals', 'contacts', 'organizations'])('раздел %s', (record) => {
    const src = `/v1/${record}/${DEAL}/files/${FILE}`
    expect(clean(`<p><img src="${src}"></p>`)).toBe(`<p><img src="${src}"></p>`)
  })

  it.each([
    ['https', 'https://example.com/a.png'],
    ['http', 'http://example.com/a.png'],
    ['протокол-относительный', '//example.com/a.png'],
    ['data:', 'data:image/png;base64,iVBORw0KGgo='],
    ['blob:', 'blob:https://example.com/5d2e7a90'],
    ['javascript:', 'javascript:alert(1)'],
    ['путь вне файлов CRM', '/v1/deals/x/notes'],
    ['чужой раздел', `/v1/tasks/${DEAL}/files/${FILE}`],
    ['не uuid', `/v1/deals/1/files/2`],
    ['хвост после id', `${OUR_IMAGE}/../../x`],
    ['запрос после id', `${OUR_IMAGE}?x=1`],
    ['обход каталога', `/v1/deals/${DEAL}/files/../../../${FILE}`],
    ['полный адрес нашего пути', `https://example.com${OUR_IMAGE}`],
    ['без src', ''],
  ])('img с адресом «%s» удаляется целиком', (_name, src) => {
    const html = `до<img src="${src}" alt="картинка">після`
    expect(clean(html)).toBe('допісля')
  })

  it('img без src удаляется', () => {
    expect(clean('до<img alt="картинка">після')).toBe('допісля')
  })

  it('srcset и прочие источники не переживают очистку', () => {
    expect(clean(`<img src="${OUR_IMAGE}" srcset="https://example.com/a.png 2x">`)).toBe(
      `<img src="${OUR_IMAGE}">`,
    )
    expect(clean('<picture><source srcset="https://example.com/a.png"></picture>')).toBe('')
    expect(clean('<video poster="https://example.com/a.png"></video>')).toBe('')
  })

  it('keepImage решает, какие файлы CRM остаются', () => {
    const other = `/v1/contacts/${DEAL}/files/${DEAL}`
    const html = `<img src="${OUR_IMAGE}"><img src="${other}">`
    expect(sanitizeNoteHtml(html, { keepImage: (ref) => ref.fileId === FILE })).toBe(
      `<img src="${OUR_IMAGE}">`,
    )
  })

  it('noteImageSrc и parseNoteImageSrc — обратные друг другу; чужой адрес — null', () => {
    const ref = { record: 'deals' as const, recordId: DEAL, fileId: FILE }
    expect(noteImageSrc(ref)).toBe(OUR_IMAGE)
    expect(parseNoteImageSrc(OUR_IMAGE)).toEqual(ref)
    expect(parseNoteImageSrc(OUR_IMAGE.toUpperCase().replace('/V1/DEALS/', '/v1/deals/'))).toEqual(
      ref,
    )
    expect(parseNoteImageSrc('https://example.com/a.png')).toBeNull()
    expect(parseNoteImageSrc(`${OUR_IMAGE}/`)).toBeNull()
  })

  it('noteImageRefs — картинки по порядку, без повторов', () => {
    const second = `/v1/organizations/${FILE}/files/${DEAL}`
    expect(
      noteImageRefs(
        `<p><img src="${OUR_IMAGE}">a<img src="${second}"><img src="${OUR_IMAGE}"></p>`,
      ),
    ).toEqual([
      { record: 'deals', recordId: DEAL, fileId: FILE },
      { record: 'organizations', recordId: FILE, fileId: DEAL },
    ])
  })
})

describe('простой текст', () => {
  it('экранирование и переносы строк в <br>', () => {
    expect(plainTextToNoteHtml('a < b\nc')).toBe('a &lt; b<br>c')
    expect(plainTextToNoteHtml('Tom & Jerry > 1\r\nдругий\rтретій')).toBe(
      'Tom &amp; Jerry &gt; 1<br>другий<br>третій',
    )
  })

  it('noteHtmlFromInput: простой текст — экранируется, HTML — очищается', () => {
    expect(noteHtmlFromInput('  a < b\nc  ')).toBe('a &lt; b<br>c')
    expect(noteHtmlFromInput('<b>жирний</b><script>alert(1)</script>')).toBe('<b>жирний</b>')
    // Ссылка на символ остаётся: редактор пишет однострочную заметку как «a &lt; b».
    expect(noteHtmlFromInput('a &lt; b')).toBe('a &lt; b')
    expect(noteHtmlFromInput('<script>alert(1)</script>')).toBe('')
  })

  // Правило (доработка после проверки PR): HTML — только вход с целым открывающим тегом из белого
  // списка (и div, span, h1–h6) или с закрывающим тегом; остальной `<` — текст.
  it.each([
    ['if a<b then', 'if a&lt;b then'],
    ['x <y', 'x &lt;y'],
    ['x<y', 'x&lt;y'],
    ['<3 і a>b', '&lt;3 і a&gt;b'],
    ['ціна <100 грн\nзнижка', 'ціна &lt;100 грн<br>знижка'],
    ['<script>alert(1)', '&lt;script&gt;alert(1)'],
    ['<img src=x onerror=alert(1)', '&lt;img src=x onerror=alert(1)'],
    ['AT&T; і R&D', 'AT&amp;T; і R&amp;D'],
    ['a&copyb', 'a&amp;copyb'],
    ['a &amp; b, &#60; &#x3C;', 'a &amp; b, &lt; &lt;'],
  ])('noteHtmlFromInput: без целого тега — текст: %j', (input, expected) => {
    expect(noteHtmlFromInput(input)).toBe(expected)
  })

  it.each([
    ['a<b>c', 'a<b>c</b>'],
    ['рядок<br/>другий', 'рядок<br>другий'],
    ['<a href="https://example.com/">тут</a> і a<b', '<a href="https://example.com/">тут</a> і a'],
    ['<P>абзац', '<p>абзац</p>'],
    ['текст</div>', 'текст'],
    ['<img src=x onerror=alert(1)>', ''],
  ])('noteHtmlFromInput: с целым тегом — HTML: %j', (input, expected) => {
    expect(noteHtmlFromInput(input)).toBe(expected)
  })
})

describe('noteToPlainText', () => {
  it('без разметки, с переносами, ссылки на символы раскрыты', () => {
    expect(
      noteToPlainText(
        '<p><b>Дзвінок</b> клієнту</p><ul><li>ціна &lt; 100</li><li>знижка</li></ul>рядок<br>рядок',
      ),
    ).toBe('Дзвінок клієнту\n• ціна < 100\n• знижка\nрядок\nрядок')
  })

  it('картинка — её alt', () => {
    expect(noteToPlainText(`див.<img src="${OUR_IMAGE}" alt="схема"> вище`)).toBe('див.схема вище')
  })
})

describe('isNoteEmpty', () => {
  it('пусто: нет текста и картинок', () => {
    expect(isNoteEmpty('')).toBe(true)
    expect(isNoteEmpty('<p> </p><br>')).toBe(true)
    expect(isNoteEmpty('<p>x</p>')).toBe(false)
    expect(isNoteEmpty(`<img src="${OUR_IMAGE}">`)).toBe(false)
  })

  it('isCleanNoteEmpty — то же для очищенного HTML, без очистки', () => {
    expect(isCleanNoteEmpty('')).toBe(true)
    expect(isCleanNoteEmpty('<p> </p><br>')).toBe(true)
    expect(isCleanNoteEmpty('<p>x</p>')).toBe(false)
    expect(isCleanNoteEmpty(`<img src="${OUR_IMAGE}">`)).toBe(false)
  })
})

describe('вход заметки: вложенность до очистки', () => {
  // Находка max-review PR #237: разбор и очистка на глубокой вложенности квадратичны —
  // «<b>»×33 333 (~100 КБ) — секунды на очистку. readNoteInput отклоняет такой вход разбором до
  // первого тега глубже MAX_NOTE_DEPTH, не очищая его. Бюджет — с запасом на медленный CI.
  const nested = (depth: number) => `${'<b>'.repeat(depth)}x${'</b>'.repeat(depth)}`

  it('MAX_NOTE_DEPTH тегов — можно, на один глубже — null', () => {
    expect(readNoteInput(nested(MAX_NOTE_DEPTH))).toEqual({
      html: nested(MAX_NOTE_DEPTH),
      imageRefs: [],
    })
    expect(readNoteInput(nested(MAX_NOTE_DEPTH + 1))).toBeNull()
    expect(noteHtmlFromInput(nested(MAX_NOTE_DEPTH + 1))).toBeNull()
    expect(readNoteHtml(nested(MAX_NOTE_DEPTH + 1))).toBeNull()
  })

  it('«<b>»×33 333 (~100 КБ) — null быстро', () => {
    const input = '<b>'.repeat(33_333)
    const started = Date.now()
    expect(readNoteInput(input)).toBeNull()
    expect(Date.now() - started).toBeLessThan(500)
  })

  it('пустые элементы, подразумеваемое закрытие и закрытые теги вложенность не копят', () => {
    const depth = MAX_NOTE_DEPTH * 2
    for (const input of [
      'a<br>'.repeat(depth),
      `<p>а${'<p>б'.repeat(depth)}`,
      `<ul>${'<li>пункт'.repeat(depth)}</ul>`,
      '<b>x</b>'.repeat(depth),
      `<img src="${OUR_IMAGE}">`.repeat(depth),
      `${'</p>'.repeat(depth)}x`,
    ]) {
      expect(readNoteInput(input), input.slice(0, 40)).not.toBeNull()
    }
  })

  it('простой текст тегами не считается: «<Item>» вне белого списка', () => {
    const input = 'List<Item> '.repeat(MAX_NOTE_DEPTH * 2)
    expect(readNoteInput(input)).toEqual({
      html: 'List&lt;Item&gt; '.repeat(MAX_NOTE_DEPTH * 2).trim(),
      imageRefs: [],
    })
  })

  it('картинки файлов CRM входа — до очистки, по порядку, без повторов', () => {
    const other = `/v1/contacts/${FILE}/files/${DEAL}`
    const read = readNoteInput(
      `<p><img src="${OUR_IMAGE}"><img src="https://example.com/a.png"><img src="${other}"><img src="${OUR_IMAGE}"></p>`,
    )
    expect(read?.imageRefs).toEqual([
      { record: 'deals', recordId: DEAL, fileId: FILE },
      { record: 'contacts', recordId: FILE, fileId: DEAL },
    ])
  })

  it('noteHtmlFromInput передаёт keepImage в очистку', () => {
    const input = `<p>а<img src="${OUR_IMAGE}">б</p>`
    expect(noteHtmlFromInput(input)).toBe(`<p>а<img src="${OUR_IMAGE}">б</p>`)
    expect(noteHtmlFromInput(input, { keepImage: () => false })).toBe('<p>аб</p>')
  })
})

describe('разбор до очистки видит то же, что очистка', () => {
  // Находка проверки PR #237: sanitize-html до разбора пишет `<![CDATA[` как `<!&#91;CDATA[`, а
  // разбор до очистки получал строку без замены — htmlparser2 прятал в CDATA всё до `]]>`, и
  // «<i>»×33 333 после CDATA доходил до очистки. Ещё одно место, где очистка заходит глубже
  // разбора, — содержимое удалённого `<iframe>`: она разбирает его ещё раз как HTML.

  /** Наибольшая глубина тегов, которую видит сама sanitize-html (её обработчики разбора). */
  function sanitizerDepth(html: string): number {
    let depth = 0
    let max = 0
    sanitizeHtml(html, {
      disallowedTagsMode: 'discard',
      onOpenTag() {
        depth += 1
        max = Math.max(max, depth)
      },
      onCloseTag() {
        depth -= 1
      },
    })
    return max
  }

  const tags = (depth: number) => '<b>'.repeat(depth)
  /** Обёртки вложенности: места, где разбор HTML читает вход не как обычные теги. */
  const CONTEXTS: Record<string, (nested: string) => string> = {
    'без обёртки': (s) => s,
    'после <![CDATA[': (s) => `<b>a</b><![CDATA[${s}`,
    'внутри <![CDATA[ … ]]>': (s) => `<![CDATA[${s}]]>`,
    'после <![cdata[ строчными': (s) => `<b>a</b><![cdata[${s}`,
    'в <svg> после <![CDATA[': (s) => `<svg><![CDATA[${s}]]></svg>`,
    'в комментарии': (s) => `<!-- ${s} -->`,
    'после незакрытого комментария': (s) => `<!-- ${s}`,
    'после <!x': (s) => `<!x ${s}`,
    'после <?x': (s) => `<?x ${s}`,
    'в <script>': (s) => `<script>${s}</script>`,
    'в <style>': (s) => `<style>${s}</style>`,
    'в <textarea>': (s) => `<textarea>${s}</textarea>`,
    'в <title>': (s) => `<title>${s}</title>`,
    'в <xmp>': (s) => `<xmp>${s}</xmp>`,
    'в <noscript>': (s) => `<noscript>${s}</noscript>`,
    'в незакрытом <script>': (s) => `<script>${s}`,
    'в атрибуте': (s) => `<b title="${s}">x</b>`,
    'в атрибуте без кавычек и с <': (s) => `<a title=<b>${s}`,
    'в незакрытом теге': (s) => `<b ${s}`,
    'в <svg>': (s) => `<svg>${s}</svg>`,
    'в <math>': (s) => `<math>${s}`,
    'в <iframe>': (s) => `<iframe>${s}</iframe>`,
    'в незакрытом <iframe>': (s) => `<iframe>${s}`,
    'в <iframe> внутри <iframe>': (s) => `<iframe><iframe>${s}`,
  }
  const cases = Object.entries(CONTEXTS).flatMap(([name, wrap]) =>
    [MAX_NOTE_DEPTH - 1, MAX_NOTE_DEPTH, MAX_NOTE_DEPTH + 1].map(
      (depth) => [`${name}, ${depth} тегов`, wrap(tags(depth))] as const,
    ),
  )

  it.each(cases)('%s: вход отклоняется, только если очистка видит глубже предела', (_n, input) => {
    const read = readNoteHtml(input)
    const refused = read === null || sanitizeNoteInput(read) === null
    expect(refused).toBe(sanitizerDepth(input) > MAX_NOTE_DEPTH)
  })

  it.each(cases.filter(([name]) => !name.includes('iframe')))(
    '%s: разбор до очистки — та же глубина, что у очистки (без <iframe>)',
    (_n, input) => {
      expect(readNoteHtml(input) === null).toBe(sanitizerDepth(input) > MAX_NOTE_DEPTH)
    },
  )

  it('строка разбора до очистки — та, что уходит в очистку: <![CDATA[ записан как у sanitize-html', () => {
    expect(readNoteHtml('<b>a</b><![CDATA[x]]>')?.html).toBe('<b>a</b><!&#91;CDATA[x]]>')
    expect(noteHtmlFromInput('<b>a</b><![CDATA[x]]>')).toBe(
      sanitizeNoteHtml('<b>a</b><![CDATA[x]]>'),
    )
  })

  it.each([
    ['<![CDATA[ и «<b>»×33 330', `<![CDATA[${'<b>'.repeat(33_330)}`],
    ['<b>a</b><![CDATA[ и «<i>»×33 330', `<b>a</b><![CDATA[${'<i>'.repeat(33_330)}`],
    ['<b>a</b><![CDATA[ и «<x>»×33 330', `<b>a</b><![CDATA[${'<x>'.repeat(33_330)}`],
  ])('%s — null до очистки, быстро', (_name, input) => {
    const started = Date.now()
    expect(readNoteInput(input)).toBeNull()
    expect(Date.now() - started).toBeLessThan(500)
  })

  it('<iframe> и «<b>»×33 330 — разбор до очистки видит текст, очистка останавливается на 101-м теге', () => {
    const input = `<iframe>${'<b>'.repeat(33_330)}`
    const read = readNoteInput(input)
    expect(read).not.toBeNull()
    const started = Date.now()
    expect(read && sanitizeNoteInput(read)).toBeNull()
    expect(noteHtmlFromInput(input)).toBeNull()
    expect(Date.now() - started).toBeLessThan(500)
  })
})
