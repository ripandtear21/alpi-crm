# Code story — crm-filters 03: Условия сделок по задачам и товарам: даты и число задач, поля задачи, поля строки товара

Kind: pr · Epic: crm-filters · Ticket: 03 · PR: - · Language: ru

## 1. Что было не так

Фильтр сделок не умел условий по задачам и товарам сделки. Не было «без задач», даты следующей и последней задачи, числа задач. Нельзя было отобрать сделки по полям задачи («тип = Передзвонити», «виконана») и по пакету («Пакет — START», «без товарів»). В Pipedrive у владельца такие фильтры есть. Владелец решил: условия по задачам считаются по всем задачам сделки, без охвата задач того, кто смотрит, и задачу не раскрывают.
- Требование: [Что сделать](../issues/03-task-registration-product-conditions.md#что-сделать), [Язык условий](../spec.md#язык-условий-тикеты-02-13-03-16-15-17-22)

## 2. Строки связанной записи и «хотя бы одна»

Code: `apps/api/src/filters/compile.ts:105-119` · key lines: 109, 113, 118
```ts
/** Строки связанной записи сделки строки `deal`: `from … where …` (дальше — `and …`). */
const RELATED_ROWS: Record<Related, RawBuilder<unknown>> = {
  // Задачи сделки не в корзине; t — задача.
  task: sql`from task t
    where t.project_id = deal.project_id and t.deal_id = deal.id and t.deleted_at is null`,
  // Строки товаров сделки с их товаром; dp — строка, pr — товар.
  product: sql`from deal_product dp
    join product pr on pr.project_id = dp.project_id and pr.id = dp.product_id
    where dp.project_id = deal.project_id and dp.deal_id = deal.id`,
}

/** «Есть строка связанной записи `via`, для которой верно `condition`». */
function relatedExists(via: Related, condition: RawBuilder<SqlBool>): RawBuilder<SqlBool> {
  return sql<SqlBool>`exists (select 1 ${RELATED_ROWS[via]} and ${condition})`
}
```
- Что делает: описывает строки задач сделки (без корзины) и строки её товаров с самим товаром. Условие по полю `task.*` или `product.*` становится подзапросом `exists` по этим строкам. Тот же текст `RELATED_ROWS.task` берут сводные поля задач (шаг 4).
- Почему здесь: тикет называет `apps/api/src/filters/compile.ts`; правило «хотя бы одна запись, каждое условие — свой `exists`» записано в тикете (пункт 2) и в дополнении ADR 0007.
- Без него: задачи из корзины попали бы в условия, а два условия `task.*` пришлось бы проверять на одной задаче — спецификация этого не требует.
- Требование: [Что сделать](../issues/03-task-registration-product-conditions.md#что-сделать), пункты 2 и 4
- Риски и пробелы test-ов: равенство `project_id` со сделкой дублирует row-level security; тест изоляции проверяет обе защиты вместе, а не каждую отдельно. Задачи сделки читаются по индексу `task_deal_idx` (миграция 0041). Тест проверяет план запроса только при запрете последовательного чтения: таблицы теста малы.

## 3. Поле с префиксом проходит обычный путь, а потом заворачивается в `exists`

Code: `apps/api/src/filters/compile.ts:345-354` · key lines: 350, 351, 352, 353
```ts
  const field = FIELD_SQL[entity][condition.field]
  // parseFilter пропускает только поля из FILTER_FIELDS; расхождение каталога и этой таблицы —
  // ошибка кода, а не запроса.
  if (!field) throw new Error(`поле фильтра ${entity}.${condition.field} не описано в SQL`)
  if ('lines' in field) return field.lines(condition)
  const own = fieldCondition(entity, field, condition, viewer)
  if (!field.via) return own
  if (!('inTaskScope' in field && field.inTaskScope)) return relatedExists(field.via, own)
  return relatedExists(field.via, sql<SqlBool>`(${taskScopeSql(viewer)} and ${own})`)
}
```
- Что делает: условие по столбцу задачи (`t.type_id`, `t.done_at`, …) строится теми же ветками, что у полей самой сделки: текст, «я», «належить команді», даты и относительные даты. Затем оно уходит внутрь `exists`. У темы и результата задачи (`inTaskScope`) к нему добавляется охват задач того, кто смотрит (шаг 4). Товар сделки (`lines`) строит своё условие целиком.
- Почему здесь: тикет требует операторы тикета 02 и относительные даты тикета 13 у новых полей; общий код ветвей уже был в `compileCondition`, теперь он в `fieldCondition`.
- Без него: у полей задачи пришлось бы повторить разбор операторов, а «не …» и пустые значения разошлись бы с полями сделки.
- Требование: [Что сделать](../issues/03-task-registration-product-conditions.md#что-сделать), пункт 2
- Риски и пробелы test-ов: «не …» значит «есть задача, для которой не …», а не «нет задачи, для которой …» (тест «не Передзвонити»). Каждое поле задачи проверено на PostgreSQL хотя бы одним оператором, а не каждым.

## 4. Тема и результат задачи — только по задачам в охвате смотрящего

Code: `apps/api/src/filters/compile.ts:121-127` · key lines: 126
```ts
/**
 * Задача `t` — в охвате чтения задач того, кто смотрит (tasks/scope.ts). Охват не передан —
 * ни одной задачи: тема и результат задачи без охвата не проверяются вовсе.
 */
function taskScopeSql(viewer: FilterViewer): RawBuilder<SqlBool> {
  return viewer.tasks ? taskReadPredicate(viewer.tasks, sql.ref('t.owner_id')) : sql<SqlBool>`false`
}
```
- Что делает: для `task.subject` и `task.result` задача проверяется, только если она в охвате чтения задач того, кто смотрит. Предикат — тот же `taskReadPredicate`, что у списка задач. Охват приходит в построитель полем `FilterViewer.tasks`. Если его нет, условие не находит ни одной задачи.
- Почему здесь: замечание линзы безопасности к PR и решение оркестратора волны (без владельца, подтвердить): тема чужой задачи восстанавливалась перебором «тема починається з …» по счётчику `/v1/deals/count`. Записано в дополнении ADR 0007.
- Без него: менеджер с охватом «свои» узнавал бы тему и результат задачи коллеги на своей сделке (мутант без предиката — красный).
- Требование: [Что сделать](../issues/03-task-registration-product-conditions.md#что-сделать), пункт 3
- Риски и пробелы test-ов: охват передают `dealsWhere` (`apps/api/src/deals/board.ts`: выдача, счётчик, итоги, агрегаты, выгрузка CSV) и массовая операция (`apps/api/src/deals/bulk.ts`). `DealViewer` требует права роли — без них вызывающий не проходит проверку типов. API-тест проверяет список и счётчик; итоги, агрегаты и массовую операцию отдельным тестом по теме задачи не проверял.

## 5. Сводные поля задач: следующая, последняя и счётчики

Code: `apps/api/src/filters/compile.ts:205-221` · key lines: 209, 210, 216
```ts
    nextTask: { computed: (viewer) => nextTaskStateSql(viewer.now ?? new Date()), cast: 'text' },
    // Начало следующей задачи — невыполненной не в корзине с самым ранним началом; подзапрос по
    // индексу task_deal_open_idx (migrations/0036_tasks.ts). Нет задач — null.
    nextTaskDate: {
      computed: (viewer) =>
        sql`(select min(${NEXT_TASK_START}) at time zone ${zoneOf(viewer)}
          ${RELATED_ROWS.task} and t.done_at is null)`,
      cast: 'timestamptz',
    },
    // Когда выполнена последняя выполненная задача не в корзине; нет таких — null.
    lastTaskDate: {
      column: sql`(select max(t.done_at) ${RELATED_ROWS.task} and t.done_at is not null)`,
      cast: 'timestamptz',
    },
    taskCount: { column: taskCount(sql``), cast: 'numeric' },
    doneTaskCount: { column: taskCount(sql`and t.done_at is not null`), cast: 'numeric' },
    openTaskCount: { column: taskCount(sql`and t.done_at is null`), cast: 'numeric' },
```
- Что делает: `nextTaskDate` — самое раннее начало невыполненной задачи. Задача на день считается концом своего дня (`NEXT_TASK_START`, как у метки следующей задачи), время переводится в момент по поясу проекта. Пусто — «без задач». `lastTaskDate` — самый поздний `done_at`. Счётчики считают задачи не из корзины.
- Почему здесь: тикет требует для `nextTaskDate` тот же смысл, что у метки следующей задачи (`crm-tasks/07`), и подзапрос по индексу невыполненных задач.
- Без него: без условия `t.done_at is null` сделка только с выполненной задачей перестала бы быть «без задач» (мутант пункта 6 — красный). Если бы задача на день считалась полуночью, сегодняшняя задача на день попала бы в «раніше зараз», а метка зовёт её «сьогодні».
- Требование: [Done when](../issues/03-task-registration-product-conditions.md#done-when), пункты 1 и 6
- Риски и пробелы test-ов: `nextTaskDate` считается у сделок любого статуса, а метка `nextTask` — только у открытых; тикет этого не уточняет.

## 6. Товар сделки — связь со строками товаров

Code: `apps/api/src/filters/compile.ts:153-174` · key lines: 164, 166
```ts
function productCondition(condition: FilterCondition): RawBuilder<SqlBool> {
  const listed = Array.isArray(condition.value) ? condition.value : [condition.value]
  const anyOf = relatedExists(
    'product',
    sql<SqlBool>`dp.product_id = any(${CAST_ARRAY.uuid(listed)})`,
  )
  const anyLine = relatedExists('product', sql<SqlBool>`true`)
  switch (condition.op) {
    case 'eq':
    case 'in':
      return anyOf
    case 'neq':
    case 'not_in':
      return sql<SqlBool>`(not ${anyOf})`
    case 'empty':
      return sql<SqlBool>`(not ${anyLine})`
    case 'not_empty':
      return anyLine
    default:
      throw new Error(`оператор ${condition.op} у товара сделки`)
  }
}
```
- Что делает: «Пакет — START» — есть строка с этим товаром; «не START» — ни одной такой строки, сюда входят и сделки без товаров; «без товарів» — строк нет. id товаров идут параметром.
- Почему здесь: тикет (пункт 4) задаёт `not_in` как «ни одной строки с этими товарами». Общая обёртка шага 3 дала бы «есть строка с другим товаром», поэтому у товара своё условие. `eq`, `neq` и `not_empty` взяты из строки «связь (контакт, организация, товар)» таблицы операторов spec.md.
- Без него: «не START» потерял бы сделки без товаров и нашёл бы сделку со START и PRO (мутант без отрицания — красный).
- Требование: [Done when](../issues/03-task-registration-product-conditions.md#done-when), пункт 4
- Риски и пробелы test-ов: архивный товар в строках сделки считается, как любой другой; тикет об архиве не говорит.

## 7. «Час неактивності» — только у полей самой сделки

Code: `packages/shared/src/filters/index.ts:438-447` · key lines: 443, 444
```ts
    }
    if (spec.type === 'date' && isPlainObject(value.value)) {
      const relative = readRelativeDate(entity, operator, value.value)
      if (!relative.ok) return fail(`${path}.value${relative.path}`, relative.message)
      // «Час неактивності» — срок этапа самой сделки: у полей задачи и строки товара его нет.
      if (relative.value.relative === 'rotting' && field.includes('.')) {
        return fail(`${path}.value.relative`, '«час неактивності» — только у полей самой сделки')
      }
      return { field, op: operator, value: relative.value }
    }
```
- Что делает: правило `{ "relative": "rotting" }` у поля с префиксом (`task.doneAt`, `product.createdAt`, …) — ошибка разбора с путём до правила. Сводные поля задач — поля самой сделки, у них правило работает.
- Почему здесь: parseFilter — единая проверка фильтра для сервера и клиента; решение записано в дополнении ADR 0007 (решено без владельца, на ранней проверке тикета 03).
- Без него: «дата задачи раньше часу неактивності» молча сравнила бы дату задачи со сроком этапа сделки — такого условия никто не просил.
- Требование: [Что сделать](../issues/03-task-registration-product-conditions.md#что-сделать), пункт 5
- Риски и пробелы test-ов: признак «поле связанной записи» — точка в имени поля; `custom.` разбирается раньше и сюда не доходит.

## 8. Как проверено

- `pnpm vitest run apps/api/src/filters/related.test.ts` — exit 0 (9 тестов на PostgreSQL: сводные поля, полночь по Киеву, поля задачи, охват задач, тема и результат по охвату — построителем и через `/v1/deals`, товары, индекс, изоляция проектов).
- `pnpm vitest run apps/api/src/deals/updated-at-touch.test.ts apps/api/src/deals/board.test.ts`, `apps/api/src/bulk/bulk.test.ts apps/api/src/deals/list-actions.test.ts`, `apps/api/src/filters/lists.test.ts apps/api/src/deals/filter-id.test.ts` — exit 0.
- Тесты со списками миграций: `pnpm vitest run packages/db/src/project-isolation.test.ts packages/db/src/saved-filters.test.ts` — exit 0; `apps/api/src/trash/migration.test.ts`, `apps/api/src/notes/migration.test.ts`, `apps/api/src/history/undo/migration.test.ts`, `apps/api/src/task-types/task-types.test.ts` — exit 0.
- `pnpm vitest run apps/api/src/filters/lists.test.ts packages/shared/src/filters/index.test.ts` — exit 0 (31 тест; тест параметризованного SQL обходит и новые поля).
- `pnpm vitest run apps/api/src/filters/custom-fields.test.ts packages/shared/src/filters/custom.test.ts packages/shared/src/filters/relative.test.ts` — exit 0 (53 теста).
- Мутанты, каждый красный: `nextTaskDate` без `t.done_at is null`, задачи из корзины не исключены, `lastTaskDate` по `min`, «немає серед» без отрицания, тема и результат без охвата задач, «охват не передан» → все задачи, миграция 0041 без индекса, `/v1/deals` без передачи охвата задач (`board.ts`).
- `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. Почему «Задача: тип — не Передзвонити» находит сделку, где есть и «Передзвонити», и «Встреча», а «Товар — не START» сделку с START и PRO не находит?
   - Ответ: поля задачи идут через общую обёртку `exists` — «есть задача, для которой условие верно». У товара своё условие: `neq` и `not_in` — отрицание «есть строка с этим товаром».
   - Строки: `apps/api/src/filters/compile.ts:350-352`, `apps/api/src/filters/compile.ts:163-166`
2. Почему сегодняшняя задача на день не попадает в «дата наступної задачі — раніше зараз»?
   - Ответ: для следующей задачи задача на день считается концом своего дня, как у метки следующей задачи. До полуночи она «сьогодні», а не «прострочена».
   - Строки: `apps/api/src/filters/compile.ts:136`, `apps/api/src/filters/compile.ts:209-210`
3. Почему менеджер с охватом задач «свои» находит свою сделку по ответственному чужой задачи, а по её теме — нет?
   - Ответ: ответственный, даты и счётчики считаются по всем задачам сделки и отвечают только «да/нет». Тема и результат проверяются лишь по задачам в охвате задач смотрящего: иначе перебор по счётчику восстановил бы текст чужой задачи.
   - Строки: `apps/api/src/filters/compile.ts:351-353`, `apps/api/src/filters/compile.ts:125-126`

## 9. Что нашёл review и что осталось

> VERIFIED
> Оба пункта первого раунда исправлены: (1) task.subject и task.result проверяются только по задачам в охвате чтения задач смотрящего (compile.ts:125-127, 351-353; taskReadPredicate из tasks/scope.ts; board.ts:339 и bulk.ts:59 передают охват, тип в board.ts:191 делает permissions обязательным); (2) миграция 0041_task_deal_idx — индекс task (project_id, deal_id) where deleted_at is null, откат проверен в updated-at-touch.test.ts:433.
> Решено без владельца, подтвердить: тема и результат задачи в фильтрах сделок ищут только по задачам в охвате смотрящего; ключ API с охватом задач «свои»/«команда» по ним ничего не находит.
> Не проверено: использует ли PostgreSQL task_deal_idx на реальном объёме данных (EXPLAIN не снимался); итоги, агрегаты, CSV и массовая операция по теме задачи отдельными тестами не покрыты — только через общий dealsWhere и обязательный тип.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 46298
>
> Не проверено: использует ли PostgreSQL task_deal_idx на реальном объёме данных (EXPLAIN не снимался); итоги, агрегаты, CSV и массовая операция по теме задачи отдельными тестами не покрыты — только через общий dealsWhere и обязательный тип.
