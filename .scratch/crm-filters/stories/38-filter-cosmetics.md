# Code story — crm-filters 38: Косметика фильтров из приёмки: звёздочка у «Я», люди по алфавиту, исчезающее «Фільтр … збережено.», адрес без кавычек, имя поля «Неактивна (днів)»

Kind: pr · Epic: crm-filters · Ticket: 38 · PR: - · Language: ru

## 1. Что было не так

Ручная приёмка владельца меню «Фільтр» не прошла, и в отчёте была косметика. У строки «Я» во вкладке «Власники» не было звёздочки. Люди шли не по алфавиту: «Ірина» стояла перед «Адміністратор». Сообщение «Фільтр «…» збережено.» висело, пока не уйдёшь со страницы. В адресе было `closed="1"` и `q="[…]"` вместо `closed=1` и `q=[…]`. Ещё проверка видела в дереве доступности безымянное поле рядом с «Неактивна (днів)».
- Требование: [Что сделать](../issues/38-filter-cosmetics.md#что-сделать)

## 2. Звёздочка у «Я» — «Обране» человека с id пользователя

Code: `apps/web/src/components/filter-menu/filter-menu.tsx:260-287` · key lines: 266, 283, 285
```tsx
  // «Я» — «Обране» человека с id самого пользователя (тикет crm-filters/38); выбор — «Я».
  const meRow: Row = {
    key: 'me',
    name: t('menu.me'),
    selection: { kind: 'owner', userId: 'me' },
    checked: selection.kind === 'owner' && selection.userId === 'me',
    actions: [starAction({ kind: 'user', id: userId }, t('menu.me'), favoriteUsers.has(userId))],
  }

  // «Усі» — ни человек, ни команда: в «Обране» не отметить (у API «Обране» — только фильтр,
  // человек и команда; звёздочка у «Усі» — вопрос владельцу в тикете crm-filters/38).
  const fixedRows: Row[] = [
    {
      key: 'all',
      name: t('menu.allOwners'),
      selection: { kind: 'all' },
      checked: selection.kind === 'all',
      actions: [],
    },
    meRow,
  ]
  // Во «Обране» сам пользователь — строка «Я» первой среди людей, остальные — по алфавиту.
  const favoriteUserRows = [
    ...(favoriteUsers.has(userId) ? [meRow] : []),
    ...byName(favorites.data?.users ?? [])
      .filter((user) => user.id !== userId)
      .map(userRow),
  ]
```
- Что делает: звёздочка у «Я» отмечает в «Обране» человека с id вошедшего пользователя. Это уже существующий вызов `PUT /v1/filter-favorites/users/:userId`. Id меню получает новым обязательным свойством `userId`, его передают список, канбан и задачи. Во «Обране» эта запись показана строкой «Я» и выбирает «Я» (`userId: 'me'`), а не человека по id.
- Почему здесь: тикет называет `filter-menu.tsx` и говорит, что «Я» — «Обране» человека с id самого пользователя, в «Обране» строка подписана «Я». Почему «Я» стоит первой среди людей во «Обране» — не записано в тикете, это выбор реализации.
- Без него: у «Я» нет звёздочки; во «Обране» пользователь видит своё имя вместо «Я».
- Требование: [Что сделать](../issues/38-filter-cosmetics.md#что-сделать), п. 1; [Done when](../issues/38-filter-cosmetics.md#done-when), п. 1
- Риски и пробелы test-ов: звёздочка у строки «Я» и у своей строки в «Люди» — одна запись «Обране», тест проверяет, что отмечены обе. Мутанты «у «Я» нет звёздочки» и «во «Обране» нет строки «Я»» красные в `filter-menu.test.tsx`.

## 3. Люди и команды — по украинскому алфавиту

Code: `apps/web/src/components/filter-menu/filter-menu.tsx:62-66` · key lines: 64, 66
```tsx
// Люди и команды — по украинскому алфавиту (тикет crm-filters/38): сервер сортирует по кодам
// символов, и «Ірина» оказывалась перед «Адміністратор».
const collator = new Intl.Collator('uk')
const byName = (list: readonly FavoriteTarget[]) =>
  [...list].sort((a, b) => collator.compare(a.name, b.name))
```
- Что делает: меню само сортирует людей и команды во «Власники», «Обране» и поиске. Кириллица идёт перед латиницей, «И» перед «І». Фильтры остаются в порядке API.
- Почему здесь: тикет просит сортировку в меню, а сервер не трогать: `apps/api/src/deals/board.ts` правит тикет 37.
- Без него: «Ірина Остапчук» стоит перед «Адміністратор», как сортирует сервер.
- Требование: [Что сделать](../issues/38-filter-cosmetics.md#что-сделать), п. 2; [Done when](../issues/38-filter-cosmetics.md#done-when), п. 1
- Риски и пробелы test-ов: порядок зависит от данных ICU в Node и браузере; у Node 24 полный ICU. Мутанты «без сортировки людей» и «без сортировки команд во «Обране»» красные.

## 4. Сообщение о сохранении исчезает само

Code: `apps/web/src/ui/feedback.tsx:78-96` · key lines: 79, 92, 93
```tsx
/** Через сколько исчезает сообщение-статус о сохранении и удалении фильтра (тикет crm-filters/38). */
export const NOTICE_HIDE_MS = 5000

/**
 * Автоскрытие сообщения: пока `value` не null, через `ms` вызывает `clear(null)`. Новое значение
 * (другой объект или строка) начинает отсчёт заново. Вызов у экрана — одна строка:
 * `useAutoHide(notice?.autoHide ? notice : null, setNotice)`; ошибки (`alert`) экран не помечает.
 */
export function useAutoHide(
  value: object | string | null,
  clear: (value: null) => void,
  ms = NOTICE_HIDE_MS,
) {
  useEffect(() => {
    if (value === null) return
    const timer = setTimeout(() => clear(null), ms)
    return () => clearTimeout(timer)
  }, [value, clear, ms])
}
```
- Что делает: хук через 5 секунд сбрасывает сообщение. Новое сообщение — новый объект, и отсчёт начинается заново. Список, канбан и задачи помечают полем `autoHide` только «Фільтр «…» збережено.» и «Фільтр видалено.». Скрытый статус строки быстрых условий (`quick-conditions.tsx`) тоже сбрасывается этим хуком. При выборе пункта меню экраны и раньше сбрасывали сообщение; теперь это закреплено тестом.
- Почему здесь: тикет предлагает «свойство автоскрытия у `Notice` или маленький хук рядом» в `apps/web/src/ui/feedback.tsx`. Хук выбран потому, что сообщение лежит в состоянии экрана: сам `Notice` не может его сбросить.
- Без него: сообщение висит, пока не уйдёшь со страницы.
- Требование: [Что сделать](../issues/38-filter-cosmetics.md#что-сделать), п. 3; [Done when](../issues/38-filter-cosmetics.md#done-when), п. 2
- Риски и пробелы test-ов: на экране тест есть только у списка (`list-menu.test.tsx`); у канбана и задач одинаковая строка без отдельного теста. Автоскрытие в строке быстрых условий не проверено тестом: после сохранения экран и так пересоздаёт эту строку.

## 5. Экран помечает, какие сообщения скрывать

Code: `apps/web/src/routes/deals/list/list-view.tsx:226-231` · key lines: 229, 231
```tsx
  const [notice, setNotice] = useState<{
    kind: 'status' | 'alert'
    text: string
    autoHide?: true
  } | null>(null)
  useAutoHide(notice?.autoHide ? notice : null, setNotice)
```
- Что делает: у экрана списка сообщение может нести `autoHide: true`. Его ставят только сохранение и удаление фильтра (строки 432 и 440). Ошибки (`alert`) и остальные статусы, например «умова недоступна», остаются на экране.
- Почему здесь: тикет называет «одну строку у вызовов» в `list-view.tsx`, `kanban-page.tsx`, `tasks-page.tsx`.
- Без него: хук не знает, какие сообщения скрывать.
- Требование: [Что сделать](../issues/38-filter-cosmetics.md#что-сделать), п. 3
- Риски и пробелы test-ов: мутант «у сохранения нет `autoHide`» краснеет в `list-menu.test.tsx`.

## 6. Адрес без JSON-кавычек

Code: `apps/web/src/router.tsx:297-320` · key lines: 303, 307, 313, 316
```tsx
/**
 * Адрес без JSON-кавычек (тикет crm-filters/38; spec.md: `?closed=1`): роутер по умолчанию пишет
 * строку, похожую на JSON или число, в кавычках (`closed="1"`, `q="[…]"`). Здесь строки пишутся
 * как есть, объекты и массивы — JSON; значения адреса читаются строками (разбор — у
 * `validateSearch` маршрута). Старые ссылки, где значение в JSON-кавычках, открываются так же.
 */
export const stringifySearch = stringifySearchWith(JSON.stringify)

export function parseSearch(searchStr: string): Record<string, unknown> {
  const search: Record<string, string> = {}
  for (const [key, value] of new URLSearchParams(searchStr)) search[key] = unquoted(value)
  return search
}

/** `"1"` → `1`, `"[…]"` → `[…]`; не JSON-строка — как есть. */
function unquoted(value: string): string {
  if (!value.startsWith('"')) return value
  try {
    const parsed: unknown = JSON.parse(value)
    return typeof parsed === 'string' ? parsed : value
  } catch {
    return value
  }
}
```
- Что делает: `stringifySearchWith` без второго аргумента пишет строки как есть, а объекты — JSON. Свой `parseSearch` читает каждое значение строкой и снимает JSON-кавычки у старого адреса. Числа и JSON-объекты из адреса больше не разбираются: все маршруты и так берут параметры строками (`stringParam`, `jsonParam`, `closed` принимает `'1'`).
- Почему здесь: тикет называет `createRouter` в `apps/web/src/router.tsx` и просит строки без JSON-кавычек, причём старые ссылки должны открываться.
- Без него: адрес `closed=%221%22` и `q=%22%5B…`; ссылка «Канбан» из списка тоже писала `filter="{…}"`. Тест этой ссылки в `lists.test.tsx` поправлен под новый вид.
- Требование: [Что сделать](../issues/38-filter-cosmetics.md#что-сделать), п. 4; [Done when](../issues/38-filter-cosmetics.md#done-when), п. 3
- Риски и пробелы test-ов: если параметр повторяется в адресе, берётся последнее значение. Повторных параметров в приложении нет — это вывод из `validateSearch` маршрутов, тест его не проверяет. Мутанты «без снятия кавычек» и «прежний `stringifySearch` с разбором JSON» красные в `router.test.tsx`.

## 7. Роутер приложения получает обе функции

Code: `apps/web/src/router.tsx:849-850` · key lines: 849
```tsx
  const options = { routeTree, context, parseSearch, stringifySearch }
  return createRouter(history ? { ...options, history } : options)
```
- Что делает: передаёт обе функции роутеру приложения; тестам с памятью истории — тоже.
- Почему здесь: тикет называет `createRouter` (`router.tsx`).
- Без него: роутер пишет адрес по умолчанию, с кавычками.
- Требование: [Что сделать](../issues/38-filter-cosmetics.md#что-сделать), п. 4
- Риски и пробелы test-ов: не записано.

## 8. Что сознательно не меняли

- Звёздочка у «Усі»: это вопрос владельцу в тикете, до ответа её нет. `spec.md` не менялся.
- Поле «Неактивна (днів)» (`apps/web/src/routes/settings/pipelines-page.tsx`): новый тест находит поле по роли `spinbutton` и имени в форме каждого этапа, в том числе выключенное. Дефект в коде не подтвердился, код поля не менялся.
- Сервер (`apps/api/src/deals/board.ts`) не тронут: его правит тикет 37.
- Словари `locales/*/filters.json` не менялись: подпись «Я» уже есть (`menu.me`).

## 9. Как проверено

- `pnpm vitest run apps/web/src/ui/feedback.test.tsx apps/web/src/router.test.tsx apps/web/src/components/filter-menu/filter-menu.test.tsx apps/web/src/routes/deals/kanban-page.test.tsx --testTimeout=60000 --maxWorkers=1` — exit 0, 65 тестов.
- `pnpm vitest run apps/web/src/routes/deals/list/list-menu.test.tsx apps/web/src/routes/deals/list/lists.test.tsx apps/web/src/routes/settings/pipelines-page.test.tsx apps/web/src/components/filter-menu/quick-conditions.test.tsx apps/web/src/routes/tasks/tasks-page.test.tsx --testTimeout=60000 --maxWorkers=1` — exit 0, 101 тест.
- До перебазирования: все тесты `apps/web/src/components/filter-menu`, `apps/web/src/routes/deals/list`, `apps/web/src/routes/tasks` и канбана — exit 0 (после правки теста ссылки «Канбан»).
- `gate fast` (lint и typecheck) — exit 0.
- Восемь мутантов (автоскрытие, пометка `autoHide`, снятие кавычек, запись адреса, звёздочка «Я», строка «Я» во «Обране», сортировка людей и команд) — все красные.

## Проверить себя

1. Почему автоскрытие — хук у экрана, а не таймер внутри `Notice`?
   - Ответ: сообщение лежит в состоянии экрана; `Notice` его только рисует и сбросить не может. Хук вызывает сеттер экрана, и новое сообщение начинает отсчёт заново.
   - Строки: `apps/web/src/ui/feedback.tsx:91-95`
2. Почему старый адрес `closed="1"` после перехода на новый `parseSearch` по-прежнему открывает «закрытые»?
   - Ответ: значение, начинающееся с кавычки и разбираемое как JSON-строка, читается без кавычек, и `validateSearch` получает `'1'`.
   - Строки: `apps/web/src/router.tsx:313-316`
3. Что выбирает строка «Я» во «Обране» — человека по id или «Я», и почему это важно?
   - Ответ: «Я» (`userId: 'me'`). Подпись «Я» совпадает с выбором: кнопка меню пишет «Я», а строка «Я» во «Власники» отмечена выбранной.
   - Строки: `apps/web/src/components/filter-menu/filter-menu.tsx:264-265`

## 10. Что нашёл review и что осталось

> VERIFIED (c678d3a)
>
> Линза: правильность; главный риск — свои `parseSearch`/`stringifySearch` в `router.tsx`.
> - `validateSearch` только у канбана (router.tsx:375), списка сделок (:408) и задач (:454); все читают строки, `closed` принимает `1` и `'1'`, `jsonParam` — строку и объект. Числа, boolean или массива из адреса не ждёт никто; все `navigate`/`Link` передают строки. Круг запись → чтение без потерь для `00123`, `1e3`, `true`, `null`, `-1`, пустой строки, `a&b=c#d%e+f`, кириллицы, пробелов, JSON с `+`, `&` и кавычками. Старые адреса (стандартный TanStack) читаются без потерь; `toProjectAddress` (:243) передаёт строку как есть.
> - В `e2e/` нет ожиданий старого формата; `searchJson` (crm-rates-acceptance.spec.ts:224) читает оба.
> - `useAutoHide` (feedback.tsx:86) снимает таймер при размонтировании и смене значения; ошибки не скрываются.
> - «Я» со звёздочкой — «Обране» человека с id пользователя (filter-menu.tsx:266), сервер свой id принимает; `Intl.Collator('uk')` во «Власники», «Обране», поиске; `userId` передают все три экрана.
> - Evidence на 587173e — коммит ветки; в «Where in code» нет glob.
>
> [low] router.tsx:310 — строка, которая сама является строкой JSON (`"quoted"`), при записи и чтении теряет кавычки: `unquoted` принимает её за старый адрес. Сейчас такую строку не пишет ни один маршрут; сломается первый параметр со свободным текстом (поиск по `"Іванов"`). Кандидат на последующую задачу.
> vitest router + feedback + filter-menu EXIT=0 (24 теста); tsc EXIT=0; `gh pr checks 208` — 14 зелёных.
> Не проверено: полный verify и e2e локально (правило проекта) — закрывает CI.
