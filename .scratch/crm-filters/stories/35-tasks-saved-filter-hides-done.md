# Code story — crm-filters 35: «Задачі» с сохранённым фильтром: выполненные скрыты, пока «Показати виконані» не отмечена

Kind: pr · Epic: crm-filters · Ticket: 35 · PR: - · Language: ru

## 1. Что было не так

На ручной приёмке владелец выбрал на экране «Задачі» сохранённый фильтр и увидел 7 выполненных задач, хотя галочка «Показати виконані» была снята. Экран без галочки слал `done=false` только без сохранённого фильтра, а с `filter_id` параметр `done` не слал вовсе. API с `filter_id` умолчания «только открытые» не имеет (решение владельца 2026-12-04, spec.md, «API»). Поэтому выполненные задачи попадали в список. API по тикету не меняется: умолчание держит экран.
- Требование: [Что сделать](../issues/35-tasks-saved-filter-hides-done.md#что-сделать)

## 2. Строка запроса: `done=false` и с `filter_id`

Code: `apps/web/src/routes/tasks/tasks-screen-api.ts:109-113` · key lines: 113
```ts
  // «Показати виконані» — `done=all`, без галочки — только открытые (`done=false`), и с
  // `filter_id` тоже: у API с ним умолчания нет (решение владельца 2026-12-04, spec.md, «API»),
  // умолчание держит экран (тикет crm-filters/35). Условие по `done` в фильтре — `done` не шлётся:
  // выполненные находит сам фильтр.
  if (!query.doneByFilter) params.set('done', query.withDone ? 'all' : 'false')
```
- Что делает: галочка снята — `done=false`, отмечена — `done=all`, с сохранённым фильтром и без него одинаково. Когда в выбранном фильтре есть условие по полю `done` (флаг `doneByFilter`), параметр `done` не шлётся: выполненные задачи находит сам фильтр.
- Почему здесь: тикет называет `tasks-screen-api.ts` среди своих файлов. `screenQueryParams` собирает строку запроса и для настоящего клиента, и для подставного `fake-tasks-screen-api.ts`: подставной берёт `done` из этой же функции, поэтому п. 3 тикета («те же правила») выполнен без правки подставного.
- Без него: с сохранённым фильтром без галочки выполненные задачи видны, как на приёмке.
- Требование: [Что сделать](../issues/35-tasks-saved-filter-hides-done.md#что-сделать), п. 1–3; [Done when](../issues/35-tasks-saved-filter-hides-done.md#done-when), п. 1
- Риски и пробелы test-ов: явный `done=false` с `filter_id` API применяет (spec.md, «Выполненные задачи»); это проверено тестами API тикета 17, здесь — только строка запроса. Мутанты (без проверки флага, перевёрнутая галочка, прежний пропуск `done` при `filter_id`) красные в `tasks-screen-api.test.ts`.

## 3. Экран узнаёт, что выполнение задаёт фильтр

Code: `apps/web/src/routes/tasks/tasks-page.tsx:254-267` · key lines: 256, 257, 258, 259, 266
```tsx
  const scope = listScope(menu)
  // Условие по `done` в выбранном фильтре — выдачу решает фильтр, галочка недоступна.
  const chosenConditions = saved.data?.find((filter) => filter.id === chosenId)?.conditions
  const doneByFilter =
    mentionsField(scope.filter, 'done') ||
    (chosenConditions !== undefined && mentionsField(chosenConditions, 'done'))
  const query: TasksScreenQuery = {
    types,
    withDone,
    ...quickQuery(quick, range),
    ...(scope.filterId === undefined ? {} : { filterId: scope.filterId }),
    ...(conditionCount(scope.filter) === 0 ? {} : { filter: scope.filter }),
    ...(doneByFilter ? { doneByFilter } : {}),
  }
```
- Что делает: ищет условие по `done` в условиях выбранного сохранённого фильтра (они уже загружены из `GET /v1/filters` для меню) и в условиях меню (`scope.filter`: несохранённый фильтр, быстрые условия, владелец). Готовая функция `mentionsField` из `@alpi/shared` обходит дерево с вложенными группами. Флаг попадает в запрос только когда он `true`, поэтому прежние запросы без такого условия не меняются.
- Почему здесь: тикет называет сбор `TasksScreenQuery` в `tasks-page.tsx` и п. 2 просит брать условия сохранённого фильтра из `GET /v1/filters`. Пока список фильтров грузится, запрос списка с `filter_id` уже выключен (`enabled` рядом), так что флаг не успевает ошибиться.
- Без него: фильтр «Задача виконана = так» без галочки получил бы `done=false` и показал бы пустой список.
- Требование: [Что сделать](../issues/35-tasks-saved-filter-hides-done.md#что-сделать), п. 2
- Риски и пробелы test-ов: фильтр, недоступный пользователю, но выбранный по адресу, флага не даёт; такой выбор экран и так снимает с сообщением «фильтр недоступен». Мутанты (без условий сохранённого фильтра, без условий меню) красные в `tasks-page.test.tsx`.

## 4. Галочка недоступна с подсказкой

Code: `apps/web/src/routes/tasks/tasks-page.tsx:671-684` · key lines: 671, 675, 676, 680
```tsx
        <span title={doneByFilter ? t('screen.doneByFilter') : undefined}>
          <Checkbox
            label={t('screen.withDone')}
            checked={withDone}
            disabled={doneByFilter}
            aria-describedby={doneByFilter ? doneHintId : undefined}
            onChange={() => refilter(() => setWithDone((current) => !current))}
          />
          {doneByFilter && (
            <span id={doneHintId} className="visually-hidden">
              {t('screen.doneByFilter')}
            </span>
          )}
        </span>
```
- Что делает: при условии по `done` в фильтре галочка «Показати виконані» недоступна. Подсказка «Виконання задає фільтр» (ru — «Выполнение задаёт фильтр») видна при наведении (`title` на обёртке: у недоступного поля браузер подсказку может не показать) и читается экранным диктором как описание галочки (`aria-describedby`).
- Почему здесь: п. 2 тикета просит недоступную галочку с этой подсказкой в переводах `tasks`. Обёртка — только вокруг галочки: соседний тикет 32 добавляет обёртку в другом месте этого файла, порядок разметки не меняется.
- Без него: галочка выглядела бы рабочей, но ничего бы не меняла.
- Требование: [Done when](../issues/35-tasks-saved-filter-hides-done.md#done-when), п. 2
- Риски и пробелы test-ов: как подсказка выглядит в браузере, тест не проверяет; проверено, что галочка недоступна и её описание — текст подсказки.

## 5. Как проверено

- `pnpm vitest run apps/web/src/routes/tasks/tasks-screen-api.test.ts apps/web/src/routes/tasks/tasks-page.test.tsx --testTimeout=60000` — exit 0, 32 теста. Новые: строка запроса с `filter_id` без галочки, фильтр с условием по `done`; экран — сохранённый фильтр с выполненной задачей без галочки и с ней, сохранённый «Задача виконана = так», несохранённый из адреса.
- `gate fast` (lint и typecheck) — exit 0.
- Семь мутантов (строка запроса и экран) — все красные.

## Проверить себя

1. Почему экран шлёт `done=false` с `filter_id`, а не API включает это умолчание сам?
   - Ответ: владелец 2026-12-04 решил, что сохранённый фильтр в API работает как сохранён, без умолчания; умолчание «только открытые» — дело экрана с его галочкой.
   - Строки: `apps/web/src/routes/tasks/tasks-screen-api.ts:109-113`
2. Что будет с фильтром «Задача виконана = так», если флаг `doneByFilter` не выставить?
   - Ответ: экран пошлёт `done=false` вместе с фильтром, и выдача окажется пустой: условие фильтра требует выполненных, а `done=false` — открытых.
   - Строки: `apps/web/src/routes/tasks/tasks-page.tsx:256-259`
3. Откуда экран знает условия сохранённого фильтра, если в запросе списка только его `filter_id`?
   - Ответ: из списка фильтров меню (`saved.data`, `GET /v1/filters`), который уже загружен; по `chosenId` берутся `conditions` выбранного фильтра.
   - Строки: `apps/web/src/routes/tasks/tasks-page.tsx:256`
