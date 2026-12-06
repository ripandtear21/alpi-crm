# Метки в вебе: клиент справочника меток, чип, полоска и выбор меток

Type: task
Status: done 2026-12-06T11:35Z
PR: #240
Branch: crm-pipedrive-look/01
Blocked by: 41, 42
Source: решение владельца 2026-12-04 (пункт 2 — «карточка канбана и метки»); решение оркестратора 2026-12-04 по новому порядку эпиков: модель и API меток — тикеты 41, 42 этого эпика (перенесены из `crm-integrations-api/06`, `07`), здесь только интерфейс; .scratch/crm-pipedrive-look/spec.md («Модель данных» — контракт меток); после 41 (справочник `/v1/deal-labels`) и 42 (`labelIds`, метки на сделке по одной); docs/research/pipedrive-parity.md (строка 4.7); docs/research/pipedrive-screens.md (§2.3 — полоска и подсказка)

## Что сделать

Миграций и маршрутов API здесь нет: контракт — тикеты 41 и 42 этого эпика (spec.md, «Модель данных»). Тикет даёт общие части интерфейса, которые подключают тикеты 10, 22, 25, 26 и 27.

1. `components/deal-labels/deal-labels-api.ts` и фейк для тестов: `GET /v1/deal-labels` (один запрос на экран, кэш по проекту), `POST`, `PATCH /v1/deal-labels/:id`, `PUT /v1/deal-labels/order`, `DELETE /v1/deal-labels/:id` (ответ — число сделок, с которых метка снята), `PUT` и `DELETE /v1/deals/:id/labels/:labelId`. Ошибки `LABEL_NAME_TAKEN`, `LABEL_LIMIT_REACHED`, `LABEL_NOT_FOUND`, `DEAL_LABEL_LIMIT_REACHED` — тексты uk и ru.
2. `LabelChip` — цветная точка или плашка с названием; `LabelStripe` — полоска во всю ширину карточки, несколько меток делят её по цветам, подсказка и доступное имя — названия; метка, которой уже нет в справочнике, не показывается.
3. `LabelPicker` — список меток проекта с флажками и поиском; каждое изменение флажка — отдельный запрос «поставить» или «снять» (контракт — по одной, без замены набора); при ошибке флажок возвращается. Без права «сделки: изменять» — только чтение. Режим «до создания сделки» отдаёт выбранные `labelIds` наружу без запросов (для окна «Нова угода»).
4. Цвета — ключи из `packages/shared/src/deal-labels.ts` (тикет 41), отображение в токены дизайн-системы, контраст в светлой и тёмной темах.
5. Переводы — новое пространство `deal-labels` (регистрация в `apps/web/src/i18n/resources.ts`).

## Where in code

- `apps/web/src/components/deal-labels/**` (новое)
- `apps/web/src/i18n/resources.ts`
- `apps/web/src/locales/{uk,ru}/deal-labels.json` (новое)
- тесты рядом

## Done when

- [ ] Тест выбора: поставить и снять метку — по одному запросу `PUT` / `DELETE`; ошибка `DEAL_LABEL_LIMIT_REACHED` возвращает флажок и показывает сообщение; поиск находит метку по части названия; без права — только чтение.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/deal-labels/label-picker.test.tsx` exit 0 · mac - · e1d8c55b3954fee5a10e3037edcc4344a6ee370d
  - evidence: review pass · PR #240 · - - · 03ec32c89e958acc82860f27394cb441ea4c64ab
- [ ] Тест полоски: две метки — два цвета, названия в доступном имени; удалённая из справочника метка не показывается.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/deal-labels/label-stripe.test.tsx` exit 0 · mac - · e1d8c55b3954fee5a10e3037edcc4344a6ee370d
  - evidence: review pass · PR #240 · - - · 03ec32c89e958acc82860f27394cb441ea4c64ab
- [ ] Тест цветов: каждый из 8 ключей имеет цвет в обеих темах, контраст подписи чипа не ниже 4.5:1.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/deal-labels/deal-labels-css.test.ts` exit 0 · mac - · e1d8c55b3954fee5a10e3037edcc4344a6ee370d
  - evidence: review pass · PR #240 · - - · 03ec32c89e958acc82860f27394cb441ea4c64ab
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/deal-labels/label-picker.test.tsx apps/web/src/components/deal-labels/label-stripe.test.tsx` exit 0 (тесты axe) · mac - · e1d8c55b3954fee5a10e3037edcc4344a6ee370d
  - evidence: review pass · PR #240 · - - · 03ec32c89e958acc82860f27394cb441ea4c64ab
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
  - evidence: screenshot pass · Playwright page.screenshot 1440x900 страницы-стенда с LabelStripe, LabelChip и LabelPicker из ветки (vite build + vite preview, API — фейк), светлая и тёмная тема, приложены к отчёту · mac dev · e1d8c55b3954fee5a10e3037edcc4344a6ee370d · scrub: 2026-12-06
  - evidence: review pass · PR #240 · - - · 03ec32c89e958acc82860f27394cb441ea4c64ab
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · e1d8c55b3954fee5a10e3037edcc4344a6ee370d
  - evidence: review pass · PR #240 · - - · 03ec32c89e958acc82860f27394cb441ea4c64ab
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47636600768 · ci - · 03ec32c89e958acc82860f27394cb441ea4c64ab

## Результат
