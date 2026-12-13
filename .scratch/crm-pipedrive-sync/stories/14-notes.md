# Code story — crm-pipedrive-sync 14: Заметки

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 14 · PR: - · Language: ru

## 1. Что было не так

Заметки Pipedrive в CRM не переносились: в `apps/api/src/pipedrive-sync/` не было модуля заметок. Заметки — HTML с форматированием, личным текстом клиентов и картинками; по решению владельца 2026-12-04 они переносятся с форматированием, картинки показываются только из файлов CRM, внешние адреса браузер не запрашивает. Заметка в Pipedrive может быть привязана сразу к сделке, контакту и организации, а в CRM — ровно к одной записи одного проекта.
- Требование: [Что сделать](../issues/14-notes.md#что-сделать)

## 2. Текст — та же цепочка, что запись заметки в API

Code: `apps/api/src/pipedrive-sync/notes.ts:326-335` · key lines: 331, 332, 333, 334
```ts
async function noteText(
  trx: Transaction<Database>,
  projectId: string,
  content: string,
): Promise<{ text: string | null; pending: boolean }> {
  const { html, pending } = await withCrmImages(trx, content)
  const text = await noteTextFromInput(trx, projectId, html)
  if (text !== null || !pending) return { text, pending }
  return { text: await noteTextFromInput(trx, projectId, PENDING_IMAGES_TEXT), pending }
}
```

- Что делает: HTML Pipedrive (после замены адресов картинок, шаг 3) идёт в `noteTextFromInput` — функцию, которой пишут заметку маршруты API и откат правки ключом: пределы длины и вложенности, общая очистка `crm-pipedrive-look/45` и проверка картинок по файлам-картинкам проекта (`findNoteImages`). `null` — текст не годится: `writeNote` поднимает блокирующую `NOTE_TEXT_INVALID` и ничего не пишет. Если без картинок, ждущих перенос, текста не осталось, пишется заглушка `PENDING_IMAGES_TEXT`: пустую заметку база не примет (`0012_notes_files.ts`, `btrim(text) <> ''`).
- Почему здесь: тикет требует общую функцию очистки и проверку `img`, «своей очистки синхронизация не заводит»; `noteTextFromInput` вызывает ту же проверку картинок, что `filterNoteImages`, и вдобавок те же пределы, что маршрут заметок.
- Без него: синхронизация пишет заметки мимо API, и без очистки в `note.text` попали бы `<script>`, обработчики `on*` и внешние картинки.
- Требование: [Что сделать, п. 1–2](../issues/14-notes.md#что-сделать), [Done when, пп. 2–3](../issues/14-notes.md#done-when)
- Риски и пробелы test-ов: заметки длиннее 20 000 символов после очистки не переносятся (`NOTE_TEXT_INVALID`) — вопрос владельцу; длинный вход тестом не проверен.

## 3. Картинки — адрес файла Pipedrive меняется на путь файла CRM до очистки

Code: `apps/api/src/pipedrive-sync/notes.ts:296-318` · key lines: 302, 305, 308, 311, 312, 315
```ts
async function withCrmImages(
  trx: Transaction<Database>,
  content: string,
): Promise<{ html: string; pending: boolean }> {
  const fileIds = new Set<number>()
  for (const match of content.matchAll(SRC_URL)) {
    const fileId = classifyImageUrl(match[2] ?? '').fileId
    if (fileId !== null) fileIds.add(fileId)
  }
  const sources = await crmFileSources(trx, [...fileIds])
  let pending = false
  const html = content.replace(SRC_URL, (whole, prefix: string, url: string) => {
    const fileId = classifyImageUrl(url).fileId
    if (fileId === null) return whole
    const src = sources.get(fileId)
    if (src === undefined) {
      pending = true
      return whole
    }
    return `${prefix}${src}`
  })
  return { html, pending }
}
```

- Что делает: в атрибутах `src` ищет абсолютные адреса; id файла Pipedrive из адреса даёт `classifyImageUrl` пробного прогона (только хост `pipedrive.com` и число после `files`). По ссылкам `file` проекта заметки (`crmFileSources`, один запрос на заметку) адрес меняется на `/v1/{deals|contacts|organizations}/<запись>/files/<файл>`. Файла ещё нет — адрес остаётся (очистка удалит картинку) и `pending`: исходный HTML уйдёт в `pipedrive_unmapped`. Остальной HTML не меняется — это замена адреса, а не разбор: что из этого картинка и годится ли файл (проект, тип), решает очистка с проверкой по базе.
- Почему здесь: тикет, п. 2 — переписать `img` на путь файла CRM до очистки, иначе очистка его удалит; регулярное выражение без вложенных повторов, время линейно.
- Без него: картинки, вставленные в заметки Pipedrive, пропали бы при переносе; или их адреса Pipedrive (внешние для CRM) нужно было бы пропускать мимо очистки.
- Требование: [Что сделать, п. 2](../issues/14-notes.md#что-сделать), [Done when, п. 4](../issues/14-notes.md#done-when)
- Риски и пробелы test-ов: вид адреса картинки Pipedrive взят из пробного прогона (тикет 05) и поддельных данных; настоящие адреса сверит прогон с токеном. Адрес файла Pipedrive в `src` другого тега (`iframe`) тоже меняется — тег удаляет очистка.

## 4. Запись и проект заметки — без утечки в чужой проект

Code: `apps/api/src/pipedrive-sync/notes.ts:214-233` · key lines: 217, 218, 220, 227, 228, 229, 231
```ts
async function targetIn(trx: Transaction<Database>, pd: PdNote): Promise<Target | null | 'none'> {
  const found = (column: Target['column'], id: string | null) =>
    id === null ? null : { column, id }
  if (pd.dealPipedriveId !== null) {
    return found('deal_id', await liveRecord(trx, 'deal', pd.dealPipedriveId))
  }
  if (pd.leadPipedriveId !== null) {
    return found('deal_id', await liveRecord(trx, 'lead', pd.leadPipedriveId))
  }
  const organizationId =
    pd.organizationPipedriveId === null
      ? null
      : await liveRecord(trx, 'organization', pd.organizationPipedriveId)
  if (pd.personPipedriveId !== null) {
    if (pd.organizationPipedriveId !== null && organizationId === null) return null
    return found('contact_id', await liveRecord(trx, 'contact', pd.personPipedriveId))
  }
  if (pd.organizationPipedriveId !== null) return found('organization_id', organizationId)
  return 'none'
}
```

- Что делает: заметка привязывается к сделке (как в карточке Pipedrive), иначе к сделке лида (ссылка `lead`, тикет 17), иначе к контакту, иначе к организации. Связь — только живая копия (копия в корзине не связь). Заметка контакта с организацией попадает только в проект, где живы обе. `upsertNote` проходит все проекты и выбирает проект с такой записью; их несколько — ALPI (`chooseProject`). Проекта нет — `PENDING_LINK` без проекта, заметка не пишется нигде: заметка сделки, которой ещё нет, не уходит в проект её контакта.
- Почему здесь: тикет, п. 3 (к сделке, если она есть); проект записи и правило «не в проект, где одной из её записей нет» — общий бриф волны и решения владельца по задачам (тикет 13: копии в двух проектах — ALPI). Порядок «контакт раньше организации» и заметки лида — не записаны, решено без владельца.
- Без него: заметка сделки «Франча» с контактом, у которого есть копия в ALPI, попала бы в ALPI, пока сделка не пришла.
- Требование: [Что сделать, п. 3](../issues/14-notes.md#что-сделать), [Done when, п. 1](../issues/14-notes.md#done-when)
- Риски и пробелы test-ов: заметка лида проверена только кодом (лидов ещё нет, тикет 17); выбор ALPI среди двух проектов проверен мутантом, но порядок проектов в тесте случайный (uuid).

## 5. Та же версия только доделывает перенос

Code: `apps/api/src/pipedrive-sync/notes.ts:467-473` · key lines: 467, 470, 471
```ts
  if (row && !isNewer(pd.updatedAt, row.updated_at)) {
    const live = row.deleted_at === null
    // Та же версия доделывает перенос к другой записи; более старая ничего не трогает.
    if (!live || !sameTime(pd.updatedAt, row.updated_at) || attachedTo(row, target)) {
      return { id: row.id, outcome: 'unchanged', current: live }
    }
  }
```

- Что делает: версия не новее копии — ничего не пишется, кроме одного случая: та же версия, живая копия, а запись заметки сменилась (сделку слили — ссылка проигравшей ведёт на копию победителя). Тогда заметка переходит: в том же проекте копия заменяется новой (у роли приложения нет права менять `deal_id`, `organization_id` и автора заметки), ссылка переводится (`relink`).
- Почему здесь: бриф волны — «повтор той же версии доделывает прерванный перенос», «более старая версия ничего не возвращает и не досвязывает».
- Без него: после объединения сделок в Pipedrive заметка той же версии осталась бы на копии проигравшей в корзине и пропала бы из карточки.
- Требование: [Что сделать, п. 6](../issues/14-notes.md#что-сделать), [Done when, п. 6](../issues/14-notes.md#done-when)
- Риски и пробелы test-ов: заменённая копия получает новый id; закрепление (`pinned_at`) ставит тикет 25 из Pipedrive, здесь оно не переносится.

## 6. Перенос между проектами и устаревшая версия

Code: `apps/api/src/pipedrive-sync/notes.ts:571-598` · key lines: 574, 581, 592, 594, 595
```ts
  const others = seen.filter((s) => s.projectId !== projectId)
  // Копия в другом проекте новее этой версии — версия устаревшая: не пишется, иначе живых копий
  // было бы две.
  if (others.some((s) => s.row !== null && isNewer(s.row.updated_at, pd.updatedAt))) {
    const own = seen.find((s) => s.projectId === projectId)?.row ?? null
    return [{ projectId, id: own?.id ?? null, outcome: 'unchanged' }]
  }

  // Запись заметки нашлась — связь есть (writeNote поднимет проблему снова, если она пропала).
  const issues = newIssues()
  issues.resolve.push(noteKey(null, pd.pipedriveId, PENDING_LINK))
  const { current, ...write } = await withSyncProject(ctx.db, projectId, (trx) =>
    writeNote(trx, ctx, projectId, pd, issues),
  )
  await flushIssues(ctx.db, issues)
  const writes: NoteWrite[] = [{ projectId, ...write }]
  if (!current) return writes

  // В проекте заметки живая копия этой версии — копии в других проектах в корзину, и при повторе
  // той же версии (прерванный перенос доделывается). Проблемы других проектов закрывает только
  // состоявшаяся запись: повтор без записи не закрывает проблемы более новой версии.
  const written = write.outcome === 'created' || write.outcome === 'updated'
  for (const other of others) {
    if (other.row === null && !(written && other.issues)) continue
    const retired = await retireIn(ctx.db, other.projectId, pd.pipedriveId, pd.updatedAt, written)
    if (retired.id !== null) writes.push({ projectId: other.projectId, ...retired })
  }
  return writes
```

- Что делает: копия в другом проекте новее этой версии — версия устаревшая, не пишется (иначе живых копий было бы две). Иначе запись в проекте заметки; если там живая копия этой версии или новее, копии в других проектах уходят в корзину с `updated_at` = эта версия — и при повторе той же версии, так что прерванный перенос доделывается. Проблемы других проектов закрывает только состоявшаяся запись.
- Почему здесь: то же правило у сделок (`deals.ts`, `upsertDeal`); бриф волны требует его у каждой сущности, которая переходит между проектами. Заметка переходит, когда её сделку перенесли в воронку другого проекта.
- Без него: заметка перенесённой сделки осталась бы в старом проекте на копии в корзине.
- Требование: [Что сделать, п. 6](../issues/14-notes.md#что-сделать)
- Риски и пробелы test-ов: у `pipedrive_issue` нет версии (долг тикета 16): опоздавшая записанная версия закрывает проблемы других проектов.

## 7. convertNote — пересборка после переноса файла

Code: `apps/api/src/pipedrive-sync/notes.ts:641-665` · key lines: 647, 648, 653, 654, 656
```ts
export async function convertNote(db: Kysely<Database>, pipedriveId: number): Promise<NoteWrite[]> {
  const writes: NoteWrite[] = []
  for (const projectId of await projectIds(db)) {
    const write = await withSyncProject(db, projectId, async (trx) => {
      const row = await noteRow(trx, pipedriveId, true)
      if (row === null || row.deleted_at !== null) return null
      const content = await pendingSourceHtml(trx, pipedriveId)
      if (content === null) return { id: row.id, outcome: 'unchanged' as const }
      const { text, pending } = await noteText(trx, projectId, content)
      // Исходный HTML уже проходил запись (иначе его бы здесь не было): текст не годится, только
      // если изменились пределы — прежний текст остаётся.
      if (text === null) return { id: row.id, outcome: 'unchanged' as const }
      if (text !== row.text) {
        await trx.updateTable('note').set({ text }).where('id', '=', row.id).execute()
      }
      await writeSourceHtml(trx, pipedriveId, content, pending)
      return {
        id: row.id,
        outcome: text === row.text ? ('unchanged' as const) : ('updated' as const),
      }
    })
    if (write) writes.push({ projectId, ...write })
  }
  return writes
}
```

- Что делает: в каждом проекте с живой копией берёт исходный HTML из `pipedrive_unmapped` и строит текст заново (шаги 2–3) с текущими ссылками `file`. Все картинки на месте — строка `pipedrive_unmapped` снимается целиком (`writeSourceHtml`). Время копии (`updated_at` Pipedrive) не меняется: это та же версия заметки.
- Почему здесь: тикет, п. 2 — экспорт `convertNote` для тикета 20 (файлы), который вызывает его после переноса файла.
- Без него: заметка, чья картинка перенесена позже заметки, осталась бы без картинки до следующего изменения в Pipedrive.
- Требование: [Что сделать, п. 2](../issues/14-notes.md#что-сделать), [Done when, п. 4](../issues/14-notes.md#done-when)
- Риски и пробелы test-ов: исходный HTML лежит в `data.standard_fields.content`, а не в `data.html` из тикета: `writeUnmappedSection` (тикет 29) пишет только разделы `standard_fields` и `custom_fields`.

## 8. Что сознательно не меняли

- Общие модули (`trash-links.ts`, `fields.ts`, `users.ts`, `apps/api/src/notes/**`, `packages/shared/src/notes/**`) не правились. Корзина заметки — свой запрос в `retireCopy`: `trashRow` принимает только организацию, контакт и сделку, а расширять его параллельно с тикетом 13 значило бы конфликт.
- Заметки в Pipedrive не объединяются — шагов объединения (`mergeLinkedCopies`) нет.
- Закрепление заметок (`pinned_*_flag`) — тикет 25; комментарии к заметкам не переносятся (spec.md).

## 9. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/notes.test.ts` — exit 0, 20 тестов (API-стенд, настоящий PostgreSQL, запись ролью приложения).
- Мутанты (8), каждый роняет `notes.test.ts`: заметка контакта без проверки организации в проекте; ALPI не выбирается среди двух проектов; та же версия не доделывает перенос к другой записи (первый прогон — выжил, добавлен тест объединения сделок); корзина без проверки версии; без проверки устаревшей версии; без заглушки картинок; строка `pipedrive_unmapped` не снимается; сделка не первой.
- `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. Заметка Pipedrive привязана к сделке, которой в CRM ещё нет, и к контакту, у которого есть копия в ALPI. Что запишет синхронизация?
   - Ответ: ничего: сделка — запись заметки, проекта с её живой копией нет, поднимается `PENDING_LINK` без проекта; в ALPI заметка не попадает.
   - Строки: `apps/api/src/pipedrive-sync/notes.ts:214-233`
2. Почему адрес картинки Pipedrive меняется до очистки, а не после?
   - Ответ: очистка оставляет `img` только с путём файла CRM проекта заметки; адрес Pipedrive для неё внешний, и картинка была бы удалена.
   - Строки: `apps/api/src/pipedrive-sync/notes.ts:296-318`
3. Когда та же версия заметки всё-таки пишется?
   - Ответ: когда живая копия этой версии привязана не к той записи, что сейчас (сделку слили или перенесли): заметка переходит, старая копия заменяется или уходит в корзину.
   - Строки: `apps/api/src/pipedrive-sync/notes.ts:467-473`
