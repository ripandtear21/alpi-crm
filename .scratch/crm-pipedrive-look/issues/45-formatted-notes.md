# Заметки с форматированием, как в Pipedrive: хранение безопасного HTML, очистка, редактор, показ и превью картинок из файлов CRM

Type: task
Status: done 2026-12-06T23:01Z
PR: #237
Branch: crm-pipedrive-look/45
Risk: high
Blocked by: 02, 33
Source: решение владельца 2026-12-04 (ответ C: «заметки — с форматированием, как в Pipedrive, не простой текст; перенесённые из Pipedrive заметки показывать с форматированием»; закрывает вопрос 2 спецификации `crm-integrations-api`); .scratch/crm-pipedrive-look/spec.md («Модель данных» — формат заметок; «Решения при внесении ответов — подтверждены владельцем 2026-12-04» — набор тегов); решение владельца 2026-12-04 «как в Pipedrive» — картинки в заметках показываются превью, только из файлов CRM (загруженных или перенесённых), внешние адреса картинок не загружаются; docs/research/pipedrive-screens.md (§3.4 — текст заметки: ссылки синие, картинки превью); после 02 (тот же `apps/api/src/notes/**` и миграция) и 33 (тот же `components/timeline/timeline.tsx`); функцию очистки этого тикета берёт перенос заметок `crm-pipedrive-sync/14` (эпик идёт после этого)

## Что сделать

Сейчас заметка — простой текст до 20 000 символов (`note.text`, `apps/api/src/notes/notes.ts:126-133`), очистки HTML в проекте нет.

1. **Формат хранения.** `note.text` хранит безопасное подмножество HTML. Белый список (общий для сервера и браузера): `p`, `br`, `b`/`strong`, `i`/`em`, `u`, `s`/`strike`, `ul`, `ol`, `li`, `blockquote`, `a` (только `href` со схемами `http`, `https`, `mailto`, `tel`). Всё остальное — теги, атрибуты, `style`, `class`, обработчики `on*`, `javascript:`/`data:` в ссылках, `script`, `iframe`, `object`, `svg`, внешние ресурсы и `img`, кроме описанного в пункте 1а, — удаляется, текст внутри разрешённых родителей остаётся. У ссылок при показе — `rel="noopener noreferrer nofollow"` и `target="_blank"`. Предел — 20 000 символов очищенного HTML, как сейчас (отменено 2026-12-24, 13.0.5, тикет crm-deals/24: до 100 000, таблицы сохраняются).
1а. **Картинки — превью, только из файлов CRM** (решение владельца 2026-12-04: «как в Pipedrive», безопасно). `img` остаётся, только если `src` — относительный путь файла CRM `/v1/{deals|contacts|organizations}/<uuid>/files/<uuid>` (маршрут скачивания `apps/api/src/files/files.ts`); из атрибутов — только `src` и `alt`. `img` с любым другим адресом — `http:`, `https:`, `//хост`, `data:`, `blob:`, путь вне `/v1/…/files/…` — удаляется целиком: внешние адреса картинок браузер не запрашивает. Сервер при записи дополнительно проверяет, что файл есть в проекте заметки и его тип — картинка из `ALLOWED_TYPES` (`apps/api/src/files/sniff.ts`: JPEG, PNG, WebP, GIF; SVG там нет); иначе `img` удаляется. Эта проверка — экспортируемая функция `filterNoteImages(trx, projectId, html)` из `apps/api/src/notes/` (маршрут заметок вызывает её, её же вызывает синхронизация `crm-pipedrive-sync/14`, которая пишет заметки мимо API).
2. **Очистка — `packages/shared/src/notes/html.ts` (новое):** `sanitizeNoteHtml(html)` по белому списку и `noteToPlainText(html)` (для истории, журнала, уведомлений, подсказок и поиска, где нужен текст). Библиотека очистки по белому списку, работающая и в Node, и в браузере, — выбор с обоснованием в «Результат»; своего разбора HTML регулярными выражениями нет. Экспорт — `packages/shared/src/index.ts`.
3. **Сервер.** Каждая запись текста заметки (`POST`, `PATCH` сессией и ключом API в `apps/api/src/notes/notes.ts`) проходит `sanitizeNoteHtml` до проверки длины; пустая после очистки — `400 INVALID_NOTE`. Простой текст без тегов (так пишут сервисы и старые клиенты) сохраняется как текст с переносами строк в `<br>`, с экранированием `<`, `>`, `&`. История правки ключом («прежний текст → новый», `notes.ts:47`) и журнал пишут `noteToPlainText`. OpenAPI: `text` — «HTML из белого списка, очищается сервером».
4. **Миграция** (следующий свободный номер): существующие заметки переводятся в новый формат — экранирование и переносы строк в `<br>`; повторный запуск ничего не меняет.
5. **Редактор** `apps/web/src/components/note-editor/**` (новое): поле с панелью — жирный, курсив, подчёркнутый, зачёркнутый, маркированный и нумерованный список, ссылка; клавиши Ctrl/⌘+B, I, U; вставка из буфера проходит ту же очистку. Кнопка «Картинка», вставка картинки из буфера и перетаскивание файла картинки: файл загружается файлом записи заметки (существующий `POST /v1/<раздел>/<id>/files`), в текст вставляется `img` с путём этого файла. Набор кнопок сверить с нашим Pipedrive в `crm-build/17`. Редактор используют поле заметки в «Історії» и «Змінити» (`timeline.tsx`), «Змінити» в «Фокусі» (`focus.tsx`, тикет 32) и окно заметки в быстром добавлении (тикет 21).
6. **Показ** в «Історії» и «Фокусі»: форматированный текст через `sanitizeNoteHtml` ещё раз на клиенте (вторая линия защиты), без `dangerouslySetInnerHTML` с неочищенной строкой; ссылки синие, как в Pipedrive; списки и абзацы — по дизайн-системе. Картинка — превью, как в Pipedrive: по ширине ленты, высота не больше 240 px, нажатие открывает файл в новой вкладке; файл удалён или недоступен — вместо превью подпись «Зображення недоступне», без битой иконки.
7. Переводы — `timeline`.

## Where in code

- новая миграция в `packages/db/migrations/` (только данные `note.text`)
- `packages/shared/src/notes/**` (новое), `packages/shared/src/index.ts`, `package.json` пакета, где подключается библиотека очистки, и `pnpm-lock.yaml`
- `apps/api/src/notes/**` (проверка файлов картинок; читает `apps/api/src/files/sniff.ts` — не правит)
- `apps/web/src/components/note-editor/**` (новое)
- `apps/web/src/components/timeline/timeline.tsx`, `focus.tsx`, `timeline.css`
- `apps/web/src/locales/{uk,ru}/timeline.json`
- тесты рядом

## Done when

- [ ] **Тест очистки HTML** (`packages/shared/src/notes/html.test.ts`, Vitest): `<script>`, `<iframe>`, `<svg onload>`, `<img src onerror>`, атрибуты `on*`, `style`, ссылки `javascript:` и `data:` — удаляются; `b`, `i`, `u`, `s`, списки, абзацы, цитата и ссылка `https` — сохраняются; текст внутри удалённых тегов, кроме `script` и `style`, — остаётся; повторная очистка результата его не меняет.
  - evidence: test-run pass · `pnpm vitest run packages/shared/src/notes/html.test.ts` exit 0 · mac - · 24736550981cbed4163a20ef1f039a0bb6c4db36
  - evidence: test-run pass · `pnpm vitest run packages/shared/src/notes/html.test.ts` exit 0 · mac - · 781e5f24d995dcc7d9ca367c02ef48407269223c
  - evidence: test-run pass · `pnpm vitest run packages/shared/src/notes/html.test.ts` exit 0 · mac - · a75b464cb7bbd9f4dd77d4002835e3db9671fa31
  - evidence: test-run pass · `pnpm vitest run packages/shared/src/notes/html.test.ts` exit 0 · mac - · c5fb88326262d0a908fda20d90e7cdbeaaa73a95
  - evidence: review pass · PR #237 · - - · 0813b0aa07920b7836816cc2ddf57616be4e697b
- [ ] Тест API на embedded PostgreSQL: сессия и ключ API пишут заметку с `<b>` и `<script>` — в ответе и в базе `<b>` есть, `<script>` нет; простой текст с `<` и переносами сохраняется экранированным с `<br>`; пустая после очистки — `400 INVALID_NOTE`; 20 001 символ после очистки — `400`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/notes/formatted.test.ts` exit 0 · mac - · 24736550981cbed4163a20ef1f039a0bb6c4db36
  - evidence: test-run pass · `pnpm vitest run apps/api/src/notes/formatted.test.ts` exit 0 · mac - · 781e5f24d995dcc7d9ca367c02ef48407269223c
  - evidence: test-run pass · `pnpm vitest run apps/api/src/notes/formatted.test.ts apps/api/src/history/key-undo/key-undo.test.ts` exit 0 · mac - · a75b464cb7bbd9f4dd77d4002835e3db9671fa31
  - evidence: test-run pass · `pnpm vitest run apps/api/src/notes/formatted.test.ts apps/api/src/history/key-undo/key-undo.test.ts` exit 0 · mac - · c5fb88326262d0a908fda20d90e7cdbeaaa73a95
  - evidence: review pass · PR #237 · - - · 0813b0aa07920b7836816cc2ddf57616be4e697b
- [ ] Тест миграции: старая заметка «a < b\nc» после миграции — `a &lt; b<br>c`; повторный запуск ничего не меняет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/notes/html-migration.test.ts` exit 0 · mac - · 24736550981cbed4163a20ef1f039a0bb6c4db36
  - evidence: test-run pass · `pnpm vitest run --no-file-parallelism apps/api/src/notes/html-migration.test.ts` exit 0 · mac - · 781e5f24d995dcc7d9ca367c02ef48407269223c
  - evidence: test-run pass · `pnpm vitest run --no-file-parallelism apps/api/src/notes/html-migration.test.ts` exit 0 · mac - · a59ac688d92a637c5c42dc336c7c5737611d6ebd
  - evidence: test-run pass · `pnpm vitest run apps/api/src/notes/html-migration.test.ts` exit 0 · mac - · a75b464cb7bbd9f4dd77d4002835e3db9671fa31
  - evidence: test-run pass · `pnpm vitest run apps/api/src/notes/html-migration.test.ts` exit 0 · mac - · c5fb88326262d0a908fda20d90e7cdbeaaa73a95
  - evidence: review pass · PR #237 · - - · 0813b0aa07920b7836816cc2ddf57616be4e697b
- [ ] Тест ленты и «Фокуса»: жирный, список и ссылка показываются форматированными; ссылка открывается в новой вкладке с `rel="noopener noreferrer nofollow"`; строка с `<img onerror>`, подложенная в фейк API, не исполняется и не показывается.
- [ ] **Тест картинок** (очистка, Vitest): `<img src="/v1/deals/<uuid>/files/<uuid>" alt="x" onerror="…">` — остаётся с `src` и `alt`, без `onerror`; `img` с `https://example.com/a.png`, `//example.com/a.png`, `data:image/png;base64,…`, `javascript:` — удаляется.
  - evidence: test-run pass · `pnpm vitest run packages/shared/src/notes/html.test.ts` exit 0 · mac - · 24736550981cbed4163a20ef1f039a0bb6c4db36
  - evidence: test-run pass · `pnpm vitest run packages/shared/src/notes/html.test.ts` exit 0 · mac - · 781e5f24d995dcc7d9ca367c02ef48407269223c
  - evidence: test-run pass · `pnpm vitest run packages/shared/src/notes/html.test.ts` exit 0 · mac - · a75b464cb7bbd9f4dd77d4002835e3db9671fa31
  - evidence: test-run pass · `pnpm vitest run packages/shared/src/notes/html.test.ts` exit 0 · mac - · c5fb88326262d0a908fda20d90e7cdbeaaa73a95
  - evidence: review pass · PR #237 · - - · 0813b0aa07920b7836816cc2ddf57616be4e697b
- [ ] Тест API на embedded PostgreSQL: заметка с картинкой из файла сделки этого проекта — `img` сохранён; с путём файла другого проекта, несуществующего файла или файла не-картинки (PDF) — `img` удалён, остальной текст сохранён. Тот же случай — прямым вызовом `filterNoteImages`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/notes/formatted.test.ts` exit 0 · mac - · 24736550981cbed4163a20ef1f039a0bb6c4db36
  - evidence: test-run pass · `pnpm vitest run apps/api/src/notes/formatted.test.ts` exit 0 · mac - · 781e5f24d995dcc7d9ca367c02ef48407269223c
  - evidence: test-run pass · `pnpm vitest run apps/api/src/notes/formatted.test.ts` exit 0 · mac - · a75b464cb7bbd9f4dd77d4002835e3db9671fa31
  - evidence: test-run pass · `pnpm vitest run apps/api/src/notes/formatted.test.ts` exit 0 · mac - · c5fb88326262d0a908fda20d90e7cdbeaaa73a95
  - evidence: review pass · PR #237 · - - · 0813b0aa07920b7836816cc2ddf57616be4e697b
- [ ] Тест ленты: картинка из нашего файла показана превью и открывается в новой вкладке; заметка с внешним адресом картинки, подложенная в фейк API мимо сервера, — превью нет и запроса к внешнему адресу нет (проверка — перехват `fetch`/загрузок картинок в тесте или Playwright `page.on('request')`); удалённый файл — подпись «Зображення недоступне».
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/timeline/timeline-notes.test.tsx` exit 0 · mac - · 24736550981cbed4163a20ef1f039a0bb6c4db36
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/timeline/timeline-notes.test.tsx` exit 0 · mac - · 781e5f24d995dcc7d9ca367c02ef48407269223c
  - evidence: review pass · PR #237 · - - · 0813b0aa07920b7836816cc2ddf57616be4e697b
- [ ] Тест редактора: кнопки и клавиши ставят жирный, курсив, список, ссылку; вставка HTML с `<script>` из буфера — без скрипта; вставка картинки из буфера загружает файл записи и вставляет превью; вставка HTML с внешней `<img src="https://…">` — картинка удалена.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/note-editor/note-editor.test.tsx` exit 0 · mac - · 24736550981cbed4163a20ef1f039a0bb6c4db36
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/note-editor/note-editor.test.tsx` exit 0 · mac - · 781e5f24d995dcc7d9ca367c02ef48407269223c
  - evidence: review pass · PR #237 · - - · 0813b0aa07920b7836816cc2ddf57616be4e697b
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/note-editor/note-editor.test.tsx apps/web/src/components/timeline/timeline-notes.test.tsx` exit 0 · mac - · 24736550981cbed4163a20ef1f039a0bb6c4db36
  - evidence: review pass · PR #237 · - - · 0813b0aa07920b7836816cc2ddf57616be4e697b
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · 24736550981cbed4163a20ef1f039a0bb6c4db36
  - evidence: review pass · PR #237 · - - · 0813b0aa07920b7836816cc2ddf57616be4e697b
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47710618728 · ci - · 0813b0aa07920b7836816cc2ddf57616be4e697b

Проверка: max-review и линза безопасности (`security`) — хранимый HTML от пользователей, ключей API и Pipedrive (XSS), белый список, вставка из буфера, картинки — только из файлов CRM своего проекта, без внешних запросов.

## Результат

**Библиотека очистки — `sanitize-html` 2.18.2** (разбор — `htmlparser2` 12.0.0, он же подключён напрямую для `noteToPlainText` и `noteImageRefs`), в `packages/shared/package.json`. Почему: белый список тегов, атрибутов и схем адресов из коробки, работает одинаково в Node и в браузере без DOM; DOMPurify в Node требует jsdom, а под happy-dom в тестах клиента ненадёжен; js-xss не экранирует `&` в тексте. Своего разбора HTML нет; регулярные выражения — только для пути файла CRM и выбора «простой текст или HTML» в `noteHtmlFromInput`, после которого очистка идёт в обоих случаях. Дополнительно к библиотеке: ссылка остаётся, только если `new URL(href)` даёт схему `http:`, `https:`, `mailto:` или `tel:` (относительные, `//хост`, `java\tscript:` — без `href`); `div` — строка (строки редактора браузера и Pipedrive): перенос `<br>` между соседними строками, пустой `div` с `<br>` — одна пустая строка, `h1`–`h6` → `p`; канон — `<br>` без косой черты, переносы по краям убраны.

Сделано:
- `packages/shared/src/notes/html.ts` — `sanitizeNoteHtml(html, { keepImage })`, `readNoteInput`, `readNoteHtml`, `sanitizeNoteInput`, `MAX_NOTE_DEPTH`, `noteHtmlFromInput`, `plainTextToNoteHtml`, `noteToPlainText`, `isNoteEmpty`, `isCleanNoteEmpty`, `isSafeNoteLink`, `noteImageSrc`, `parseNoteImageSrc`, `noteImageRefs`.
- `apps/api/src/notes/images.ts` — `findNoteImages(db, projectId, refs)` и `filterNoteImages(db, projectId, html)`: `img` остаётся, только если файл живой, в проекте, привязан к записи из пути и его тип — картинка из `ALLOWED_TYPES` (`files/sniff.ts`, без SVG).
- `apps/api/src/notes/note-text.ts` — `noteTextFromInput(db, projectId, input)`: одна цепочка для записи заметки и отката правки ключом.
- `apps/api/src/notes/notes.ts` — `POST`, `PATCH`, `PUT` берут текст через `noteTextFromInput`; ввод длиннее 100 000 (`MAX_NOTE_INPUT_LENGTH`), глубже 100 тегов (`MAX_NOTE_DEPTH`), пустой после очистки или длиннее 20 000 символов очищенного HTML — `400 INVALID_NOTE` (отменено 2026-12-24, 13.0.5, тикет crm-deals/24: на входе до 300 000, после очистки до 100 000). OpenAPI: описание `text`.
- `packages/db/migrations/0057_note_html.ts` — перевод старых заметок; повторный `up` ничего не меняет; проверка базы на длину `note.text` — 100 000.
- `apps/web/src/components/note-editor/` — `NoteEditor` (панель, Ctrl/⌘+B/I/U, ссылка, вставка и перетаскивание, картинки), `NoteHtml` (показ без `dangerouslySetInnerHTML`, ссылки синие, превью картинок через клиент API, «Зображення недоступне»). «Історія» (`timeline.tsx`) — поле заметки и «Змінити» редактором, текст — `NoteHtml`.

Текст для людей из `note.text` (доработка после красного CI, 2026-12-06): название заметки в корзине (`apps/api/src/trash/routes.ts`, `GET /v1/trash?type=note`) строится через `noteToPlainText` — пробелы в один, первые 120 символов (кодовых точек). Другие места, где из `note.text` делается текст для людей, не нашлись: лента и правка заметки показывают HTML (`NoteHtml`, `NoteEditor`), названия операций истории (`history/titles.ts`), журнал, уведомления и поиск текст заметок не берут, сиды пишут заметки через API.

Простой текст или HTML на входе API (доработка после проверки PR, 2026-12-06): HTML — только вход с целым открывающим тегом из белого списка (и `div`, `span`, `h1`–`h6`) или с закрывающим тегом. Остальное — текст: «if a<b then» сохраняется как `if a&lt;b then`, одиночный `&` экранируется («AT&T;» → `AT&amp;T;`), ссылки на символы (`&lt;`, `&amp;`) остаются — так редактор пишет однострочную заметку. Цена: сервис, буквально написавший «&amp;», получит «&»; «a<b>c» — HTML (жирное «c»). Значки «Посилання» и «Зображення» в редакторе — inline SVG вместо эмодзи (дизайн-система). Чтение первых 4000 символов в корзине не сделано: обрезка HTML режет тег, разница тестом не видна.

Решено без владельца (оркестратор по раннему обзору, 2026-12-06) — подтвердить:
- История правки ключом хранит очищенный HTML, а не `noteToPlainText`: откат (`history/key-undo/parts.ts`) пишет прежний текст обратно в `note.text`. Откат прогоняет прежний текст через ту же нормализацию, что запись заметки (простой текст — экранированный HTML с `<br>`, HTML — очистка и проверка картинок); пустой после неё — откат поля отклоняется (`INVALID_VALUE`).
- Миграция 0057 переводит все заметки, включая длиннее 20 000 после экранирования, и поднимает проверку базы на `note.text` до 100 000 символов. `down` возвращает 20 000, только если все заметки влезают, иначе падает с понятной ошибкой; тексты остаются HTML.
- `TimelineApi.uploadFile` отдаёт `{ id }` нового файла (`timeline-api.ts`, `fake-timeline-api.ts`).
- «Фокус» не тронут: заметок в нём нет до тикета 32 — часть пункта 4 «Done when» про «Фокус» не проверена (not verified: в «Фокусі» нет заметок до тикета 32).

Вне списка файлов тикета, но нужно для зелёного CI: `packages/db/src/project-isolation.test.ts` (список миграций — `0057_note_html`), `apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx` и `timeline-chips.test.tsx` (поле заметки — contentEditable, не `textarea`).

### Max-review: REJECTED (2026-12-06, PR #237, head 3d5202f) — решение владельца

Ворота пройдены (VERIFIED после одного раунда доработки), но max-review нашёл две блокирующие находки; тикет не слит и ждёт решения владельца — доработать или слить как есть:

- Act on [high] `packages/shared/src/notes/html.ts:132` — регулярка обрезки хвоста `/(?:\s|<br>)+$/` квадратична на длинной серии пробелов или переносов внутри текста: 30 000 пробелов — 7,6 с на вызов, очистка идёт трижды за запрос записи; вход до 100 000 символов проходит проверки, один POST/PATCH заметки занимает API на минуты. Исправление — обрезать края без регулярки с `$`.
- Act on [med] `packages/shared/src/notes/html.ts:104`, `apps/web/src/components/note-editor/note-dom.ts:45` — Enter в редакторе (Chromium: `<div><br></div>`) превращается в лишний `<br>`: одна пустая строка после сохранения становится двумя.
- Долги (Consider): откат 0055 и повторный up экранирует заметки с тегами (отката вне тестов нет); убран `white-space: pre-wrap` у текста заметки; таблица из буфера склеивается (отменено 2026-12-24, 13.0.5, тикет crm-deals/24: сохраняется); заметка только с картинкой без названия в корзине; откат правки ключом не проверяет предел 20 000; белый список тегов в трёх копиях; корзина читает весь `note.text`.

Владелец 2026-12-06: доработать обе находки max-review, узкий раунд разрешён.

Доработка после max-review (2026-12-06, узкий раунд): обрезка краёв в `sanitizeNoteHtml` — циклом (`trimNoteEdges`), а не регуляркой `/(?:\s|<br>)+$/`: время линейно, 100 000 пробелов посреди заметки — миллисекунды вместо 84 с. Другие регулярки `html.ts` (путь файла, `HTML_TAG`, одиночный `&`, переносы строк) без вложенных повторов и без серии перед `$` — линейны. `div` переводит в переносы `divsToLines`: блок — одна строка, `a<div><br></div><div>b</div>` → `a<br><br>b`, `<div>b</div>c` → `b<br>c`. Миграция после rebase на main перенумерована в `0055_note_html` (0053 в main, 0054 — у тикета 47).

### Max-review: REJECTED (2026-12-06, PR #237, второй раз) — доработка по решению владельца

Находка Act on [high]: запись заметки с глубоко вложенными тегами («<b>»×33 333, ~100 КБ — лимит тела запроса его пропускает) держала API 12–15 с: вход до 100 000 символов проходил пять синхронных очисток sanitize-html, предел 20 000 проверялся после них; тот же путь у отката ключом (`history/key-undo/parts.ts`). Consider (1), взят оркестратором: запись и откат держали две копии цепочки «очистка → картинки → пустота», и в откате не было предела 20 000. Владелец 2026-12-06: доработать.

Доработка (2026-12-06):
- Одна цепочка для записи и отката — `noteTextFromInput` (`apps/api/src/notes/note-text.ts`): длина входа (100 000) → разбор до очистки `readNoteInput` (HTML глубже `MAX_NOTE_DEPTH` = 100 тегов отклоняется, картинки файлов CRM собираются) → поиск картинок в базе (`findNoteImages`) → одна `sanitizeNoteHtml` с ответом базы в `keepImage` → длина очищенного HTML (20 000) → пустота (`isCleanNoteEmpty` — разбор, не очистка). Запись — `400 INVALID_NOTE`, откат — отказ поля `INVALID_VALUE`.
- Предел вложенности: разбор htmlparser2 и очистка на глубокой вложенности квадратичны (замер до доработки: «<b>»×33 333 — 0,7 с на первую очистку, 2,4 с на каждую следующую по выросшему до 233 000 символов HTML). Разбор `readNoteInput` останавливается на первом теге глубже 100 — стек не растёт, время — миллисекунды. Считается только HTML: простой текст вроде «List<Item>» тегами не считается. Пустые элементы (`br`, `img`) и подразумеваемое закрытие (`<p>` перед `<p>`) вложенность не копят.
- Цена: откат правки ключом теперь отклоняет прежний текст длиннее 20 000 символов после очистки (раньше писал любой). Заметка старше миграции 0057 с простым текстом, которая после экранирования выросла больше 20 000, откатом ключа не вернётся — `INVALID_VALUE`.
- Худший оставшийся вход: 100 КБ простого текста из «<» (после экранирования — 250 000 символов) — одна очистка, 0,4–0,7 с на запрос; 100 КБ HTML с вложенностью ровно 100 — 0,15–0,25 с. Пять очисток не возвращаются: тест считает запуски sanitize-html.
- Миграция после rebase на main (там `0056_view_setting_kanban_view`) перенумерована в `0057_note_html`: Kysely применяет миграции строго по порядку имени и не примет 0055 после уже применённой 0056.

Не тронуто (Consider и Noted max-review вне доработки): `html.ts` — текст с переводом строки и тегом белого списка считается HTML, переводы строк теряются; повторы констант (`MAX_IMAGE_BYTES`, `NOTE_IMAGE_TYPES`, `NEW_LINE_TAGS`), экранирование простого текста дважды; пропсы и развилки `note-editor.tsx`.

Доработка после проверки PR #237 (2026-12-06, раунд 2, REJECTED: `html.ts:307`): разбор глубины до очистки обходил `<![CDATA[`. sanitize-html 2.18.2 до разбора пишет `<![CDATA[` как `<!&#91;CDATA[`, и htmlparser2 читает его как комментарий до первого `>`; разбор до очистки получал строку без замены и прятал в CDATA всё до `]]>` или конца входа — «<b>a</b><![CDATA[» и «<i>»×33 333 доходили до очистки (0,75–0,86 с на запрос).
- `readNoteHtml` (`packages/shared/src/notes/html.ts`) приводит HTML к виду, который разбирает sanitize-html (`asSanitizeParses`), и эта же строка идёт в разбор глубины, поиск картинок и очистку. Настройки htmlparser2 у разбора и очистки — одни (`PARSER_OPTIONS`, умолчание sanitize-html `decodeEntities: true`). Других замен входа до разбора у sanitize-html 2.18.2 нет.
- Предел вложенности держит и сама очистка: `sanitizeNoteInput` считает глубину обработчиками `onOpenTag`/`onCloseTag` sanitize-html и останавливает её на 101-м уровне. Это нужно для содержимого удалённого `<iframe>`: htmlparser2 читает его как сырой текст, а sanitize-html разбирает ещё раз как HTML — разбор до очистки этой вложенности не видит. «<iframe>» и «<b>»×33 330 — `400` за десятки миллисекунд, одна остановленная очистка.
- `filterNoteImages` отвечает `null` на HTML глубже предела (раньше очищал без картинок).
- Тест-сверка в `html.test.ts`: на 24 обёртках (CDATA и `<![cdata[`, CDATA в `svg`, комментарии, `<!x`, `<?x`, `script`, `style`, `textarea`, `title`, `xmp`, `noscript`, атрибуты с `<`, незакрытые теги, `svg`, `math`, `iframe`) для 99, 100 и 101 тега вход отклоняется, только если сама sanitize-html видит глубже 100; без `iframe` глубина разбора до очистки совпадает с глубиной очистки.
