# Относительные даты как в Pipedrive, часовой пояс проекта и «час неактивності»

Type: task
Status: done 2026-12-03T19:54Z
PR: #147
Branch: crm-filters/13
Blocked by: 01, 02, 25
Source: решения владельца 2026-12-03 (запрос на эпик crm-filters, пункт 3; ответы на вопросы спецификации 2 и 4); .scratch/crm-filters/spec.md («Язык условий» — «Относительные даты», «Срок неактивности этапа»); docs/research/pipedrive-filters.md («Относительные даты», «„Застоявшиеся“ и „Старше трёх месяцев“»); docs/product/critic/crm-filters-2026-12-03.md (возражение 3 — пояс проекта из вызывающих); выделено из тикета 02 после ответов владельца; начинать после слияния тикетов исправления задач `crm-tasks/14` и `crm-tasks/15` (решение владельца 2026-12-03 «тикеты исправления задач перед фильтрами») (см. spec.md, первый абзац)

## Что сделать

1. Значения дат в `packages/shared/src/filters/**`: момент ISO, как сейчас, или правило по `spec.md` («Относительные даты»): периоды (`today` … `next_year`, `before_today`, `today_or_later`, `before_tomorrow`, `tomorrow_or_later`), день `{ relative: 'days_ago' | 'weeks_ago' | 'months_ago' | 'days_ahead' | 'weeks_ahead' | 'months_ahead', n }` с пределами N, моменты `now` и `rotting`. `parseFilter` проверяет форму и приводит к единому виду; `rotting` — только в фильтре сделок; у моментов нет `eq`/`neq`. Значения — у системных и пользовательских полей «дата» и «дата и время», у частей интервала дат.
2. Компилятор `apps/api/src/filters/compile.ts`, `custom.ts`: правило превращается в границы `[начало, конец)` в поясе проекта на момент запроса (неделя с понедельника, квартал календарный, «N місяців тому» — тот же день месяца, короткий месяц — последний день); `eq` — внутри, `neq` — вне, `lt` — раньше начала, `lte` — раньше конца, `gt` — не раньше конца, `gte` — не раньше начала. Значения — только параметрами запроса.
3. `rotting` («час неактивності»): момент «сейчас минус `stage.rotting_days` этапа сделки» (столбец — тикет 01); у этапа без срока условие ложно. Экспортировать одну функцию SQL «сделка застоялась с …» — ею тикет 14 считает отметку на канбане, чтобы отметка и фильтр не расходились.
4. Часовой пояс — обязательная часть контекста (`FilterViewer`, `compile.ts:91`), без умолчания; его передают все три вызывающих: `apps/api/src/deals/board.ts:279-283` (`dealsWhere` — список, счётчик, агрегаты канбана, выгрузка), `apps/api/src/contacts/list.ts:181`, `apps/api/src/organizations/list.ts:133` — из `project.timezone` текущего проекта (как `projectToday`, `board.ts:553`).
5. ADR (номер — при волне): формат относительных значений дат в языке фильтров и их расчёт в поясе проекта — часть контракта `/v1`.

## Where in code

- `packages/shared/src/filters/**` — значения, разбор
- `apps/api/src/filters/compile.ts`, `apps/api/src/filters/custom.ts` — SQL
- `apps/api/src/deals/board.ts`, `apps/api/src/contacts/list.ts`, `apps/api/src/organizations/list.ts` — только передача `project.timezone` в контекст компилятора
- `apps/api/src/deals/bulk.ts` — только передача `project.timezone` в контекст компилятора (выбор сделок массовой операции по фильтру; добавлено оркестратором 2026-12-03)
- `apps/api/src/filters/lists.test.ts`, `apps/api/src/filters/custom-fields.test.ts`, `packages/shared/src/filters/custom.test.ts` — тесты
- `docs/adr/**` — новый ADR

## Done when

- [ ] Тест разбора: каждое правило списка `spec.md` принимается; неверная форма (`n` 0, 4000 дней, 200 месяцев, неизвестный период, `rotting` в фильтре контактов, `eq` с `now`) — ошибка с путём; фильтр старого формата разбирается как раньше.
  - evidence: test-run pass · `pnpm vitest run packages/shared/src/filters/` exit 0 · mac - · 022f763a89dc90142d70eca71e148fe4578285fb
  - evidence: review pass · PR #147 · - - · a17d631ab831bb93a401a335d6dcdfa433c61b02
- [ ] Тест относительных дат на embedded PostgreSQL: «сьогодні», «вчора», «до сьогодні», «завтра або пізніше», «цей тиждень», «минулий місяць», «цей квартал», «3 місяці тому», «2 тижні тому», «через 1 тиждень» на границе полуночи по Киеву (подменённое время) дают верные сделки; 31 марта «1 місяць тому» — 28 (29) февраля; проект с другим поясом — свои границы.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/lists.test.ts` exit 0; `pnpm vitest run apps/api/src/filters/custom-fields.test.ts` exit 0 · mac - · 022f763a89dc90142d70eca71e148fe4578285fb
  - evidence: review pass · PR #147 · - - · a17d631ab831bb93a401a335d6dcdfa433c61b02
- [ ] Тест «час неактивності»: этап со сроком 7 днів — сделка, обновлённая 8 дней назад, подходит под «Час оновлення раніше за час неактивності», обновлённая 6 дней назад — нет; этап без срока — не подходит никогда.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/lists.test.ts` exit 0 · mac - · 022f763a89dc90142d70eca71e148fe4578285fb
  - evidence: review pass · PR #147 · - - · a17d631ab831bb93a401a335d6dcdfa433c61b02
- [ ] Тест через API: `GET /v1/deals?filter=` с условием «Створено — сьогодні» у полуночи по Киеву (подменённое время) отдаёт сделки «сегодня» по поясу проекта, а не по UTC; то же для `/v1/contacts/list` и `/v1/organizations/list`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/lists.test.ts` exit 0 · mac - · 022f763a89dc90142d70eca71e148fe4578285fb
  - evidence: review pass · PR #147 · - - · a17d631ab831bb93a401a335d6dcdfa433c61b02
- [ ] Тест красный на мутанте: если граница периода считается в UTC, а не в поясе проекта, тест у полуночи падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/lists.test.ts -t crm-filters/13` exit 1 на мутанте UTC в compile.ts:181-182 (4 теста красные), после восстановления exit 0 · mac - · 022f763a89dc90142d70eca71e148fe4578285fb
  - evidence: review pass · PR #147 · - - · a17d631ab831bb93a401a335d6dcdfa433c61b02
- [ ] ADR записан, ссылка в «Результат».
  - evidence: commit pass · crm-filters/13: относительные даты в поясе проекта и «час неактивності» (docs/adr/0007-otnositelnye-daty-v-filtrakh.md) · - - · 022f763a89dc90142d70eca71e148fe4578285fb
  - evidence: review pass · PR #147 · - - · a17d631ab831bb93a401a335d6dcdfa433c61b02
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47173818190 · ci - · a17d631ab831bb93a401a335d6dcdfa433c61b02

Проверка: линза безопасности (`security`) — параметры запроса.

## Результат

- ADR: [0007 — относительные даты в языке фильтров и их расчёт в поясе проекта](../../../docs/adr/0007-otnositelnye-daty-v-filtrakh.md).
- Формат и промежутки дней — `packages/shared/src/filters/relative.ts` (тест `relative.test.ts`); SQL — `apps/api/src/filters/compile.ts` (`relativeDateCondition`) и `custom.ts` (`rangeCondition`, `pointCondition`, `rottingThresholdSql`, `dealRottenSinceSql` — функция «сделка застоялась с …» для тикета 14, реэкспорт из `compile.ts`).
- Мутант пункта 5 (проверено один раз, 2026-12-03): в `compile.ts` «сегодня» и полночи дней считаются в `UTC` вместо пояса проекта — `pnpm vitest run apps/api/src/filters/lists.test.ts -t crm-filters/13` exit 1, красные 4 теста (периоды у полуночи по Киеву, 31 марта, `expectedCloseDate`, API «Створено — сьогодні»). После восстановления — exit 0.
- Решено без владельца (оркестратор волны, 2026-12-03): `apps/api/src/deals/bulk.ts` добавлен в «Where in code» — массовая операция по фильтру четвёртым вызывающим передаёт `project.timezone` в построитель фильтра.
- Решено без владельца (оркестратор волны, 2026-12-03): «час неактивності» — N календарных дней в поясе проекта, тем же сдвигом, что «N днів тому», а не N × 24 часа (ADR 0007; тест у перехода на летнее время 29 марта по Киеву и 8 марта по Нью-Йорку).
- `neq` у относительной даты включает записи без значения, как прочие «не …» не у текста (ADR 0007).
