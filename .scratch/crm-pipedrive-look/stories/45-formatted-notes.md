# Code story — crm-pipedrive-look 45: Заметки с форматированием, как в Pipedrive: хранение безопасного HTML, очистка, редактор, показ и превью картинок из файлов CRM

Kind: pr · Epic: crm-pipedrive-look · Ticket: 45 · PR: - · Language: ru

## 1. Что было не так

Заметка сделки, контакта или организации была простым текстом до 20 000 символов, а владелец 2026-12-04 решил: заметки — с форматированием, как в Pipedrive, и перенесённые из Pipedrive заметки тоже показываются с форматированием. Очистки HTML в проекте не было. Хранимый HTML приходит от пользователей, ключей API и переноса из Pipedrive, поэтому каждая запись должна оставлять только белый список тегов, а картинки — только файлы CRM своего проекта, без запросов к внешним адресам.

Второй max-review PR #237 отклонил ветку: запись заметки с глубоко вложенными тегами («<b>»×33 333, ~100 КБ) проходила пять синхронных очисток sanitize-html до проверки предела 20 000 и держала API 12–15 с; откат правки ключом шёл своей копией той же цепочки и без предела 20 000. Доработка — шаги 5–8. Проверка этой доработки (раунд 2) нашла обход: `<![CDATA[` прятал вложенность от разбора до очистки, а содержимое удалённого `<iframe>` очистка разбирает ещё раз как HTML — шаги 5 и 6.
- Требование: [Что сделать](../issues/45-formatted-notes.md#что-сделать), [Модель данных](../spec.md#модель-данных)

## 2. Белый список: ссылки только с безопасной схемой, картинки только с путём файла CRM

Code: `packages/shared/src/notes/html.ts:126-138` · key lines: 129, 131, 133, 136
```ts
    transformTags: {
      a: (tagName, attribs) => ({
        tagName,
        attribs: isSafeNoteLink(attribs.href) ? { href: attribs.href } : {},
      }),
      ...Object.fromEntries(BLOCK_TAGS.map((tag) => [tag, 'p'])),
    },
    exclusiveFilter: (frame) => {
      if (frame.tag !== 'img') return false
      const ref = parseNoteImageSrc(frame.attribs.src ?? '')
      return ref === null || !keepImage(ref)
    },
  }
```
- Что делает: у ссылки оставляет `href`, только если `isSafeNoteLink` разбирает его как абсолютный адрес со схемой `http:`, `https:`, `mailto:` или `tel:`; иначе ссылка остаётся без адреса, текст сохраняется. `div` (строка редактора браузера и Pipedrive) остаётся в белом списке без атрибутов, и его переводит в переносы `divsToLines` (шаг 4); заголовки — `p`. `img` удаляется целиком, если `src` — не путь `/v1/{deals|contacts|organizations}/<uuid>/files/<uuid>` или если `keepImage` (проверка сервера по базе) его не принимает.
- Почему здесь: тикет называет новый `packages/shared/src/notes/html.ts` общей очисткой для сервера и браузера (пункт 2) и задаёт белый список (пункты 1 и 1а). Выбор sanitize-html вместо DOMPurify и js-xss записан в комментарии файла (строки 15-19) и в «Результате» тикета.
- Без него: `javascript:` с табуляцией внутри (`java\tscript:`) или `data:` в ссылке дошли бы до браузера; картинка с внешним адресом заставила бы браузер каждого читателя заметки сделать запрос наружу.
- Требование: [Что сделать](../issues/45-formatted-notes.md#что-сделать), пункты 1, 1а, 2
- Риски и пробелы test-ов: мутанты «без проверки `href`» (строка 129) и «без `keepImage`» (строка 136) роняют `html.test.ts`. Мутант `allowProtocolRelative: true` (строка 121) выжил: `//хост` уже отбрасывают `isSafeNoteLink` и `parseNoteImageSrc`, так что этот слой дублирующий.

## 3. Каноничный результат: повторная очистка ничего не меняет, края обрезаются за линейное время

Code: `packages/shared/src/notes/html.ts:185-214` · key lines: 189, 204, 205, 209, 210
```ts
/** Результат sanitize-html — в каноничный HTML заметки. */
function canonical(clean: string): string {
  // sanitize-html пишет пустые элементы как `<br />`. В тексте и значениях атрибутов результата
  // `>` всегда экранирован (`&gt;`), поэтому « />» встречается только в конце тега.
  return trimNoteEdges(divsToLines(clean.replaceAll(' />', '>')))
}

/** Пробел по `\s` регулярных выражений: один символ — проверка за постоянное время. */
const SPACE = /\s/

/**
 * Края заметки без пробелов и `<br>`. Циклом, а не регуляркой с `$`: `/(?:\s|<br>)+$/` на
 * длинной серии пробелов или `<br>` внутри текста проверяет серию заново с каждого её символа —
 * время растёт квадратично (100 000 пробелов — минуты). Здесь каждый символ смотрится один раз.
 */
function trimNoteEdges(html: string): string {
  let start = 0
  let end = html.length
  while (start < end) {
    if (SPACE.test(html.charAt(start))) start += 1
    else if (end - start >= 4 && html.startsWith('<br>', start)) start += 4
    else break
  }
  while (end > start) {
    if (SPACE.test(html.charAt(end - 1))) end -= 1
    else if (end - start >= 4 && html.startsWith('<br>', end - 4)) end -= 4
    else break
  }
  return html.slice(start, end)
}
```
- Что делает: приводит результат sanitize-html к одному виду (`canonical` — общая для `sanitizeNoteHtml` и `sanitizeNoteInput`): `<br>` без косой черты, строки `div` — переносами (шаг 4), без `<br>` и пробелов по краям. Края обрезает `trimNoteEdges` — двумя циклами, с начала и с конца; каждый символ смотрится один раз.
- Почему здесь: done-пункт 1 требует, чтобы повторная очистка результата его не меняла. Замена ` />` безопасна, потому что `>` в тексте и значениях атрибутов результата всегда экранирован — это записано в комментарии на строках 187-188. Цикл вместо регулярки — находка max-review PR #237 (доработка по решению владельца 2026-12-06, «Результат» тикета): прежняя `/(?:\s|<br>)+$/` проверяла длинную серию пробелов или `<br>` внутри текста заново с каждого её символа.
- Без него: заметка, сохранённая сервером и затем прочитанная редактором, отличалась бы от себя после повторной очистки. С прежней регуляркой 100 000 пробелов посреди заметки (вход API — до 100 000 символов) занимали один вызов очистки на 84 с, а запись заметки вызывает очистку несколько раз.
- Требование: [Что сделать](../issues/45-formatted-notes.md#что-сделать), пункт 2; [Результат](../issues/45-formatted-notes.md#результат)
- Риски и пробелы test-ов: идемпотентность проверяется на всех примерах `html.test.ts`; случайных входов (property-based test) нет. Время — тесты «длинные серии пробелов и переносов — линейное время» с бюджетом 2 с: 100 000 пробелов, 25 000 `<br>` и 25 000 переносов простым текстом посреди заметки; прежняя регулярка роняет все три (84 с, 2,7 с и 5 с). Сама sanitize-html линейна, но тратит около 10 мкс на тег: 100 000 переносов простым текстом — около 1 с на проход очистки; это не квадратичность, и в этом раунде это не менялось.

## 4. Строки `div`: перенос между строками, пустая строка — одна

Code: `packages/shared/src/notes/html.ts:233-292` · key lines: 234, 243, 253, 262, 268
```ts
function divsToLines(html: string): string {
  if (!html.includes('<div')) return html
  let out = ''
  // На строке ещё нет видимого содержимого: начало заметки, после `<br>` или границы абзаца,
  // списка, цитаты. Пробелы и открывающие теги начертания (`<b>`) содержимым не считаются.
  let atLineStart = true
  // После последнего содержимого прошла граница `div`.
  let boundary = false
  // Граница `div` после содержимого той же строки — перенос перед следующим содержимым.
  const lineBreak = () => {
    if (boundary && !atLineStart) {
      out += '<br>'
      atLineStart = true
    }
    boundary = false
  }
  const parser = new Parser(
    {
      onopentag(name) {
        const raw = html.slice(parser.startIndex, parser.endIndex + 1)
        if (name === 'div') {
          boundary = true
        } else if (LINE_BLOCK_TAGS.has(name)) {
          out += raw
          atLineStart = true
          boundary = false
        } else {
          lineBreak()
          out += raw
          if (name === 'br') atLineStart = true
          else if (name === 'img') atLineStart = false
        }
      },
      ontext(text) {
        if (isHtmlSpace(text)) {
          if (!boundary) out += text
          return
        }
        lineBreak()
        out += text
        atLineStart = false
      },
      onclosetag(name, isImplied) {
        if (name === 'div') {
          boundary = true
          return
        }
        if (isImplied) return
        out += html.slice(parser.startIndex, parser.endIndex + 1)
        if (LINE_BLOCK_TAGS.has(name)) {
          atLineStart = true
          boundary = false
        }
      },
    },
    { decodeEntities: false },
  )
  parser.end(html)
  return out
}
```
- Что делает: переводит `div` очищенного HTML в `<br>` так, как браузер показывает строки: блок `div` — одна строка. Граница `div` (открытие или закрытие) ставит перенос только перед следующим видимым содержимым и только если на текущей строке уже что-то есть. Пустой `div` с `<br>` — одна пустая строка; пустой `div` без `<br>` и пробелы между блоками не видны. Абзацы, списки и цитата сами начинают строку — после них перенос не нужен. Разбор — тот же `htmlparser2`; теги и текст, кроме `div`, копируются из входа как есть (`decodeEntities: false`).
- Почему здесь: находка max-review PR #237 — Enter в contentEditable Chromium даёт `a<div><br></div><div>b</div>`, а прежнее правило «`div` → `<br>`» делало из него `a<br><br><br>b` (одна пустая строка становилась двумя), а из `<div>b</div>c` — `<br>bc`. Редактор (`note-dom.ts`, `readNoteHtml`) сохраняет через `sanitizeNoteHtml`, поэтому правка общей очистки чинит и его.
- Без него: каждая пустая строка, набранная в редакторе, после сохранения удваивалась бы, а строка перед текстом сливалась бы с ним.
- Требование: [Что сделать](../issues/45-formatted-notes.md#что-сделать), пункт 2; [Результат](../issues/45-formatted-notes.md#результат)
- Риски и пробелы test-ов: таблица «div — строка редактора» в `html.test.ts` (17 случаев, все с проверкой повторной очистки) и тест редактора «NoteEditor: строки (Enter)» в `note-editor.test.tsx`. Мутанты роняют тесты: прежнее «`div` → `<br>`» (10 случаев и оба теста редактора), «перенос при любой границе» (строка 243, 7 случаев), «`<br>` не начинает строку» (строка 262, 5 случаев), «пробелы между блоками остаются» (строка 268, 1 случай), «открывающий тег начертания — содержимое» (1 случай). Firefox и Safari пишут строки иначе (`<br>`, `<p>`); проверен только вид Chromium.

## 5. Вход заметки до очистки: простой текст или HTML в том виде, в каком его разберёт очистка

Code: `packages/shared/src/notes/html.ts:320-375` · key lines: 321, 326, 355, 357, 358, 359, 360, 363, 372, 373
```ts
const HTML_TAG = new RegExp(
  `<(?:${HTML_SIGN_TAGS.join('|')})(?:\\s[^<>]*)?/?>|</[a-z][a-z\\d]*\\s*>`,
  'i',
)

/** `&`, который не начинает ссылку на символ вида `&имя;`, `&#123;`, `&#x1F;`. */
const BARE_AMPERSAND = /&(?!(?:[a-z][a-z\d]*|#\d+|#x[\da-f]+);)/gi

/**
 * Наибольшая вложенность тегов HTML на входе заметки. В заметках редактора и Pipedrive она —
 * единицы (список в списке, жирное в ссылке), во вставке из Word — десятки. Глубже —
 * readNoteInput отклоняет вход до очистки.
 */
export const MAX_NOTE_DEPTH = 100

/** Вход заметки, разобранный до очистки (readNoteInput, readNoteHtml). */
export interface NoteInput {
  /**
   * Строка для sanitizeNoteInput: HTML входа в том виде, в каком его разбирает sanitize-html
   * (asSanitizeParses), или экранированный простой текст. Её же разобрал поиск картинок.
   */
  html: string
  /** Картинки файлов CRM во входе по порядку, без повторов: их проверяют по базе до очистки. */
  imageRefs: NoteImageRef[]
}

/**
 * Текст заметки, как его прислал клиент или сервис, — к очистке, без неё. Вход с тегом (HTML_TAG) —
 * HTML (readNoteHtml). Вход без тегов — текст: `<` и `>` экранируются, переносы строк — `<br>`,
 * одиночный `&` — `&amp;`, а ссылки на символы (`&lt;`, `&amp;`) остаются: так пишет редактор
 * однострочную заметку «a &lt; b». Цена: сервис, буквально написавший «&amp;», получит «&», как в
 * миграции 0057.
 */
export function readNoteInput(input: string): NoteInput | null {
  const text = input.trim()
  if (!HTML_TAG.test(text)) {
    const html = text
      .replace(BARE_AMPERSAND, '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replace(/\r\n|\r|\n/g, '<br>')
    return { html, imageRefs: [] }
  }
  return readNoteHtml(text)
}

/**
 * HTML до очистки: строка в том виде, в каком её разберёт sanitize-html (asSanitizeParses), и
 * картинки файлов CRM в ней — для проверки по базе до очистки. null — теги вложены глубже
 * MAX_NOTE_DEPTH: разбор останавливается на первом таком теге, и такой HTML не очищают.
 */
export function readNoteHtml(html: string): NoteInput | null {
  const parsed = asSanitizeParses(html)
  const imageRefs = collectImageRefs(parsed, MAX_NOTE_DEPTH)
  return imageRefs && { html: parsed, imageRefs }
}
```
- Что делает: HTML-ом считается только вход с целым открывающим тегом из белого списка (и `div`, `span`, `h1`–`h6`, которые очистка переводит в него) или с любым закрывающим тегом. Остальное — текст: `<` и `>` экранируются, переносы строк (`\r\n`, `\r`, `\n`) становятся `<br>`, одиночный `&` — `&amp;`, а ссылки на символы (`&lt;`, `&amp;`) остаются. HTML идёт в `readNoteHtml`: `asSanitizeParses` пишет `<![CDATA[` как `<!&#91;CDATA[` — так делает сама sanitize-html до разбора, — и эта строка уходит и в разбор глубины с поиском картинок (`collectImageRefs` с теми же настройками htmlparser2, `PARSER_OPTIONS`), и в очистку (шаг 6). Разбор останавливается на первом теге глубже `MAX_NOTE_DEPTH` (100) — тогда `null`, и вход не очищают.
- Почему здесь: пункт 3 тикета требует сохранять простой текст «с переносами строк в `<br>`, с экранированием `<`, `>`, `&`». Правило «только целый тег» — доработка после проверки PR: прежнее «любое `<буква`» превращало «if a<b then» сервиса в «if a». Ссылки на символы остаются, потому что редактор пишет однострочную заметку без тегов как «a &lt; b» (комментарий на строках 346-352). Разбор до очистки — находка второго max-review PR #237: «<b>»×33 333 уходил в пять очисток. Замена CDATA — находка проверки PR #237 (раунд 2): без неё htmlparser2 прятал в CDATA всё до `]]>` или конца входа, а очистка видела эти теги, и «<b>a</b><![CDATA[» с «<i>»×33 333 держал очистку 0,75–0,86 с. Вложенность считается только у HTML: простой текст вроде «List<Item>» тегами не считается.
- Без него: «if a<b then», записанный ключом API, молча терял бы конец текста; вход с глубокой вложенностью, в том числе спрятанной после `<![CDATA[`, доходил бы до очистки, квадратичной на глубине.
- Требование: [Что сделать](../issues/45-formatted-notes.md#что-сделать), пункт 3; [Результат](../issues/45-formatted-notes.md#результат)
- Риски и пробелы test-ов: правило «текст или HTML» зафиксировано таблицами в `html.test.ts` и записью ключом в `formatted.test.ts`. Тест-сверка в `html.test.ts`: на 24 обёртках (CDATA и `<![cdata[`, CDATA в `svg`, комментарии, `<!x`, `<?x`, сырой текст `script`, `style`, `textarea`, `title`, `xmp`, `noscript`, атрибуты с `<`, незакрытые теги, `svg`, `math`) для 99, 100 и 101 тега глубина разбора до очистки совпадает с глубиной, которую видят обработчики самой sanitize-html. Мутанты «без замены CDATA» и «разбор исходной строки» роняют сверку и тесты «<![CDATA[» с 33 330 тегами в `html.test.ts` и `formatted.test.ts`. Сверка держится за sanitize-html 2.18.2: в новой версии могут появиться другие замены входа — сверка их поймает, только если они попадут в её обёртки.

## 6. Очистка входа сама держит предел вложенности: содержимое `<iframe>` она разбирает ещё раз

Code: `packages/shared/src/notes/html.ts:154-183` · key lines: 166, 172, 174, 175, 178, 180
```ts
/**
 * Очистка входа заметки (readNoteInput) — sanitizeNoteHtml с пределом вложенности, одним запуском
 * sanitize-html. null — очистка дошла до тега глубже MAX_NOTE_DEPTH: она останавливается на нём,
 * и стек разбора не растёт дальше предела. Глубину считают обработчики onOpenTag и onCloseTag
 * самой sanitize-html — они видят ровно её разбор, включая повторный разбор содержимого
 * удалённого `<iframe>` как HTML (htmlparser2 читает его как сырой текст, и разбор до очистки
 * этой вложенности не видит).
 */
export function sanitizeNoteInput(
  input: NoteInput,
  options: SanitizeNoteOptions = {},
): string | null {
  let depth = 0
  try {
    const clean = sanitizeHtml(input.html, {
      ...(options.keepImage ? baseOptions(options.keepImage) : DEFAULT_OPTIONS),
      onOpenTag() {
        depth += 1
        if (depth > MAX_NOTE_DEPTH) throw new TooDeep()
      },
      onCloseTag() {
        depth -= 1
      },
    })
    return canonical(clean)
  } catch (error) {
    if (error instanceof TooDeep) return null
    throw error
  }
}
```
- Что делает: один запуск sanitize-html с теми же настройками, что у `sanitizeNoteHtml`, и обработчиками `onOpenTag`/`onCloseTag`: они считают глубину по событиям разбора самой sanitize-html и бросают `TooDeep` на 101-м уровне — очистка останавливается, функция отвечает `null`. Иначе результат приводится к каноничному виду (шаг 3).
- Почему здесь: проверка PR #237 (раунд 2) потребовала, чтобы разбор глубины видел ровно то, что очистка. Одно место, где очистка заходит глубже htmlparser2, нашлось в коде sanitize-html 2.18.2 (`index.js`, обработчик текста): содержимое удалённого `<iframe>` htmlparser2 читает как сырой текст, а sanitize-html разбирает его ещё раз как HTML, до 8 уровней `<iframe>`. Разбор до очистки (шаг 5) этой вложенности не видит; счёт в обработчиках самой очистки видит её по построению.
- Без него: «<iframe>» и «<b>»×33 330 проходили бы разбор до очистки (глубина 1) и держали очистку полсекунды и больше.
- Требование: [Результат](../issues/45-formatted-notes.md#результат) — раунд 2 проверки PR #237
- Риски и пробелы test-ов: мутант «без остановки в очистке» (строка 172) роняет 8 тестов: сверку на обёртках с `<iframe>` в `html.test.ts`, «<iframe>» с 33 330 тегами в `html.test.ts`, `formatted.test.ts` и `key-undo.test.ts`. Остановленная очистка — всё равно запуск sanitize-html: для «<iframe>» тест ждёт ровно один запуск. Исключение `TooDeep` проходит сквозь sanitize-html и её вложенный вызов для `<iframe>`; состояние у неё своё на каждый вызов, после исключения его никто не читает.

## 7. Сервер: картинка остаётся, только если это живой файл-картинка проекта той же записи

Code: `apps/api/src/notes/images.ts:30-58` · key lines: 35, 39, 46, 57
```ts
export async function findNoteImages(
  db: Kysely<Database>,
  projectId: string,
  refs: readonly NoteImageRef[],
): Promise<(ref: NoteImageRef) => boolean> {
  if (refs.length === 0) return () => false
  const rows = await db
    .selectFrom('file')
    .select(['id', 'deal_id', 'contact_id', 'organization_id'])
    .where('project_id', '=', projectId)
    .where(
      'id',
      'in',
      refs.map((ref) => ref.fileId),
    )
    .where('deleted_at', 'is', null)
    .where('content_type', 'in', IMAGE_TYPES)
    .execute()
  const found = new Set(
    rows.flatMap((row) =>
      (Object.keys(RECORD_COLUMN) as NoteImageRef['record'][])
        .filter((record) => row[RECORD_COLUMN[record]] !== null)
        .map((record) =>
          noteImageSrc({ record, recordId: row[RECORD_COLUMN[record]] ?? '', fileId: row.id }),
        ),
    ),
  )
  return (ref) => found.has(noteImageSrc(ref))
}
```
- Что делает: по путям картинок, собранным до очистки, одним запросом ищет файлы этого проекта, не в корзине, с типом картинки из `ALLOWED_TYPES` и отдаёт проверку для `keepImage`: `img` остаётся, только если путь совпадает с записью, к которой файл привязан. Без картинок база не читается. `filterNoteImages(db, projectId, html)` для переноса из Pipedrive — та же проверка и одна очистка; HTML глубже 100 тегов — `null`.
- Почему здесь: тикет требует экспортируемую `filterNoteImages(trx, projectId, html)` из `apps/api/src/notes/` (пункт 1а): её вызывает перенос `crm-pipedrive-sync/14`, который пишет заметки мимо API. Поиск до очистки — доработка второго max-review: раньше пути собирала `noteImageRefs` (очистка), а затем HTML очищался ещё раз с ответом базы. Условие на `project_id` стоит явно, потому что вызов владельцем таблиц обходит RLS (комментарий на строках 25-28).
- Без него: в заметку можно было бы вставить путь файла другого проекта или PDF как картинку; браузер другого пользователя запрашивал бы чужой файл.
- Требование: [Что сделать](../issues/45-formatted-notes.md#что-сделать), пункт 1а
- Риски и пробелы test-ов: мутанты «без `project_id`» (строка 39) и «без `content_type`» (строка 46) роняют `formatted.test.ts`. Пути собирает разбор входа, а решение принимает очистка: картинку, которую разбор не увидел, `keepImage` не найдёт, и очистка её удалит. Тип берётся из `file.content_type`, записанного загрузкой после проверки содержимого (`sniff.ts`); сам `sniff.ts` тикет не менял.

## 8. Одна цепочка для записи заметки и отката правки ключом: одна очистка, пределы — до, во время и сразу после неё

Code: `apps/api/src/notes/note-text.ts:22-34` · key lines: 27, 29, 30, 31, 32
```ts
export async function noteTextFromInput(
  db: Kysely<Database>,
  projectId: string,
  input: unknown,
): Promise<string | null> {
  if (typeof input !== 'string' || input.length > MAX_NOTE_INPUT_LENGTH) return null
  const read = readNoteInput(input)
  if (read === null) return null
  const keepImage = await findNoteImages(db, projectId, read.imageRefs)
  const html = sanitizeNoteInput(read, { keepImage })
  if (html === null || html.length > MAX_NOTE_LENGTH || isCleanNoteEmpty(html)) return null
  return html
}
```
- Что делает: по порядку — длина входа (100 000, `MAX_NOTE_INPUT_LENGTH`), разбор до очистки (шаг 5: глубже 100 тегов — отказ), поиск картинок в базе (шаг 7), одна очистка `sanitizeNoteInput` с ответом базы и тем же пределом (шаг 6), длина очищенного HTML (20 000, `MAX_NOTE_LENGTH`) и пустота — `isCleanNoteEmpty` только разбирает результат, не очищая его снова. `null` — ввод не годится. Маршрут заметок (`notes.ts`, `readText`: `POST`, `PATCH`, `PUT`) отвечает на `null` `400 INVALID_NOTE`, откат правки ключом (`history/key-undo/parts.ts`) — отказом поля `INVALID_VALUE`.
- Почему здесь: находка Act on второго max-review PR #237 — пять синхронных очисток до проверки предела 20 000 — и Consider (1), взятый оркестратором: запись и откат держали две копии цепочки «очистка → картинки → пустота», и в откате уже не было предела 20 000. Пункт 3 тикета — «каждая запись текста заметки проходит `sanitizeNoteHtml` до проверки длины; пустая после очистки — `400 INVALID_NOTE`». Сырой предел 100 000 — решение оркестратора по раннему обзору.
- Без него: запись «<b>»×33 333 держала бы API 12–15 с; откат ключом вернул бы в заметку прежний текст длиннее 20 000 символов; две копии цепочки снова разошлись бы.
- Требование: [Что сделать](../issues/45-formatted-notes.md#что-сделать), пункт 3; [Результат](../issues/45-formatted-notes.md#результат)
- Риски и пробелы test-ов: `formatted.test.ts` считает запуски sanitize-html (мок по пути пакета у `@alpi/shared`): запись с картинкой проекта и чужой, правка простым текстом и пустая заметка — по одному запуску; «<b>»×33 333 и «<![CDATA[» с 33 330 тегами — ни одного; «<iframe>» с 33 330 тегами — один, остановленный. `key-undo.test.ts` проверяет те же входы откатом. Мутанты роняют тесты: «пустота через `isNoteEmpty`», «очистка дважды», «без предела 20 000», «откат прежней цепочкой». Цена: откат ключом отклоняет прежний текст длиннее 20 000 после очистки — старая заметка простым текстом, выросшая при экранировании, откатом не вернётся. Худший оставшийся вход: 100 КБ простого текста из «<» — после экранирования 250 000 символов, одна очистка, 0,4–0,7 с.

## 9. Миграция 0057: старые заметки — в HTML, предел в базе — 100 000

Code: `packages/db/migrations/0057_note_html.ts:32-43` · key lines: 33, 37, 38, 40, 41
```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  await setLengthLimit(db, 100_000)
  await sql`
    update note
    set text = regexp_replace(
      replace(replace(replace(text, '&', '&amp;'), '<', '&lt;'), '>', '&gt;'),
      '\r\n|\r|\n', '<br>', 'g'
    )
    where replace(text, '<br>', '') ~ '[<>\r\n]'
      or regexp_replace(text, '&(amp|lt|gt);', '', 'g') like '%&%'
  `.execute(db)
}
```
- Что делает: поднимает проверку `note_text_check` до 100 000 символов, затем экранирует `&`, `<`, `>` и заменяет переносы строк на `<br>`. Условие `where` пропускает строки, уже переведённые раньше, — повторный запуск ничего не меняет.
- Почему здесь: пункт 4 тикета; номер 0052 выдан брифом, после rebase на main с 0053 и выданным тикету 47 номером 0054 — перенумерован в 0055, после rebase на main с `0056_view_setting_kanban_view` — в 0057: Kysely применяет миграции строго по порядку имени и не примет 0055 после уже применённой 0056. Предел 100 000 — решение оркестратора: после экранирования заметка бывает длиннее 20 000, а терять или обрезать её нельзя (комментарий на строках 12-15). `down` возвращает 20 000, только если все заметки влезают, иначе падает с понятной ошибкой.
- Без него: старые заметки с `<` показывались бы как разметка или теряли бы текст, переносы строк слились бы.
- Требование: [Что сделать](../issues/45-formatted-notes.md#что-сделать), пункт 4
- Риски и пробелы test-ов: мутант предела (строка 33) роняет `html-migration.test.ts`. Цена условия идемпотентности: старая заметка, буквально написанная как «&amp;», покажется как «&». Миграция на копии рабочей базы не прогонялась.

## 10. Показ: элементы React из белого списка, без `dangerouslySetInnerHTML`

Code: `apps/web/src/components/note-editor/note-html.tsx:74-94` · key lines: 76, 83, 90, 93
```tsx
  if (tag === 'a') {
    const href = element.getAttribute('href') ?? undefined
    if (!isSafeNoteLink(href)) return <span key={key}>{children}</span>
    return (
      <a
        key={key}
        className="note-html__link"
        href={href}
        target="_blank"
        rel="noopener noreferrer nofollow"
      >
        {children}
      </a>
    )
  }
  if (tag === 'img') {
    const ref = parseNoteImageSrc(element.getAttribute('src') ?? '')
    return ref ? (
      <NoteImage key={key} imageRef={ref} alt={element.getAttribute('alt') ?? ''} images={images} />
    ) : null
  }
```
- Что делает: текст заметки ещё раз очищается и разбирается DOMParser (в документе без окна картинки не грузятся); ссылка с безопасным адресом открывается в новой вкладке с `rel="noopener noreferrer nofollow"`, иначе остаётся текстом; `img` с путём файла CRM становится превью, любой другой — ничем.
- Почему здесь: тикет называет `apps/web/src/components/note-editor/**` и `timeline.tsx` (раздел «Where in code»); пункт 6 тикета требует второй очистки на клиенте и показа без `dangerouslySetInnerHTML` с неочищенной строкой. Элементы React вместо `dangerouslySetInnerHTML` вообще — выбор этого тикета (комментарий файла, строки 14-21).
- Без него: заметка, записанная в базу мимо API (перенос, ручная правка), показывалась бы без очистки.
- Требование: [Что сделать](../issues/45-formatted-notes.md#что-сделать), пункты 1, 1а, 6
- Риски и пробелы test-ов: мутант `rel` (строка 83) роняет `timeline-notes.test.tsx`. «Фокус» не тронут: заметок в нём нет до тикета 32, его часть done-пункта 4 не проверена.

## 11. Превью: файл грузится запросом API, тип проверяется ещё раз

Code: `apps/web/src/components/note-editor/note-image.ts:24-35` · key lines: 30, 31
```ts
export async function loadPreview(
  images: Pick<NoteImages, 'load'> | undefined,
  ref: NoteImageRef,
): Promise<string | null> {
  if (!images) return null
  try {
    const blob = await images.load(ref)
    return isNoteImageType(blob.type) ? URL.createObjectURL(blob) : null
  } catch {
    return null
  }
}
```
- Что делает: берёт содержимое файла через `images.load` (клиент API с заголовком проекта) и показывает адрес `blob:`, только если тип полученного файла — JPEG, PNG, WebP или GIF; ошибка или другой тип — подпись «Зображення недоступне».
- Почему здесь: путь `/v1/...` в `src` браузер напрямую открыть не может: файлы требуют заголовок `X-Project-Id`, а веб-клиент ходит в `/api/v1` (это видно в diff, `timeline.tsx`, `useNoteImages`). Проверка типа — пункт 1а (SVG не картинка заметки).
- Без него: SVG, подложенный как содержимое файла, показался бы картинкой; удалённый файл оставил бы сломанную картинку без подписи.
- Требование: [Что сделать](../issues/45-formatted-notes.md#что-сделать), пункт 1а
- Риски и пробелы test-ов: мутант проверки типа (строка 31) роняет `timeline-notes.test.tsx` (тест «SVG в содержимом файла»).

## 12. Редактор: всё вставленное проходит ту же очистку, картинки — без адреса

Code: `apps/web/src/components/note-editor/note-dom.ts:14-21` · key lines: 15, 17, 18
```ts
/** Узлы очищенного `html` для вставки в документ `target`; картинки — без адреса. */
export function noteNodes(html: string, target: Document = document): Node[] {
  const doc = new DOMParser().parseFromString(sanitizeNoteHtml(html), 'text/html')
  for (const image of doc.body.querySelectorAll('img')) {
    image.setAttribute(SRC_ATTRIBUTE, image.getAttribute('src') ?? '')
    image.removeAttribute('src')
  }
  return [...doc.body.childNodes].map((node) => target.importNode(node, true))
```
- Что делает: любой HTML для редактора — начальный текст, вставка из буфера, перетаскивание — очищается и разбирается в документе без окна; путь файла CRM уходит из `src` в `data-note-src`, так что браузер не запрашивает его до превью.
- Почему здесь: пункт 5 тикета (вставка из буфера очищается); вставка в `note-editor.tsx` (`onPaste`, `onDrop`) вызывает `noteNodes`. Обратно `readNoteHtml` возвращает путь в `src` и снова очищает — то же, что сохранит сервер.
- Без него: вставленный из буфера `<img src="https://…" onerror>` или `<script>` попал бы в живой документ страницы ещё до сохранения.
- Требование: [Что сделать](../issues/45-formatted-notes.md#что-сделать), пункт 5
- Риски и пробелы test-ов: вставка проверена в happy-dom (`note-editor.test.tsx`); в настоящем браузере — только на скриншотах, без вставки из буфера.

## 13. Что сознательно не меняли

- «Фокус» (`focus.tsx`): заметок в нём нет до тикета 32 — решение оркестратора.
- История правки ключом хранит очищенный HTML, а не `noteToPlainText`, как написано в пункте 3 тикета: так откат возвращает форматирование. Решение оркестратора, в «Результате» с пометкой «подтвердить».
- Тип столбца `note.text` и `schema.ts`: столбец остаётся `text`.
- Строки истории (`change_log`) до 0057 миграция не переводит: их нормализует откат (шаг 8).
- Находки второго max-review вне доработки (решение оркестратора): текст с переводом строки и тегом белого списка считается HTML, и переводы строк теряются (`html.ts`, `readNoteInput`); повторы констант (`MAX_IMAGE_BYTES`, `NOTE_IMAGE_TYPES`, `NEW_LINE_TAGS` и `LINE_BLOCK_TAGS`), экранирование простого текста в двух местах; проп `disabled` и одинаковая развилка вставки и перетаскивания в `note-editor.tsx`.
- Предел входа 100 000 (`MAX_NOTE_INPUT_LENGTH`) не снижен: владелец предложил предел вложенности или входа, предела вложенности хватило.
- `apps/api/src/files/sniff.ts`: только читается (`ALLOWED_TYPES`).
- Название заметки в корзине (`apps/api/src/trash/routes.ts`, `noteTrashTitle`) — доработка после красного CI: оно строилось из сырого `note.text` и показало бы `<br>` и `&lt;`; теперь — `noteToPlainText`, пробелы в один, первые 120 символов (кодовых точек). Других мест, где из `note.text` делается текст для людей, нет: лента и правка показывают HTML, названия истории, журнал, уведомления и поиск текст заметок не берут.
- Чтение в корзине первых 4000 символов вместо всего `note.text` (предложение проверки, необязательное): не сделано. Обрезка HTML по смещению режет тег или ссылку на символ, а разницы в названии тест не увидит; цена — до 100 000 символов на заметку на странице корзины.
- Значки кнопок «Посилання» и «Зображення» — inline SVG (`note-editor-icons.tsx`) вместо эмодзи: дизайн-система запрещает эмодзи (`docs/design/actum-design-system.md`, «Иконки интерфейса»).

## 14. Как проверено

- `pnpm vitest run packages/shared/src/notes/html.test.ts` — 102 теста, exit 0.
- `pnpm vitest run apps/api/src/notes/formatted.test.ts` — 12 тестов, exit 0.
- `pnpm vitest run apps/api/src/trash/attached.test.ts apps/api/src/trash/wiring.test.ts` — 19 тестов, exit 0; мутанты «сырой текст в названии» и «обрезка по UTF-16» роняют `attached.test.ts`.
- `pnpm vitest run apps/web/src/components/note-editor/note-editor.test.tsx` — 19 тестов, exit 0; мутанты «эмодзи вместо значка» роняют его.
- `pnpm vitest run apps/api/src/notes/` — exit 0; `apps/api/src/notes/migration.test.ts` под общей нагрузкой падал по таймауту 30 с, отдельно — exit 0.
- `pnpm vitest run apps/api/src/history/key-undo/key-undo.test.ts` — 30 тестов, exit 0.
- `pnpm vitest run packages/db/src/project-isolation.test.ts` — 63 теста, exit 0.
- `pnpm vitest run` по `note-editor`, папке `timeline`, `deal-card-page.test.tsx`, `contact-card-page.test.tsx` и `i18n.test.ts` — 162 теста, exit 0.
- `pnpm --filter @alpi/web build` — exit 0. `gate fast` (lint и typecheck) — exit 0.
- Скриншоты светлой и тёмной темы 1440 px на стенде e2e: внешних запросов нет, внешняя картинка и скрипт удалены, удалённый файл — «Зображення недоступне».
- Мутанты (10): 9 роняют тесты, выжил `allowProtocolRelative: true` (дублирующий слой).
- Доработка после max-review (2026-12-06): `pnpm vitest run packages/shared/src/notes/html.test.ts` — 124 теста, exit 0; `pnpm vitest run apps/web/src/components/note-editor/note-editor.test.tsx` — 21 тест, exit 0; `formatted.test.ts`, `key-undo.test.ts`, `project-isolation.test.ts`, `deal-card-page.test.tsx` — exit 0 (под общей нагрузкой машины часть падала по таймауту, отдельно — зелёные). Мутанты обеих находок (6) роняют тесты, шаги 3 и 4.
- Доработка после второго max-review (2026-12-06): `pnpm vitest run packages/shared/src/notes/html.test.ts apps/api/src/notes/formatted.test.ts apps/api/src/notes/html-migration.test.ts apps/api/src/history/key-undo/key-undo.test.ts` — 183 теста, exit 0; `pnpm vitest run` по `timeline-notes.test.tsx`, `note-editor.test.tsx`, `trash/attached.test.ts`, `project-isolation.test.ts`, `deal-lost-field-codes.test.ts` — 115 тестов, exit 0; `gate fast` (lint и typecheck) — exit 0. Мутанты (7) роняют тесты: без остановки разбора, пустота через `isNoteEmpty`, очистка дважды, без предела 20 000, разбор и простого текста, `keepImage` не передан, откат прежней цепочкой — шаги 5–8.
- Раунд 2 (проверка PR #237: CDATA и `<iframe>`): `pnpm vitest run packages/shared/src/notes/html.test.ts apps/api/src/notes/formatted.test.ts apps/api/src/notes/html-migration.test.ts apps/api/src/history/key-undo/key-undo.test.ts apps/web/src/components/timeline/timeline-notes.test.tsx apps/web/src/components/note-editor/note-editor.test.tsx apps/api/src/trash/attached.test.ts` — 376 тестов, exit 0; `gate fast` — exit 0. Мутанты (3) роняют тесты: без замены CDATA, разбор исходной строки, без остановки в очистке — шаги 5 и 6.

## Проверить себя

1. Почему сервер проверяет картинку по базе, хотя очистка уже оставляет только путь файла CRM?
   - Ответ: путь можно написать руками — файл другого проекта, удалённый или PDF. `findNoteImages` оставляет `img`, только если файл этого проекта, не в корзине, с типом картинки и привязан к записи из пути.
   - Строки: `apps/api/src/notes/images.ts:30-58`
2. Почему «<b>»×33 333 теперь отклоняется за миллисекунды, хотя предел 20 000 по-прежнему проверяется только у очищенного HTML?
   - Ответ: до очистки идёт разбор, который останавливается на первом теге глубже 100, — вход отклоняется, не дойдя до очистки. Очистка остаётся одна, а пустота проверяется разбором результата, не второй очисткой.
   - Строки: `apps/api/src/notes/note-text.ts:22-34`
3. Зачем предел вложенности держит и сама очистка, если разбор до неё уже отклоняет глубокий HTML?
   - Ответ: содержимое удалённого `<iframe>` htmlparser2 читает как текст, и разбор до очистки видит глубину 1, а sanitize-html разбирает это содержимое ещё раз как HTML. Счёт в её обработчиках `onOpenTag`/`onCloseTag` видит этот второй разбор и останавливает очистку на 101-м уровне.
   - Строки: `packages/shared/src/notes/html.ts:154-183`
4. Почему повторный запуск миграции 0057 не экранирует `&amp;` второй раз?
   - Ответ: условие `where` берёт только строки с `<`, `>` или переносом (кроме `<br>`) или с `&`, который не начинает `&amp;`, `&lt;`, `&gt;`. Переведённая строка этому условию не отвечает.
   - Строки: `packages/db/migrations/0057_note_html.ts:32-43`

## 15. Что нашёл review и что осталось

> VERIFIED
> Noted: html.test.ts:465 [low] — эталон сверки sanitizerDepth запускает sanitize-html с её белым списком, а не с нашим; для глубины это не важно (повторный разбор iframe зависит только от discard); stories/45-formatted-notes.md:254 [low] — число упавших тестов мутанта «без остановки в очистке» неточно; откат ключом покрывает 2 из 3 входов с CDATA и iframe (нет `<b>a</b><![CDATA[` + `<i>`×33 330 в key-undo.test.ts, он есть в formatted.test.ts)
> Noted: остановка TooDeep безопасна — onOpenTag/onCloseTag вне try библиотеки, catch в html.ts:180 даёт 400, обрезанного сохранения нет; соседние и вложенные iframe — линейно, до 0,25 с на 100 000 символов
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 81460
