# Code story — crm-filters 21: Заметка, файл и выполненная задача обновляют «Час оновлення» сделки

Kind: pr · Epic: crm-filters · Ticket: 21 · PR: - · Language: ru

## 1. Что было не так

`deal.updated_at` («Час оновлення») менялся только при изменении самой сделки. От него считаются застоявшиеся сделки и условие фильтра «Час оновлення». Владелец решил 2026-12-03: как в Pipedrive, счётчик сбрасывают ещё новая заметка, новый файл и выполненная задача сделки. Решение записано дополнением к ADR 0003: поля сделки по-прежнему меняются только тем, что названо в действии, а `updated_at` — отметка времени последней активности.
- Требование: [Что сделать](../issues/21-deal-touch-on-note-file-task.md#что-сделать)

## 2. Функция: какие сделки сдвинуть и в каком порядке их блокировать

Code: `packages/db/migrations/0040_deal_touch.ts:40-58` · key lines: 44, 50, 55, 56
```ts
      if tg_table_name = 'task' then
        select array_agg(distinct n.deal_id) into deal_ids
          from new_rows n
          join old_rows o on o.id = n.id
          where n.deal_id is not null and o.done_at is null and n.done_at is not null;
      else
        select array_agg(distinct n.deal_id) into deal_ids
          from new_rows n
          where n.deal_id is not null;
      end if;
      if deal_ids is null then
        return null;
      end if;
      perform 1 from public.deal d
        where d.id = any (deal_ids) and d.deleted_at is null
        order by d.id
        for no key update;
      update public.deal d set updated_at = now()
        where d.id = any (deal_ids) and d.deleted_at is null;
```
- Что делает: собирает сделки из строк, которые записал оператор. У задачи учитывается только переход `done_at` из null в не null. Без подходящих строк функция выходит, не взяв ни одной блокировки. Сделки в корзине не трогаются. Блокировки берутся по порядку id в режиме `for no key update`, потом обновляется только `updated_at`.
- Почему здесь: тикет требует триггер базы, а не код маршрутов, потому что заметки, файлы и выполнение задач пишутся из нескольких мест. Порядок по id нужен, чтобы два встречных массовых «виконано» не ждали друг друга по кругу. Режим `for no key update` не конфликтует с `for key share`, который вставка заметки или файла держит на сделке при проверке внешнего ключа. Оба решения приняты на ранней проверке 2026-12-03.
- Без него: заметка, файл и выполненная задача не сдвигали бы «Час оновлення». В режиме `for update` две одновременные вставки к одной сделке сцепились бы (40P01) и получили бы ответ 500.
- Требование: [Что сделать](../issues/21-deal-touch-on-note-file-task.md#что-сделать), пункты 1–4
- Риски и пробелы test-ов: мутант без `order by d.id` тест не роняет. `array_agg(distinct …)` уже даёт отсортированный массив, и у обоих встречных операторов один и тот же план, поэтому сцепление на настоящей базе не воспроизвелось. Порядок держит явный `order by`.

## 3. Триггер на задаче — уровня оператора, без списка столбцов

Code: `packages/db/migrations/0040_deal_touch.ts:73-77` · key lines: 74, 75
```ts
  await sql`
    create trigger deal_touch after update on task
      referencing old table as old_rows new table as new_rows
      for each statement execute function public.deal_touch()
  `.execute(db)
```
- Что делает: срабатывает один раз на каждый оператор UPDATE задач, даже если он меняет много строк. Функция видит прежние и новые строки через таблицы переходов (transition tables).
- Почему здесь: тикет предлагал строчный триггер `after update of done_at`. Массовое «виконано» (`apps/api/src/tasks/bulk.ts`) одним UPDATE меняет задачи разных сделок, и строчный триггер брал бы сделки в порядке обхода строк. PostgreSQL не допускает таблицы переходов вместе со списком столбцов, поэтому условие `done_at` проверяет функция. Отступление записано в тексте тикета.
- Без него: выполненная задача не сдвигала бы сделку. Проверено мутантом: без этого триггера падают тесты одиночной и массовой отметки.
- Требование: [Что сделать](../issues/21-deal-touch-on-note-file-task.md#что-сделать), пункт 1
- Риски и пробелы test-ов: функция теперь вызывается на каждую правку задачи, а не только на выполнение. Это лишний проход по таблицам переходов; нагрузку никто не замерял.

## 4. entityFor берёт сделку `for no key update`

Code: `apps/api/src/timeline/entity.ts:97-112` · key lines: 101, 104, 112
```ts
    // Слитая сделка скрыта (тикет crm-intake/02). Для изменения строка блокируется FOR NO KEY
    // UPDATE до конца транзакции. Одновременное слияние (FOR UPDATE обеих сделок) переносит
    // только то, что нашло при планировании, — заметка или файл, добавленные к второй сделке во
    // время слияния, ждут его и потом получают 404, а не остаются у скрытой сделки. Режим не
    // FOR SHARE: новая заметка или файл сделки сдвигает её updated_at триггером deal_touch
    // (тикет crm-filters/21, миграция 0040), которому нужна та же FOR NO KEY UPDATE. Две
    // записи к одной сделке под FOR SHARE обе ждали бы её друг у друга (40P01); так вторая ждёт
    // первую. Цена — правка и удаление заметок и файлов одной сделки идут по очереди.
    const query = db
      .selectFrom('deal')
      .select('owner_id')
      .where('id', '=', ref.id)
      .where('deleted_at', 'is', null)
      .where('merged_into_id', 'is', null)
      .where(dealInScope(sql.ref('deal.owner_id'), scope.read, viewer))
    const row = await (lock ? query.forNoKeyUpdate() : query).executeTakeFirst()
```
- Что делает: перед записью заметки или файла сделки берёт ту же блокировку, что понадобится триггеру. Вторая запись к той же сделке ждёт первую.
- Почему здесь: на первой реализации тест «две заметки к одной сделке одновременно» давал [500, 201] с ошибкой 'deadlock detected'. Обе транзакции держали сделку `for share` и в триггере ждали друг друга. Оркестратор добавил файл в маршрут тикета 2026-12-03. Решение принято без владельца: правка и удаление заметок и файлов одной сделки теперь идут последовательно. Защита от слияния та же: `for no key update`, как и `for share`, ждёт `for update` слияния.
- Без него: два человека, одновременно добавляющие заметку или файл к одной сделке, получали бы 500. Проверено мутантом: с возвратом `forShare()` тест красный.
- Требование: [Что сделать](../issues/21-deal-touch-on-note-file-task.md#что-сделать), пункт 1 (уточнение при реализации)
- Риски и пробелы test-ов: что заметка и файл, добавленные во время слияния, по-прежнему ждут его и получают 404, проверяет прежний тест в `apps/api/src/merge/deal-merge.test.ts`; он зелёный. Ветка контактов и организаций не менялась.

## 5. Тест режима блокировки в триггере — вставки мимо API

Code: `apps/api/src/deals/updated-at-touch.test.ts:374-390` · key lines: 379, 386, 388
```ts
    it('две вставки заметок к одной сделке ролью приложения мимо API — обе проходят', async () => {
      // Без блокировки сделки в маршруте: каждая вставка держит на сделке только for key share
      // (внешний ключ) и ждёт её в триггере. Режим блокировки триггера — for no key update,
      // который с for key share не конфликтует; for update сцепил бы их (40P01).
      const { deal } = await createDeal()
      const held = await holdLock(sql`select id from deal where id = ${deal} for no key update`)
      const inserts = [1, 2].map(() =>
        insertNote(projectA, { project_id: projectA, deal_id: deal }).then(
          () => 'ok',
          (error: unknown) => String(error),
        ),
      )
      await waitForWaiters(2, 'обе вставки ждут сделку в триггере')
      await held.release()
      expect(await Promise.all(inserts)).toEqual(['ok', 'ok'])
      expect((await updatedAt(deal)) > OLD).toBe(true)
    })
```
- Что делает: служебная транзакция держит сделку, пока обе вставки не встанут на ней внутри триггера, и только потом отпускает. Так обе вставки идут дальше одновременно.
- Почему здесь: после правки `entityFor` маршрут API сам выстраивает записи по очереди, и тест через маршрут режим триггера уже не проверяет. Тест ролью приложения мимо API ловит мутант `for update`: проверено, он красный.
- Без него: возврат триггера к `for update` прошёл бы незамеченным, пока сделку пишет только маршрут с блокировкой.
- Требование: [Что сделать](../issues/21-deal-touch-on-note-file-task.md#что-сделать), пункт 2
- Риски и пробелы test-ов: тест ждёт двух ожидающих блокировку в `pg_stat_activity`, как `apps/api/src/merge/lock-order.test.ts`; на медленной машине ожидание ограничено 10 с.

## 6. Что сознательно не меняли

- Типы в `packages/db/src/schema.ts`: столбцы не менялись.
- Сид (`apps/api/src/seed/history-store.ts`): заметки ключа к существующим сделкам теперь ставят сделке время запуска сида. Это вне маршрута тикета; демо «Застояні» — забота тикета 10.

## 7. Как проверено

- `pnpm vitest run apps/api/src/deals/updated-at-touch.test.ts` — 17 тестов, exit 0.
- Затронутые модули: тесты слияния, ленты, корзины, задач, истории и списков миграций — exit 0 (команды в «Результат» тикета).
- Мутанты, по одному прогону: без триггера на `task` — 3 теста красные; `forShare()` в `entityFor` — красный тест двух заметок через API; `for update` в триггере — красный тест вставок мимо API; без `order by d.id` — зелёные (см. шаг 2).

## Проверить себя

1. Почему вторая заметка к той же сделке ждёт первую уже в `entityFor`, а не в триггере, и что было бы при `for share`?
   - Ответ: обеим записям в триггере нужна `for no key update`. Под `for share` обе держали бы сделку и ждали бы друг друга (40P01). Ранняя `for no key update` выстраивает их по очереди.
   - Строки: `apps/api/src/timeline/entity.ts:101-104`
2. Почему у триггера на `task` нет `update of done_at`, и где тогда проверяется выполнение?
   - Ответ: PostgreSQL не допускает таблицы переходов со списком столбцов. Переход `done_at` из null в не null проверяет функция по `old_rows` и `new_rows`.
   - Строки: `packages/db/migrations/0040_deal_touch.ts:40-44`
3. Что сдвинет сделку, если задачу сначала сняли со сделки, а потом отметили выполненной?
   - Ответ: ничего: функция берёт `deal_id` новой строки, а он уже null.
   - Строки: `packages/db/migrations/0040_deal_touch.ts:41-44`

## 8. Что нашёл review и что осталось

> VERIFIED
> Noted: [low] packages/db/migrations/0040_deal_touch.ts:55 — мутант «без order by d.id» не ловится; объяснение в «Результат» и Code story неточное: порядок блокировок задаёт план запроса, сортировку array_agg(distinct) PostgreSQL не обещает, гарантия — сам order by.
> Noted: [low] пункт 5 «Done when» буквально не закрыт: CI накатывает 0040 до seed (e2e/support/stack.ts:109, :141); откат и повторное применение проверены на данных теста (updated-at-touch.test.ts:428). Миграция строк не меняет.
> Consider: нет
> Dismissed: нет
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 79649
> could not verify: мутанты forShare(), for update, условия done_at и deleted_at не повторялись; отсутствие 40P01 без order by при seq scan — только рассуждением.

Code: `packages/db/migrations/0040_deal_touch.ts:55-55` · key lines: 55

```ts
        order by d.id
```

Code: `e2e/support/stack.ts:109-109` · key lines: 109

```ts
    await migrateToLatest(serviceDb)
```
