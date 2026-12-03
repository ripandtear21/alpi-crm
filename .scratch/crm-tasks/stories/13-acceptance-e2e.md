# Code story — crm-tasks 13: Приёмка: задачи от карточки до колокольчика и ключа API

Kind: pr · Epic: crm-tasks · Ticket: 13 · PR: - · Language: ru

## 1. Что было не так

Тикеты 01–12 эпика задач сделаны, но сценария приёмки из `spec.md` не было. Ни один тест не проходил все 10 шагов на настоящем API, данных `pnpm seed`, ключе API и вебхуке. Не было и прогона экранов Playwright для задач. Поломка охвата задач или метки «следующая задача» на стыке тикетов ничем не ловилась.
- Требование: [Что сделать](../issues/13-acceptance-e2e.md#что-сделать), [Приёмка владельцем](../spec.md#приёмка-владельцем)

## 2. Менеджер сценария выбирается по меткам сделок seed

Code: `apps/api/src/acceptance/crm-tasks.acceptance.test.ts:273-290` · key lines: 275, 276, 281, 284, 286
```ts
    // «Сегодня» — задача на день или со временем не раньше чем через 20 минут: метка не
    // станет «просрочено», пока сценарий дойдёт до шага 3.
    const soon = new Date(Date.now() + 20 * MINUTE)
    const todayDeal = todayDeals.find(
      (d) =>
        d.nextTask?.startTime === null ||
        (localDate(soon) === today && (d.nextTask?.startTime ?? '') >= localTime(soon)),
    )
    if (!none[0] || !future[0] || !todayDeal) return null
    for (const deal of overdue) {
      const open = await tasks(admin, { deal: deal.id })
      const due = open.filter((t) => t.startDate <= today)
      const only = due[0]
      if (due.length === 1 && only && only.ownerId === ownerId) {
        return {
          none: none[0],
          future: future[0],
          today: todayDeal,
```
- Что делает: для менеджера команды 1 ищет сделки воронки ALPI с метками none, future и today. Для today годится только задача на день или задача, которая начнётся не раньше чем через 20 минут. Затем ищет просроченную сделку, у которой ровно одна открытая задача не позже сегодня и её ответственный — этот же менеджер. Если что-то не нашлось — `null`, и проверяется следующий менеджер.
- Почему здесь: метки seed случайны (`apps/api/src/seed/tasks-plan.ts`, `labelSlot`), а шаг 3 тикета требует четыре сделки seed с разными метками. Порог в 20 минут — замечание раннего обзора о зависимости от времени суток. Сама величина 20 минут нигде не обоснована.
- Без него: при неудачном seed шаг 3 падал бы не на защите, а на данных. Ещё он падал бы, если «сегодняшняя» задача успела бы стать просроченной. Или после «виконано» ближайшей осталась бы вторая сегодняшняя задача, а не новая — на послезавтра.
- Требование: [Что сделать](../issues/13-acceptance-e2e.md#что-сделать), шаг 3
- Риски и пробелы test-ов: если ни у одного из `seed.manager02…05` нет всех четырёх меток, `beforeAll` падает с сообщением «ни у одного менеджера команды 1 нет сделок со всеми метками». Около полуночи по Киеву «сегодняшняя» задача со временем не выбирается, остаются только задачи на день.

## 3. Напоминание — функция task-reminders с подменённым временем

Code: `apps/api/src/acceptance/crm-tasks.acceptance.test.ts:745-754` · key lines: 745, 749, 751, 753
```ts
    const start = zonedInstant(focusTask.startDate, focusTask.startTime ?? '')
    const at = (minutes: number) => new Date(start.getTime() + minutes * MINUTE)

    // Задача task-reminders раз в минуту — здесь с подменённым временем.
    await sendTaskReminders(h.appDb, at(-16))
    expect(await remindersOf(manager, focusTask.id)).toHaveLength(0)
    for (const minutes of [-15, -14, -10, -1, 0]) await sendTaskReminders(h.appDb, at(minutes))
    const reminders = await remindersOf(manager, focusTask.id)
    expect(reminders).toHaveLength(1)
    expect(reminders[0]?.taskStartAt).toBe(start.toISOString())
```
- Что делает: переводит начало задачи из «наивных» даты и времени в поясе проекта в момент времени (`zonedInstant`, `task-clock.ts`). Затем зовёт функцию фоновой задачи `sendTaskReminders` с моментами «за 16 минут» и от «за 15 минут» до начала. Колокольчик менеджера должен получить ровно одно напоминание.
- Почему здесь: в брифе тикета записано, что шаг 8 идёт на подменённом времени задачи `task-reminders`, без реального ожидания. Функция принимает `now` (`apps/api/src/notifications/reminders.ts`), а обработчик очереди pg-boss часов не принимает.
- Без него: пришлось бы ждать до 15 минут реального времени. Или нечем было бы проверить, что напоминание за 15 минут пишется ровно один раз.
- Требование: [Что сделать](../issues/13-acceptance-e2e.md#что-сделать), шаг 8
- Риски и пробелы test-ов: очередь pg-boss и расписание `* * * * *` автотест не проверяет. Их проверяет e2e: на стенде расписание включено, и тест ждёт напоминания о задаче, которая начнётся через 10 минут.

## 4. Шаг 10 берёт чужую задачу сам

Code: `apps/api/src/acceptance/crm-tasks.acceptance.test.ts:869-889` · key lines: 871, 879, 886, 888
```ts
    // Чужая задача — открытая задача другого менеджера команды, взятая глазами администратора
    // (не из шагов выше: шаг 10 проверяет охват сам по себе).
    const foreignTask = (await tasks(admin, { owner: recipient.id })).find(
      (t) => !transferredIds?.includes(t.id),
    )
    if (!foreignTask) throw new Error('у другого менеджера нет открытой задачи')
    const foreign = foreignTask.id

    const list = await tasks(manager, { done: 'all' })
    expect(list.length).toBeGreaterThan(0)
    expect(list.filter((t) => t.ownerId !== manager.id)).toEqual([])
    expect(list.map((t) => t.id)).not.toContain(foreign)

    // Календарь — период чужой задачи: администратор видит в нём задачи других менеджеров.
    const from = foreignTask.startDate
    const to = foreignTask.endDate
    const everyone = await tasks(admin, { from, to, done: 'all' })
    expect(everyone.map((t) => t.id)).toContain(foreign)
    const calendar = await tasks(manager, { from, to, done: 'all' })
    expect(calendar.filter((t) => t.ownerId !== manager.id)).toEqual([])
    expect(calendar.map((t) => t.id)).not.toContain(foreign)
```
- Что делает: администратор находит открытую задачу другого менеджера. Затем тест проверяет, что у менеджера с охватом «свои» нет чужих задач ни в списке (`done=all`), ни в календарном периоде этой задачи. Отрицание не пустое: администратор в том же периоде эту задачу видит. Дальше в шаге — прямой запрос (404) и массовое «Виконано» вместе с чужой задачей (403, `details.ids`).
- Почему здесь: замечание раннего обзора, пункт 1. В первой версии чужая задача бралась из `transferredIds` шага 6. Без охвата в `GET /v1/tasks` шаг 6 падает первым, и шаг 10 умирал на `TypeError`, не дойдя до проверки охвата.
- Без него: доказательство «шаг 10 красный без охвата» было бы пустым.
- Требование: [Done when](../issues/13-acceptance-e2e.md#done-when), пункт 3
- Риски и пробелы test-ов: мутация проверена один раз, правкой `apps/api/src/tasks/list.ts:105` в рабочем дереве. Шаг 10 стал красным на строке 879. Охват `GET /v1/tasks/:id` (`taskInScope`) этой мутацией не ломается — его ловит проверка 404.

## 5. Экраны — свой стенд и пояс проекта

Code: `e2e/crm-tasks-acceptance.spec.ts:85-93` · key lines: 86, 90
```ts
/** Вкладка как у проекта crm-tasks в playwright.config.ts: широкий экран, пояс проекта. */
function newContext(browser: Browser, baseURL: string) {
  return browser.newContext({
    baseURL,
    locale: 'uk-UA',
    timezoneId: PROJECT_TIMEZONE,
    viewport: { width: 1440, height: 900 },
  })
}
```
- Что делает: открывает вкладки менеджера и администратора с часовым поясом проекта (`Europe/Kyiv`). Поэтому «сегодня» клиента — метка в «Фокусе», дата формы, день календаря — совпадает с «сегодня» сервера. Тот же пояс задан проекту `crm-tasks` в `playwright.config.ts`.
- Почему здесь: тикет требует новый проект Playwright `crm-tasks` со своим стендом, как у `crm-history`. Общий `newContext` из `e2e/support/app.ts` пояс не задаёт, а клиент считает «сегодня» по часам браузера. Почему пояс не добавлен в общий помощник — не записано.
- Без него: на машине или в CI с поясом UTC около полуночи «завтра» теста и «завтра» клиента расходились бы.
- Требование: [Что сделать](../issues/13-acceptance-e2e.md#что-сделать), «Короткий прогон экранов на Playwright»
- Риски и пробелы test-ов: окно подсказки после выигрыша («задача через 3 місяці») e2e не проверяет — его нет в списке экранов тикета.

## 6. Что сознательно не меняли

- Код приложения не менялся. Расхождений с поведением не найдено.
- «Передати» шага 6 делает тимлид: с охватом «свои» назначить ответственным другого нельзя (`taskOwnerAllowed`, `apps/api/src/tasks/scope.ts`).
- Шаг 5 выигрывает сделку в воронке ALPI со значениями обязательных полей из выигранной сделки seed. Форма заполнения обязательных полей — не предмет этого сценария.

## 7. Как проверено

- `pnpm vitest run apps/api/src/acceptance/crm-tasks.acceptance.test.ts` — exit 0, 10 тестов.
- `pnpm e2e --project crm-tasks` — exit 0, 5 тестов.
- `pnpm verify` — exit 0: 152 файла, 1921 тест.
- `gate fast` — exit 0.
- Мутации, по одной временной правке:
  - без `.where(taskReadPredicate(ctx))` в `list.ts:105` — exit 1, красные шаги 6, 8 и 10;
  - без `.where('t.done_at', 'is', null)` в `next-task.ts:120` — exit 1, красные шаги 3, 4 и 9.

## Проверить себя

1. Почему шаг 10 не берёт чужую задачу из передачи шага 6?
   - Ответ: без охвата в списке шаг 6 падает первым, `transferredIds` остаётся пустым, и шаг 10 упал бы на `TypeError` до своей проверки охвата — доказательство мутации было бы пустым.
   - Строки: `apps/api/src/acceptance/crm-tasks.acceptance.test.ts:869-880`
2. Почему просроченная сделка шага 3 должна иметь ровно одну открытую задачу не позже сегодня?
   - Ответ: после «виконано» ближайшей должна стать новая задача на послезавтра; вторая сегодняшняя или просроченная задача оставила бы метку «today» или «overdue».
   - Строки: `apps/api/src/acceptance/crm-tasks.acceptance.test.ts:282-286`
3. Как автотест проверяет «напоминание один раз», не ожидая 15 минут?
   - Ответ: вызывает функцию задачи `task-reminders` с моментами до начала задачи: за 16 минут — ничего, затем несколько запусков в окне — одна запись благодаря уникальности напоминания.
   - Строки: `apps/api/src/acceptance/crm-tasks.acceptance.test.ts:749-753`

## 8. Что нашёл review и что осталось

> VERIFIED
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 48194
> Could not verify:
> - not verified: pnpm e2e --project crm-tasks и pnpm verify локально не запускались (глубина low); покрыты зелёным ci-ok на голове.
> - not verified: мутация apps/api/src/deals/next-task.ts:120 (шаг 3) не повторялась проверяющим.

Code: `apps/api/src/deals/next-task.ts:120-120` · key lines: 120

```ts
    .where('t.done_at', 'is', null)
```
