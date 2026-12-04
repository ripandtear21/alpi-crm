# Стартовые фильтры вместо встроенных: обычные общие фильтры проекта, одно название, без дублей при переносе из Pipedrive

Type: task
Status: done 2026-12-04T18:56Z
PR: #175
Branch: crm-filters/29
Blocked by: 06, 07, 09, 17
Source: решение владельца 2026-12-04 (сообщение в сессии волны 7: «Усі відкриті без задач», «Усі програні», «Застояні», «Старші трьох місяців» в нашем Pipedrive не системные — их назвали люди; сделать их обычными общими фильтрами проекта, как в Pipedrive: стартовый набор новых проектов, меняются и удаляются как любой общий фильтр, одно название без перевода, перенос из Pipedrive без дублей); отменяет пункт 4 «Что сделать» тикета 06 и решение 2026-12-03 «встроенные не меняются и не удаляются» (`spec.md`, «API»); после 09 — общие файлы `apps/api/src/pipedrive-filters/**`; после 17 — общие файлы `apps/api/src/saved-filters/**`, `packages/shared/src/saved-filters/**`; после 07 — его клиент читает ответ `GET /v1/filters` (порядок, поле `builtin`)

## Что сделать

Сейчас (тикет 06, миграция `0042_builtin_filters.ts`) четыре фильтра создаются триггером в каждом проекте со столбцом `builtin_key`; API отказывает в изменении и удалении (`403 BUILTIN_FILTER_READONLY`, `apps/api/src/saved-filters/service.ts:225`, `store.ts:181`), сортирует их первыми (`store.ts:147`), а название на языке интерфейса выбирает клиент (`builtinFilterName`, `packages/shared/src/saved-filters/builtin.ts`).

1. **Стартовый набор.** Триггер `after insert on project` остаётся: новый проект получает четыре фильтра сделок с видимостью «Увесь проект» и украинскими названиями. Ключ (`builtin_key`) остаётся только как отметка происхождения «из стартового набора» (нужна переносу, п. 4), а не как владелец и не как запрет. Удалённый стартовый фильтр больше не появляется (ни триггер, ни миграции его не возвращают).
2. **Меняются и удаляются как общий фильтр.** `PATCH` и `DELETE /v1/filters/:id` для стартового — по правилу общих фильтров: пользователь с правом «общие фильтры» (`shared_filters`) и администратор проекта; ключ API — с `shared_filters` и охватом сделок «все» (как для создания фильтра `project`, `spec.md`, «Ключ API и видимость»), без них — `403`. Меняются название, условия, видимость. Если новой видимости нужен автор («Тільки я», «Моя команда»), автором становится тот, кто меняет. Ошибку `BUILTIN_FILTER_READONLY` убрать из API, OpenAPI и `spec.md`. Изменение и удаление пишутся в журнал проекта, как у других общих фильтров.
3. **Одно название.** Перевода нет: API отдаёт хранимое `name`; `builtinFilterName` и русские названия из `packages/shared/src/saved-filters/builtin.ts` убрать; поле `builtin` из ответа API и OpenAPI убрать (клиент тикета 07 его не читает). Порядок `GET /v1/filters` — все видимые по алфавиту, стартовые не первыми.
4. **Перенос из Pipedrive без дублей** (`apps/api/src/pipedrive-filters/import.ts` и новый `starter.ts`; таблицу сопоставления не трогать — её правит тикет 22): общий фильтр Pipedrive сущности `deals`, чьё название совпадает (без учёта регистра, пробелов по краям и `е`/`ё`) с одним из названий стартового фильтра проекта, куда идёт перенос, — с названием из списка для его `builtin_key` в `starter.ts`, и только пока текущее `name` стартового фильтра само из этого списка (не переименован), не создаёт новую строку — обновляет стартовый: условия из Pipedrive и `source_pipedrive_id`, название остаётся украинским (русских названий нет — решение владельца 2026-12-04); повторный `--apply` дублей не даёт. Стартовый, который уже удалили или переименовали, не ищется — фильтр создаётся как обычно. Личный фильтр Pipedrive с таким же названием — обычный личный, не дубль. Со стартовым совпадает только один фильтр Pipedrive — с наименьшим id; остальные с названиями из того же списка переносятся как обычные, строкой отчёта «то же название, что у стартового — создан отдельно». В отчёте — строка «совпал со стартовым фильтром — обновлён». Список названий для каждого ключа: украинские названия владельца («Усі відкриті без задач», «Усі програні», «Застояні», «Старші трьох місяців» — так их назвал владелец 2026-12-04) и русские из `docs/research/pipedrive-filters.md:18` («Все открытые сделки без задач», «Все открытые без задач», «Все проигранные», «Застоявшиеся», «Старше трёх месяцев»); после пробного прогона владельца (тикет 09) список сверить с отчётом.
5. **Модель.** Новая миграция: снять проверку «встроенный только `project`» и правило «владелец — ровно один из `owner_id`, `api_key_id`, `builtin_key`» в той мере, в какой они мешают п. 1–2; RLS и изоляция проектов не меняются. Типы — `packages/db/src/schema.ts`.

## Where in code

- `packages/db/migrations/**` — новая миграция; `packages/db/src/schema.ts`; `packages/db/src/builtin-filters.test.ts`, `packages/db/src/saved-filters.test.ts`, `packages/db/src/project-isolation.test.ts`, списки миграций в тестах (строка новой миграции)
- `packages/shared/src/saved-filters/**`
- `apps/api/src/saved-filters/**`; `apps/api/src/filters/builtin.test.ts` (`apps/api/src/filters/lists.test.ts` — файл тикета 22, не трогать: его проверка встроенных опирается на `builtin_key`, который остаётся)
- `apps/api/src/pipedrive-filters/import.ts`, `apps/api/src/pipedrive-filters/report.ts` (подпись статуса), `apps/api/src/pipedrive-filters/starter.ts` (новое) и их тесты; `docs/setup/pipedrive-filters-import.md` — раздел «Перенос», абзац о стартовых фильтрах
- тесты рядом

## Done when

- [ ] Тест: новый проект (маршрут и `createProject`) получает четыре стартовых фильтра сделок с видимостью «Увесь проект» и украинскими названиями.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters/starter.test.ts apps/api/src/pipedrive-filters/import.test.ts apps/api/src/filters/builtin.test.ts` exit 0; db: `pnpm vitest run packages/db/src/saved-filters.test.ts packages/db/src/builtin-filters.test.ts` exit 0 · mac - · ea71aab9a3c626b930c38b4d7f57ad7c609407b0
  - evidence: review pass · PR #175 · - - · d7bfcc60e35950f91e87dbb8accf214329764723
- [ ] Тест прав: пользователь с правом «общие фильтры» и администратор меняют название, условия и видимость стартового фильтра и удаляют его; менеджер без права — `403`; ключ API с `shared_filters` и охватом «все» — меняет, без права — `403`; удалённый не появляется снова (повтор миграций, создание другого проекта).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/saved-filters/starter.test.ts apps/api/src/saved-filters/filters.test.ts apps/api/src/saved-filters/legacy.test.ts` exit 0; `pnpm vitest run packages/db/src/builtin-filters.test.ts` exit 0 · mac - · ea71aab9a3c626b930c38b4d7f57ad7c609407b0
  - evidence: review pass · PR #175 · - - · d7bfcc60e35950f91e87dbb8accf214329764723
- [ ] Тест: смена видимости на «Тільки я» делает автором того, кто меняет; фильтр виден только ему.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/saved-filters/starter.test.ts` exit 0 · mac - · ea71aab9a3c626b930c38b4d7f57ad7c609407b0
  - evidence: review pass · PR #175 · - - · d7bfcc60e35950f91e87dbb8accf214329764723
- [ ] Тест: `GET /v1/filters` отдаёт хранимое название без перевода и сортирует все видимые по алфавиту; `BUILTIN_FILTER_READONLY` нет ни в ответах, ни в `GET /v1/openapi.json`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/saved-filters/starter.test.ts apps/api/src/saved-filters/filters.test.ts` exit 0 · mac - · ea71aab9a3c626b930c38b4d7f57ad7c609407b0
  - evidence: review pass · PR #175 · - - · d7bfcc60e35950f91e87dbb8accf214329764723
- [ ] Тест переноса: общие фильтры Pipedrive «Застояні» и «Застоявшиеся» (оба варианта названия; по одному тесту на каждое название списка) в проект, где есть стартовый «Застояні», обновляет его (условия, `source_pipedrive_id`; название «Застояні» не меняется) — фильтров с таким названием один; повторный `--apply` — тоже один; после удаления или переименования стартового — создаётся новый (условия переименованного не меняются); два общих «Застояні» и «Застоявшиеся» — со стартовым совпадает один, второй создан отдельно, повторный `--apply` дублей не даёт; личный с тем же названием — отдельный личный; строка отчёта «совпал со стартовым».
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters/starter.test.ts apps/api/src/pipedrive-filters/import.test.ts` exit 0 · mac - · ea71aab9a3c626b930c38b4d7f57ad7c609407b0
  - evidence: review pass · PR #175 · - - · d7bfcc60e35950f91e87dbb8accf214329764723
- [ ] Тест изоляции: стартовые фильтры проекта A не видны и не меняются в контексте B.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/saved-filters/starter.test.ts apps/api/src/filters/builtin.test.ts` exit 0 · mac - · ea71aab9a3c626b930c38b4d7f57ad7c609407b0
  - evidence: review pass · PR #175 · - - · d7bfcc60e35950f91e87dbb8accf214329764723
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47392878323 · ci - · d7bfcc60e35950f91e87dbb8accf214329764723

Проверка: линза безопасности (`security`) — права на изменение и удаление общих фильтров, смена автора при смене видимости.

## Результат
