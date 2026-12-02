# Телефон в журнале изменений — как в карточке

Type: task
Status: done 2026-12-02T14:47Z
PR: #82
Branch: crm-build/18
Blocked by: None — can start immediately
Source: решение владельца 2026-12-02 по находке ревью PR #80 (`apps/web/src/components/timeline/timeline.tsx:369` — телефоны в «Журнал змін» показываются как хранятся в базе)

## Что сделать

«Журнал змін» карточки контакта и организации показывает изменение телефонов так, как они хранятся в базе — в E.164 (`+380706000010`). Карточка показывает те же номера через `formatPhone` из `@alpi/shared` (`+380 70 600 0010`). Журнал должен показывать номера так же, как карточка.

- Каждый номер списка `phones` (до и после изменения) — через `formatPhone`.
- Значение, которое не разбирается как номер (не E.164), показывается как есть; журнал не падает.
- Пользовательское поле типа «телефон» уже показывается через `formatPhone` (`apps/web/src/components/custom-fields/field-editor.tsx`, функция форматирования значения) — если это так, его не трогать.

## Where in code

- `apps/web/src/components/timeline/timeline.tsx` — показ значения поля `phones` в строке изменения
- `apps/web/src/components/timeline/timeline.test.tsx` — тест журнала
- `apps/web/src/components/custom-fields/custom-change.tsx` — только если поле типа «телефон» тоже показывается сырым

## Done when

- [ ] Тест журнала проверяет, что номера телефонов показаны через `formatPhone`, а невалидное значение — как есть; тест красный на мутанте без форматирования.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/timeline/timeline.test.tsx` exit 0 (до правки — 2 failed) · mac - · 8abccc4a020399c20202052e8e7a4787090e683a
  - evidence: review pass · PR #82 · - - · bbcf5858ce683bb90e60835ca2d61e867c6b31ba
- [ ] `pnpm verify` зелёный.
  - evidence: test-run pass · `pnpm verify` exit 0 · mac - · 8abccc4a020399c20202052e8e7a4787090e683a
  - evidence: review pass · PR #82 · - - · bbcf5858ce683bb90e60835ca2d61e867c6b31ba
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/46904850931 · ci - · bbcf5858ce683bb90e60835ca2d61e867c6b31ba

## Результат
