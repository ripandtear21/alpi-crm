# Code story — crm-pipedrive-look 23: Проигрыш: комментарий и причина свободным вводом — модель и API

Kind: pr · Epic: crm-pipedrive-look · Ticket: 23 · PR: - · Language: ru

## 1. Что было не так

Проиграть сделку можно было только с причиной из справочника проекта (`lostReasonId`), без комментария. В `deal` был один столбец `lost_reason_id`, а проверка базы `deal_lost_has_reason` требовала его у каждой проигранной сделки. Владелец 2026-12-04 разрешил причину свободным вводом, как в Pipedrive («Інша причина: …»), и комментарий к проигрышу. Окно «Проиграно» на клиенте — тикет 24; этот тикет даёт модель и API.
- Требование: [Что сделать](../issues/23-lost-comment-free-reason-api.md#что-сделать)

## 2. Модель: два столбца и одна проверка «ровно одна причина»

Code: `packages/db/migrations/0048_deal_lost_comment.ts:22-39` · key lines: 25, 28, 31, 34, 35, 39
```ts
    alter table deal
      add column lost_reason_text text,
      add column lost_comment text,
      add constraint deal_lost_reason_text_length check (
        btrim(lost_reason_text) <> '' and char_length(lost_reason_text) <= 200
      ),
      add constraint deal_lost_comment_length check (
        btrim(lost_comment) <> '' and char_length(lost_comment) <= 2000
      ),
      drop constraint deal_lost_has_reason,
      add constraint deal_lost_reason check (
        case
          when status = 'lost' then num_nonnulls(lost_reason_id, lost_reason_text) = 1
          else lost_reason_id is null and lost_reason_text is null and lost_comment is null
        end
      )
  `.execute(db)
  await sql`grant update (lost_reason_text, lost_comment) on deal to alpi_app`.execute(db)
```
- Что делает: добавляет `lost_reason_text` (непустая, до 200 символов) и `lost_comment` (непустой, до 2000). Прежнюю проверку заменяет на `deal_lost_reason`: у проигранной сделки ровно одно из `lost_reason_id` и `lost_reason_text`, у открытой и выигранной нет ни причины, ни комментария. Роль приложения получает право менять оба столбца.
- Почему здесь: тикет, п. 1, задаёт столбцы, длины и правило «ровно одно»; [spec.md «Модель данных»](../spec.md#модель-данных) повторяет его.
- Без него: API мог бы записать проигрыш без причины или с двумя причинами сразу, а открытая сделка могла бы сохранить старый комментарий.
- Требование: [Что сделать](../issues/23-lost-comment-free-reason-api.md#что-сделать), п. 1
- Риски и пробелы test-ов: откат миграции падает, если в базе есть сделки со свободной причиной: прежняя проверка их не пропускает. Это сделано намеренно, чтобы данные не терялись молча. Проверки, длины, права роли и изоляцию проектов проверяет `packages/db/src/deal-lost.test.ts`.

## 3. Проигрыш: ровно одна причина, комментарий не теряется

Code: `apps/api/src/deals/deals.ts:888-940` · key lines: 890, 900, 906, 907, 910, 917, 927, 940
```ts
async function lose(c: Ctx, ctx: DealContext, id: string): Promise<Result<DealView>> {
  const body = (await readBody(c)) ?? {}
  const extra = unknownKey(body, ['lostReasonId', 'lostReasonText', 'lostComment'])
  if (extra !== null) return invalid(extra)
  const reasonId =
    body.lostReasonId === undefined || body.lostReasonId === null
      ? null
      : readUuid(body.lostReasonId)
  if (reasonId === undefined) return invalid('lostReasonId')
  const reasonText =
    body.lostReasonText === undefined || body.lostReasonText === null
      ? null
      : requiredText(body.lostReasonText, MAX_LOST_REASON_TEXT_LENGTH)
  if (reasonText === undefined) return invalid('lostReasonText')
  const comment =
    body.lostComment === undefined
      ? undefined
      : optionalText(body.lostComment, MAX_LOST_COMMENT_LENGTH)
  if (body.lostComment !== undefined && comment === undefined) return invalid('lostComment')
  if (reasonId !== null && reasonText !== null) {
    return refuse(422, 'LOST_REASON_CONFLICT', { path: 'lostReasonText' })
  }
  if (reasonId === null && reasonText === null) {
    return refuse(422, 'LOST_REASON_REQUIRED', { path: 'lostReasonId' })
  }
  return changeDeal(ctx, id, async (row) => {
    const wasLost = row.status === 'lost'
    const set: DealSet = {
      lost_reason_id: reasonId,
      lost_reason_text: reasonText,
      lost_comment: comment === undefined ? (wasLost ? row.lost_comment : null) : comment,
    }
    if (
      wasLost &&
      row.lost_reason_id === set.lost_reason_id &&
      row.lost_reason_text === set.lost_reason_text &&
      row.lost_comment === set.lost_comment
    ) {
      return ok(null)
    }
    if (reasonId !== null && row.lost_reason_id !== reasonId) {
      const reason = await ctx.db
        .selectFrom('lost_reason as r')
        .innerJoin('lost_reason_group as g', 'g.id', 'r.group_id')
        .select(['r.archived_at as reason_archived', 'g.archived_at as group_archived'])
        .where('r.id', '=', reasonId)
        .executeTakeFirst()
      if (!reason) return refuse(422, 'LOST_REASON_NOT_FOUND', { path: 'lostReasonId' })
      if (reason.reason_archived !== null || reason.group_archived !== null) {
        return refuse(422, 'LOST_REASON_ARCHIVED', { path: 'lostReasonId' })
      }
    }
    return ok(wasLost ? set : { ...set, status: 'lost', lost_at: sql`now()`, won_at: null })
```
- Что делает: принимает `lostReasonId`, `lostReasonText` и `lostComment`. Две причины сразу — 422 `LOST_REASON_CONFLICT`, ни одной — 422 `LOST_REASON_REQUIRED`. Пустая или слишком длинная свободная причина и слишком длинный комментарий — 400 `INVALID_DEAL` с путём поля. Новая причина заменяет прежнюю, вторая из пары становится null. Если комментарий не прислан, у проигранной сделки остаётся прежний; `null` или пустая строка его снимают. Справочник проверяется только тогда, когда причина из справочника меняется.
- Почему здесь: тикет, п. 2, называет `apps/api/src/deals/deals.ts`. Ключ API идёт тем же маршрутом, поэтому права ключа те же. Правило «не прислан — остаётся» записано как решение оркестратора в «Результате» тикета.
- Без него: свободная причина отклонялась бы как неизвестное поле (400).
- Требование: [Что сделать](../issues/23-lost-comment-free-reason-api.md#что-сделать), п. 2; [Done when](../issues/23-lost-comment-free-reason-api.md#done-when), п. 1 и 3
- Риски и пробелы test-ов: проверки в обработчике повторяют проверки базы. Если их убрать, клиент получит 500 вместо 422 или 400. Мутанты условий «обе причины» и «комментарий не прислан» красные в `apps/api/src/deals/deals.test.ts`.

## 4. Открыть заново и выиграть очищают все три поля

Code: `apps/api/src/deals/deals.ts:949-957` · key lines: 954
```ts
function reopen(ctx: DealContext, id: string) {
  return changeDeal(ctx, id, async (row) =>
    ok(
      row.status === 'open'
        ? null
        : { status: 'open', ...LOST_CLEARED, won_at: null, lost_at: null },
    ),
  )
}
```
- Что делает: при повторном открытии снимает причину из справочника, свободную причину и комментарий через общий объект `LOST_CLEARED`. Выигрыш пользуется тем же объектом.
- Почему здесь: тикет, п. 2: «Открыть заново — поля очищаются».
- Без него: проверка базы `deal_lost_reason` отказала бы в записи, и открыть заново сделку со свободной причиной было бы нельзя (500).
- Требование: [Что сделать](../issues/23-lost-comment-free-reason-api.md#что-сделать), п. 2; [Done when](../issues/23-lost-comment-free-reason-api.md#done-when), п. 1
- Риски и пробелы test-ов: мутант без `LOST_CLEARED` в `reopen` красный в `apps/api/src/deals/deals.test.ts`.

## 5. Событие deal.lost со свободной причиной

Code: `apps/api/src/events/deal-events.ts:58-64` · key lines: 59, 63
```ts
    } else {
      // null — причина свободным вводом (тикет crm-pipedrive-look/23); её текста в событии нет.
      await emitEvent(author, 'deal.lost', {
        deal_id,
        stage_id: after.stage_id,
        lost_reason_id: after.lost_reason_id,
      })
```
- Что делает: при свободной причине пишет `deal.lost` с `lost_reason_id: null`. Раньше здесь стояло исключение «сделка проиграна без причины». Текст причины и комментарий в событие не входят: по правилу каталога тело события «тонкое». В каталоге (`packages/shared/src/events/index.ts`) факт стал `uuid_or_null`.
- Почему здесь: файл не назван в тикете. Его принял оркестратор на раннем обзоре: без правки проигрыш со свободной причиной давал 500. Исключение из правила каталога о ломающих изменениях записано в «Результате» тикета: продукт не развёрнут, внешних подписчиков нет.
- Без него: любой проигрыш со свободной причиной отвечал бы 500.
- Требование: [Результат](../issues/23-lost-comment-free-reason-api.md#результат)
- Риски и пробелы test-ов: подписчик, который ждёт в `lost_reason_id` только id, получит null. Это проверяет `apps/api/src/events/events.test.ts`.

## 6. Фильтр «Причина проигрыша»: свободная причина — как «другая»

Code: `apps/api/src/filters/compile.ts:408-414` · key lines: 411, 412
```ts
    // Причина из справочника. Свободная причина (lost_reason_text, тикет crm-pipedrive-look/23) —
    // как «другая»: нулевой uuid, которого нет в справочнике, — не «порожньо» и не равна ни одной.
    lostReason: {
      column: sql`coalesce(deal.lost_reason_id, case when deal.lost_reason_text is not null
        then '00000000-0000-0000-0000-000000000000'::uuid end)`,
      cast: 'uuid',
    },
```
- Что делает: подставляет нулевой uuid вместо пустой причины у сделки со свободной причиной. Такого id нет в справочнике, поэтому «порожньо» её не находит, «не порожньо» находит, а «є <причина>» — нет. Тот же столбец работает в условии «Угода: причина програшу» у контактов и организаций.
- Почему здесь: тикет, п. 4. Файл принял оркестратор на раннем обзоре.
- Без него: «порожньо» находило бы проигранные сделки со свободной причиной вместе с открытыми.
- Требование: [Что сделать](../issues/23-lost-comment-free-reason-api.md#что-сделать), п. 4
- Риски и пробелы test-ов: условие строится по выражению, а не по столбцу; индекса на `deal.lost_reason_id` и так нет. Тесты — `apps/api/src/deals/deals.test.ts` и `apps/api/src/filters/contact-organization.test.ts`.

## 7. Что сознательно не меняли

- Массовые действия (`apps/api/src/deals/bulk.ts`): проигрыша там нет, тикет менять не просит.
- CSV-выгрузка, сортировка по причине проигрыша и зарезервированные коды полей не знают о свободной причине. Это вынесено в отдельный тикет оркестратора.
- Журнал (`apps/api/src/change-log/record.ts`) не менялся: новые поля попадают в него через `LOGGED_FIELDS` в `apps/api/src/deals/store.ts`.

## 8. Как проверено

- `pnpm vitest run` по затронутым файлам: `deals.test.ts`, `api-key.test.ts`, `events.test.ts`, `contact-organization.test.ts`, `board.test.ts`, `deal-lost.test.ts`, `project-isolation.test.ts` и соседним тестам фильтров — exit 0.
- `gate fast` — exit 0, `[gate] green`.

## Проверить себя

1. Почему проигрыш без ключа `lostComment` не стирает комментарий у уже проигранной сделки?
   - Ответ: при `comment === undefined` в запись идёт прежний `row.lost_comment`, если сделка уже проиграна, и null — только для открытой или выигранной.
   - Строки: `apps/api/src/deals/deals.ts:913-918`
2. Что случится, если «открыть заново» перестанет очищать свободную причину?
   - Ответ: база откажет по проверке `deal_lost_reason`: у открытой сделки свободная причина и комментарий должны быть пусты.
   - Строки: `packages/db/migrations/0048_deal_lost_comment.ts:32-37`
3. Почему условие «порожньо» по причине проигрыша не находит сделку со свободной причиной?
   - Ответ: столбец фильтра подставляет нулевой uuid, если `lost_reason_id` пуст, а `lost_reason_text` есть, поэтому выражение не null.
   - Строки: `apps/api/src/filters/compile.ts:410-414`

## 9. Что нашёл review и что осталось

> NARROW: VERIFIED
> Узкий раунд по REJECTED verify-23 (evidence на коммите до rebase): строки evidence пунктов 1–3 теперь на 1896600 (в ветке, merge-base --is-ancestor exit 0), пункт 4 — ci-check; CI ci-ok зелёный на d8157d4 (run 47575974411). Затем MAX-REVIEW: VERIFIED (комментарий выше).
> Noted: см. группы MAX-REVIEW; вне тикета — CSV-экспорт apps/api/src/export/deals.ts:88, сортировка board.ts:456, зарезервированные коды полей packages/shared/src/fields/index.ts:116.
> Review depth: max — Risk: high в шапке тикета
> Review tokens: 403567 (verify-23 101116 + max-review 302451)

Code: `apps/api/src/export/deals.ts:88-88` · key lines: 88

```ts
      return deal.lostReasonId === null ? null : (names.lostReasons.get(deal.lostReasonId) ?? null)
```

Code: `packages/shared/src/fields/index.ts:116-116` · key lines: 116

```ts
    'lost_reason_id',
```
