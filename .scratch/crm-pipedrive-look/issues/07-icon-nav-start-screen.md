# Левая панель иконками в порядке Pipedrive и стартовый экран — канбан

Type: task
Status: done 2026-12-05T16:15Z
PR: #189
Branch: crm-pipedrive-look/07
Blocked by: —
Source: решение владельца 2026-12-04 (пункт 2 — «каркас с иконками и подписями, как в Pipedrive»); .scratch/crm-pipedrive-look/spec.md («Каркас»; «Подтверждено владельцем 2026-12-04»: подписи, иконки); docs/research/pipedrive-parity.md (строка 1.1, замечание критика 6); экран Pipedrive — docs/research/pipedrive-screens.md (§1.1 «Левая панель»)

## Что сделать

Повторяет левую панель Pipedrive (`pipedrive-screens.md` §1.1).

1. `layout/app-nav.tsx`: узкая панель около 56 px, только иконки. Сверху логотип (ведёт на `/p/<код>/deals`), затем Угоди, Задачі, Контакти, Організації, Звіти, Налаштування, Дублі (как сейчас — только с правом). Подпись — подсказка при наведении и фокусе и доступное имя ссылки. Активный пункт — скруглённый квадрат акцентного цвета вокруг иконки. На телефоне (меню по кнопке в шапке) — иконка и подпись рядом.
2. Иконки — свои inline-SVG в `layout/nav-icons.tsx` по правилам дизайн-системы (`docs/design/actum-design-system.md`, «Иконки интерфейса»: сетка 16, обводка 1.5, `aria-hidden`), формой близкие к Pipedrive: $ в круге, календарь, карточка контакта, здание, график, шестерёнка, два листа (дубли).
3. Стартовый экран: `/p/<код>/` ведёт на канбан (`/p/<код>/deals`), канбан сам открывает последнюю воронку. Заглушку `home-page.tsx` убрать вместе с маршрутом или оставить только для проверки API вне проекта — решает исполнитель; после входа менеджер её не видит.
4. Переводы — `layout`.

## Where in code

- `apps/web/src/layout/app-nav.tsx`, `app-layout.css`, `nav-icons.tsx` (новое)
- `apps/web/src/home-page.tsx`
- `apps/web/src/router.tsx` (`indexRoute`)
- `apps/web/src/locales/{uk,ru}/layout.json`
- тесты рядом (`app-layout.test.tsx`)
- `e2e/support/app.ts` (`signIn` ждёт канбан после входа) и ожидания стартового адреса в `e2e/acceptance.spec.ts`, `e2e/fields-acceptance.spec.ts` — добавлено в раунде 1 доработки (красный e2e в CI), с разрешения оркестратора

## Done when

- [ ] Тест каркаса: пункты в порядке Pipedrive, у каждой ссылки доступное имя, активный пункт отмечен `aria-current`; «Дублі» — только с правом.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/layout/app-layout.test.tsx` exit 0 · mac - · 9543a71b7e253806ac99210faeb4afd3689d3fd7
  - evidence: review pass · PR #189 · - - · 08b2b3c319c572d818372bca6623e2dfb924a5e2
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47539107108 · ci - · 08b2b3c319c572d818372bca6623e2dfb924a5e2
- [ ] Тест: адрес `/p/<код>/` открывает канбан.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/layout/app-layout.test.tsx` exit 0 · mac - · 9543a71b7e253806ac99210faeb4afd3689d3fd7
  - evidence: review pass · PR #189 · - - · 08b2b3c319c572d818372bca6623e2dfb924a5e2
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47539107108 · ci - · 08b2b3c319c572d818372bca6623e2dfb924a5e2
- [ ] Тест: на телефоне меню по кнопке показывает подписи.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/layout/app-layout.test.tsx` exit 0 · mac - · 9543a71b7e253806ac99210faeb4afd3689d3fd7
  - evidence: review pass · PR #189 · - - · 08b2b3c319c572d818372bca6623e2dfb924a5e2
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47539107108 · ci - · 08b2b3c319c572d818372bca6623e2dfb924a5e2
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/layout/app-layout.test.tsx` exit 0 · mac - · 9543a71b7e253806ac99210faeb4afd3689d3fd7
  - evidence: review pass · PR #189 · - - · 08b2b3c319c572d818372bca6623e2dfb924a5e2
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47539107108 · ci - · 08b2b3c319c572d818372bca6623e2dfb924a5e2
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px и 390 px).
  - evidence: review pass · PR #189 · - - · 08b2b3c319c572d818372bca6623e2dfb924a5e2
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · 9543a71b7e253806ac99210faeb4afd3689d3fd7
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47539107108 · ci - · 08b2b3c319c572d818372bca6623e2dfb924a5e2
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47539107108 · ci - · 08b2b3c319c572d818372bca6623e2dfb924a5e2

## Результат

- Левая панель — узкая полоса иконок (логотип, Угоди, Задачі, Контакти, Організації, Звіти, Налаштування, Дублі с правом); подпись — доступное имя ссылки и подсказка при наведении и фокусе, на телефоне — рядом с иконкой. Иконки — `apps/web/src/layout/nav-icons.tsx`.
- Стартовый экран `/p/<код>/` переходит на канбан (`indexRoute` в `router.tsx`); заглушка `home-page.tsx` удалена вместе с маршрутом.
- Вынужденное следствие нового стартового экрана (согласовано с оркестратором): в `apps/web/src/routes/auth/auth-pages.test.tsx` после входа ожидается `/p/alpi/deals` вместо `/p/alpi`.
- Раунд 1 доработки (красный e2e в CI): помощник входа `signIn` в `e2e/support/app.ts` ждал старый стартовый адрес `/p/<код>/`; теперь ждёт `/p/<код>/deals` (с параметрами адреса) и заголовок «Угоди» канбана. Те же ожидания стартового адреса поправлены в `e2e/acceptance.spec.ts` и `e2e/fields-acceptance.spec.ts`.
