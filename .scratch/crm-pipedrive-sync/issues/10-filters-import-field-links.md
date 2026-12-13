# Перенос фильтров Pipedrive сопоставляет поля по ссылкам синхронизации

Type: task
Status: done 2026-12-13T20:44Z
PR: #331
Branch: crm-pipedrive-sync/10
Blocked by: 08
Source: решение владельца 2026-12-04 (поля 1:1, ADR 0008); .scratch/crm-pipedrive-sync/spec.md («Расхождения с прежними документами»); после `crm-filters/09`, `22`, `29` (перенос фильтров и его таблица сопоставления)

## Что сделать

Перенос фильтров (`apps/api/src/pipedrive-filters/`, тикеты `crm-filters/09`, `22`, `29`) сопоставляет поля Pipedrive с полями пресета ALPI по таблице. После тикета 08 в синхронизируемом проекте у каждого перенесённого поля и варианта есть внешняя ссылка (`field` — ключ-хэш, `field_option` — `<ключ>:<id варианта>`).

1. При сопоставлении поля и варианта сначала искать ссылку `pipedrive` в проекте переноса; нет ссылки — прежняя таблица.
2. Пользователь в условии фильтра — по ссылке `user` (тикет 06), затем по email, как сейчас.
3. Отчёт переноса — строка «сопоставлено по ссылке синхронизации: N условий».
4. Инструкция `docs/setup/pipedrive-filters-import.md`: перенос фильтров запускать после первичной загрузки (тикет 15), чтобы поля были на месте.

## Where in code

- `apps/api/src/pipedrive-filters/**` кроме `client.ts` и `client.test.ts`
- `docs/setup/pipedrive-filters-import.md`

## Done when

- [ ] Тест: поле со ссылкой синхронизации и другим названием, чем в таблице, сопоставлено по ссылке; поле без ссылки — по таблице, как раньше.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters/map.test.ts apps/api/src/pipedrive-filters/import.test.ts` exit 0 · mac - · 767e820cf90aa05e3a96ae3b8add1f1e8c819260
- [ ] Тест: вариант списка — по ссылке `<ключ>:<id варианта>`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters/map.test.ts` exit 0 · mac - · 767e820cf90aa05e3a96ae3b8add1f1e8c819260
- [ ] Тест: пользователь условия — по ссылке `user`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters/map.test.ts apps/api/src/pipedrive-filters/import.test.ts` exit 0 · mac - · 767e820cf90aa05e3a96ae3b8add1f1e8c819260
- [ ] Прежние тесты `apps/api/src/pipedrive-filters/` проходят.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters/ apps/api/src/cli/pipedrive-filters.test.ts` exit 0 · mac - · 767e820cf90aa05e3a96ae3b8add1f1e8c819260
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/49156047629 · ci - · c48599f99b9178759f3cdf8e9ac3b22204e437b3

## Результат
