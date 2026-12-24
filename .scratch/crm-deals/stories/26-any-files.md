# Code story — crm-deals 26: Файлы любого вида

Kind: pr · Epic: crm-deals · Ticket: 26 · PR: - · Language: ru

## 1. Что было не так

CRM принимала файлы только 13 видов, остальным отвечала 415. Нельзя было приложить запись звонка, видео, архив, старый документ Word или фото с iPhone. Владелец решил принимать любой файл, а опасные виды только скачивать.
- Требование: [Что сделать](../issues/26-any-files.md#что-сделать)

## 2. Вид файла: картинка со страницей внутри картинкой не считается

Code: `apps/api/src/files/sniff.ts:129-142` · key lines: 133, 135, 141
```ts
    push(chunk: Uint8Array): void {
      const part = chunk.subarray(0, SNIFF_BYTES - length)
      buffer.set(part, length)
      length += part.length
      if (page || !imageType(buffer)) return
      const text = tail + latin1(chunk)
      page = PAGE.test(text)
      tail = text.slice(-TAIL_LENGTH)
    },
    type(): FileType {
      const head = buffer.subarray(0, length)
      const image = imageType(head)
      if (image) return page || SHORT_TAGS.test(latin1(head)) ? OCTET_STREAM : image
      return documentType(head, name) ?? OCTET_STREAM
```
- Что делает: каждый кусок файла проходит через `push`. Начало копится для сигнатур, а у картинки разметка страницы ищется во всём файле; `tail` хранит конец прошлого куска, поэтому тег на границе двух кусков не теряется. `type` отдаёт вид картинки, только если разметки нет.
- Почему здесь: `sniff.ts` назван в тикете. Правило одно у загрузки и переноса из Pipedrive: оба вызывают эту функцию.
- Без него: файл с началом PNG и страницей внутри хранился бы как картинка, и его можно было бы вставить в заметку.
- Требование: [Done when](../issues/26-any-files.md#done-when)
- Риски и пробелы test-ов: короткие теги `<svg` и `<img` ищутся только в первых 64 КБ: в сжатых данных большого фото они бывают случайно. XML картинку не портит, потому что в обычных фото он есть; это проверяет `sniff.test.ts`.

## 3. Сценарий не становится простым текстом

Code: `apps/api/src/files/sniff.ts:147-152` · key lines: 150
```ts
function documentType(head: Uint8Array, name: string): RecognizedFileType | undefined {
  if (startsWith(head, PDF)) return 'application/pdf'
  if (startsWith(head, ZIP_LOCAL_HEADER)) return zipDocumentType(head)
  if (!isPlainText(head) || hasRiskyExtension(name)) return undefined
  return /\.csv$/i.test(name) ? 'text/csv' : 'text/plain'
}
```
- Что делает: PDF, документ Office или OpenDocument опознаются по содержимому. Текст получает вид текста, только если это не разметка, не сценарий с `#!` и имя не из опасных. Остальное становится `application/octet-stream` в `type`.
- Почему здесь: тикет требует хранить сценарии как `application/octet-stream`. По содержимому `запуск.bat` от заметок не отличить, поэтому имя здесь понижает вид; повысить его имя не может.
- Без него: `запуск.bat` хранился бы как `text/plain`.
- Требование: [Что сделать](../issues/26-any-files.md#что-сделать)
- Риски и пробелы test-ов: список расширений в `packages/shared/src/files.ts` составлен вручную, нового опасного вида в нём может не быть.

## 4. Загрузка: файл идёт в хранилище без проверки вида

Code: `apps/api/src/files/files.ts:182-189` · key lines: 182, 187
```ts
    await storage.put(key, limitedBody(body, MAX_FILE_BYTES, counter, sniffer.push))
  } catch (error) {
    if (error instanceof TooLarge) return tooLarge(c)
    throw error
  }
  if (counter.bytes === 0) {
    await storage.delete(key)
    return fail(c, refuse(422, 'FILE_EMPTY'))
```
- Что делает: тело читается один раз: по дороге в хранилище считаются байты и определяется вид. Больше предела — 413, недописанный объект хранилище удаляет. Пустой файл удаляется, ответ 422.
- Почему здесь: `files.ts` назван в тикете. Отказа за вид больше нет, поэтому узнавать вид до записи незачем.
- Без него: разметка после первых 64 КБ осталась бы незамеченной: раньше сервер смотрел только начало файла.
- Требование: [Что сделать](../issues/26-any-files.md#что-сделать)
- Риски и пробелы test-ов: пустой файл теперь ненадолго появляется в хранилище; тест проверяет, что после отказа его там нет.

## 5. Скачивание: заголовки прежние, посторонний вид в них не попадает

Code: `apps/api/src/files/files.ts:254-264` · key lines: 257, 259, 260, 262
```ts
  return c.body(content, 200, {
    // Второй рубеж: других видов загрузка и перенос не пишут, но если вид в базе окажется
    // посторонним, в заголовок он не попадёт.
    'Content-Type': isRecognizedFileType(file.content_type) ? file.content_type : OCTET_STREAM,
    'Content-Length': String(file.size),
    'Content-Disposition': attachmentDisposition(file.name),
    'X-Content-Type-Options': 'nosniff',
    // Если браузер всё же откроет ответ как страницу — без скриптов и без запросов наружу.
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'private, no-store',
  })
```
- Что делает: любой файл отдаётся вложением, с запретом угадывать вид и с CSP `sandbox`. Вид из базы идёт в заголовок, только если он из опознаваемых.
- Почему здесь: это единственный маршрут, который отдаёт содержимое файлов. Тикет просит заголовки не менять и закрепить тестами.
- Без него: без проверки вида посторонний вид из базы ушёл бы в заголовке как есть, и от показа страницей защищали бы только остальные заголовки. Это второй рубеж: других видов загрузка и перенос не пишут.
- Требование: [Что сделать](../issues/26-any-files.md#что-сделать)
- Риски и пробелы test-ов: тесты сверяют заголовки у HTML, SVG, PDF со страницей внутри и у строк с посторонним видом, записанным в базу тестом. В Chromium те же заголовки проверены отдельным скриптом, в репозиторий он не вошёл; Safari и Firefox не проверялись.

## 6. Картинка заметки: решает ответ сервера, а не браузер

Code: `apps/web/src/components/note-editor/note-image.ts:25-30` · key lines: 26, 27
```ts
  const { id: fileId, contentType } = await api.uploadFile(projectId, record, recordId, file)
  if (!isNoteImageType(contentType)) {
    await api.deleteFile(projectId, record, recordId, fileId)
    throw new Error(`файл — не картинка: ${contentType}`)
  }
  return noteImageSrc({ record, recordId, fileId })
```
- Что делает: редактор загружает файл и смотрит, какой вид определил сервер. Не картинка — файл удаляется, а человек видит ошибку вставки.
- Почему здесь: раньше такой файл получал 415, и редактор показывал ошибку. Теперь сервер его принимает, поэтому проверка нужна в редакторе.
- Без него: «фото.jpg» со страницей внутри встало бы в текст, а при сохранении заметки молча пропало.
- Требование: [Done when](../issues/26-any-files.md#done-when)
- Риски и пробелы test-ов: удаление может не пройти, например при обрыве связи: ошибка вставки всё равно видна, а файл останется в списке файлов записи.

## 7. Предупреждение под названием

Code: `packages/shared/src/files.ts:62-67` · key lines: 63, 65, 66
```ts
export function needsFileWarning(file: { name: string; contentType: string }): boolean {
  if (hasRiskyExtension(file.name)) return true
  const promised = extension(file.name)
  if (promised === 'pdf') return file.contentType !== 'application/pdf'
  return IMAGE_EXTENSIONS.has(promised) && !isNoteImageType(file.contentType)
}
```
- Что делает: предупреждение нужно, если файл открывается страницей или запускается либо если имя обещает картинку или PDF, а содержимое другое. Точки, пробелы и невидимые знаки в конце имени расширение не прячут.
- Почему здесь: тикет просит предупреждение у опасного вида. `application/octet-stream` получают и архив, и программа, поэтому одного вида мало: смотреть надо ещё и на имя. Правило уточнено по проверке PR.
- Без него: предупреждение по одному виду стояло бы у каждой записи звонка, архива и чертежа, и на него перестали бы смотреть.
- Требование: [Что сделать](../issues/26-any-files.md#что-сделать)
- Риски и пробелы test-ов: предупреждение ничего не говорит о вирусах: архив с программой внутри и старый документ с макросом его не получают.

## 8. Что сознательно не меняли

Права, изоляция проектов, предел 25 МБ, корзина и место хранения прежние; миграции нет. Строки прежних файлов не переписываются. Ключу API файлы закрыты, как и раньше.
- Требование: [Что не менять](../issues/26-any-files.md#что-не-менять)

## 9. Как проверено

- `pnpm vitest run apps/api/src/files apps/api/src/timeline/records.test.ts apps/api/src/pipedrive-sync/files.test.ts` — exit 0.
- `pnpm vitest run apps/api/src/files apps/api/src/timeline/records.test.ts apps/api/src/notes/formatted.test.ts` — exit 0.
- `gate fast` — exit 0. Восемь намеренных поломок правил, по одной, и ещё шесть после правок по проверке PR: каждую поймал хотя бы один тест.
- Снимки 390 и 1440 px, обе темы: `.scratch/crm-deals/evidence/26-*`.
- Требование: [Done when](../issues/26-any-files.md#done-when)

## Проверить себя

1. Почему вид файла определяется, пока он пишется в хранилище, а не по первым 64 КБ до записи?
   - Ответ: Разметка страницы может лежать в конце картинки. Вид нужен только при записи строки в базу, а отказа за вид больше нет, поэтому до записи узнавать его незачем.
   - Строки: `apps/api/src/files/sniff.ts:129-142`, `apps/api/src/files/files.ts:182-189`
2. В базе у файла оказался вид `text/html`. Что получит браузер по ссылке на него?
   - Ответ: Вложение с видом `application/octet-stream`: вид не из опознаваемых в заголовок не попадает. Страницей файл не откроется.
   - Строки: `apps/api/src/files/files.ts:254-264`
3. Почему у архива нет предупреждения, а у «фото.jpg» с видом `application/octet-stream` есть?
   - Ответ: Архив сервер не опознаёт никогда, это обычный файл. Настоящее фото он бы опознал, значит, содержимое не то, что обещает имя.
   - Строки: `packages/shared/src/files.ts:62-67`

## 10. Что нашёл review и что осталось

> VERIFIED
>
> PR #477. CRM принимает файл любого вида до 25 МБ. Вид сервер определяет по содержимому; неопознанное и опасное хранится как `application/octet-stream` и отдаётся только вложением. Полная проверка ветки: четыре агента, находок high и med нет. Мелкие исправлены: предупреждение видно только у опасных расширений и у файлов, где имя обещает картинку или PDF, а внутри другое; список опасных расширений дополнен.
>
> Act on: none
> CI: прогон 51486175849 на a5012683 — зелёный.
>
> Could not verify: Safari и Firefox
> Consider: none
> Noted: загрузка файла держит соединение с базой до конца передачи (`apps/api/src/files/files.ts`), так было до ветки
> Dismissed: добавить `.xlsb` в опасные — обычный вид больших таблиц
> Review depth: max — Risk: high в тикете, scale 2026-12
> Review tokens: 598571
