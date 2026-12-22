# Номер телефона не переносится посередине строки

Type: task
Status: done 2026-12-22T13:20Z
PR: #392
Branch: crm-build/19
Blocked by: None — can start immediately
Source: решение владельца 2026-12-02 по находке ревью PR #82 (`apps/web/src/components/timeline/timeline.tsx:373` — в узкой колонке «Журнал змін» номер `+380 70 600 0010` может разорваться посередине)

## Что сделать

Владелец 2026-12-02: номер телефона всегда показывается целиком на одной строке. Сейчас `formatPhone` даёт номер с обычными пробелами (`+380 70 600 0010`), и в узкой колонке браузер переносит его по любому из них.

- Каждый номер — отдельный элемент, который не переносится внутри (`white-space: nowrap`, класс Tailwind `whitespace-nowrap`). Перенос допускается только между номерами списка (после запятой).
- Места показа номера: «Журнал змін» (поле `phones` и пользовательское поле типа «телефон»), карточка контакта, карточка организации, окно объединения контактов, значение поля типа «телефон». Поле ввода формы контакта не трогать — это `input`, оно не переносится.
- Значение, которое не разбирается как номер, показывается как есть — тоже без переноса внутри.

## Where in code

- `apps/web/src/components/timeline/timeline.tsx` — показ значения поля `phones` (`:370-374`)
- `apps/web/src/components/custom-fields/field-editor.tsx` — показ значения поля типа «телефон»
- `apps/web/src/routes/contacts/$contactId/contact-card-page.tsx` — телефоны в карточке контакта
- `apps/web/src/routes/organizations/$organizationId/organization-card-page.tsx` — телефоны в карточке организации
- `apps/web/src/routes/contacts/merge/merge-dialog.tsx` — телефоны в окне объединения
- `apps/web/src/components/timeline/timeline.test.tsx`, тесты страниц карточек — проверки

## Done when

- [ ] Тест журнала: каждый номер изменения `phones` — отдельный элемент с `whitespace-nowrap`, номера разделены запятой вне этих элементов; тест красный на мутанте без класса.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/timeline/timeline.test.tsx` exit 0 (4 tests; на мутанте без класса — 1 failed) · mac - · 237fad5279a792e63f178d87a945cf4bcaa7b052
  - evidence: review pass · PR #392 · - - · b3279e7a9030a6dfcf7337437ffeef9b63c9c62d
- [ ] Тест карточки контакта (или общего компонента показа номера, если он появится): номер — в элементе с `whitespace-nowrap`.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/contacts/$contactId/contact-card-page.test.tsx` exit 0 (42 tests); `pnpm vitest run apps/web/src/ui/phone-number.test.tsx` exit 0 (5 tests) · mac - · 237fad5279a792e63f178d87a945cf4bcaa7b052
  - evidence: review pass · PR #392 · - - · b3279e7a9030a6dfcf7337437ffeef9b63c9c62d
- [ ] Скриншот «Журнал змін» в узкой колонке (ширина окна 1024 px, светлая и тёмная тема): номер на одной строке.
  - evidence: screenshot pass · Playwright page.screenshot, окно 1024 px, локальный стенд e2e (данные сида, сборка клиента ветки): /tmp/wave-cia-1/impl-crm-build-19/journal-1024-{light,dark}.png; каждый номер ленты — на одной строке · mac dev · 237fad5279a792e63f178d87a945cf4bcaa7b052
  - evidence: review pass · PR #392 · - - · b3279e7a9030a6dfcf7337437ffeef9b63c9c62d
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/51051197846 · ci - · b3279e7a9030a6dfcf7337437ffeef9b63c9c62d

## Результат

- Общий компонент показа номера — `apps/web/src/ui/phone-number.tsx`: `PhoneNumber` (номер через `formatPhone` в `<span class="whitespace-nowrap">`; `raw` — номер так, как он хранится) и `PhoneList` (номера через запятую, запятая вне элементов номеров).
- Tailwind в `apps/web` нет, поэтому класс `whitespace-nowrap` объявлен в `apps/web/src/styles/base.css`; без этого правила класс ничего не делал бы. Правило проверяет `apps/web/src/ui/phone-number.test.tsx`.
- Места из тикета: «Журнал змін» — поле `phones` (`timeline.tsx`) и пользовательское поле типа «телефон» (`components/custom-fields/custom-change.tsx`); карточка контакта — теперь это `components/record-fields/record-fields.tsx`, тот же блок «Контакт» виден в карточке сделки; карточка организации — список контактов и подсказка поиска; окно объединения — подсказка поиска и «Телефон … (не основний)»; значение поля типа «телефон» (`field-editor.tsx`).
- Места сверх тикета: подсказка поиска контакта в карточке сделки (`deal-sidebar.tsx`) и экран «Дублі» — записи группы и окно слияния (`duplicates-page.tsx`). Номер там показан так же, как раньше (E.164 без пробелов), изменён только перенос.
- Для этого `hint` в `ui/combobox.tsx` принимает разметку, а не только строку; в строке `merge.phone` словарей uk и ru вместо `{{phone}}` стоит тег `<phone/>`.
- Уже не переносятся, не менялись: колонки «телефон» и свои поля в списках сделок и контактов (`.list-table td`), «Телефон контакту» в списке задач (`.tasks-clip`), поля на карточке канбана (`.kanban-card__field dd`) — у них `white-space: nowrap` в CSS. Поиск в шапке и список организаций номер не показывают.
- Не менялось: подсказка контакта в `new-deal-dialog.tsx` — файл в этой волне правит тикет crm-integrations-api/21. Номер там в E.164, без пробелов.
- В карточке контакта очень узкая колонка по-прежнему обрезает номер многоточием, полный — в `title` (тикет crm-pipedrive-look/54).
- Изменено ожидание прежнего теста: `contact-card-page.test.tsx`, предпросмотр слияния — номер теперь отдельный элемент, поэтому тест ищет номер и сверяет текст всей строки; сам текст прежний.
- Скриншоты: локальный стенд e2e на данных сида, окно 1024 px, светлая и тёмная тема; в репозиторий не положены. В браузере измерено число строк у каждого номера ленты: на 1024 и 375 px — везде 1; если отключить правило, 3 из 9 номеров рвутся на две строки.
