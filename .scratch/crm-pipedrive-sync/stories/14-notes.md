# Code story — crm-pipedrive-sync 14: Заметки

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 14 · PR: - · Language: ru

## 1. Что было не так

Заметки Pipedrive в CRM не переносились: в `apps/api/src/pipedrive-sync/` не было модуля заметок. Заметки — HTML с форматированием, личным текстом клиентов и картинками; по решению владельца 2026-12-04 они переносятся с форматированием, картинки показываются только из файлов CRM, внешние адреса браузер не запрашивает. Заметка в Pipedrive может быть привязана сразу к сделке, контакту и организации, а в CRM — ровно к одной записи одного проекта.
- Требование: [Что сделать](../issues/14-notes.md#что-сделать)

## 2. Текст — те же функции, что запись заметки в API, предел длины — после очистки

Code: `apps/api/src/pipedrive-sync/notes.ts:374-387` · key lines: 379, 380, 382, 383, 384, 385
```ts
async function noteText(
  trx: Transaction<Database>,
  projectId: string,
  content: string,
): Promise<{ text: string | null; pending: boolean }> {
  const { html, pending } = await withCrmImages(trx, content)
  const read = readNoteInput(html)
  if (read === null) return { text: null, pending }
  const keepImage = await findNoteImages(trx, projectId, read.imageRefs)
  const clean = sanitizeNoteInput(read, { keepImage })
  if (clean === null || clean.length > MAX_NOTE_LENGTH) return { text: null, pending }
  if (isCleanNoteEmpty(clean)) return { text: pending ? PENDING_IMAGES_TEXT : null, pending }
  return { text: clean, pending }
}
```

- Что делает: HTML Pipedrive (после замены адресов картинок, шаг 3) идёт через функции, из которых собран `noteTextFromInput` маршрутов заметок: разбор `readNoteInput` (предел вложенности), проверка картинок по файлам-картинкам проекта `findNoteImages`, одна общая очистка `sanitizeNoteInput` (`crm-pipedrive-look/45`), затем предел `MAX_NOTE_LENGTH` и пустота. `null` — текст не годится: `writeNote` поднимает блокирующую `NOTE_TEXT_INVALID` и ничего не пишет. Заглушка `PENDING_IMAGES_TEXT` — только когда после очистки пусто, а картинки ждут перенос: пустую заметку база не примет (`0012_notes_files.ts`, `btrim(text) <> ''`).
- Почему здесь: тикет требует общую функцию очистки и проверку `img`, «своей очистки синхронизация не заводит». `noteTextFromInput` целиком не годится: её предел входа 100 000 символов до очистки блокировал бы заметку с большой картинкой `data:`, которую тикет (п. 2) ждёт вырезанной (находка ревью, круг 1). Общий модуль `apps/api/src/notes/` не правился.
- Без него: синхронизация пишет заметки мимо API, и без очистки в `note.text` попали бы `<script>`, обработчики `on*` и внешние картинки.
- Требование: [Что сделать, п. 1–2](../issues/14-notes.md#что-сделать), [Done when, пп. 2–3](../issues/14-notes.md#done-when)
- Риски и пробелы test-ов: заметки длиннее 20 000 символов после очистки не переносятся (`NOTE_TEXT_INVALID`) — вопрос владельцу.

## 3. Картинки — адрес файла Pipedrive в img меняется на путь файла CRM до очистки

Code: `apps/api/src/pipedrive-sync/notes.ts:323-332` · key lines: 325, 327, 328, 329, 331
```ts
function mapImgTags(html: string, fn: (attributes: string) => string): string {
  return html
    .split('>')
    .map((chunk) => {
      const start = chunk.lastIndexOf('<')
      if (start === -1 || !IMG_START.test(chunk.slice(start, start + 5))) return chunk
      return chunk.slice(0, start) + fn(chunk.slice(start))
    })
    .join('>')
}
```

- Что делает: находит атрибуты тегов `img` без разбора HTML: режет по `>` и смотрит хвост каждого куска от последнего `<`. В этих атрибутах `withCrmImages` ищет абсолютные адреса `src`; id файла Pipedrive даёт `classifyImageUrl` пробного прогона (только хост `pipedrive.com` и число после `files`), и по ссылкам `file` проекта заметки (`crmFileSources`, один запрос) адрес меняется на `/v1/{deals|contacts|organizations}/<запись>/files/<файл>`. Файла ещё нет — адрес остаётся (очистка удалит картинку) и `pending`: исходный HTML уйдёт в `pipedrive_unmapped`, если он не длиннее 100 000 символов, иначе — `NOTE_SOURCE_TOO_LONG`.
- Почему здесь: тикет, п. 2 — переписать `img` на путь файла CRM до очистки, иначе очистка его удалит. Один проход по строке — время линейно; ошибка резки (атрибут с `>`) уходит в безопасную сторону: адрес не заменён, картинку удаляет очистка, а годится ли файл (проект, тип), решает она же с проверкой по базе.
- Без него: картинки, вставленные в заметки Pipedrive, пропали бы при переносе.
- Требование: [Что сделать, п. 2](../issues/14-notes.md#что-сделать), [Done when, п. 4](../issues/14-notes.md#done-when)
- Риски и пробелы test-ов: вид адреса картинки Pipedrive взят из пробного прогона (тикет 05) и поддельных данных; настоящие адреса сверит прогон с токеном. Тег `img` с `>` в атрибуте до `src` теряет картинку молча — без строки `pipedrive_unmapped` и без проблемы (долг в «Результате»).

## 4. Запись заметки — сделка, контакт, организация

Code: `apps/api/src/pipedrive-sync/notes.ts:609-615` · key lines: 610, 611, 614
```ts
function targetKind(pd: PdNote, contactSomewhere: boolean): TargetKind {
  if (pd.dealPipedriveId !== null || pd.leadPipedriveId !== null) return 'deal'
  if (pd.personPipedriveId !== null && (contactSomewhere || pd.organizationPipedriveId === null)) {
    return 'contact'
  }
  return 'organization'
}
```

- Что делает: заметка привязывается к сделке (и сделке лида, ссылка `lead`), как в карточке Pipedrive; иначе к контакту; если живой копии контакта нет ни в одном проекте — к организации. `upsertNote` проходит все проекты, берёт те, где у этой записи живая копия (копия в корзине — не связь), и выбирает один: несколько — ALPI (`chooseProject`). Проекта нет — `PENDING_LINK` без проекта, заметка не пишется нигде: заметка сделки, которой ещё нет, не уходит в проект её контакта.
- Почему здесь: тикет, п. 3 (к сделке, если она есть); «контакт, иначе организация» и ALPI при копиях в двух проектах — правило задач тикета 13 (подтверждено владельцем для задач); для заметок — решено без владельца, в «Результате».
- Без него: заметка сделки «Франча» с контактом, у которого есть копия в ALPI, попала бы в ALPI, пока сделка не пришла.
- Требование: [Что сделать, п. 3](../issues/14-notes.md#что-сделать), [Done when, п. 1](../issues/14-notes.md#done-when)
- Риски и пробелы test-ов: заметка лида проверена только кодом (лидов ещё нет, тикет 17).

## 5. Та же версия доделывает перенос; смена сделки или контакта — UPDATE

Code: `apps/api/src/pipedrive-sync/notes.ts:516-540` · key lines: 520, 521, 537, 539, 540
```ts
  if (row && !isNewer(pd.updatedAt, row.updated_at)) {
    const live = row.deleted_at === null
    // Та же версия доделывает перенос: живая копия — к другой записи, копия в корзине — обратно
    // из корзины (comeBack). Более старая версия ничего не трогает.
    const finishMove = live ? !attachedTo(row, target) : comeBack
    if (!sameTime(pd.updatedAt, row.updated_at) || !finishMove) {
      return { id: row.id, outcome: 'unchanged', current: live }
    }
  }

  const { text, pending } = await noteText(trx, projectId, pd.content)
  const textKey = noteKey(projectId, pd.pipedriveId, NOTE_TEXT_INVALID)
  if (text === null) {
    issues.raise.push({ ...textKey, blocking: true })
    return blocked
  }
  const author = await ensureOwner(trx, projectId, pd.authorPipedriveId, ctx.users, issues)
  if (author.blocked || author.ownerId === null) return blocked

  // Сделку и контакт заметки роль приложения меняет сама (0026, 0027); организацию и автора —
  // нет: тогда прежняя копия проекта уступает место новой.
  const inPlace =
    row !== null &&
    row.author_id === author.ownerId &&
    (row.organization_id === null ? kind !== 'organization' : attachedTo(row, target))
```

- Что делает: версия не новее копии — ничего не пишется, кроме двух случаев той же версии: живая копия привязана к другой записи (сделку слили) и копия в корзине, когда в другом проекте живая копия этой же версии (`comeBack`: сделку вернули в проект — это перенос, а не удаление). Сделку и контакт заметки роль приложения меняет сама (права 0026, 0027) — копия остаётся той же: id, `pinned_at`, история правок. Организацию и автора — нет: прежняя копия удаляется, вставляется новая.
- Почему здесь: бриф волны — «повтор той же версии доделывает прерванный перенос», «более старая версия ничего не возвращает и не досвязывает»; обратный перенос и UPDATE — находки ревью, круг 1.
- Без него: при переносе сделки ALPI → «Франч» → ALPI заметка осталась бы в ALPI в корзине, а во «Франче» — у сделки в корзине: её не видно нигде.
- Требование: [Что сделать, п. 6](../issues/14-notes.md#что-сделать), [Done when, п. 6](../issues/14-notes.md#done-when)
- Риски и пробелы test-ов: смена организации или автора стирает историю правок заметки (триггер `note_history_purge`) и `pinned_at` — в «Решено без владельца, подтвердить».

## 6. Перенос между проектами и устаревшая версия

Code: `apps/api/src/pipedrive-sync/notes.ts:670-701` · key lines: 673, 678, 686, 695, 697, 698
```ts
  const others = seen.filter((s) => s.projectId !== projectId)
  // Копия в другом проекте новее этой версии — версия устаревшая: не пишется, иначе живых копий
  // было бы две.
  if (others.some((s) => s.row !== null && isNewer(s.row.updated_at, pd.updatedAt))) {
    const own = seen.find((s) => s.projectId === projectId)?.row ?? null
    return [{ projectId, id: own?.id ?? null, outcome: 'unchanged' }]
  }
  // Живая копия этой же версии в другом проекте: заметку туда увёл перенос, а не удаление.
  const comeBack = others.some(
    (s) => s.row !== null && s.row.deleted_at === null && sameTime(s.row.updated_at, pd.updatedAt),
  )

  // Запись заметки нашлась — связь есть (writeNote поднимет проблему снова, если она пропала).
  const issues = newIssues()
  issues.resolve.push(noteKey(null, pd.pipedriveId, PENDING_LINK))
  const { current, ...write } = await withSyncProject(ctx.db, projectId, (trx) =>
    writeNote(trx, ctx, projectId, pd, kind, comeBack, issues),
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

- Что делает: копия в другом проекте новее этой версии — версия устаревшая, не пишется (иначе живых копий было бы две). Иначе запись в проекте заметки; если там живая копия этой версии или новее, копии в других проектах уходят в корзину с `updated_at` = эта версия — и при повторе той же версии, так что прерванный перенос доделывается. Проблемы других проектов закрывает только состоявшаяся запись — после транзакции (`flushIssues`).
- Почему здесь: то же правило у сделок (`deals.ts`, `upsertDeal`); бриф волны требует его у каждой сущности, которая переходит между проектами.
- Без него: заметка перенесённой сделки осталась бы в старом проекте на копии в корзине.
- Требование: [Что сделать, п. 6](../issues/14-notes.md#что-сделать)
- Риски и пробелы test-ов: у `pipedrive_issue` нет версии (долг тикета 16): опоздавшая записанная версия закрывает проблемы других проектов. Сбой `flushIssues` после коммита оставляет проблему другого проекта открытой, повтор той же версии её не закроет — долг в «Результате».

## 7. convertNote — пересборка после переноса файла

Code: `apps/api/src/pipedrive-sync/notes.ts:744-768` · key lines: 750, 751, 752, 756, 759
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
- Риски и пробелы test-ов: исходный HTML лежит в `data.standard_fields.content`, а не в `data.html` из тикета: `writeUnmappedSection` (тикет 29) пишет только разделы из списка `UnmappedSection` (`fields.ts`), раздела для HTML заметки там нет.

## 8. Что сознательно не меняли

- Общие модули (`fields.ts`, `users.ts`, `apps/api/src/notes/**`, `packages/shared/src/notes/**`) не правились. В `trash-links.ts` только тип `trashRow` расширен до `'note'`: корзина заметки (`retireCopy`) — общий `trashRow`, как у задач тикета 13.
- Заметки в Pipedrive не объединяются — шагов объединения (`mergeLinkedCopies`) нет.
- Закрепление заметок (`pinned_*_flag`) — тикет 25; комментарии к заметкам не переносятся (spec.md).

## 9. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/notes.test.ts` — exit 0, 25 тестов (API-стенд, настоящий PostgreSQL, запись ролью приложения).
- Мутанты круга 1 (8) и круга 2 (8), каждый роняет `notes.test.ts`. Круг 2: обратный перенос не возвращает копию; заглушка при любом `null` очистки; смена сделки или контакта через DELETE + INSERT; ALPI не выбирается (проверены оба порядка кандидатов); предел входа до очистки; заметка контакта без отката к организации; адрес файла в `src` любого тега; исходный HTML без предела длины.
- `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. Сделку перенесли из ALPI во «Франч» и обратно, версия заметки та же. Где окажется заметка и почему копия ALPI не остаётся в корзине?
   - Ответ: в ALPI: её копия той же версии в корзине, а во «Франче» живая копия этой же версии — значит, это перенос, а не удаление (`comeBack`); копия ALPI возвращается, копия «Франча» уходит в корзину.
   - Строки: `apps/api/src/pipedrive-sync/notes.ts:523-547`
2. Почему адрес картинки Pipedrive меняется до очистки, а не после?
   - Ответ: очистка оставляет `img` только с путём файла CRM проекта заметки; адрес Pipedrive для неё внешний, и картинка была бы удалена.
   - Строки: `apps/api/src/pipedrive-sync/notes.ts:323-332`
3. Почему синхронизация не вызывает `noteTextFromInput` целиком?
   - Ответ: её предел входа (100 000 символов) стоит до очистки и заблокировал бы заметку, которую очистка укоротила бы до допустимой (большая картинка `data:`); остальные шаги — те же функции.
   - Строки: `apps/api/src/pipedrive-sync/notes.ts:374-387`

## 10. Что нашёл review и что осталось

> NARROW: VERIFIED
>
> Узкий круг 3 (0a3f914d..ed130cfb, затем перебазирование на 0c3c0bdd без изменения кода): находки круга 2 исправлены.
>
> - `14-notes.md` — шесть строк evidence на fe08dfea, коммит в ветке; старых строк нет.
> - `trash-links.ts:131` — `trashRow` принимает `'note'`; `retireCopy` вызывает его (`notes.ts:454`), проверка версии перед вызовом (`:453`) на месте.
> - `notes.ts:293` — id файлов одним параметром `any($1::text[])`: строка с кавычкой уходит параметром, пустой список до базы не доходит (`:280`).
> - Два долга [low] в «Результат» и Code story.
>
> Act on: ничего.
>
> Проверено: `pnpm lint` exit 0, `pnpm typecheck` exit 0, `pnpm vitest run notes.test.ts trash-links.test.ts tasks.test.ts` exit 0 (58), `story-check` exit 0; мутант корзины без проверки версии (`:453`) красный.
> Не удалось проверить: полный `pnpm test` локально — только CI по правилу владельца; меняет ли Pipedrive `update_time` заметки при переносе или слиянии сделки — токена нет.
>
> Could not verify: полный pnpm test локально — только CI по правилу владельца.
