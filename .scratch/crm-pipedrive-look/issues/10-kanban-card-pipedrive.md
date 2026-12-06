# Карточка канбана как в Pipedrive: метка, организация, дата, аватар ответственного

Type: task
Status: done 2026-12-06T13:52Z
PR: #244
Branch: crm-pipedrive-look/10
Blocked by: 01, 09
Source: решение владельца 2026-12-04 (пункт 2 — «карточка канбана и метки»); .scratch/crm-pipedrive-look/spec.md («Канбан и боковая панель»; «Подтверждено владельцем 2026-12-04»: дата на карточке); docs/research/pipedrive-parity.md (строки 4.4, 4.7); экран Pipedrive — docs/research/pipedrive-screens.md (§2.3 «Карточка сделки на канбане»); после `crm-filters/19` и `crm-filters/24` (сортировка канбана); после 42 (`labelIds` в выдаче канбана) — через 01

## Что сделать

Повторяет карточку Pipedrive (`pipedrive-screens.md` §2.3).

1. API не меняется: `organizationName` и `createdAt` уже есть в выдаче канбана и списка (`apps/api/src/deals/board.ts:111`, `:113`, `:575-578`), `labelIds` добавляет тикет 42. Меняется только веб-клиент: тип `BoardDeal` в `deals-api.ts` и фейк `fake-deals-api.ts` получают эти поля, если их там нет.
2. `components/deal-card/deal-card.tsx` сверху вниз: полоска меток — `LabelStripe` тикета 01; заголовок жирным до 4 строк с обрезкой; организация серым в одну строку; контакт серым; дата — «Створено» (через модуль формата, если тикет 04 слит, иначе как сейчас), при сортировке канбана по «Час оновлення» — время обновления; плашка «Виграно» / «Програно» у закрытых; сумма; нижняя строка — слева круг с инициалами ответственного (подсказка — имя; без ответственного — «без відповідального» и «Взяти в роботу», как сейчас), справа метка следующей задачи. «⋯» остаётся.
3. Справочник меток — клиент тикета 01 (`GET /v1/deal-labels`), один запрос на канбан.
4. До 3 своих полей воронки под карточкой — как сейчас.
5. Переводы — `deals`.

## Where in code

- `apps/web/src/components/deal-card/deal-card.tsx`, `deal-card.css`
- `apps/web/src/routes/deals/deals-api.ts`, `fake-deals-api.ts`, `kanban-page.tsx` (передача меток и сортировки)
- `apps/web/src/locales/{uk,ru}/deals.json`
- тесты рядом

## Done when

- [ ] Тест карточки: порядок строк как в Pipedrive; полоска метки с названием в доступном имени; инициалы и имя ответственного; организация скрыта, если её нет; дата меняется на время обновления при сортировке «Час оновлення».
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/deal-card/deal-card.test.tsx apps/web/src/routes/deals/kanban-page.test.tsx` exit 0 · mac - · 7661af8772e8ae656a15a353ceec4da0d501b204
  - evidence: review pass · PR #244 · - - · 88eaf478ba73d1f07fcb53d39e2cd26cf1cd170e
- [ ] Тест карточки: организация вне охвата (`organizationName: null`) не показывается.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/deal-card/deal-card.test.tsx` exit 0 · mac - · 7661af8772e8ae656a15a353ceec4da0d501b204
  - evidence: review pass · PR #244 · - - · 88eaf478ba73d1f07fcb53d39e2cd26cf1cd170e
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/deal-card/deal-card.test.tsx apps/web/src/routes/deals/kanban-page.test.tsx` exit 0 · mac - · 7661af8772e8ae656a15a353ceec4da0d501b204
  - evidence: review pass · PR #244 · - - · 88eaf478ba73d1f07fcb53d39e2cd26cf1cd170e
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px и 390 px).
  - evidence: review pass · PR #244 · - - · 88eaf478ba73d1f07fcb53d39e2cd26cf1cd170e
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · 7661af8772e8ae656a15a353ceec4da0d501b204
  - evidence: review pass · PR #244 · - - · 88eaf478ba73d1f07fcb53d39e2cd26cf1cd170e
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47650319715 · ci - · 88eaf478ba73d1f07fcb53d39e2cd26cf1cd170e

## Результат
