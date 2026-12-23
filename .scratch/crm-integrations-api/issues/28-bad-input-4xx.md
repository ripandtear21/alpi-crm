# Неверные даты, символ с кодом 0 и слишком мелкие деньги — понятный отказ, а не 500

Type: task
Status: done 2026-12-22T19:35Z
PR: #416
Branch: crm-integrations-api-28-bad-input-4xx
Blocked by: —
Source: предложение из итогового отчёта 2026-12-22; поручение управляющей сессии worfy master от 2026-12-22 по умолчанию, не решение владельца: владелец может изменить

Часть неверных данных проходит проверку API и падает уже в базе: ответ 500. Поле «деньги» молча превращает 0,000000001 в 0. Найдено при проверке тикета 24.

## Что сделать

1. Условие фильтра с датой, которой нет в календаре (30 февраля), или с поясом, который база не принимает (+23:00), — отказ 4xx с путём к условию. Одинаково при применении, предпросмотре, сохранении и чтении уже сохранённого фильтра.
2. `expectedCloseDate` с годом 0000 — 4xx. Проверить и другие поля-даты того же вида: свои поля «дата» и «период», задачи.
3. Символ с кодом 0 (`\u0000`) в тексте — 4xx во всех местах, где строка из запроса уходит в базу: курсор, условия фильтра, поиск, поля записей. Лучше одно общее место, чем проверка в каждом маршруте.
4. Поле «деньги»: положительная сумма, которая округляется до 0,00, — отказ с причиной `precision`, как у цены товара (тикет 24). 0, 0,01 и 0.1 + 0.2 приняты.
5. Перенос из Pipedrive и приём заявок эти правила не должны обрушить: одна плохая строка не останавливает проход.

## Where in code

- `packages/shared/src/filters/index.ts` (чтение значения `date`, `text`)
- `packages/shared/src/fields/values.ts` (`money`, `isDate`)
- `apps/api/src/deals/deals.ts` (`readDate`), общий разбор тела и курсоров в `apps/api/src/http/`

## Done when

- [ ] Тесты: каждый случай отвечает 4xx, прежние верные значения приняты; сохранённый раньше фильтр с такой датой не роняет список.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/bad-dates.test.ts`, то же с nul-input, values, filters/index — exit 0 · mac - · 3bfb32aaab8614a46ee59a7f8514ed19cf03046a
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/bad-dates.test.ts`, то же с nul-input, values, filters/index, condition-row — exit 0 · mac - · eea20c401d6fe2d80e7828f5fc3004cade33cfea
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/bad-dates.test.ts`, то же с nul-input, key-undo, purchases — exit 0 · mac - · 3e1724ca309ed807681c9a98c2374c12aa81362b
  - evidence: review pass · PR #416 · - - · 752158c189629667ec3d0f3fad40aa31dedac6a2
- [ ] Перечень маршрутов, проверенных на символ с кодом 0, — в «Результате».
  - evidence: test-run pass · `pnpm vitest run apps/api/src/http/nul-input.test.ts` exit 0 · mac - · 3bfb32aaab8614a46ee59a7f8514ed19cf03046a
  - evidence: test-run pass · `pnpm vitest run apps/api/src/http/nul-input.test.ts` exit 0 · mac - · eea20c401d6fe2d80e7828f5fc3004cade33cfea
  - evidence: test-run pass · `pnpm vitest run apps/api/src/http/nul-input.test.ts` exit 0 · mac - · 3e1724ca309ed807681c9a98c2374c12aa81362b
  - evidence: review pass · PR #416 · - - · 752158c189629667ec3d0f3fad40aa31dedac6a2
- [ ] `pnpm verify` зелёный (CI).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/51138922363 · ci - · 752158c189629667ec3d0f3fad40aa31dedac6a2

Проверка: линза правильности (`correctness`).

## Результат

**Даты в условиях фильтра.** День не из календаря (30 февраля, год 0000) и пояс дальше ±15:59 отклоняет общий разбор (`readScalar`, `packages/shared/src/filters/index.ts`): `400` с путём `filter.and.0.value`, при сохранении — `conditions.and.0.value`. Пояса до ±15:59 PostgreSQL принимает, они работают. Правило одно для списков, счётчиков, момента «увійшов на етап», сохранения и массовых операций по условиям.

**Уже сохранённый фильтр с такой датой.** Применение — `400` с путём `filter_id.and.0.value` вместо 500. Список `GET /v1/filters`, сам фильтр и его правка работают: условие можно исправить. Молча пропустить такое условие нельзя: выборка стала бы шире. Если из фильтра убраны условия по недоступным полям, номера сдвинуты, и путь — просто `filter_id`. Редактор фильтра показывает у такой даты пустое поле, а не другой день (`condition-row.tsx`, правило `isFilterMoment` — то же, что у `parseFilter`).

**Поля-даты.** Проверка дня теперь одна, `isCalendarDay` (`packages/shared/src/fields/values.ts`).

- `expectedCloseDate` с годом 0000 — `400` (был 500).
- Свои поля «дата» и «період» — `422`, причина `format`. Раньше год 0000 сохранялся: значение лежит текстом, базу оно не роняло.
- Условия фильтра по этим полям — `400`. Раньше год 0000 давал 200 и сравнивался как текст.
- Неизменённое старое значение с годом 0000 правке других полей не мешает: `prepareCustom` (`apps/api/src/fields/values.ts`) сначала сравнивает с прежним значением. Новое плохое значение — `422`, в том числе число вне диапазона (`1e999`) в пустом поле.
- Срок ключа API и период отката его изменений: «30 февраля» — `400` с путём (`expiresAt`, `from`, `to`). Раньше оно молча становилось 2 марта, и откат захватывал лишние дни.
- Даты задач отвечали `400` и до тикета (исправлено в тикете 24), теперь это закреплено тестом.

**Символ с кодом 0.** Одно место — `rejectNul` (`apps/api/src/http/nul-input.ts`), оно стоит в `app.ts` после проверки входа и до всех маршрутов. Проверяет путь и параметры адреса (`%00`), значения и ключи JSON на любой глубине. Форму читает только Better Auth (вход), поэтому у маршрутов `/auth/` с типом формы проверяются и разобранные поля — имена и значения: сырой байт 0 и форма, похожая на JSON, тоже отклоняются. Ответ — `400 INVALID_INPUT` с `details.path`; символ в ключе — путь объекта с этим ключом. Текст `\u0000` шестью знаками и `%2500` проходят, тело маршрут получает без изменений.

Внутрь строк эта проверка не смотрит, поэтому ещё в двух местах проверка своя: условия фильтра (`parseFilter`) и текстовый курсор (`validCursorValue`, `apps/api/src/filters/page.ts`). Код отказа там — свой у раздела, например `INVALID_DEAL`.

Перечень запросов, проверенных тестом `apps/api/src/http/nul-input.test.ts`. Каждый отправлен с символом 0 и без него. До правки все отвечали 500, кроме отмеченного:

- адрес, сессией: `GET /v1/search?q=`, `GET /v1/organizations?q=`, `GET /v1/deals?owner=`, `GET /v1/filters?q=`, `DELETE /v1/filter-favorites/users/{id}`;
- адрес, ключом: `GET /v1/organizations?name=`, `GET /v1/contacts?email=` (было `422 INVALID_EMAIL`, стало `400`);
- записи: `POST` и `PUT /v1/contacts`, `POST` и `PUT /v1/organizations`, `POST` и `PUT /v1/deals` (название, новый контакт, значение и код своего поля), `POST /v1/deals/{id}/notes`, `POST /v1/tasks`, `POST /v1/products`; ключом — `PATCH /v1/deals/{id}`, `PATCH /v1/contacts/{id}`;
- настройки: `POST` для `/v1/filters`, `/v1/pipelines`, `/v1/pipelines/{id}/stages`, `/v1/lost-reasons/groups`, `/v1/deal-labels`, `/v1/task-types`, `/v1/field-groups`, `/v1/api-keys`, `/v1/intake-sources`, `/teams`, `/roles`, `/projects`;
- учётная запись: `POST /auth/sign-in/email` (JSON и форма), `POST /auth/update-user`;
- текстовый курсор: `/v1/organizations?name=`, `/v1/organizations/list`, `/v1/contacts/list`, `/v1/deals` по названию и по своему полю;
- параметр `filter`: `/v1/deals` (текст, пользователь, список пользователей, свои поля «текст» и «користувач»), `/v1/contacts/list`, `/v1/organizations/list`, `/v1/tasks`.

Остальные маршруты стоят за той же проверкой, отдельного запроса к каждому в тесте нет. Не проверяются загрузка файла (в содержимом нулевые байты законны, имя очищает `readFileName`) и приём заявок.

**Поле «деньги».** Положительная сумма меньше копейки — `422 CUSTOM_FIELD_INVALID` с причиной `precision`. Приняты 0, 0,01 и 0.1 + 0.2. Код причины в интерфейсе уже переведён: «Не більше двох знаків після коми.» Форма показывает его у поля и запрос не отправляет; добавлен тест.

**Приём заявок** символ с кодом 0 по-прежнему убирает и заявку принимает: он стоит до `rejectNul`, тест есть. Проверку значений своих полей он не использует.

**Перенос из Pipedrive.** Дата с годом 0000 в своём поле ложится в `pipedrive_unmapped`, остальные поля записи переносятся. Сумму перенос округляет до проверки, новый отказ её не касается. Год 0000 в ожидаемой дате сделки и лида и в сроке задачи — запись переносится без даты, исходное значение в `pipedrive_unmapped`; раньше такая запись не записывалась. «Дата брони» с годом 0000 — строки «Бронь» по дате нет, значение тоже в `pipedrive_unmapped`; раньше товары такой сделки не записывались. Папки `packages/apps`, названной в поручении, в репозитории нет: приём и перенос — в `apps/api/src/intake` и `apps/api/src/pipedrive-sync`.

**Описание API.** Правило про символ с кодом 0 — в общем разделе «Ошибки» OpenAPI (`apps/api/src/openapi/openapi.ts`). В `docs/setup/integrations-api.md` — оно же, даты, путь `filter_id.and.0.value` и причина `precision`.

**Вне списка «Where in code»:** `apps/api/src/app.ts` (подключение), `apps/api/src/filters/page.ts` (курсор), `apps/api/src/contacts/list.ts` (путь к условию сохранённого фильтра), `packages/shared/src/filters/custom.ts`, `packages/shared/src/nul.ts`, описание API и руководство. По замечаниям проверки PR — ещё `apps/api/src/fields/values.ts`, `apps/web/src/components/filter-menu/condition-row.tsx`, `apps/api/src/pipedrive-sync/deals.ts`, `tasks.ts` и `purchases.ts`, `apps/api/src/api-keys/routes.ts`.

**Прежние тесты** проходят, ни одно ожидание не изменилось. Мутанты в копии дерева — 31, все красные.
