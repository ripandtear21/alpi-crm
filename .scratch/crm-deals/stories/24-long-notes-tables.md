# Code story — crm-deals 24: Заметки до 100 000 знаков и таблицы в них

Kind: pr · Epic: crm-deals · Ticket: 24 · PR: - · Language: ru

## 1. Что было не так

Заметку длиннее 20 000 символов API отклонял, хотя база принимала до 100 000. Таблицу очистка убирала: оставался текст ячеек подряд. Владелец решил хранить длинные заметки целиком и показывать таблицу таблицей.
- Требование: [Что сделать](../issues/24-long-notes-tables.md#что-сделать)

## 2. Очистка: ячейка попадает в результат только в правильной таблице

Code: `packages/shared/src/notes/html.ts:392-398` · key lines: 394, 396, 397
```ts
      case 'td':
      case 'th': {
        const table = tables.at(-1)
        if (!table) return 'line'
        closeCell(table)
        openCell(table, table.head ? 'th' : name, spansOf(attribs))
        return 'cell'
```
- Что делает: ячейка из входа открывается, только если вокруг неё таблица; без таблицы это перенос строки, как у `div`. Прошлую ячейку она закрывает вместе с тегами, которые в ней не закрыли. Ячейки внутри `thead` становятся `th`. Строку и саму таблицу пишет `openCell`, если их ещё нет.
- Почему здесь: файл назван в тикете. Общая очистка одна у API, отката, загрузки из Pipedrive и браузера; вид таблицы один, поэтому повторная очистка его не меняет.
- Без него: незакрытая таблица из чужого HTML перестроила бы страницу вокруг заметки: браузер выносит текст, который стоит вне ячейки, за таблицу.
- Требование: [Что сделать](../issues/24-long-notes-tables.md#что-сделать)
- Риски и пробелы test-ов: случайные входы проверялись отдельным скриптом, 400 000 вариантов, в репозиторий он не вошёл. Настоящий HTML Pipedrive с таблицами не проверялся.

## 3. Объединение ячеек с двумя границами

Code: `packages/shared/src/notes/html.ts:365-371` · key lines: 368, 369
```ts
  const spansOf = (attribs: Record<string, string>): string => {
    const columns = readSpan(attribs.colspan)
    const rows = readSpan(attribs.rowspan)
    if (columns * rows === 1 || columns * rows > slots) return ''
    slots -= columns * rows
    return (columns > 1 ? ` colspan="${columns}"` : '') + (rows > 1 ? ` rowspan="${rows}"` : '')
  }
```
- Что делает: число объединения читает `readSpan`: целое, не больше 100. Кроме того, все объединённые ячейки одной заметки вместе занимают не больше 10 000 мест; дальше объединение снимается, а текст ячейки остаётся.
- Почему здесь: тикет требует целое число с верхней границей. Общая граница на заметку — решение исполнителя.
- Без него: сто килобайт ячеек с `colspan=100` — сотни тысяч столбцов, и браузер того, кто открыл карточку, зависнет.
- Требование: [Что сделать](../issues/24-long-notes-tables.md#что-сделать)
- Риски и пробелы test-ов: оба предела проверяет `tables.test.ts`: без любого из них тест падает. Время отрисовки в браузере не измерялось.

## 4. Запись: причина отказа и порядок проверок

Code: `apps/api/src/notes/note-text.ts:31-45` · key lines: 37, 38, 43
```ts
export async function readNoteText(
  db: Kysely<Database>,
  projectId: string,
  input: unknown,
): Promise<{ html: string } | { problem: NoteTextProblem }> {
  if (typeof input !== 'string') return { problem: 'not_text' }
  if (input.length > MAX_NOTE_INPUT_LENGTH) return { problem: 'too_long' }
  const read = readNoteInput(input)
  if (read === null) return { problem: 'too_deep' }
  const keepImage = await findNoteImages(db, projectId, read.imageRefs)
  const html = sanitizeNoteInput(read, { keepImage })
  if (html === null) return { problem: 'too_deep' }
  if (html.length > MAX_NOTE_LENGTH) return { problem: 'too_long' }
  return isCleanNoteEmpty(html) ? { problem: 'empty' } : { html }
}
```
- Что делает: проверяет длину входа до разбора, вложенность — до очистки и у результата, длину результата — после одной очистки. Возвращает текст или причину; маршрут кладёт её в `details.reason`.
- Почему здесь: файл назван в тикете. Ту же цепочку проходит откат ключом, поэтому он возвращает таблицу и держит тот же предел.
- Без него: человек и сервис видели бы `INVALID_NOTE` без объяснения, слишком длинная заметка или пустая.
- Требование: [Что сделать](../issues/24-long-notes-tables.md#что-сделать)
- Риски и пробелы test-ов: время на худшем входе — таблица в разделе «Результат» тикета: 300 000 символов до 349 мс на занятой другими задачами машине разработчика. На сервере не измерялось.

## 5. Большое тело запроса — только у записи заметок

Code: `apps/api/src/app.ts:322-326` · key lines: 325
```ts
      .use('*', (c, next) => {
        const { method, path } = c.req
        if (isFileUpload(method, path)) return next()
        return hasLongText(method, path) ? longTextBody(c, next) : usualBody(c, next)
      })
```
- Что делает: до входа и до базы выбирает предел тела: файлы идут своим путём, запись заметки или одной задачи — до 1 МиБ, всё остальное — до 100 КБ.
- Почему здесь: файл назван в тикете, предел тела и раньше стоял здесь.
- Без него: заметка в 100 000 украинских букв — это 200 КБ, и её отклонил бы общий предел. Поднять его всем значило бы открыть большие тела публичному приёму заявок.
- Требование: [Что не менять](../issues/24-long-notes-tables.md#что-не-менять)
- Риски и пробелы test-ов: тест проверяет `/intake`, `/v1/tasks/bulk`, сделку и корзину. Пределы обратного прокси на сервере не проверялись.

## 6. Лента и списки: начало заметки

Code: `packages/shared/src/notes/html.ts:651-658` · key lines: 656, 657
```ts
export function notePreview(clean: string): { text: string; truncated: boolean } {
  const start = textStart(clean, NOTE_PREVIEW_LENGTH)
  if (!start.truncated) return start
  let { text } = start
  // В очищенном HTML `<` и `>` стоят только в тегах, а `&` — только в начале ссылки на символ.
  if (text.lastIndexOf('<') > text.lastIndexOf('>')) text = text.slice(0, text.lastIndexOf('<'))
  return { text: sanitizeNoteHtml(text.replace(/&[a-z\d#]{0,8}$/i, '')), truncated: true }
}
```
- Что делает: берёт первые 4 000 символов HTML, убирает оборванный тег или ссылку на символ и закрывает открытые теги очисткой. База отдаёт на один символ больше предела: по нему видно, что есть продолжение. Если в начале нет ни текста, ни картинки, база отдаёт текст без тегов.
- Почему здесь: одна функция для ленты, списка заметок и корзины. Число 4 000 — решение исполнителя.
- Без него: страница ленты с длинными заметками весила бы мегабайты, а обрезанный посередине тег сломал бы разметку карточки.
- Требование: [Что сделать](../issues/24-long-notes-tables.md#что-сделать)
- Риски и пробелы test-ов: внешний сервис, который читал список заметок, теперь получает начало длинной и должен смотреть на `truncated`. Это изменение для сервисов записано в `docs/setup/integrations-api.md`.

## 7. Весь текст — с теми же правами

Code: `apps/api/src/notes/notes.ts:269-277` · key lines: 270, 274
```ts
async function getNote(c: Ctx, type: EntityType): Promise<Result<NoteView>> {
  const entity = await entityFor(c, type, c.req.param('id') ?? '', 'read')
  if (!entity.ok) return entity
  const noteId = c.req.param('noteId') ?? ''
  const note = UUID.test(noteId)
    ? await selectNotes(c, entity.value).where('note.id', '=', noteId).executeTakeFirst()
    : undefined
  return note ? ok(view(note)) : refuse(404, 'NOTE_NOT_FOUND')
}
```
- Что делает: сначала проверяет запись, как список: чужая, скрытая охватом или из другого проекта — 404. Потом ищет заметку именно у этой записи; заметка в корзине не находится.
- Почему здесь: тикет требует отдавать остальное по запросу, права не менять. Проверка записи — та же `entityFor`, что у списка.
- Без него: полный текст было бы неоткуда взять, либо по id заметки читали бы чужую запись.
- Требование: [Что сделать](../issues/24-long-notes-tables.md#что-сделать)
- Риски и пробелы test-ов: тест проходит чужую сделку, другую запись, другой проект, плохой id и корзину.

## 8. Правка открывается только со всем текстом

Code: `apps/web/src/components/timeline/timeline.tsx:812-842` · key lines: 820, 824, 825
```tsx
export function NoteEditForm(props: NoteEditProps) {
  const { t } = useTranslation('timeline')
  const { data, isError, isSuccess, isFetchedAfterMount } = useFullNote(
    props,
    props.noteId,
    props.note,
    true,
  )
  const text = isSuccess && isFetchedAfterMount ? data.text : undefined
  // Текст, с которым открыт редактор, держится до конца правки: лента перечиталась с новым
  // временем заметки — набранное не пропадает.
  const [opened, setOpened] = useState<string>()
  if (opened === undefined && text !== undefined) setOpened(text)
  if (opened !== undefined) return <NoteEditFields {...props} html={opened} />
  return (
    <>
      {isError ? (
        <p className="ui-notice" role="alert">
          {t('note.loadFailed')}
        </p>
      ) : (
        <Progress label={t('note.loading')} />
      )}
      <div className="timeline__actions">
        <Button size="sm" variant="quiet" onClick={props.onCancel}>
          {t('cancel')}
        </Button>
      </div>
    </>
  )
}
```
- Что делает: редактор ждёт свежий ответ сервера, даже если текст уже читали. Не загрузился — сообщение и «Скасувати», поля нет. Открытый текст держится до конца правки, даже если лента перечиталась.
- Почему здесь: тикет требует не терять данные при правке; начало приходит из ленты в ту же карточку.
- Без него: менеджер открыл бы начало длинной заметки или текст из кэша, нажал «Зберегти», и конец заметки или перенесённые картинки исчезли бы.
- Требование: [Что сделать](../issues/24-long-notes-tables.md#что-сделать)
- Риски и пробелы test-ов: текст на сервере сменился, пока редактор открыт: побеждает последняя запись, как и раньше.

## 9. Откат миграции отказывает, а не обрезает

Code: `packages/db/migrations/0071_task_note_length.ts:24-36` · key lines: 26, 29
```ts
export async function down(db: Kysely<unknown>): Promise<void> {
  const { rows } = await sql<{ count: string }>`
    select count(*) as count from task where char_length(note) > ${sql.lit(PREVIOUS_LIMIT)}
  `.execute(db)
  const over = Number(rows[0]?.count ?? 0)
  if (over > 0) {
    throw new Error(
      `0071_task_note_length down: ${over} заметок задач длиннее 20 000 символов — предел ` +
        '20 000 не вернуть; сократите их и повторите откат',
    )
  }
  await setLengthLimit(db, PREVIOUS_LIMIT)
}
```
- Что делает: считает заметки задач длиннее прежнего предела. Есть хоть одна — ошибка с их числом, предел остаётся 100 000.
- Почему здесь: тикет требует отказ отката при длинных заметках.
- Без него: база сама отказала бы, но без числа и совета, что делать.
- Требование: [Что сделать](../issues/24-long-notes-tables.md#что-сделать)
- Риски и пробелы test-ов: проверено на пустой базе и на базе с длинной заметкой. На копии настоящих данных не проверялось.

## 10. Что сознательно не меняли

- Список разрешённых тегов, кроме таблицы: ссылки, картинки и запрет скриптов прежние.
- Предел тела остальных запросов, права на заметки, разделение проектов.
- Пределы загрузки из Pipedrive: 20 000 и 100 000, их меняет crm-pipedrive-sync/36. Они записаны в самой загрузке, потому что общие числа выросли.
- Требование: [Что не менять](../issues/24-long-notes-tables.md#что-не-менять)

## 11. Как проверено

- Тесты затронутых модулей, код выхода 0: заметки, задачи, лента, корзина, откат ключом, загрузка заметок, приём заявок, миграции, компоненты и карточки клиента.
- `gate fast` — код 0. Полные тесты и e2e выполняет CI.
- Намеренные поломки по одной: границы объединения, длина и глубина после очистки, предел тела у чужих путей, начало в ленте, свежий текст в редакторе, отказ отката. Каждую поймал тест.
- Снимки `.scratch/crm-deals/evidence/24-*`: 390 и 1440 px, обе темы, поддельные ответы API.

## Проверить себя

1. Сервис прочитал список заметок сделки, дописал строку и отправил текст обратно через `PATCH`. Когда он испортит заметку?
   - Ответ: когда она длиннее 4 000 символов. В списке у неё только начало, и запись сотрёт конец. Перед правкой нужен запрос одной заметки.
   - Строки: `packages/shared/src/notes/html.ts:651-658`
2. Почему предел тела нельзя было просто поднять для всех запросов?
   - Ответ: под ним стоит и публичный приём заявок, до входа и до базы. Большие тела там не нужны, а разбор их стоит серверу времени.
   - Строки: `apps/api/src/app.ts:322-326`
3. Зачем второй предел на объединение ячеек, если каждое уже не больше 100?
   - Ответ: ячеек в заметке могут быть тысячи, и вместе они дадут сотни тысяч столбцов. Общий предел считает места на всю заметку.
   - Строки: `packages/shared/src/notes/html.ts:365-371`
