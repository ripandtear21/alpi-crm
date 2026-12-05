# «Деталі»: счётчики групп «заполнено/всего» и «тільки заповнені» по умолчанию

Type: task
Status: done 2026-12-05T15:23Z
PR: #191
Branch: crm-pipedrive-look/28
Blocked by: —
Source: решение владельца 2026-12-04 (пункт 2 — «левая колонка сделки»); .scratch/crm-pipedrive-look/spec.md («Карточка сделки»); docs/research/pipedrive-parity.md (строка 8.4); экран Pipedrive — docs/research/pipedrive-screens.md (§3.3 «Подробности»)

## Что сделать

Повторяет блок «Подробности» Pipedrive (`pipedrive-screens.md` §3.3, пункт 4).

1. `components/custom-fields/custom-field-groups.tsx`: у каждой группы — счётчик «заполнено/всего» («Квалификация 19/19»). Переключатель «Тільки заповнені» в шапке блока «Деталі» (`deal-sidebar.tsx`, `Details`): включён по умолчанию; пустые поля и пустые группы скрыты; выключен — видны все поля, пустые с «—». Выбор помнится до конца сессии вкладки.
2. Вид поля: подпись справа серым, выровнена вправо (около 110 px), значение слева; значения-варианты — серые чипы; ссылки — акцентным цветом.
3. «Фільтрувати поля» (поиск) работает поверх переключателя: найденное пустое поле видно.
4. Контакт и организация используют тот же компонент — у них то же поведение.
5. Переводы — `custom-fields`.

## Where in code

- `apps/web/src/components/custom-fields/custom-field-groups.tsx`, `custom-fields.css`
- `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx` (`Details`)
- `apps/web/src/locales/{uk,ru}/custom-fields.json`
- тесты рядом

## Done when

- [ ] Тест: счётчики групп верны; по умолчанию пустые поля и группы скрыты; переключатель показывает всё; поиск находит пустое поле при включённом переключателе.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/custom-fields/custom-fields.test.tsx apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx` exit 0 · mac - · d5c4fccb6357db1ff82fb96698e49a6f00e13cbf
  - evidence: review pass · PR #191 · - - · ad8347e56816c5b7d146cbf652e6392ebb98614c
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47530548266 · ci - · ad8347e56816c5b7d146cbf652e6392ebb98614c
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/custom-fields/custom-fields.test.tsx` exit 0 (axe: нарушений нет — в обоих режимах) · mac - · d5c4fccb6357db1ff82fb96698e49a6f00e13cbf
  - evidence: review pass · PR #191 · - - · ad8347e56816c5b7d146cbf652e6392ebb98614c
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47530548266 · ci - · ad8347e56816c5b7d146cbf652e6392ebb98614c
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
  - evidence: review pass · PR #191 · - - · ad8347e56816c5b7d146cbf652e6392ebb98614c
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · d5c4fccb6357db1ff82fb96698e49a6f00e13cbf
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47530548266 · ci - · ad8347e56816c5b7d146cbf652e6392ebb98614c
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47530548266 · ci - · ad8347e56816c5b7d146cbf652e6392ebb98614c

## Результат
