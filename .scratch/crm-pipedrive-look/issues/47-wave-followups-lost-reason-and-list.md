# Долги волны 23 в API: свободная причина проигрыша в выгрузке, сортировке и кодах полей, длина после обрезки, откат 0048

Type: task
Status: done 2026-12-06T17:17Z
PR: #250
Branch: crm-pipedrive-look/47
Blocked by: None — can start immediately
Risk: —
Source: отчёт волны crm-pipedrive-look (тикеты 04, 23, 29, 36, 37), 2026-12-05 — находки проверяющих и max-review PR #215 вне объёма тикетов

## Что сделать

1. **Свободная причина проигрыша (23) там, где читают только `lost_reason_id`.**
   - CSV-экспорт сделок: `apps/api/src/export/deals.ts:88` — столбец причины пуст у сделки со свободной причиной; выводить `lost_reason_text`, комментарий — отдельным столбцом.
   - Сортировка по причине на канбане и в списке: `apps/api/src/deals/board.ts:456` — сделки со свободной причиной сортируются как без причины.
   - Зарезервированные коды полей: `packages/shared/src/fields/index.ts:116` — добавить коды новых полей сделки (`lost_reason_text`, `lost_comment`), чтобы пользовательское поле не заняло их.
2. **Схема проигрыша строже разбора тела (23, max-review).** `apps/api/src/deals/openapi.ts:496,500` — `.max(200)` / `.max(2000)` проверяют длину до обрезки пробелов: причина из 200 символов с пробелом по краю получает 400 — и через ключ API, и через сессию: оба пути идут через эту схему (`openapi.ts:16`), а разбор тела в `deals.ts` её же принял бы после обрезки. Вынести `MAX_LOST_REASON_TEXT_LENGTH` и `MAX_LOST_COMMENT_LENGTH` в `apps/api/src/deals/store.ts` (как `MAX_TITLE_LENGTH`), брать в `deals.ts` и `openapi.ts`, в схему — `.trim()`.
3. **Откат миграции 0048 (23, max-review).** `packages/db/migrations/0048_deal_lost_comment.ts:17-18,44-50` — комментарий обещает «данные не теряются молча», а `down` молча удаляет `lost_comment` у сделок с причиной из справочника. Исправить комментарий (или отказывать в откате при непустых комментариях).
## Where in code

- `apps/api/src/export/deals.ts`, `apps/api/src/deals/board.ts`, `packages/shared/src/fields/index.ts`
- `apps/api/src/deals/openapi.ts`, `apps/api/src/deals/store.ts`, `apps/api/src/deals/deals.ts`
- `packages/db/migrations/0048_deal_lost_comment.ts`
- `packages/db/migrations/0054_deal_lost_field_codes.ts` — база тоже запрещает коды системных полей (проверка `field_definition_code_not_system`, `0016_fields.ts`): новые коды сделки — новой миграцией (решение оркестратора 2026-12-06, номер 0054)
- тесты рядом: `apps/api/src/deals/list-actions.test.ts` (выгрузка CSV), `apps/api/src/deals/sort.test.ts`, `apps/api/src/deals/api-key.test.ts`, `apps/api/src/deals/deals.test.ts`, `packages/shared/src/fields/fields.test.ts`, `apps/api/src/fields/fields.test.ts`, `packages/db/src/deal-lost.test.ts`, `packages/db/src/deal-lost-field-codes.test.ts` (миграция 0054), `packages/db/src/project-isolation.test.ts` (список миграций и шагов отката — добавить 0054)
- Code story: `.scratch/crm-pipedrive-look/stories/47-wave-followups-lost-reason-and-list.md`

## Done when

- [ ] Тест экспорта: сделка со свободной причиной и комментарием — причина и комментарий в CSV.
  - evidence: test-run pass · `pnpm vitest run --no-file-parallelism apps/api/src/deals/list-actions.test.ts` exit 0 · mac - · 11ecaf468556e8a48d52bc167f9a4e32b0df4a35
  - evidence: review pass · PR #250 · - - · f9a5a6d203ef945fe8cbf3b04ec6726df6b0cc54
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47672511456 · ci - · f9a5a6d203ef945fe8cbf3b04ec6726df6b0cc54
- [ ] Тест сортировки: сделки со свободной причиной сортируются по тексту причины.
  - evidence: test-run pass · `pnpm vitest run --no-file-parallelism apps/api/src/deals/sort.test.ts` exit 0 · mac - · 11ecaf468556e8a48d52bc167f9a4e32b0df4a35
  - evidence: review pass · PR #250 · - - · f9a5a6d203ef945fe8cbf3b04ec6726df6b0cc54
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47672511456 · ci - · f9a5a6d203ef945fe8cbf3b04ec6726df6b0cc54
- [ ] Тест API: причина из 200 символов с пробелом по краю принимается и ключом, и сессией.
  - evidence: test-run pass · `pnpm vitest run --no-file-parallelism apps/api/src/deals/api-key.test.ts apps/api/src/deals/deals.test.ts` exit 0 · mac - · 11ecaf468556e8a48d52bc167f9a4e32b0df4a35
  - evidence: review pass · PR #250 · - - · f9a5a6d203ef945fe8cbf3b04ec6726df6b0cc54
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47672511456 · ci - · f9a5a6d203ef945fe8cbf3b04ec6726df6b0cc54
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47672511456 · ci - · f9a5a6d203ef945fe8cbf3b04ec6726df6b0cc54

## Результат

Разбит: п. 4–7 → тикет 48 (подтверждено владельцем 2026-12-06).
