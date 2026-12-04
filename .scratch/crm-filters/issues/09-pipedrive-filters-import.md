# Перенос фильтров нашего Pipedrive в проекты ALPI и «Франч»: сопоставление, импорт, отчёт

Type: task
Status: done 2026-12-04T16:14Z
PR: #167
Branch: crm-filters/09
Risk: high
Blocked by: 01, 03, 13, 15, 16, 20
Source: решения владельца 2026-12-03 (запрос на эпик crm-filters, пункт 5; справка владельца о частых полях; ответы на вопросы спецификации 1 — 30 дней по `last_used_time`, 3 — 24 фильтра с группой «АБО», 4 — все условия Pipedrive, 7 — фильтры «Франча» в проект «Франч»); .scratch/crm-filters/spec.md («Перенос фильтров из Pipedrive»); docs/research/pipedrive-filters.md; docs/research/pipedrive.md (строка 62 — группы); docs/setup/alpi-start-fields.md (столбец «Поле Pipedrive», строка 60); выгрузка — тикет 20

## Что сделать

Выгрузку делает тикет 20; здесь — работа с её файлом:

1. Сопоставление — модуль `apps/api/src/pipedrive-filters/` (кроме `client.ts`, `export.ts`):
   - сущности: `deals` → сделки, `people` → контакты, `org` → организации, `activity` → задачи; прочие — в отчёт;
   - видимость: `visible_to` «владелец» → `personal` владельца, «компания» → `project`; владелец — пользователь CRM с тем же email, участник проекта, куда идёт фильтр;
   - проект (ответ владельца 7): условие по воронке или этапу «Франч» → проект «Франч», ALPI → проект ALPI, обоих — в отчёт; без условий по воронке и этапу — личный в проект(ы), где состоит владелец, общий — в оба (`spec.md`, «Какой проект»);
   - поля — таблица в коде по `spec.md` («Сопоставление»): системные поля сделки, контакта, организации, товара и задачи, регистрации, задачи сделки, «етап — був» и «увійшов на етап» (тикет 15); пользовательские — по столбцу «Поле Pipedrive» `docs/setup/alpi-start-fields.md` (данные — `packages/db/src/presets/alpi-fields.ts`) к коду поля CRM проекта, варианты — по названию; у «Франча» своих полей пока нет (`packages/db/src/presets/project-preset.ts:142`) — такие условия уходят в отчёт;
   - операторы и относительные даты (`extra_value`) — таблицей в коде по кодам `/filters/helpers` из выгрузки (тикет 20, «Результат»), в том числе «час неактивності» → `{ relative: 'rotting' }`; группы «И»/«ИЛИ» — тем же деревом;
   - поля, которых нет в модели CRM (`spec.md`, «Чего нет в модели CRM»), — причина «нет в CRM».
   Результат каждого фильтра проверяется `parseFilter`.
2. Импорт — `pnpm pipedrive-filters import <файл> --project <код> [--only <файл id>] [--apply]`: по умолчанию пробный прогон без записи; с `--apply` — запись в `saved_filter` с `source_pipedrive_id` в транзакции проекта (`withProject`); повтор не создаёт дублей (обновляет условия и название перенесённого). Запускается для каждого проекта отдельно; фильтр чужого проекта пропускается с пометкой в отчёте.
3. Отчёт — Markdown и JSON рядом с файлом выгрузки: сколько фильтров выбрано по правилу 30 дней, сколько перенесено в этот проект, сколько нет и почему (нет пользователя, нет поля, нет варианта, неизвестный оператор, нет в CRM, сущность не переносится, воронки обоих проектов, больше 50 условий); таблица «id Pipedrive → id CRM»; без email и имён — пользователь CRM по id. Фильтр с хоть одним несопоставленным условием не создаётся.
4. Инструкция — `docs/setup/pipedrive-filters-import.md`, раздел «Перенос»: пробный прогон для ALPI и «Франча», где отчёт, как перейти к `--apply`, что делать с выгрузкой после (удалить).

## Where in code

- `apps/api/src/pipedrive-filters/**` кроме `client.ts`, `export.ts`
- `apps/api/src/cli/pipedrive-filters.ts` — подкоманда `import`
- `docs/setup/pipedrive-filters-import.md` — раздел «Перенос»
- тесты рядом (выгрузка — выдуманный файл в формате ответа Pipedrive; сеть в тестах не используется)

## Done when

- [ ] Тест сопоставления на выдуманной выгрузке: фильтр со всеми полями справки владельца (Власник, Етап, Дата реєстрації, Створено, Первинний дотик, Відділ продажів, UTM Medium/Source, Статус, Воронка, Причина програшу, Пакет, URL, Час виграшу, Назва, Форма, Сума, SQL) переносится и даёт те же сделки, что ожидаемое дерево условий; группа «ИЛИ» сохраняется; «Застоявшиеся» Pipedrive → `rotting`; «етап — був», условие по полю контакта и по дате выполнения задачи переносятся.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters/map.test.ts` exit 0 · mac - · 59f831b8957bd00cfffd71753bf3b89f879b6ceb
  - evidence: review pass · PR #167 · - - · b5e1c19434b924813791ca1da206c6db2ff576e6
- [ ] Тест проектов: фильтр с этапом «Франча» уходит в «Франч», с воронкой ALPI — в ALPI, с обеими — в отчёт; общий без воронки — в оба; личный — только в проект владельца.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters/map.test.ts apps/api/src/pipedrive-filters/import.test.ts` exit 0 · mac - · 59f831b8957bd00cfffd71753bf3b89f879b6ceb
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters apps/api/src/cli/pipedrive-filters.test.ts` exit 0 · mac - · 5151971
  - evidence: review pass · PR #167 · - - · b5e1c19434b924813791ca1da206c6db2ff576e6
- [ ] Тест видимости: личный фильтр уходит своему пользователю (по email), общий — проекту; личный фильтр пользователя, которого нет в проекте, не создаётся и есть в отчёте.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters/map.test.ts apps/api/src/pipedrive-filters/import.test.ts` exit 0 · mac - · 59f831b8957bd00cfffd71753bf3b89f879b6ceb
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters apps/api/src/cli/pipedrive-filters.test.ts` exit 0 · mac - · 02de967341c41d704d4c192330b11826ca406887
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters apps/api/src/cli/pipedrive-filters.test.ts` exit 0 · mac - · 5151971
  - evidence: review pass · PR #167 · - - · b5e1c19434b924813791ca1da206c6db2ff576e6
- [ ] Тест отчёта: несопоставленное поле, вариант, оператор, поле «нет в CRM» (письма) и пользовательское поле в фильтре «Франча» — строки отчёта с причиной; в отчёте нет email и имён.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters apps/api/src/cli/pipedrive-filters.test.ts` exit 0 · mac - · 59f831b8957bd00cfffd71753bf3b89f879b6ceb
  - evidence: review pass · PR #167 · - - · b5e1c19434b924813791ca1da206c6db2ff576e6
- [ ] Тест повтора: второй `--apply` не создаёт дублей; пробный прогон ничего не пишет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters/import.test.ts apps/api/src/cli/pipedrive-filters.test.ts` exit 0 · mac - · 59f831b8957bd00cfffd71753bf3b89f879b6ceb
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters apps/api/src/cli/pipedrive-filters.test.ts` exit 0 · mac - · 02de967341c41d704d4c192330b11826ca406887
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters apps/api/src/cli/pipedrive-filters.test.ts` exit 0 · mac - · 5151971
  - evidence: review pass · PR #167 · - - · b5e1c19434b924813791ca1da206c6db2ff576e6
- [ ] Тест красный на мутанте: если владелец личного фильтра ищется не по email, а берётся первый пользователь проекта, тест видимости падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters apps/api/src/cli/pipedrive-filters.test.ts` on the mutant (owner = first project member) exit 1, 7 tests red; restored exit 0 · mac - · 59f831b8957bd00cfffd71753bf3b89f879b6ceb
  - evidence: review pass · PR #167 · - - · b5e1c19434b924813791ca1da206c6db2ff576e6
- [ ] (manual) Владелец сделал пробный прогон на своей выгрузке (тикет 20) на локальной базе с `pnpm project-preset alpi` и `pnpm project-preset franch`; число выбранных по правилу 30 дней, перенесённых в каждый проект и причины несопоставленных — в «Результат» (без имён и email).
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47364645751 · ci - · b5e1c19434b924813791ca1da206c6db2ff576e6

Проверка: max-review и линза безопасности (`security`) — персональные данные выгрузки, видимость личных фильтров, фильтр в чужом проекте.

## Результат

Сделано в ветке `crm-filters/09`:

- Сопоставление — `apps/api/src/pipedrive-filters/map.ts` (чистая функция `mapFilter`), таблицы —
  `codes.ts`, чтение выгрузки — `source.ts`, справочники проекта — `target.ts`. Группы Pipedrive
  («И» с вложенными «И» и «ИЛИ») переносятся тем же деревом; вложенная группа с той же связкой
  поднимается на уровень выше. Результат каждого фильтра проверяет `parseFilter`.
- Пользовательские поля — по таблице `PD_CUSTOM_FIELD_CODES` (столбцы «Поле Pipedrive» и «Код»
  `docs/setup/alpi-start-fields.md`; сверку держит `codes.test.ts`); данные регистрации и «Пакет» —
  поля регистрации и товар сделки (`PD_NAMED_SYSTEM_FIELDS`). Варианты, воронки, этапы, причины,
  товары, типы задач — по названию; пользователи — по email участника проекта.
- Проект — по воронкам условий: воронка Pipedrive относится к проекту, где есть воронка с тем же
  названием. Воронки, которой нет в справочнике проекта (архивная, удалённая или чужая), считается
  чужой: фильтр — «фильтр другого проекта». Часть воронок своя, часть нет — «воронки обоих
  проектов».
- Перенос — `import.ts`: одна транзакция `withProject` ролью приложения (`DATABASE_URL`); повтор
  обновляет название, условия и видимость перенесённого (поиск по проекту, сущности и
  `source_pipedrive_id`). Владельца не меняет: сменился владелец в Pipedrive — фильтр не обновляется,
  в отчёте причина «нет пользователя» (решено без владельца, подтвердить). Отчёт — `report.ts` (Markdown) и JSON рядом с выгрузкой:
  `<имя>.import-<код>.md|json`, права 0600, пользователь — id CRM.
- Команда — `pnpm --filter @alpi/api pipedrive-filters import <файл> --project <код> [--only <файл id>] [--apply | --dry-run]`;
  `--dry-run` ничего не меняет (пробный прогон — по умолчанию). Инструкция — раздел «Перенос»
  `docs/setup/pipedrive-filters-import.md`.

Мутант (пункт 6 «Done when», проверено один раз 2026-12-04): в `mapFilter` владелец взят как первый
участник проекта (`target.members[0]`) вместо поиска по email — `pnpm vitest run
apps/api/src/pipedrive-filters apps/api/src/cli/pipedrive-filters.test.ts` код 1, 7 тестов красные, среди
них «личный фильтр — своему пользователю, найденному по email» (`map.test.ts`) и «apply создаёт
фильтры в проекте; личный — своему владельцу, общий — проекту» (`import.test.ts`). Файл восстановлен,
тесты снова зелёные.

Решено без владельца, подтвердить:

- Фильтры задач (`activity`) не переносятся, отступление от «Что сделать», п. 1: на базе ветки нет
  `FILTER_FIELDS.tasks` — фильтры задач делает тикет 17 в этой же волне. В отчёте — причина
  «сущность не переносится: фильтры задач — тикет 17».
- «Срок» задачи Pipedrive (`due_date`) — начало задачи CRM (`task.startDate`), «дата выполнения»
  (`marked_as_done_time`) — `task.doneAt`.
- Перенос пишет ролью приложения (`DATABASE_URL`), а не служебной ролью, как `project-preset`:
  row-level security не даст записать фильтр в другой проект.
- Журнал проекта (`audit_log`) перенос не пишет: отчёт переноса — его запись.

Долг:

- Фильтры задач — перенести после тикета 17 (сущность `tasks` в языке фильтров): добавить `activity`
  в `PD_ENTITIES` и поля задачи без префикса.
- Коды операторов и относительных дат Pipedrive (`codes.ts`), форма «етап — був» (оператор `was`) и
  «увійшов на етап» (ключ поля `entered_stage`, время в `extra_value`), «час неактивності»
  (`rotting`, `rotten_time`) взяты из описания Filters API v1 и снимка
  `docs/research/pipedrive-filters.md`; с выгрузкой владельца не сверены — файла выгрузки нет (пункт 5
  тикета 20 не проверен). Незнакомый код отчёт называет с причиной «неизвестный оператор»; таблицу
  дополнить по отчёту пробного прогона владельца (пункт 7).
- Условия по связанным записям в фильтрах контактов и организаций (тикет 22) не переносятся: причина
  «нет поля».

Пробный прогон владельца на его выгрузке (пункт 7) — не проверено: нужна выгрузка владельца.

- max-review 2026-12-04 (PR #167): MAX-REVIEW: REJECTED — Act on: [high] импорт без `assertRestrictedRole` и без `project_id` в запросах `target.ts:52-97`, `import.ts:97-102, 124-133` (с ролью владельца таблиц пишет в чужой проект; `docs/setup/pipedrive-filters-import.md:91` обещает обратное); [med] повторный `--apply` не сбрасывает `team_id` (`import.ts:124-131`), ограничение `saved_filter_team` откатывает перенос. Полный вердикт с группами Consider и Noted — комментарий PR #167.
- Решение владельца: доработать (обе правки — по строке-две) или смёржить как есть. Тикет заблокирован до ответа.
- Долг (Consider): маска `.gitignore` для отчётов `*.import-*.md|json`.

Доработка после max-review (решение владельца 2026-12-04, узкий раунд; обе находки «Act on»):

- [high] Роль базы и `project_id`. `pnpm pipedrive-filters import` первым делом вызывает
  `assertRestrictedRole` (как API, `apps/api/src/index.ts:22`) — и для своего подключения из
  `DATABASE_URL`, и для переданного в `deps.db`. Под суперпользователем, ролью с `BYPASSRLS`, членом
  таких ролей или владельцем таблиц — код 1, «Перенос не запущен: …», файл выгрузки не читается,
  в базе и в отчётах ничего (`apps/api/src/cli/pipedrive-filters.ts`, `runImport`). Кроме того,
  каждый запрос переноса к таблицам проекта ограничен `project_id` явно: восемь справочников
  `loadTarget` (`apps/api/src/pipedrive-filters/target.ts`), поиск и обновление перенесённого фильтра
  (`apps/api/src/pipedrive-filters/import.ts`). Тесты: `cli/pipedrive-filters.test.ts` — «под ролью,
  которая обходит row-level security, — код 1, ни записи, ни отчёта» (владелец таблиц и роль
  `bypassrls in role alpi_app`, `--apply` в оба проекта); `import.test.ts` — «справочники проекта: роль
  без row-level security видит то же, что роль приложения» (у «Франча» — строка в каждом из восьми
  справочников) и «ролью без row-level security перенос в ALPI не трогает «Франч» и не даёт фильтр
  чужому» (`importFilters` с подключением владельца таблиц напрямую: строки «Франча» не изменились,
  отчёт совпадает с пробным прогоном роли приложения, личного фильтра Петра и этапа «Франча» в ALPI нет).
- [med] Повторный `--apply` ставит `team_id = null` вместе с видимостью из Pipedrive: фильтр, который
  в CRM сделали командным, больше не нарушает `saved_filter_team` и не откатывает перенос проекта.
  Тест `import.test.ts` — «повтор сбрасывает команду…»: общий и личный перенесённые фильтры сделаны
  командными, повтор `--apply` проходит, видимость `project` / `personal`, `team_id` null.
- Инструкция `docs/setup/pipedrive-filters-import.md`, раздел «Перенос»: отказ под ролью с обходом
  RLS, код выхода 1, сброс команды при повторе.

Мутанты доработки (по одному, файл восстановлен из копии; `pnpm vitest run` файла теста модуля):

- без `assertRestrictedRole` в `runImport` — `cli/pipedrive-filters.test.ts` код 1, 1 красный;
- без `project_id` в поиске перенесённого фильтра — `import.test.ts` код 1, 1 красный;
- без `team_id: null` в обновлении — код 1, 1 красный;
- без `project_id` у участников и у воронок — код 1, по 2 красных; у причин проигрыша, товаров, типов
  задач, полей — код 1, по 1 красному;
- выжили три эквивалентных мутанта: `project_id` в обновлении (строку уже нашёл поиск с `project_id`,
  `id` уникален), у этапов и у вариантов полей (`loadTarget` оставляет только этапы своих воронок и
  варианты своих полей). Условия оставлены: тикет требует `project_id` в каждом запросе.

Гонки: проверка роли — отдельный запрос до транзакции переноса; смена атрибутов роли между ними
не рассматривалась (их меняет только администратор базы). Одновременное изменение видимости
фильтра в CRM во время повтора — одна строка `update` ставит видимость и `team_id` вместе, ограничение
держится при любом порядке.
