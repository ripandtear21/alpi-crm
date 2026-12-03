# Язык условий: операторы по типам полей как в Pipedrive, «порожньо» у всех полей, «належить команді»

Type: task
Status: done 2026-12-03T14:06Z
PR: #133
Branch: crm-filters/02
Blocked by: —
Source: решения владельца 2026-12-03 (запрос на эпик crm-filters, пункты 1, 3; ответ на вопросы спецификации 4 — «всё, что есть в Pipedrive»); .scratch/crm-filters/spec.md («Язык условий» — «Операторы по типам полей»); docs/research/pipedrive-filters.md («Операторы по типам полей»); начинать после слияния тикетов исправления задач `crm-tasks/14` и `crm-tasks/15` (решение владельца 2026-12-03 «тикеты исправления задач перед фильтрами») (см. spec.md, первый абзац)

## Что сделать

Относительные даты и часовой пояс проекта — тикет 13; поля связанных записей — тикеты 03 и 16; «етап — був» — тикет 15. Здесь — операторы и поля, у которых есть столбец.

1. Операторы в `packages/shared/src/filters/index.ts` (`FILTER_OPERATORS` 57, `OPERATORS_BY_TYPE` 77) и `custom.ts` (`customOperators` 83) — по таблице `spec.md` («Операторы по типам полей»), одинаково у системных и пользовательских полей:
   - новые операторы: `not_contains`, `starts_with`, `not_starts_with`, `includes` (дата внутри периода «з — по»), `in_team` (пользователь входит в команду — значение id команды), `first_in_pipeline` (этап — первый по позиции в своей воронке, без значения);
   - текст: `eq`, `neq`, `contains`, `not_contains`, `starts_with`, `not_starts_with`, `empty`, `not_empty` (у названия сделки — без `empty`). Без учёта регистра; `%`, `_` и `\` в значении экранируются. «Не …» пропускают пустые значения;
   - дата: добавить `eq`, `neq` (в этот день — с точной датой; периоды — тикет 13), `empty`, `not_empty`;
   - несколько вариантов: `eq` (ровно этот набор), `neq`, `contains` (все указанные), `not_contains`, `in` («містить що-небудь з»), `not_in` («не містить нічого з»);
   - пользователь: `neq`, `not_in`, `in_team`; «я» — как сейчас;
   - период «з — по» (пользовательский «интервал дат»): у начала и конца — операторы даты; у поля целиком — `includes`, `empty`, `not_empty`;
   - `empty` и `not_empty` — у всех пользовательских полей всех типов (сейчас у «да/нет» и частей интервала дат нет `not_empty`).
2. Новые системные поля сделок, у которых есть столбец (`packages/db/migrations/0010_deals.ts:132-160`): `createdBy` (пользователь), `updatedAt` (дата), `expectedCloseDate` (дата, пусто бывает), `archivedAt` (дата, пусто бывает), `contact` (основной контакт, связь). Вкладка «Власники» выбирает команду условием `owner in_team <команда>` — отдельного поля `ownerTeam` нет.
3. Компилятор `apps/api/src/filters/compile.ts` и `apps/api/src/filters/custom.ts`: SQL новых операторов; `in_team` — подзапрос по `project_member.team_id`; `first_in_pipeline` — этап с наименьшей позицией среди не удалённых этапов воронки сделки. Значения — только параметрами запроса.
4. Правило умолчания статуса: функция `mentionsField(filter, 'status')` уже есть (`index.ts:181`) — описать в комментарии к формату, что условие по `status` снимает умолчание `open`; само применение — тикет 05.

## Where in code

- `packages/shared/src/filters/**` — операторы, разбор, новые поля
- `apps/api/src/filters/compile.ts`, `apps/api/src/filters/custom.ts` — SQL
- `apps/api/src/filters/lists.test.ts`, `apps/api/src/filters/custom-fields.test.ts`, `packages/shared/src/filters/custom.test.ts` — тесты

## Done when

- [ ] Тест разбора: каждый оператор принимается только у своих типов по таблице `spec.md`; фильтр старого формата разбирается как раньше.
  - evidence: test-run pass · `pnpm vitest run packages/shared/src/filters` (index.test.ts, custom.test.ts) exit 0 · mac - · e0f04f35288c1b9c0ee976614f0fd4bb91b88f6b
  - evidence: review pass · PR #133 · - - · 062183ea0acb7a198aca49844bb052bd38431ffb
- [ ] Тест SQL на embedded PostgreSQL: «починається з», «не починається з», «не містить», «не дорівнює» дают верные наборы, пустые значения «не …» пропускают; значение `50%_` ищется буквально.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/lists.test.ts` (текст, «не …» пропускают пустые, 50%_ и \ буквально) exit 0 · mac - · e0f04f35288c1b9c0ee976614f0fd4bb91b88f6b
  - evidence: review pass · PR #133 · - - · 062183ea0acb7a198aca49844bb052bd38431ffb
- [ ] Тест вариантов: «містить що-небудь з», «не містить нічого з», «містить», «є» на поле с несколькими вариантами дают верные наборы.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/custom-fields.test.ts` (таблица операций: несколько вариантов, с копией и без) exit 0 · mac - · e0f04f35288c1b9c0ee976614f0fd4bb91b88f6b
  - evidence: review pass · PR #133 · - - · 062183ea0acb7a198aca49844bb052bd38431ffb
- [ ] Тест периода «з — по»: «починається після», «закінчується до», «включає» на пользовательском интервале дат.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/custom-fields.test.ts` (интервал: починається після, закінчується до, включає) exit 0 · mac - · e0f04f35288c1b9c0ee976614f0fd4bb91b88f6b
  - evidence: review pass · PR #133 · - - · 062183ea0acb7a198aca49844bb052bd38431ffb
- [ ] Тест `in_team`: «Відповідальний належить команді» — сделки участников команды и только их, вместе с охватом роли; `first_in_pipeline` — только сделки первого этапа.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/lists.test.ts` (належить команді с охватом роли; перший етап воронки) exit 0 · mac - · e0f04f35288c1b9c0ee976614f0fd4bb91b88f6b
  - evidence: review pass · PR #133 · - - · 062183ea0acb7a198aca49844bb052bd38431ffb
- [ ] Тест новых системных полей: `createdBy`, `updatedAt`, `expectedCloseDate`, `archivedAt`, `contact`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/lists.test.ts` (новые поля сделки) exit 0 · mac - · e0f04f35288c1b9c0ee976614f0fd4bb91b88f6b
  - evidence: review pass · PR #133 · - - · 062183ea0acb7a198aca49844bb052bd38431ffb
- [ ] Тест «порожньо / не порожньо» для всех 15 типов пользовательских полей.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/custom-fields.test.ts` (порожньо и не порожньо у 15 типов) exit 0 · mac - · e0f04f35288c1b9c0ee976614f0fd4bb91b88f6b
  - evidence: review pass · PR #133 · - - · 062183ea0acb7a198aca49844bb052bd38431ffb
- [ ] Тест красный на мутанте: если «починається з» не экранирует `%`, тест буквального поиска падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/lists.test.ts -t починається` на мутанте starts_with без экранирования exit 1 (красный), мутант откачен · mac - · e0f04f35288c1b9c0ee976614f0fd4bb91b88f6b
  - evidence: review pass · PR #133 · - - · 062183ea0acb7a198aca49844bb052bd38431ffb
- [ ] `pnpm verify` зелёный.
  - evidence: test-run pass · `pnpm verify` exit 0 (154 файла, 1945 тестов) · mac - · e0f04f35288c1b9c0ee976614f0fd4bb91b88f6b
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47107948521 · ci - · 062183ea0acb7a198aca49844bb052bd38431ffb

Проверка: линза безопасности (`security`) — экранирование `LIKE`, параметры запроса.

## Результат

- Операторы по таблице `spec.md`: `FILTER_OPERATORS` и `operatorsOf` (`packages/shared/src/filters/index.ts`), `customOperators` (`packages/shared/src/filters/custom.ts`). Новые: `not_contains`, `starts_with`, `not_starts_with`, `includes`, `in_team`, `first_in_pipeline` (без значения). У этапа `first_in_pipeline` — через `FilterFieldSpec.extra`; у `contacts.possibleDuplicate` — ещё `neq` (замечание ранней проверки).
- Новые поля сделки: `createdBy`, `updatedAt`, `expectedCloseDate`, `archivedAt`, `contact`. Условие на `archivedAt`, как на `archived`, снимает скрытие архивных (`compileDealFilter`).
- SQL (`apps/api/src/filters/compile.ts`, `apps/api/src/filters/custom.ts`): текст — `ilike` без учёта регистра, `%`, `_` и `\` экранируются (`compileTextCondition`); «не …» у текста пустые значения пропускают, у остальных типов «не …» пустые значения включают, как прежние `not_in` и системный `neq`. `in_team` — подзапрос по `project_member.team_id` того же проекта (`inTeamSql`); `first_in_pipeline` — этап с наименьшей позицией среди не удалённых этапов воронки сделки. Дата `eq` / `neq` — сутки от присланного момента; `expectedCloseDate` (столбец `date`) сравнивается полночью в `project.timezone`. Значения — только параметрами.
- «Дорівнює» у пользовательского текстового поля стало без учёта регистра (раньше — точное сравнение).
- Правило умолчания статуса описано в комментарии формата (`packages/shared/src/filters/index.ts`, начало файла); применение — тикет 05.
- Мутант (пункт 8): `starts_with` без экранирования (`${value}%` вместо экранированного) — тест `lists.test.ts` «текст: …» красный на строке «починається з 50%_»; мутант откачен.
- Вне списка файлов тикета, с разрешения оркестратора (2026-12-03): `apps/web/src/routes/deals/list/fake-lists-api.ts` — ветки новых операторов в подставном клиенте списка (`includes`, `in_team`, `first_in_pipeline` там всегда «не подходит»); `apps/web/src/locales/uk/lists.json`, `apps/web/src/locales/ru/lists.json` — подписи `ops.*` новых операторов; `apps/web/src/routes/deals/list/custom-fields.test.tsx` — ожидаемый список операторов числового пользовательского поля (`neq`, `lte`, `gte`). Тикету 12 сказано эти файлы не трогать.
- Не сделано здесь: редактор фильтра для `in_team` показывает выбор пользователя, а значение — id команды (тикеты 07, 08).
