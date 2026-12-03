# Форма задачи: окно и вкладка «Задача» в карточке, календарь дня справа

Type: task
Status: done 2026-12-03T03:22Z
PR: #111
Branch: crm-tasks/05
Blocked by: 02, 04
Source: .scratch/crm-build/issues/09-tasks-epic-scope.md (Ответы владельца (2026-12-02), пункты 3, 4, 13); .scratch/crm-tasks/spec.md («Экраны», «Решено без владельца — подтвердить»); docs/research/our-pipedrive.md (раздел 3)

## Что сделать

1. Компонент формы `apps/web/src/components/task-form/` — один для окна и вкладки, вид как в нашем Pipedrive:
   - тема; тип — кнопки-значки неархивных типов (по порядку из настроек) с названием в подсказке;
   - дата и время «з — по» (конец может быть в другой день), «тривалість» пересчитывает конец; без времени — задача на день;
   - важность (низька / середня / висока), «вільно / зайнято», заметка;
   - ответственный (по умолчанию — я; список — `GET /v1/tasks/owners?for=write`, тикет 04), сделка, люди (несколько контактов), организация — поиск, как в карточке (`apps/web/src/components/search-bar/`, `participants/`); из карточки сделки — сделка, её основной контакт и организация подставлены;
   - галочка «Позначити як виконане» и «Результат» (7 значений пункта 3);
   - справа — календарь дня ответственного на выбранную дату: его задачи по времени, задачи на день строкой сверху, новая задача подсвечена; смена ответственного или даты перечитывает день. Колонка дня — отдельный компонент `apps/web/src/components/task-calendar/day-column.tsx`, его же возьмёт календарь (тикет 10).
2. Хук `useCompleteTask` в `components/task-form/` — единственный путь отметки «виконано» во всех местах (форма, «Фокус», метка, список задач); тикет 08 добавит в него окно «следующая задача».
3. Окно `TaskDialog` (создать и изменить) — открывается из любого места по id сделки, контакта или организации.
4. Вкладка «Задача» в ленте карточки вместо заглушки `composer.taskStub` (`apps/web/src/components/timeline/timeline.tsx:113-119`).
5. Клиент API задач — `apps/web/src/components/task-form/tasks-api.ts` и подменный `fake-tasks-api.ts` для тестов (образец — `apps/web/src/routes/settings/fake-*-api.ts`).
6. Новое пространство переводов `tasks` (uk/ru): `apps/web/src/locales/{uk,ru}/tasks.json`, подключить в `apps/web/src/i18n/resources.ts` и `apps/web/src/i18n/i18next.d.ts`.

## Where in code

- `apps/web/src/components/task-form/**` — новое
- `apps/web/src/components/task-calendar/day-column.tsx` — новое
- `apps/web/src/components/timeline/timeline.tsx`, `apps/web/src/locales/{uk,ru}/timeline.json` (только убрать `composer.taskStub`)
- `apps/web/src/locales/{uk,ru}/tasks.json` — новое
- `apps/web/src/i18n/resources.ts`, `apps/web/src/i18n/i18next.d.ts`
- тесты рядом

## Done when

- [ ] Тест формы: создание задачи на время, на день и на несколько дней отправляет верный запрос; «тривалість» меняет конец; галочка «виконано» с «Результат» закрывает задачу.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/task-form/task-form.test.tsx` exit 0 · mac - · 168b630ffd7bb33e734df0074af4074fde401362
  - evidence: review pass · PR #111 · - - · b4bce9b0282f5a4d4fb0513fe2118131a3ffe37e
- [ ] Тест: из карточки сделки подставлены сделка, основной контакт и организация; архивного типа нет среди кнопок.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/task-form/task-form.test.tsx` exit 0 · mac - · 168b630ffd7bb33e734df0074af4074fde401362
  - evidence: review pass · PR #111 · - - · b4bce9b0282f5a4d4fb0513fe2118131a3ffe37e
- [ ] Тест календаря дня: показывает задачи ответственного на дату, задачи на день — сверху; смена ответственного перечитывает день.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/task-form/task-form.test.tsx apps/web/src/components/task-calendar/day-column.test.tsx` exit 0 · mac - · 168b630ffd7bb33e734df0074af4074fde401362
  - evidence: review pass · PR #111 · - - · b4bce9b0282f5a4d4fb0513fe2118131a3ffe37e
- [ ] Тест: вкладка «Задача» в ленте открывает форму, заглушки нет; ошибка API (`403` за охватом) показана в форме понятным текстом uk/ru.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/timeline/timeline-task-tab.test.tsx` exit 0 · mac - · 168b630ffd7bb33e734df0074af4074fde401362
  - evidence: review pass · PR #111 · - - · b4bce9b0282f5a4d4fb0513fe2118131a3ffe37e
- [ ] Тест красный на мутанте: если форма отправляет задачу на день со временем `00:00` вместо пустого `start_time`, тест задачи на день падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/task-form/task-form.test.tsx` с мутантом startTime 00:00 в task-draft.ts toInput exit 1, красный тест задачи на день · mac - · 168b630ffd7bb33e734df0074af4074fde401362
  - evidence: review pass · PR #111 · - - · b4bce9b0282f5a4d4fb0513fe2118131a3ffe37e
- [ ] `pnpm verify` зелёный.
  - evidence: test-run pass · `pnpm verify` exit 0 · mac - · 168b630ffd7bb33e734df0074af4074fde401362
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47023748415 · ci - · b4bce9b0282f5a4d4fb0513fe2118131a3ffe37e

## Результат

- Форма `apps/web/src/components/task-form/task-form.tsx` (вкладка «Задача» в ленте и окно `task-dialog.tsx`), черновик и тело запроса — `task-draft.ts`, клиент — `tasks-api.ts` (из контекста `TasksApiProvider`, подменный — `fake-tasks-api.ts`), хук `use-complete-task.ts`, колонка дня — `apps/web/src/components/task-calendar/day-column.tsx`, переводы — пространство `tasks` (uk/ru). Заглушка `composer.taskStub` убрана.
- Мутант «задача на день со временем `00:00`» (проверено один раз): в `apps/web/src/components/task-form/task-draft.ts:117` пустое время заменено на `'00:00'` — `pnpm vitest run apps/web/src/components/task-form/task-form.test.tsx` exit 1, красный тест «задача на день: без времени уходит пустое startTime, не 00:00» (ожидалось `"startTime": null`, пришло `"00:00"`). Код возвращён.
- Значок типа `TaskTypeIcon` форма берёт импортом из `apps/web/src/routes/settings/task-types-page.tsx` (`task-form.tsx:12`): компонент из components зависит от экрана настроек. Оставлено по ранней проверке; перенести значок в `components/` — отдельным тикетом.
- Клиент задач в ленте берётся из контекста, а не пропсом `Timeline`: карточки сделки, контакта и организации тикет не правит, а окно задачи откроют «Фокус», метка, колокольчик и список (образец — `CustomFieldsApiProvider`).
