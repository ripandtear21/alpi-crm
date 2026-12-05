# «Деталі»: счётчики групп «заполнено/всего» и «тільки заповнені» по умолчанию

Type: task
Status: claimed 2026-12-05T13:07Z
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
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/custom-fields/custom-fields.test.tsx` exit 0 (axe: нарушений нет — в обоих режимах) · mac - · d5c4fccb6357db1ff82fb96698e49a6f00e13cbf
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · d5c4fccb6357db1ff82fb96698e49a6f00e13cbf
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

## Результат
