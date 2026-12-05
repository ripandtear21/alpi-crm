# «Заповніть»: пустые важные поля сделки, контакта и организации с правкой на месте

Type: task
Status: done 2026-12-05T23:15Z
PR: #211
Branch: crm-pipedrive-look/29
Blocked by: 28
Source: решение владельца 2026-12-04 (пункт 2 — «левая колонка сделки»); .scratch/crm-pipedrive-look/spec.md («Карточка сделки»); docs/research/pipedrive-parity.md (строка 8.2); экран Pipedrive — docs/research/pipedrive-screens.md (§3.3 «Заполните»)

## Что сделать

Повторяет блок «Заполните» Pipedrive (`pipedrive-screens.md` §3.3, пункт 2).

1. `ToFill` (`deal-sidebar.tsx`) собирает пустые поля с флагом «важное» (`field_definition.is_important`): сначала поля сделки (и три стандартных, как сейчас), затем группы «КОНТАКТ» (основной контакт) и «ОРГАНІЗАЦІЯ» (организация сделки) со значком.
2. Строка: оранжевая точка, подпись, подсказка с описанием поля (если есть), «—»; при наведении и фокусе — карандаш, правка на месте тем же редактором, что в «Деталях». Заполненное поле уходит из блока.
3. Поле, скрытое от роли, не показывается; без права «изменять» контакт или организацию — без карандаша. Нет организации — группы «ОРГАНІЗАЦІЯ» нет (поле «Організація» сделки уже в списке).
4. Клиент карточки (`deal-card-api.ts`) читает свои поля контакта и организации существующими запросами.
5. Переводы — `deal-card`.

## Where in code

- `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx` (`ToFill`)
- `apps/web/src/routes/deals/$dealId/deal-card-api.ts`, `fake-deal-card-api.ts`
- `apps/web/src/locales/{uk,ru}/deal-card.json`
- тесты рядом

## Done when

- [ ] Тест: важные пустые поля контакта и организации в своих группах; заполнить поле контакта на месте — запрос к контакту, поле ушло; скрытое от роли поле не показано; без права — без карандаша.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx -t crm-pipedrive-look/29` exit 0 · mac - · 87da3a833fc7b72194d231377ea13eca43a97619
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx -t crm-pipedrive-look/29` exit 0 (с тестом «заголовки групп — мелкая подпись 12px», правка проверки) · mac - · 9527890f119225618ac8817025cc315e116c1ee1
  - evidence: review pass · PR #211 · - - · 4b2be98c6eb33aa560211e9aaf59b2e61b6c1c78
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx -t crm-pipedrive-look/29` exit 0 (тест «axe: блок с группами и открытой правкой») · mac - · 87da3a833fc7b72194d231377ea13eca43a97619
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx -t crm-pipedrive-look/29` exit 0 (тест «axe: блок с группами и открытой правкой») · mac - · 9527890f119225618ac8817025cc315e116c1ee1
  - evidence: review pass · PR #211 · - - · 4b2be98c6eb33aa560211e9aaf59b2e61b6c1c78
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
  - evidence: review pass · PR #211 · - - · 4b2be98c6eb33aa560211e9aaf59b2e61b6c1c78
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · 87da3a833fc7b72194d231377ea13eca43a97619
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · 9527890f119225618ac8817025cc315e116c1ee1
  - evidence: review pass · PR #211 · - - · 4b2be98c6eb33aa560211e9aaf59b2e61b6c1c78
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47575843169 · ci - · 4b2be98c6eb33aa560211e9aaf59b2e61b6c1c78

## Результат
