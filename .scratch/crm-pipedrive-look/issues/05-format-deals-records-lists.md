# Формат дат и денег через модуль: сделки, карточки записей и списки

Type: task
Status: done 2026-12-06T02:08Z
PR: #223
Branch: crm-pipedrive-look/05
Blocked by: 04
Source: решение владельца 2026-12-04 (пункт 3); отзыв критика 2026-12-04, возражение 3 (тикет разбит по областям: 05, 39, 40); .scratch/crm-pipedrive-look/spec.md («Личные настройки: формат дат и денег»); docs/research/pipedrive-parity.md (строка 0.3)

## Что сделать

Перевести на функции модуля тикета 04 все `Intl.DateTimeFormat`, `Intl.NumberFormat` и `toLocale*String` области сделок, карточек записей и списков: `components/deal-card/deal-card.tsx` (`formatMoney` уходит в модуль, импорты обновить), `components/deal-products/deal-products.tsx`, `components/custom-fields/field-editor.tsx`, `components/timeline/timeline.tsx`, `focus.tsx`, `routes/deals/$dealId/deal-sidebar.tsx`, `deal-changes.tsx`, `merge/merge-deal-dialog.tsx`, `registrations/registrations.tsx`, `routes/deals/list/list-view.tsx`, `deals-list-page.tsx`, `custom-values.ts`, `next-task-cell.tsx`, `uah-total.tsx`, `routes/contacts/contacts-list-page.tsx`, `routes/organizations/organizations-list-page.tsx` (точный список — `grep` по этим папкам на момент работы).

Нужной функции в модуле нет — не писать формат на месте, а добавить её в `apps/web/src/format/` с тестом и отметить в «Результате». В волне 5 модуль правит только этот тикет.

Ожидания тестов экранов меняются там, где прежний формат отличался от `dmy`/`24h` модуля, — правка ожиданий входит в тикет, каждая такая правка названа в «Результате». Переводы не трогать: в этой волне тикет 08 правит `locales/ru`.

## Where in code

- файлы, перечисленные выше, и их тесты
- `apps/web/src/format/**` — только добавление недостающей функции с тестом

## Done when

- [ ] `grep` по перечисленным папкам не находит `Intl.DateTimeFormat`, `Intl.NumberFormat` и `toLocale*String`.
  - evidence: test-run pass · `grep -rnE "Intl\.(DateTimeFormat|NumberFormat)|toLocale[A-Za-z]*String" components/deal-card components/deal-products components/custom-fields components/timeline routes/deals routes/contacts routes/organizations` exit 1 (нет совпадений) · mac - · 0a592fb95a6f4f6f14394e0454ddb2298e8e3735
  - evidence: review pass · PR #223 · - - · 33bc780f0523acaafd934fecb4fc0b68c2b7c301
- [ ] Тесты канбана, списков, карточек сделки, контакта и организации проходят; с настройкой `us` и `12h` канбан и карточка сделки показывают `Dec 4, 2026`, `3:13 PM`, `€10,455`.
  - evidence: test-run pass · `pnpm vitest run --maxWorkers=2` по 23 тестовым файлам components/{custom-fields,timeline} и routes/{deals,contacts,organizations} (канбан, списки, карточки сделки, контакта и организации; us/12h — kanban-page.test.tsx и deal-card-page.test.tsx) exit 0 · mac - · 0a592fb95a6f4f6f14394e0454ddb2298e8e3735
  - evidence: gate pass · `gate fast` exit 0 · mac - · 0a592fb95a6f4f6f14394e0454ddb2298e8e3735
  - evidence: review pass · PR #223 · - - · 33bc780f0523acaafd934fecb4fc0b68c2b7c301
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47586226620 · ci - · 33bc780f0523acaafd934fecb4fc0b68c2b7c301
- [ ] Скриншоты канбана, списка сделок и карточки сделки с `dmy`/`24h` и `us`/`12h`, светлая и тёмная тема, приложены к отчёту.
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47586226620 · ci - · 33bc780f0523acaafd934fecb4fc0b68c2b7c301

## Результат

Все вызовы `Intl.DateTimeFormat`, `Intl.NumberFormat` и `toLocale*String` в `components/deal-card`, `components/deal-products`, `components/custom-fields`, `components/timeline`, `routes/deals`, `routes/contacts` и `routes/organizations` (код и тесты) переведены на `useFormat()` (`apps/web/src/format/format-provider.tsx`) по списку соответствия тикета 04. Новых функций модулю не понадобилось: `apps/web/src/format/**` не менялся.

- `formatMoney` ушёл из `components/deal-card/deal-card.tsx` и из `components/deal-products/deal-products.tsx`; его вызовы (канбан, список сделок, итог «≈ N ₴», карточка сделки, окно слияния контактов `routes/contacts/merge/merge-dialog.tsx`) зовут `useFormat().formatMoney`.
- `routes/deals/list/custom-values.ts`: в `CustomFormat` добавлено поле `formatter: Format` — значения полей в списке и на карточке канбана пишет модуль. Поэтому в `routes/deals/kanban-page.tsx` (вне перечня тикета, тот же `routes/deals`) — одна строка `useFormat()` и поле `formatter` в `cardFormat`.
- Время на часах, которое экраны писали строкой как есть, теперь тоже идёт через `formatTime` — иначе `12h` их не задевал: время задачи в «Фокусі» (`focus.tsx`) и в колонке «Наступна задача» (`next-task-cell.tsx`), значение поля типа «час» (`field-editor.tsx`, `custom-values.ts`). Срок закрытия в «Деталі» карточки сделки (`deal-sidebar.tsx`) писался как `2026-12-04` — теперь `formatDate`. Дата курса НБУ в подсказке итога (`uah-total.tsx`) собиралась вручную `ДД.ММ.РРРР` — теперь `formatDate` (в `dmy` та же запись).
- Сумма в окне слияния сделок (`merge-deal-dialog.tsx`): была «300 EUR» (число и код валюты), стала «300 €» (`formatMoney`); без валюты — одно число.

Что изменилось на экране при `dmy`/`24h` (украинский интерфейс):
- даты списков сделок, контактов и организаций, дат-полей в списке и на канбане: `04.12.26` → `04.12.2026`;
- дата и время ленты, «Змін» сделки и регистраций: `04.12.26, 15:13` → `04.12.2026 15:13`;
- календарные дни карточки (срок закрытия, «Створено», поле «дата», «Фокус»): `4 груд. 2026 р.` → `04.12.2026`;
- деньги в товарах сделки, в сводке и «Деталі» карточки и в поле «гроші»: `100,00 EUR` → `100 €` (целые — без дробной части, знак узкий), дробные — `1 200,50 ₴` как было.

Правки ожиданий тестов:
- `components/custom-fields/custom-fields.test.tsx` — «гроші» `1 200,50 ₴` (строкой, а не через `Intl`), «дата» `25.11.2026`, «інтервал дат» `01.11.2026 – 05.11.2026`.
- `routes/deals/$dealId/deal-card-page.test.tsx` — сумма сделки и «Сума по товарах» `100 €` / `200 €` вместо `100,00 €`; предпросмотр слияния «Сума: 300 €» вместо «300 EUR».

Новые тесты (`us`/`12h` через `fakePreferencesApi`, `dmy`/`24h` по умолчанию):
- `routes/deals/$dealId/deal-card-page.test.tsx` — карточка: `€10,455`, `Dec 4, 2026` (сводка и «Деталі»), лента `Dec 4, 2026, 3:13 PM`; при `dmy`/`24h` — `10 455 €`, `04.12.2026`, `04.12.2026 15:13`.
- `routes/deals/kanban-page.test.tsx` — карточка канбана с полями «дата» и «час»: `€10,455`, `Dec 4, 2026`, `3:13 PM`; при `dmy`/`24h` — `10 455 €`, `04.12.2026`, `15:13`.
- `routes/deals/list/next-task-cell.test.tsx` — `Dec 1, 9:30 AM`.

Скриншоты (Playwright `page.screenshot()` на собранном клиенте и стенде `e2e/global-setup.ts`, пользователь `seed.admin`): канбан, список сделок и карточка сделки × `dmy`/`24h` и `us`/`12h` × светлая и тёмная тема — 12 снимков, пути в отчёте исполнителя.
