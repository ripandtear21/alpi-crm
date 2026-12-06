# Code story — crm-pipedrive-look 48: Долги волны 04/29/36/37 в вебе: параметр closed списка, каркас, часовой пояс, люди задачи

Kind: pr · Epic: crm-pipedrive-look · Ticket: 48 · PR: - · Language: ru

## 1. Что было не так

Четыре долга прошлых волн. «Закрытые» сделки (`closed`) маршрут списка не разбирал. Роутер всё равно передавал сырое значение адреса, поэтому `closed=0` перекрывал выбор из памяти браузера. Ссылка канбана «Список» и «Попередній перегляд» (предпросмотр) редактора фильтра «закрытые» не учитывали. Правило каркаса `.app-layout__main h2` перебивало шрифт h2 с собственным классом. Клиент не знал часового пояса проекта и показывал моменты времени в поясе браузера. Телефон и email в списке задач брались только у `contactIds[0]`: если этот человек вне охвата роли или без контактов, ячейки были пустыми, даже когда у второго человека задачи данные были.
- Требование: [Что сделать](../issues/48-wave-followups-web.md#что-сделать)

## 2. Один разбор `closed` для канбана и списка сделок

Code: `apps/web/src/router.tsx:380-388` · key lines: 386, 387
```tsx
/**
 * «Показати закриті угоди» (`closed`) канбана и списка сделок (тикеты crm-filters/08,
 * crm-pipedrive-look/37 и 48): из адреса — строка `1`, из перехода в коде — и число 1. Другое
 * значение — не выбор: явный undefined перекрывает сырое значение адреса (роутер кладёт в поиск
 * маршрута и параметры, которые validateSearch не вернул), и экран берёт выбор из памяти браузера.
 */
function closedParam(search: Record<string, unknown>): { closed: '1' } | { closed?: undefined } {
  return search.closed === 1 || search.closed === '1' ? { closed: '1' } : { closed: undefined }
}
```
- Что делает: `validateSearch` канбана и списка сделок приводит `closed` к `'1'` или к явному `undefined`. Явный `undefined` нужен потому, что TanStack Router собирает поиск маршрута как `{ ...родительский, ...результат validateSearch }`: параметр, который разбор просто не вернул, остался бы в сыром виде.
- Почему здесь: тикет, п. 1: «Роутер (`validateSearch`) не разбирает `closed`». Решение оркестратора после раннего ревью — один разбор для обоих маршрутов сделок.
- Без него: `?closed=0` или `?closed=yes` в адресе списка считались выбором «без закрытых» и перекрывали выбор из памяти браузера.
- Требование: [Done when](../issues/48-wave-followups-web.md#done-when), п. 1
- Риски и пробелы test-ов: тест `apps/web/src/router.test.tsx` («`closed` с другим значением — не выбор…») проверяет только список. У канбана поведение то же, но отдельного теста нет. Тип `KanbanMenuSearch.closed` расширен до `'1' | undefined` (`list-selection.ts`).

## 3. Ссылки канбана в список переносят «закрытые»

Code: `apps/web/src/routes/deals/kanban-page.tsx:399-410` · key lines: 404, 408
```tsx
function listHref(
  projectCode: string,
  pipelineId: string,
  stageId: string | undefined,
  menu: ListMenuState,
  closed: boolean,
): string {
  const params: Record<string, string> = { ...menuSearchOf({ ...menu, pipeline: pipelineId }) }
  if (stageId) params.stage = stageId
  if (closed) params.closed = '1'
  return projectHref(projectCode, `/deals/list?${new URLSearchParams(params)}`)
}
```
- Что делает: адрес списка получает `closed=1`, когда на канбане показаны закрытые сделки. Параметр обязательный, поэтому обе ссылки передают его явно: переключатель видов «Список» берёт `view.closed`, ссылка «ще N — відкрити списком» колонки — `scope.closed`.
- Почему здесь: тикет называет `kanban-page.tsx` (ссылка listHref).
- Без него: из канбана с закрытыми сделками список открывался без них.
- Требование: [Done when](../issues/48-wave-followups-web.md#done-when), п. 1
- Риски и пробелы test-ов: тест проверяет ссылку «Список» и открывает список по ней. Ссылку колонки тест не проверяет: она появляется только после 500 карточек в колонке (`COLUMN_LIMIT`).

## 4. Предпросмотр редактора фильтра считает по «закрытым»

Code: `apps/web/src/routes/deals/list/list-view.tsx:413-424` · key lines: 418, 422, 423
```tsx
  async function previewFilter(conditions: FilterGroup): Promise<FilterPreview> {
    // «Закрытые» — как у выдачи списка (тикет crm-pipedrive-look/48): предпросмотр считает то же,
    // что список покажет после «Застосувати».
    const scoped: ListScope = {
      filter: previewTree(menu, conditions),
      ...(closed ? { closed } : {}),
    }
    const keys = shownColumns.slice(0, 3)
    const [page, total] = await Promise.all([
      api.page(projectId, entity, { ...scoped, sort: defaultSort, limit: PREVIEW_ROWS }),
      api.count(projectId, entity, scoped),
    ])
```
- Что делает: первые строки и число в предпросмотре запрашиваются с тем же `closed`, что выдача списка.
- Почему здесь: тикет, п. 1: «предпросмотр редактора фильтра не получает `closed`». Предпросмотр живёт в `ListView`; файл добавлен в список файлов тикета решением оркестратора.
- Без него: при «Показати закриті угоди» предпросмотр считал только открытые сделки, а список после «Застосувати» показывал все.
- Требование: [Что сделать](../issues/48-wave-followups-web.md#что-сделать), п. 1
- Риски и пробелы test-ов: тест в `apps/web/src/routes/deals/list/lists.test.tsx` ждёт «3 угоди» и `closed: true` в запросе страницы предпросмотра.

## 5. Правило h2 каркаса — только для h2 без своего класса

Code: `apps/web/src/layout/app-layout.css:277-282` · key lines: 279
```css
/* Подзаголовок экрана — h2 без своего класса (тикет crm-pipedrive-look/48). h2 с классом
   (заголовок окна, колонки канбана, блоков карточки, ленты) оформляет свой компонент. */
.app-layout__main h2:not([class]) {
  font: 500 var(--fs-h3) / var(--lh-h3) var(--ff-display);
  letter-spacing: var(--tr-h3);
}
```
- Что делает: шрифт подзаголовка экрана получают только h2 без атрибута `class` (разделы настроек, профиль). h2 с классом оформляет свой компонент.
- Почему здесь: тикет, п. 2: «сузить до заголовка страницы». Вид селектора — решение оркестратора после раннего ревью.
- Без него: правило со специфичностью 0-1-1 перебивало одноклассовые правила компонентов (`.timeline__title`, `.record-card__block-head`, `.tasks-calendar__title` задают размер 16 px или `--fs-h3` и шрифт текста), а авторам двухклассовых правил приходилось его обходить.
- Требование: [Что сделать](../issues/48-wave-followups-web.md#что-сделать), п. 2
- Риски и пробелы test-ов: `apps/web/src/layout/app-layout-css.test.ts` проверяет селектор в файле, happy-dom стили не применяет. У h2 с классом, чьё правило задаёт только размер (лента, блоки карточек, календарь, имена вебхуков и источников), сменятся гарнитура, межстрочный интервал и разрядка. В браузере не проверено: профилей Browser нет.

## 6. API отдаёт часовой пояс проекта

Code: `apps/api/src/projects/projects.ts:36-38` · key lines: 37
```ts
  const { rows } = await sql<ProjectSummary>`
    select id, code, name, timezone from public.user_projects(${userId}) order by name, code
  `.execute(db)
```
- Что делает: «мои проекты» отдают `timezone`. Так же сделано в создании проекта (`create_project`) и в `GET /project`. Обе функции базы возвращают целую строку `project`, поэтому миграция не нужна. Тип `ProjectSummary` (`packages/shared`) получил обязательное поле `timezone`.
- Почему здесь: клиент получает проекты из `GET /projects` (`router.tsx`, `beforeLoad` маршрута `app`). Пояс хранится в `project.timezone`, в нём сервер уже считает относительные даты ([ADR 0007](../../../docs/adr/0007-otnositelnye-daty-v-filtrakh.md)).
- Без него: клиенту неоткуда взять пояс проекта.
- Требование: [Что сделать](../issues/48-wave-followups-web.md#что-сделать), п. 3
- Риски и пробелы test-ов: тест в `apps/api/src/projects/projects.test.ts` меняет пояс в базе и сверяет создание, список и текущий проект.

## 7. Каркас передаёт пояс проекта в модуль формата

Code: `apps/web/src/format/format-provider.tsx:186-195` · key lines: 188, 193
```tsx
  const context = useContext(PreferencesContext)
  const preferences = context?.preferences
  const timeZone = context?.timeZone
  const language = isLanguage(i18n.language) ? i18n.language : DEFAULT_LANGUAGE
  const dateFormat = preferences?.dateFormat ?? DEFAULT_DATE_FORMAT
  const timeFormat = preferences?.timeFormat ?? DEFAULT_TIME_FORMAT
  return useMemo(
    () => createFormat({ language, dateFormat, timeFormat, timeZone }),
    [language, dateFormat, timeFormat, timeZone],
  )
```
- Что делает: `useFormat()` берёт пояс из `FormatProvider`, а `AppShell` (`router.tsx`) передаёт туда `timezone` проекта из адреса. `createFormat` уже умел показывать моменты в заданном поясе. День `YYYY-MM-DD` и время на часах `HH:MM` не сдвигаются.
- Почему здесь: тикет называет `format-provider.tsx`. Поставщик стоит в каркасе один раз, и все экраны получают формат через него.
- Без него: «Створено», журнал, лента и другие моменты показывались в поясе браузера.
- Требование: [Что сделать](../issues/48-wave-followups-web.md#что-сделать), п. 3
- Риски и пробелы test-ов: вне каркаса и на адресе без проекта — пояс браузера. Расчёт «сегодня» в клиенте (`new Date()`) и границы дней в условиях фильтра (полночь в поясе браузера, `condition-row.tsx`) к поясу проекта не привязаны. Тесты, ждавшие моменты в поясе машины (`kanban-page`, `deal-card-page`, `audit-page`, `history-page`, корзина в `lists.test.tsx`), теперь задают моменты в поясе проекта Europe/Kyiv.

## 8. Телефон и email задачи — одного человека из всех `contactIds`

Code: `apps/api/src/tasks/list.ts:237-250` · key lines: 237, 242, 243, 244
```ts
  const contacts = await contactDetails(ctx, [...new Set(page.flatMap((row) => row.contact_ids))])
  return ok({
    data: page.map((row) => {
      // Телефон и email — одного человека (тикет crm-pipedrive-look/48): первого по порядку
      // contactIds, которого роль видит и у которого есть телефон или email.
      const contact = row.contact_ids
        .map((id) => contacts.get(id))
        .find((found) => found !== undefined && (found.phone !== null || found.email !== null))
      return {
        ...taskView(row),
        contactPhone: contact?.phone ?? null,
        contactEmail: contact?.email ?? null,
        overdue: row.overdue,
      }
```
- Что делает: контакты читаются для всех людей задачи на странице. `contactDetails` по-прежнему отбрасывает людей вне охвата роли, в корзине и слитых. Строка берёт телефон и email одного человека: первого по порядку `contactIds` (порядок — по id), у кого есть хотя бы одно из двух.
- Почему здесь: телефон и email считает API, веб их только показывает. Тикет называл `tasks-page.tsx`, поэтому файл API добавлен в список файлов решением оркестратора. Его же решение — брать оба поля у одного человека, а не по отдельности; владелец подтвердит.
- Без него: первый человек вне охвата или без контактов давал пустые ячейки, даже когда второго роль видит.
- Требование: [Что сделать](../issues/48-wave-followups-web.md#что-сделать), п. 4
- Риски и пробелы test-ов: у человека с телефоном, но без email, email другого человека в строку не попадает (ожидание теста «Телефон і пошта в різних»). Подставной клиент веба (`fake-tasks-screen-api.ts`) повторяет это правило. Описание полей в OpenAPI обновлено.

## 9. Что сознательно не меняли

- Порядок людей задачи (`contactIds` по id, а не по порядку добавления): тикет его не уточняет.
- Комментарий в `apps/web/src/format/format.ts:25` («без него — в поясе браузера, как сейчас во всех экранах») и комментарии о специфичности h2 в `deal-card.css` и `kanban.css`: эти файлы не входят в список файлов тикета.
- `condition-row.tsx` — его правит открытый PR #249.

## 10. Как проверено

- `pnpm vitest run apps/web/src/router.test.tsx apps/web/src/format/format-provider.test.tsx apps/web/src/routes/deals/list/lists.test.tsx apps/web/src/routes/deals/kanban-page.test.tsx apps/web/src/routes/tasks/tasks-page.test.tsx apps/web/src/layout/app-layout-css.test.ts apps/web/src/routes/deals/list/list-menu.test.tsx` — exit 0.
- `pnpm vitest run apps/api/src/projects/projects.test.ts apps/api/src/tasks/list-contact.test.ts apps/api/src/tasks/api-key.test.ts apps/api/src/members/members.test.ts` — exit 0.
- Тесты экранов, которые форматируют моменты в каркасе (`audit-page`, `deal-card-page`, `history-page`, календарь, `lost-dialog` и другие): exit 0. Календарь и `lost-dialog` под нагрузкой машины падали по лимиту ожидания, отдельным прогоном прошли.
- Мутанты (условие снято, файл восстановлен из копии): `closedParam`, `closed` в `listHref`, `closed` в предпросмотре, `timeZone` в `AppShell`, правило одного человека в `list.ts`, селектор h2, пояс в `useFormat`, `timezone` в списке проектов — каждый ломает свой тест.
- `apps/web/src/routes/deals/kanban-css.test.ts` ждал прежний селектор `.app-layout__main h2` (красный CI PR #261). Теперь он требует `.app-layout__main h2:not([class])` и сверяет вес названия этапа только с правилами h2 из base.css. Мутант «селектор каркаса без `:not([class])`» ломает этот тест. Все CSS-тесты веба (`*-css.test.ts`) и `deal-card-page.test.tsx` — exit 0.
- `gate fast` (lint, typecheck) — exit 0.

## Проверить себя

1. Почему разбор `closed` возвращает явный `undefined`, а не пустой объект?
   - Ответ: роутер собирает поиск маршрута из родительского поиска и результата `validateSearch`. Параметр, которого разбор не вернул, остаётся сырым, а явный `undefined` его перекрывает.
   - Строки: `apps/web/src/router.tsx:383-387`
2. Сделка создана 2026-12-03 в 12:00 UTC, проект на Киритимати (UTC+14), браузер в Киеве. Какую дату покажет «Створено» и откуда берётся пояс?
   - Ответ: 04.12.2026. Пояс приходит из `timezone` проекта в адресе через `FormatProvider` в `useFormat`.
   - Строки: `apps/web/src/format/format-provider.tsx:186-195`
3. У задачи два человека: первый с телефоном без email, второй с email. Что будет в колонке email?
   - Ответ: пусто. Оба поля берутся у первого человека, у которого есть хоть что-то, и email второго не подмешивается.
   - Строки: `apps/api/src/tasks/list.ts:242-244`

## 11. Что нашёл review и что осталось

> VERIFIED
> Noted: вне диффа — комментарий apps/web/src/format/format.ts:25 («в поясе браузера, как сейчас во всех экранах») устарел; двухклассовые селекторы kanban.css:78 и deal-card.css:298,387 писались против старого правила h2 каркаса и больше не нужны; точная дата условия фильтра (condition-row.tsx:269) — полночь в поясе браузера, а сервер считает дни в поясе проекта (файл правит открытый PR #249)
> Noted: вид заголовков h2 с классом (шкала событий, блоки карточки записи, заголовок календаря, имена вебхуков и источников заявок) в браузере не проверен — нет браузерного профиля; правило телефона и email «от одного человека» — решение оркестратора без владельца, ждёт подтверждения
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 59600
>
> Не проверил: скриншоты экранов с h2 с классом — нет браузерного профиля; полный pnpm verify локально — запрещён правилом проекта, подтверждение — ci-ok.

Code: `apps/web/src/format/format.ts:25-25` · key lines: 25

```ts
//   `timeZone` настроек; без него — в поясе браузера, как сейчас во всех экранах.
```
