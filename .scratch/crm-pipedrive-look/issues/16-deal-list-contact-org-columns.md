# Колонки полей контакта и организации в списке сделок

Type: task
Status: done 2026-12-07T05:35Z
PR: #281
Branch: crm-pipedrive-look/16
Blocked by: 15
Source: решение владельца 2026-12-04 (пункт 2 — «колонки списков»); .scratch/crm-pipedrive-look/spec.md («Списки»); docs/research/pipedrive-parity.md (строка 5.5); экран Pipedrive — docs/research/pipedrive-screens.md (§2.4: «Телефон (Person)», «Адрес электронной почты (Person)», значок человека); после `crm-filters/24` (правит `LIST_COLUMNS` и `board.ts`)

## Что сделать

1. Ключи колонок `contact.phone`, `contact.email`, `contact.custom.<id>`, `organization.address`, `organization.website`, `organization.custom.<id>` (`LIST_COLUMNS` в `packages/shared/src/filters/index.ts`). Колонки контакта — по основному контакту сделки.
2. Выдача списка (`apps/api/src/deals/board.ts`): значения этих колонок только когда они запрошены (параметр колонок списка), одним запросом без N+1; поля, скрытые от роли, и контакт вне охвата не отдаются (как `contactName`). OpenAPI.
3. Список (`list-view.tsx`, `custom-values.ts`): ячейки; телефон и email — ссылки `tel:` / `mailto:`; перед названием колонки — значок человека или здания и подпись «(Контакт)» / «(Організація)» в доступном имени. В панели столбцов (тикет 15) — вкладки «Контакт» и «Організація».
4. Сортировка по этим колонкам — нет (Pipedrive позволяет, но `crm-filters/24` её не делает; после запуска).
5. Переводы — `lists`.

## Where in code

- `packages/shared/src/filters/index.ts` (`LIST_COLUMNS`)
- `apps/api/src/deals/board.ts`, `apps/api/src/deals/openapi.ts`
- `apps/web/src/routes/deals/list/list-view.tsx`, `custom-values.ts`, `lists-api.ts`, `fake-lists-api.ts`
- `apps/web/src/components/column-panel/**` (вкладки)
- `apps/web/src/locales/{uk,ru}/lists.json`
- `packages/shared/src/saved-filters/columns.ts` (ключи `contact.custom.<id>`, `organization.custom.<id>` в колонках панели и фильтра; вердикт раннего просмотра 2026-12-07)
- `apps/api/src/view-settings/routes.ts` (колонки панели на сервере)
- `apps/api/src/export/csv.ts` (ответ выгрузки на колонки контакта и организации)
- тесты рядом

## Done when

- [ ] Тест API: колонки контакта и организации отдаются только запрошенные; поле, скрытое от роли, не отдаётся; запрос с 3 такими колонками на 50 строк делает фиксированное число запросов к базе.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/related-columns.test.ts apps/api/src/view-settings/view-settings.test.ts` exit 0 · mac - · a8d760c982d00a51aa88d005ee7cacd5a11c96c6
  - evidence: review pass · PR #281 · - - · e1c23634ee524cc18e3c44df76fc63a8d4a8867f
- [ ] Тест списка: добавить «Телефон (Контакт)» в панели — колонка с ссылкой `tel:`; своё поле организации — значение в ячейке.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/lists.test.tsx` exit 0 · mac - · a8d760c982d00a51aa88d005ee7cacd5a11c96c6
  - evidence: test-run pass · `pnpm vitest run --fileParallelism=false apps/web/src/routes/deals/list apps/web/src/components/column-panel apps/web/src/i18n/i18n.test.ts` exit 0 (раунд 1, отказ запроса полей) · mac - · 85a281fda9803bc9200344494f3cbba4431b5fb8
  - evidence: review pass · PR #281 · - - · e1c23634ee524cc18e3c44df76fc63a8d4a8867f
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/lists.test.tsx` exit 0 (axe таблицы и панели с колонками контакта и организации) · mac - · a8d760c982d00a51aa88d005ee7cacd5a11c96c6
  - evidence: test-run pass · `pnpm vitest run --fileParallelism=false apps/web/src/routes/deals/list apps/web/src/components/column-panel apps/web/src/i18n/i18n.test.ts` exit 0 (раунд 1) · mac - · 85a281fda9803bc9200344494f3cbba4431b5fb8
  - evidence: review pass · PR #281 · - - · e1c23634ee524cc18e3c44df76fc63a8d4a8867f
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
  - evidence: review pass · PR #281 · - - · e1c23634ee524cc18e3c44df76fc63a8d4a8867f
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · a8d760c982d00a51aa88d005ee7cacd5a11c96c6
  - evidence: review pass · PR #281 · - - · e1c23634ee524cc18e3c44df76fc63a8d4a8867f
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47756133915 · ci - · e1c23634ee524cc18e3c44df76fc63a8d4a8867f

## Результат

- Ключи колонок списка сделок: `contact.phone`, `contact.email`, `organization.address`, `organization.website` (`DEAL_RELATED_COLUMNS` в `LIST_COLUMNS.deals`, без сортировки) и свои поля `contact.custom.<id>`, `organization.custom.<id>` — поля каталога сделок с отметкой `via` (`parseColumns`, `parseDealRelatedColumn`, `relatedColumnRef` в `packages/shared/src/filters/index.ts`). Те же ключи принимают колонки панели на сервере и столбцы сохранённого фильтра (`parseFilterColumns`, `availableFilterColumns` в `packages/shared/src/saved-filters/columns.ts`); `apps/api/src/view-settings/routes.ts` менять не пришлось — его каталог уже с полями контакта и организации.
- `GET /v1/deals?columns=a,b,…`: значения отдаются только для перечисленных колонок контакта и организации — свойства `contactPhone`, `contactEmail`, `contactCustom`, `organizationAddress`, `organizationWebsite`, `organizationCustom`; телефон и email — основные (нет основного — первый по алфавиту), как в списке контактов. Без `columns=` свойств нет. Значения читаются теми же запросами контактов и организаций страницы, что имена: страница на 50 строк с тремя такими колонками делает столько же запросов к базе, что на 5. Контакт вне охвата контактов роли — null и `{}`, как `contactName`; без права «контакти: дивитись» / «організації: дивитись» стандартные поля — null, свои поля таких записей не в каталоге — 422 `CUSTOM_FIELD_UNKNOWN`, как поле скрытой от роли группы. Незнакомая колонка — 400. Описано в OpenAPI (`apps/api/src/deals/openapi.ts`), у счётчика параметра нет.
- (**отменено 2026-12-24, 13.0.5, тикет crm-filters/43**: выгрузка делает все колонки списка, отказ остался только для незнакомой колонки) Выгрузка CSV колонок контакта и организации не делает: `GET /v1/deals/export.csv` с такой колонкой отвечает 400 `INVALID_DEAL` с путём `columns` (`readColumns` в `apps/api/src/export/csv.ts`), а не пишет пустой столбец; «Вивантажити CSV» списка их не передаёт (вердикт раннего просмотра: выбрать «400 или пропуск»; выбран отказ — клиент ключа API узнаёт, что колонки нет, вместо пустого столбца).
- Список сделок: колонки во вкладках «Контакт» и «Організація» панели «Налаштування стовпців»; подпись — «Телефон (Контакт)», «Галузь (Організація)» (`column.related` в `lists.json`), перед ней в шапке — значок человека или здания (`components/column-panel/record-icon.tsx`). Телефон и email — ссылки `tel:` и `mailto:`. Колонки на экране уходят в запрос страницы (`columns`), их значения сервер отдаёт только так; выбранная колонка своего поля контакта или организации ждёт, пока идёт запрос полей контакта и организации, чтобы выдача не повторялась; запрос упал — выдача без этих колонок, а отказ на поля самой сделки выдачу не задерживает (доработка раунда 1).
