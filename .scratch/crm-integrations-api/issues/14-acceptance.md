# Приёмка эпика «API для интеграций»: сценарий ключом API автотестом и руками владельца

Type: task
Status: done 2026-12-21T23:44Z
PR: #381
Branch: crm-integrations-api/14
Blocked by: 01, 02, 03, 04, 05, 12, 16
Source: .scratch/crm-integrations-api/spec.md («Приёмка владельцем», «Готово, когда»); образец — apps/api/src/acceptance/crm-api.acceptance.test.ts; поиск по id Pipedrive и сортировка по `updatedAt`/`wonAt` сюда не входят — их проверяют `crm-pipedrive-sync` и `crm-filters/24` (решение агента по возражению 2 критика, docs/product/critic/crm-integrations-api-2026-12-04.md; подтверждено владельцем 2026-12-04); пункты 6 и 7 сценария проверяют ключом готовый API другого эпика — после `crm-pipedrive-look/41`, `/42`, `/44` (метки, условие «Мітки»), `/02` (закрепление заметок) и `/45` (заметки с форматированием, очистка HTML); после эпика `crm-pipedrive-sync` (новый порядок эпиков, решение владельца 2026-12-04; номера другого эпика в Blocked by не читаются)

## Что сделать

1. Автотест `apps/api/src/acceptance/crm-integrations-api.acceptance.test.ts` на embedded PostgreSQL проходит пункты 1–10 раздела «Приёмка владельцем» spec.md ключом API с ролью «все» (образец харнесса и ключа — `apps/api/src/acceptance/crm-api.acceptance.test.ts`, `apps/api/src/testing/api-key.ts`). Метку администратор заводит сессией (`POST /v1/deal-labels`). Метки, закрепление и форматирование заметок (пункты 6 и 7) сделал `crm-pipedrive-look`; здесь они проверяются ключом, без своей реализации.
2. Владелец проходит сценарий руками на `pnpm seed` (`curl` или n8n); ответ владельца — в «Результат».

## Where in code

- `apps/api/src/acceptance/crm-integrations-api.acceptance.test.ts` — новое

## Done when

- [ ] Автотест приёмки проходит: `pnpm vitest run apps/api/src/acceptance/crm-integrations-api.acceptance.test.ts`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/acceptance/crm-integrations-api.acceptance.test.ts` exit 0 (10 passed) · mac - · a7ba5f99444354b0cea17ee601a3698f5c99f306
  - evidence: review pass · PR #381 · - - · 13c74a4eab9fc060ff62acfae97917e8c10f4970
- [ ] Автотест проверяет пункты 6 и 7 ключом поверх API `crm-pipedrive-look`: метка ставится и снимается по одной, чужая метка не пропадает; заметка с HTML сохраняет форматирование, `<script>` убран; закрепление чужой заметки ключом — `200`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/acceptance/crm-integrations-api.acceptance.test.ts` exit 0 (10 passed) · mac - · a7ba5f99444354b0cea17ee601a3698f5c99f306
  - evidence: review pass · PR #381 · - - · 13c74a4eab9fc060ff62acfae97917e8c10f4970
- [ ] Автотест проверяет пункт 2: бронь и пакет — строки товаров с `createdAt`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/acceptance/crm-integrations-api.acceptance.test.ts` exit 0 (10 passed) · mac - · a7ba5f99444354b0cea17ee601a3698f5c99f306
  - evidence: review pass · PR #381 · - - · 13c74a4eab9fc060ff62acfae97917e8c10f4970
- [ ] Автотест проверяет изоляцию: ключ второго проекта на каждом новом маршруте не видит записей первого (пункт 9).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/acceptance/crm-integrations-api.acceptance.test.ts` exit 0 (10 passed) · mac - · a7ba5f99444354b0cea17ee601a3698f5c99f306
  - evidence: review pass · PR #381 · - - · 13c74a4eab9fc060ff62acfae97917e8c10f4970
- [ ] Автотест проверяет, что `GET /v1/openapi.json` описывает все новые маршруты эпика (пункт 10).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/acceptance/crm-integrations-api.acceptance.test.ts` exit 0 (10 passed) · mac - · a7ba5f99444354b0cea17ee601a3698f5c99f306
  - evidence: review pass · PR #381 · - - · 13c74a4eab9fc060ff62acfae97917e8c10f4970
- [ ] (manual) Владелец прошёл сценарий руками на `pnpm seed`; его ответ записан в «Результат».
- [ ] `pnpm verify` зелёный (CI).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/50922076889 · ci - · 13c74a4eab9fc060ff62acfae97917e8c10f4970

## Результат

**Сделано.** `apps/api/src/acceptance/crm-integrations-api.acceptance.test.ts` — десять тестов, по одному на пункт сценария, на одних данных и по порядку. Запросы идут ключом API с охватом сделок и контактов «все». Метки, пользовательские поля, товары и источник регистраций заводит администратор сессией. Код приложения не менялся, ошибок, мешающих сценарию, приёмка не нашла.

- **Данные свои, не `pnpm seed`.** Seed считает даты от текущего времени, а сценарий от него не зависит. Время прихода регистраций задано явно: 2026-12-01, края суток и ровно `to`. API такого времени не принимает, поэтому `created_at` ставит служебное подключение; id фильтра в Pipedrive — тоже.
- **Два проекта, «ALPI» и «Франч», заведены одинаково:** те же названия, телефон человека, `event_id` и id фильтра Pipedrive.
- **Пункт 3** проверяет и тикет 16: контакт с просмотром вебинара удалён в корзину, девять полей его регистрации пусты, телефона и email в ответе нет.
- **Пункт 9:** в каждом ответе ключу «Франча» нет ни одного id проекта ALPI. Чтение и запись по чужому id — 404. Бронь ALPI, отправленная ключом «Франча» слово в слово с тем же `Idempotency-Key`, — тоже 404, а не сохранённый ответ. Строки ALPI во всех таблицах с `project_id` до и после отказов совпадают.

**Мутанты** (в копии дерева, тест красный):

- запись `Idempotency-Key` не действует — падает пункт 2;
- `visibleContacts` без условия `deleted_at` — пункт 3;
- `include=contact` без проверки права «контакты: смотреть» — пункт 4;
- RLS снята с одной из таблиц `field_group`, `product`, `deal`, `contact`, `saved_filter` — пункт 9.

Без RLS на `registration`, `field_definition`, `contact_phone`, `deal_product`, `note`, `deal_label` или `deal_label_link` по отдельности тест зелёный: чужие строки отсекает второе условие — соединение с таблицей под RLS, проверка сделки или явный `project_id`. Без RLS сразу на `registration` и `intake_source`, на `contact_phone` и `contact` пункт 9 падает.

**Расхождения сценария с кодом** (тест следует коду, `spec.md` не менялся):

- Пункт 6: `filter={"field":"labels",…}` отвечает 400 — корень фильтра всегда группа: `{"and":[{"field":"labels","op":"in","value":["<id метки>"]}]}`.
- Пункт 3: если удалить в корзину контакт вместе с его сделкой, регистрация пропадает из выдачи: список не показывает регистрации удалённых сделок. Строка с пустыми персональными данными видна, когда сделка живая: её основной контакт сменили, или человек в ней только участник.
- Пункт 1: скрытое поле по id — `404 NOT_FOUND` (тикет 01).

**Уточнения для ручного прохода на `pnpm seed`:**

- Пункт 1: в seed нет групп, скрытых от роли. Скрыть группу нужно самому в правах роли ключа.
- Пункт 2: товар брони в seed называется «Бронювання місця». Заголовок `Idempotent-Replayed` видно с `curl -i`.
- Пункт 3: даты seed — относительно дня запуска, поэтому `from` и `to` взять за последние дни.
- Пункт 4: для `contact: null` нужен второй ключ с ролью без права «контакты: смотреть».
- Пункт 5: `+` в `phone=+380…` кодировать не обязательно, номер находится и так.
- Пункт 6: метка «Призначена зустріч» в seed уже есть, создание ответит `409 LABEL_NAME_TAKEN`. Взять готовую или другое название. Фильтр передавать с кодированием: `curl -G "$CRM/api/v1/deals" --data-urlencode 'filter={"and":[…]}'`.
- Пункт 8: у фильтров seed нет id Pipedrive, ответ будет `[]`. Нужна база после переноса фильтров (`docs/setup/pipedrive-filters-import.md`).
- Пункт 9: ключ создаётся в проекте «Франч».

**Замечено вне тикета, не исправлено.** OpenAPI описывает `phoneRaw` регистрации как «Телефон, как прислан, если не разобран», но приём сохраняет его всегда, и у разобранного номера `phoneRaw` тоже заполнен (`apps/api/src/intake/process.ts`). Данных это не раскрывает: поле закрывается вместе с `phone`.

**Ответ владельца на ручной проход:** ещё не получен.
