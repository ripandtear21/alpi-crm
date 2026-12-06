# Code story — crm-pipedrive-look 47: Долги волны 23 в API: свободная причина проигрыша в выгрузке, сортировке и кодах полей, длина после обрезки, откат 0048

Kind: pr · Epic: crm-pipedrive-look · Ticket: 47 · PR: #250 · Language: ru

## 1. Что было не так

Тикет 23 добавил сделке причину проигрыша свободным вводом (`lost_reason_text`) и комментарий к проигрышу (`lost_comment`). Часть API по-прежнему читала только причину из справочника (`lost_reason_id`). В CSV-выгрузке столбец причины у такой сделки был пуст, а комментария не было вовсе. Сортировка по причине ставила её к сделкам без причины. Коды новых полей не были зарезервированы: пользовательское поле могло их занять. Схема OpenAPI проверяла длину до обрезки пробелов. Откат миграции 0048 молча удалял комментарии. Веб-пункты исходного тикета вынесены в тикет 48.
- Требование: [Что сделать](../issues/47-wave-followups-lost-reason-and-list.md#что-сделать)

## 2. Выгрузка: комментарий — отдельный столбец за причиной, только у сделок

Code: `apps/api/src/export/deals.ts:51-67` · key lines: 56, 63, 65
```ts
/**
 * Комментарий к проигрышу (тикет crm-pipedrive-look/47) — отдельный столбец файла сразу за
 * причиной проигрыша: колонки списка у него нет, выбор колонки lostReason выгружает оба.
 * Только у сделок — заголовки контактов и организаций (csv.ts) не меняются.
 */
const LOST_COMMENT_COLUMN = 'lostComment'
const LOST_COMMENT_HEADER: Record<ExportLanguage, string> = {
  uk: 'Коментар до програшу',
  ru: 'Комментарий к проигрышу',
}

/** Столбцы файла по выбранным колонкам: за lostReason — комментарий к проигрышу. */
function fileColumns(columns: readonly string[]): string[] {
  return columns.flatMap((column) =>
    column === 'lostReason' ? [column, LOST_COMMENT_COLUMN] : [column],
  )
}
```
- Что делает: выбранная колонка `lostReason` раскрывается в два столбца файла — причину и комментарий. Заголовок комментария на украинском или русском задаётся здесь же и передаётся в `csvHeader` как дополнительный.
- Почему здесь: тикет, п. 1: «выводить `lost_reason_text`, комментарий — отдельным столбцом». Отдельная колонка списка `lostComment` потребовала бы правки `LIST_COLUMNS` в `packages/shared/src/filters/index.ts`, а этот файл в этой волне правит тикет 27. Раскрытие только у сделок требует ранняя проверка: `csvHeader` (`csv.ts`) общий с контактами и организациями.
- Без него: у проигранной сделки комментарий в выгрузку не попадал совсем.
- Требование: [Done when](../issues/47-wave-followups-lost-reason-and-list.md#done-when), п. 1
- Риски и пробелы test-ов: при выбранной колонке `lostReason` в файле всегда есть и столбец комментария, отдельно его не выключить. В журнал выгрузки (`columns`) пишется выбор пользователя без `lostComment`.

## 3. Ячейка причины: название из справочника или текст свободной причины

Code: `apps/api/src/export/deals.ts:105-111` · key lines: 107, 108, 111
```ts
    // Причина из справочника — названием, свободная (тикет crm-pipedrive-look/47) — текстом.
    case 'lostReason':
      return deal.lostReasonId === null
        ? deal.lostReasonText
        : (names.lostReasons.get(deal.lostReasonId) ?? null)
    case LOST_COMMENT_COLUMN:
      return deal.lostComment
```
- Что делает: без причины из справочника ячейка берёт текст свободной причины (у открытой сделки он null — ячейка пуста). Столбец комментария выводит `lostComment`, который строка списка (`BoardDeal`) уже несла.
- Почему здесь: тикет называет `apps/api/src/export/deals.ts:88` — прежнюю строку, читавшую только `lostReasonId`.
- Без него: столбец «Причина програшу» у сделки со свободной причиной был пуст.
- Требование: [Done when](../issues/47-wave-followups-lost-reason-and-list.md#done-when), п. 1
- Риски и пробелы test-ов: тест в `apps/api/src/deals/list-actions.test.ts` выгружает открытую сделку, сделку со свободной причиной и комментарием с запятой и сделку с причиной из справочника — на украинском, и сверяет заголовок на русском.

## 4. Сортировка по причине: название или текст свободной причины

Code: `apps/api/src/deals/board.ts:471-479` · key lines: 474, 475, 476
```ts
  // Причина из справочника — по названию, свободная (тикет crm-pipedrive-look/47) — по тексту:
  // у проигранной сделки ровно одна из них (0048_deal_lost_comment).
  lostReason: textSpec(
    sql`coalesce(
      (select r.name from lost_reason r where r.id = deal.lost_reason_id),
      deal.lost_reason_text
    )`,
    true,
  ),
```
- Что делает: ключ сортировки — название причины из справочника, а если её нет — текст свободной причины. Тот же ключ идёт в курсор страниц (`textSpec`), так что листание по страницам согласовано с порядком.
- Почему здесь: тикет называет `apps/api/src/deals/board.ts:456`. Проверка базы `deal_lost_reason` (0048) оставляет у проигранной сделки ровно одну из двух причин, поэтому `coalesce` не смешивает их.
- Без него: сделки со свободной причиной сортировались как сделки без причины, в конце.
- Требование: [Done when](../issues/47-wave-followups-lost-reason-and-list.md#done-when), п. 2
- Риски и пробелы test-ов: `apps/api/src/deals/sort.test.ts` получил восьмую сделку со свободной причиной «Вже купив». Тест проверяет оба направления и страницы по 2.

## 5. Схема проигрыша: длина после обрезки, лимиты общие с разбором тела

Code: `apps/api/src/deals/openapi.ts:553-570` · key lines: 555, 556, 564, 565
```ts
    lostReasonText: z
      .string()
      .trim()
      .max(MAX_LOST_REASON_TEXT_LENGTH)
      .nullable()
      .optional()
      .openapi({
        description: `Причина свободным вводом, до ${MAX_LOST_REASON_TEXT_LENGTH} символов без пробелов по краям (они обрезаются); пустая — 400 INVALID_DEAL`,
      }),
    lostComment: z
      .string()
      .trim()
      .max(MAX_LOST_COMMENT_LENGTH)
      .nullable()
      .optional()
      .openapi({
        description: `Комментарий к проигрышу, до ${MAX_LOST_COMMENT_LENGTH} символов без пробелов по краям (они обрезаются); null или пустая строка — убрать`,
      }),
```
- Что делает: `.trim()` стоит перед `.max()`, поэтому длина считается без пробелов по краям, как в разборе тела `deals.ts` (`requiredText` и `optionalText`). Числа 200 и 2000 берутся из `deals/store.ts` — тех же констант, что у разбора тела.
- Почему здесь: тикет, п. 2: вынести `MAX_LOST_REASON_TEXT_LENGTH` и `MAX_LOST_COMMENT_LENGTH` в `store.ts` и добавить `.trim()` в схему. Правило «схема не строже разбора тела» записано в комментарии `openapi.ts`. Порядок `.trim()` перед `.max()` потребовала ранняя проверка.
- Без него: причина из 200 символов с пробелом по краю получала 400 и через ключ API, и через сессию: оба пути идут через эту схему.
- Требование: [Done when](../issues/47-wave-followups-lost-reason-and-list.md#done-when), п. 3
- Риски и пробелы test-ов: `apps/api/src/deals/api-key.test.ts` проверяет ключом 200 и 2000 символов с пробелами и 201 и 2001 после обрезки (400 с путём к полю). `deals.test.ts` проверяет тот же случай сессией.

## 6. Коды lost_reason_text и lost_comment заняты и в базе: миграция 0054

Code: `packages/db/migrations/0054_deal_lost_field_codes.ts:112-129` · key lines: 115, 119, 120, 124, 128
```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  const { rows } = await sql<{ project_id: string; code: string }>`
    select project_id, code from field_definition
    where entity = 'deal' and code in (${sql.join(NEW_DEAL_CODES)})
    order by project_id, code
  `.execute(db)
  if (rows.length > 0) {
    const taken = rows.map((r) => `проект ${r.project_id}, код ${r.code}`).join('; ')
    throw new Error(
      `field_definition_code_not_system: коды ${NEW_DEAL_CODES.join(', ')} становятся системными у сделки, а пользовательские поля с ними уже есть (${taken}) — переименуйте поля и повторите миграцию`,
    )
  }
  await replaceCheck(db, AFTER)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await replaceCheck(db, BEFORE)
}
```
- Что делает: коды добавлены в `SYSTEM_FIELD_CODES.deal` (`packages/shared/src/fields/index.ts`), этот список проверяет API. Миграция пересоздаёт проверку базы `field_definition_code_not_system` со списком 0016 и двумя новыми кодами. Если поле сделки с таким кодом уже есть, миграция отказывает и называет проект и код. Откат возвращает список 0016.
- Почему здесь: базу тоже держит снимок кодов (`0016_fields.ts`), а `apps/api/src/fields/fields.test.ts` требует, чтобы база отвергала каждый код из `packages/shared`. Новая миграция и номер 0054 — решение оркестратора 2026-12-06. Код поля не переименовывается молча, потому что значения полей хранятся в `deal.custom` по коду — это записано в комментарии миграции.
- Без него: пользовательское поле сделки могло занять код `lost_comment` и спутаться с комментарием проигрыша в фильтрах, импорте и выгрузке.
- Требование: [Что сделать](../issues/47-wave-followups-lost-reason-and-list.md#что-сделать), п. 1
- Риски и пробелы test-ов: `packages/db/src/deal-lost-field-codes.test.ts` проверяет отказ миграции и то, что она не записана как применённая. Текст отказа сверяется с началом сообщения самой миграции: ошибка базы при пересоздании проверки тоже содержит имя `field_definition_code_not_system`, но без проекта и кода. Он же проверяет, что у контакта коды свободны и что откат их освобождает. Снимок кодов в миграции не импортирует пакет: что он не отстал, ловит `fields.test.ts`.

## 7. Откат 0048 отказывает, пока у сделок есть комментарии

Code: `packages/db/migrations/0048_deal_lost_comment.ts:44-53` · key lines: 46, 49, 50
```ts
export async function down(db: Kysely<unknown>): Promise<void> {
  const { rows } = await sql<{ n: string }>`
    select count(*) as n from deal where lost_comment is not null
  `.execute(db)
  const withComment = Number(rows[0]?.n ?? 0)
  if (withComment > 0) {
    throw new Error(
      `откат 0048_deal_lost_comment: у ${withComment} сделок есть комментарий к проигрышу — откат удалил бы их; перенесите комментарии и повторите`,
    )
  }
```
- Что делает: перед `drop column lost_comment` откат считает сделки с комментарием и при их наличии отказывает. Мигратор Kysely на PostgreSQL выполняет откат одной транзакцией, поэтому ни одна из более поздних миграций тоже не откатывается.
- Почему здесь: тикет, п. 3: комментарий миграции обещал «данные не теряются молча», а `down` удалял комментарии у сделок с причиной из справочника. Из двух вариантов тикета («исправить комментарий» или «отказывать в откате») выбран отказ; ранняя проверка его приняла.
- Без него: откат 0048 молча удалял комментарии к проигрышу.
- Требование: [Что сделать](../issues/47-wave-followups-lost-reason-and-list.md#что-сделать), п. 3
- Риски и пробелы test-ов: тест в `packages/db/src/deal-lost.test.ts` проигрывает сделку с причиной из справочника и комментарием. Он проверяет текст отказа, то, что сделка и комментарий на месте, и что 0048 всё ещё записана как применённая.

## 8. Что сознательно не меняли

- Колонку списка `lostComment` и её подпись в вебе: `packages/shared/src/filters/index.ts` и локали правят тикеты 27 и 11 этой волны.
- Условие фильтра `lostReason` по-прежнему ищет только по справочнику; так и записано в описании OpenAPI списка. Тикет этого не просит.
- Веб-пункты исходного тикета (параметр `closed`, каркас `h2`, часовой пояс проекта, люди задачи) — тикет 48.

## 9. Как проверено

- `pnpm vitest run --no-file-parallelism packages/shared/src/fields packages/db/src/deal-lost-field-codes.test.ts packages/db/src/deal-lost.test.ts` — exit 0.
- `pnpm vitest run --no-file-parallelism apps/api/src/deals/sort.test.ts apps/api/src/deals/list-actions.test.ts apps/api/src/deals/api-key.test.ts apps/api/src/deals/deals.test.ts apps/api/src/fields/fields.test.ts` — exit 0.
- Остальные тесты модуля сделок (`board`, `filter-id`, `labels`, `lines`, `next-task`, `stage-entries`, `transfer`, `updated-at-touch`) и `apps/api/src/http/http.test.ts` — exit 0.
- Мутанты (условие снято или обращено, файл восстановлен из копии): отказ 0054, новые коды в списке 0054, отказ отката 0048, код `lost_comment` в `packages/shared`, свободная причина и столбец комментария в CSV, `lost_reason_text` в ключе сортировки, `.trim()` у причины и у комментария в схеме — каждый ломает свой тест.
- `pnpm vitest run --no-file-parallelism packages/db/src/project-isolation.test.ts` — общий список миграций и шагов отката теперь включает 0054; exit 0 (тест полного отката на перегруженной машине прошёл отдельным прогоном).
- `gate fast` (lint, typecheck) — exit 0.

## Проверить себя

1. Почему комментарий к проигрышу в выгрузке — не своя колонка списка, а второй столбец колонки `lostReason`?
   - Ответ: своя колонка потребовала бы правки `LIST_COLUMNS` в общем пакете, который в этой волне правит другой тикет. Раскрытие сделано только в выгрузке сделок, потому что `csvHeader` общий с контактами и организациями.
   - Строки: `apps/api/src/export/deals.ts:63-67`
2. Что будет с миграцией 0054, если в проекте уже есть пользовательское поле сделки с кодом `lost_comment`?
   - Ответ: миграция откажет и назовёт проект и код; переименовать поле нужно вручную. Молча менять код нельзя: значения поля лежат в `deal.custom` по коду.
   - Строки: `packages/db/migrations/0054_deal_lost_field_codes.ts:118-122`
3. Почему `coalesce` в ключе сортировки не смешивает две причины одной сделки?
   - Ответ: проверка базы из 0048 оставляет у проигранной сделки ровно одну из `lost_reason_id` и `lost_reason_text`, а у открытой и выигранной — ни одной.
   - Строки: `apps/api/src/deals/board.ts:474-477`

## 10. Что нашёл review и что осталось

> VERIFIED
> Noted: .scratch/crm-pipedrive-look/issues/47-wave-followups-lost-reason-and-list.md:36 [low] — пункт «pnpm verify зелёный» закрывается evidence ci-check при закрытии тикета; .scratch/crm-pipedrive-look/stories/47-wave-followups-lost-reason-and-list.md:3 [low] — в шапке Code story «PR: -» вместо #250
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 75615 + 77361 = 152976
>
> could not verify: мутанты исполнителя не повторены — копии shared нужен node_modules, мигратор берёт папку миграций рядом с src/migrate.ts; deals.test.ts, fields.test.ts и project-isolation.test.ts локально не запускались, их покрывает CI

Code: `.scratch/crm-pipedrive-look/issues/47-wave-followups-lost-reason-and-list.md:36-36` · key lines: 36

```md

```
