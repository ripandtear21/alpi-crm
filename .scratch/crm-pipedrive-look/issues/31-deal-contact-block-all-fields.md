# Блок «Контакт» в сделке: все поля контакта с правкой на месте

Type: task
Status: done 2026-12-06T17:17Z
PR: #224
Branch: crm-pipedrive-look/31
Blocked by: 29, 30
Source: решение владельца 2026-12-04 (пункт 2 — «левая колонка сделки»); .scratch/crm-pipedrive-look/spec.md («Карточка сделки»); docs/research/pipedrive-parity.md (строка 8.5); экран Pipedrive — docs/research/pipedrive-screens.md (§3.3 «Контакт»)

## Что сделать

Повторяет блок «Контакт» Pipedrive (`pipedrive-screens.md` §3.3, пункт 5).

`PrimaryContact` (`deal-sidebar.tsx`): аватар-инициалы и имя-ссылка на контакт, затем компонент `components/record-fields/` (тикет 30) в режиме сделки — стандартные поля и группы своих полей со счётчиками, «тільки заповнені» как в «Деталях» (тикет 28), правка на месте. «Змінити основний контакт» — в меню «…» блока. Контакт вне охвата — как сейчас. Переводы — `deal-card`.

## Where in code

- `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx` (`PrimaryContact`)
- `apps/web/src/locales/{uk,ru}/deal-card.json`
- тесты рядом

## Done when

- [ ] Тест: все поля контакта видны в сделке; правка своего поля контакта на месте сохраняется в контакт; «Змінити основний контакт» в меню; контакт вне охвата не раскрывается.
  - evidence: test-run pass · `pnpm vitest run src/routes/deals/$dealId/deal-card-page.test.tsx src/components/record-fields/record-fields.test.tsx src/i18n/i18n.test.ts` exit 0 · mac - · a6e203ea0ac30eccd693e0b6a411585f3de86e2f
  - evidence: review pass · PR #224 · - - · 403899d2e00bc146844008e9a01a2ce099090ab7
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47670098844 · ci - · 403899d2e00bc146844008e9a01a2ce099090ab7
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run src/routes/deals/$dealId/deal-card-page.test.tsx -t "тикет crm-pipedrive-look/31"` (axe) exit 0 · mac - · a6e203ea0ac30eccd693e0b6a411585f3de86e2f
  - evidence: review pass · PR #224 · - - · 403899d2e00bc146844008e9a01a2ce099090ab7
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47670098844 · ci - · 403899d2e00bc146844008e9a01a2ce099090ab7
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
  - evidence: screenshot pass · `../evidence/31-contact-block-1440-light.png` — Playwright page.screenshot 1440x900 на стенде e2e/support/stack-process.ts (pnpm seed, сборка клиента ветки), блок «Контакт» сделки, «Тільки заповнені» включён; в шапке меню профиля · mac dev · 5e835b91f985452417151b53a7ce2970d855cd6b · scrub: 2026-12-06
  - evidence: screenshot pass · `../evidence/31-contact-block-1440-dark.png` — то же, тёмная тема · mac dev · 5e835b91f985452417151b53a7ce2970d855cd6b · scrub: 2026-12-06
  - evidence: screenshot pass · `../evidence/31-contact-all-fields-1440-light.png` — «Тільки заповнені» выключен: все поля контакта, группа своих полей «Зв'язок» 0/1 · mac dev · 5e835b91f985452417151b53a7ce2970d855cd6b · scrub: 2026-12-06
  - evidence: screenshot pass · `../evidence/31-contact-all-fields-1440-dark.png` — то же, тёмная тема · mac dev · 5e835b91f985452417151b53a7ce2970d855cd6b · scrub: 2026-12-06
  - evidence: screenshot pass · `../evidence/31-contact-menu-1440-light.png` — открыто меню «⋯» блока с пунктом «Змінити основний контакт» · mac dev · 5e835b91f985452417151b53a7ce2970d855cd6b · scrub: 2026-12-06
  - evidence: screenshot pass · `../evidence/31-contact-menu-1440-dark.png` — то же, тёмная тема · mac dev · 5e835b91f985452417151b53a7ce2970d855cd6b · scrub: 2026-12-06
  - evidence: review pass · PR #224 · - - · 403899d2e00bc146844008e9a01a2ce099090ab7
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run src/i18n/i18n.test.ts` exit 0 · mac - · a6e203ea0ac30eccd693e0b6a411585f3de86e2f
  - evidence: review pass · PR #224 · - - · 403899d2e00bc146844008e9a01a2ce099090ab7
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47670098844 · ci - · 403899d2e00bc146844008e9a01a2ce099090ab7
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47670098844 · ci - · 403899d2e00bc146844008e9a01a2ce099090ab7

## Результат

- Блок «Контакт» (`ContactBlock` и `PrimaryContact` в `deal-sidebar.tsx`): аватар с инициалами и имя-ссылка на карточку контакта (заголовок h2), под ними — `RecordFields` в режиме `deal`: телефоны, email, язык, организация и группы своих полей со счётчиками и своим переключателем «Тільки заповнені». Правка уходит в контакт, ответ кладётся в кэш основного контакта сделки — «Заповніть» и «Підсумок» видят её сразу.
- «Змінити основний контакт» — пункт меню «⋯» в шапке блока; после выбора фокус в поле поиска контакта. Меню нет без права менять сделку и для контакта вне охвата (там прежний текст «поза вашим доступом»).
- Клиент контактов — из контекста `useContactsApi()`: маршрут сделки получает только клиент сделки, `router.tsx` в волне правил тикет 06.
- Вне списка файлов тикета: `deal-card.css` — правило имени контакта стало `.deal-card__contact > .deal-card__contact-name` со сбросом `font`, иначе h2 получал крупный шрифт каркаса. h2 нужен axe (heading-order): группы своих полей — h3.
- Долг: тип `ContactCard` в `deal-card-api.ts` не называет язык и даты контакта, хотя API их отдаёт; `asContactRecord` в `deal-sidebar.tsx` достраивает запись. Расширить тип — отдельной правкой.
- Доработка после проверки PR #224: `RecordFields` в блоке получил `key={contact.id}` — смена основного контакта закрывает открытую правку поля, черновик прежнего контакта не уходит в новый. e2e `fields-acceptance.spec.ts` ищет «Тільки заповнені» в блоке «Деталі»: у блока «Контакт» свой одноимённый переключатель.
- Владелец 2026-12-06: переснять скриншоты на актуальном коммите PR и слить.
