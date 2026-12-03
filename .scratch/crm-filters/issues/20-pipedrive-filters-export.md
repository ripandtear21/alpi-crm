# Выгрузка фильтров нашего Pipedrive: использованные за 30 дней по last_used_time, токен владельца

Type: task
Status: done 2026-12-03T13:32Z
PR: #130
Branch: crm-filters/20
Risk: high
Blocked by: —
Source: решения владельца 2026-12-03 (запрос на эпик crm-filters, пункт 5; ответы на вопросы спецификации 1 — `last_used_time` в `GET /v1/filters`, 7 — фильтры «Франча» тоже); .scratch/crm-filters/spec.md («Перенос фильтров из Pipedrive» — «Выгрузка», «Какие фильтры»); docs/research/pipedrive-filters.md («Сколько фильтров и какие используются»); docs/research/pipedrive.md:226 (Filters API — только v1); выделено из тикета 09, чтобы владелец выгрузил данные до сопоставления; начинать после слияния тикетов исправления задач `crm-tasks/14` и `crm-tasks/15` (решение владельца 2026-12-03 «тикеты исправления задач перед фильтрами») (см. spec.md, первый абзац)

## Что сделать

1. Команда `pnpm pipedrive-filters export --out <файл> [--used-within-days 30] [--only <файл id>]` (новая `apps/api/src/cli/pipedrive-filters.ts`, скрипт в `apps/api/package.json`; клиент и выгрузка — `apps/api/src/pipedrive-filters/client.ts`, `export.ts`):
   - токен только из переменной окружения `PIPEDRIVE_API_TOKEN`, в заголовке `x-api-token`; адрес — постоянный `https://api.pipedrive.com/v1` (не берётся из ввода); только `GET`; паузы и повтор по `429` по лимитам Pipedrive;
   - `GET /filters?type=deals|people|org|activity` — все фильтры с `last_used_time`; выбор: `last_used_time` не раньше, чем за `--used-within-days` (по умолчанию 30) до момента выгрузки; с `--only` — ровно эти id, без правила дней;
   - для выбранных — `GET /filters/:id` (условия); справочники — `/filters/helpers`, `/users`, `/pipelines`, `/stages`, `/dealFields`, `/personFields`, `/organizationFields`, `/productFields`, `/activityFields`, `/activityTypes`, `/products`;
   - в файл — сводка: сколько фильтров каждой сущности всего, сколько выбрано, распределение `last_used_time` (за 7 дней, 8–30, 31–90, старше, никогда) — для сверки с `docs/research/pipedrive-filters.md`.
2. Токен не пишется ни в файл, ни в вывод, ни в сообщения об ошибках. Файл выгрузки — вне репозитория по умолчанию (`--out` обязателен); маска `*.pipedrive-export.json` — в `.gitignore`.
3. Инструкция для владельца — `docs/setup/pipedrive-filters-import.md` (раздел «Выгрузка»): как получить токен в Pipedrive, как запустить, что в файле есть имена и email (не коммитить, не пересылать, удалить после переноса). Раздел «Перенос» допишет тикет 09.

## Where in code

- `apps/api/src/pipedrive-filters/client.ts`, `apps/api/src/pipedrive-filters/export.ts` — новое
- `apps/api/src/cli/pipedrive-filters.ts` — новое; `apps/api/package.json` — скрипт
- `.gitignore`
- `docs/setup/pipedrive-filters-import.md` — новое
- тесты рядом (ответы Pipedrive — выдуманные, через подменённый `fetch`; сеть в тестах не используется)

## Done when

- [ ] Тест выбора: из выдуманных фильтров с `last_used_time` 3, 29, 31 день назад и `null` выбираются первые два; `--used-within-days 7` — один; `--only` — ровно перечисленные.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters/export.test.ts apps/api/src/cli/pipedrive-filters.test.ts` exit 0 · mac - · e605d67a11d3d1c7cc82c0a76986be99492ff966
  - evidence: review pass · PR #130 · - - · c822daca6a792305aea982d8abf13bb69e344996
- [ ] Тест: выгружаются только `GET`-запросы на постоянный адрес; `429` — пауза и повтор.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters/client.test.ts apps/api/src/cli/pipedrive-filters.test.ts` exit 0 · mac - · e605d67a11d3d1c7cc82c0a76986be99492ff966
  - evidence: review pass · PR #130 · - - · c822daca6a792305aea982d8abf13bb69e344996
- [ ] Тест: токен не попадает ни в вывод команды, ни в файл выгрузки, ни в текст ошибки при `401` (подменённый `fetch`).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters/client.test.ts apps/api/src/cli/pipedrive-filters.test.ts` exit 0 · mac - · e605d67a11d3d1c7cc82c0a76986be99492ff966
  - evidence: review pass · PR #130 · - - · c822daca6a792305aea982d8abf13bb69e344996
- [ ] Тест красный на мутанте: если выбор не смотрит на `last_used_time` (берёт все фильтры), тест выбора падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters apps/api/src/cli/pipedrive-filters.test.ts` on the mutant (select takes all filters) exit 1, 5 tests red; restored exit 0 · mac - · e605d67a11d3d1c7cc82c0a76986be99492ff966
  - evidence: review pass · PR #130 · - - · c822daca6a792305aea982d8abf13bb69e344996
- [ ] (manual) Владелец выгрузил наш Pipedrive своим токеном; сводка файла (число фильтров по сущностям и по сроку использования, без имён и email) — в «Результат»; формы условий «увійшов на етап» и «етап — був» и коды относительных дат из `/filters/helpers` переписаны в «Результат» для тикетов 09 и 15.
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47103011083 · ci - · c822daca6a792305aea982d8abf13bb69e344996

Проверка: max-review и линза безопасности (`security`) — токен, персональные данные выгрузки.

## Результат

Сделано в ветке `crm-filters/20`:

- Клиент `apps/api/src/pipedrive-filters/client.ts`: только `GET` на постоянный `https://api.pipedrive.com/v1`, путь — только буквы, цифры и «/»; токен в заголовке `x-api-token`; редиректы запрещены (`redirect: 'error'` — иначе fetch унёс бы заголовок с токеном на новый адрес); между запросами не меньше 100 мс (20 запросов за 2 с — лимит Lite); на `429` — пауза по `retry-after`, иначе `x-ratelimit-reset`, иначе 2 с × попытка, до 5 попыток; пауза дольше 60 с (дневной бюджет) — сразу ошибка. В тексте ошибок — метод, путь и код ответа, без тела ответа.
- Выгрузка `apps/api/src/pipedrive-filters/export.ts`: списки `GET /filters?type=deals|people|org|activity`, выбор по `last_used_time` (не раньше чем за N дней, по умолчанию 30; «ни разу» не выбирается) или ровно id из `--only`; условия `GET /filters/:id` только выбранных; `/filters/helpers` и справочники. Сводка по сущностям: всего, выбрано, за 7 дней, 8–30, 31–90, раньше 90, ни разу (и «дата непонятна», если такие есть).
- Команда `apps/api/src/cli/pipedrive-filters.ts`, скрипт `pipedrive-filters` в `apps/api/package.json`: запуск из корня — `pnpm --filter @alpi/api pipedrive-filters export --out …` (корневого псевдонима `pnpm pipedrive-filters` нет: корневой `package.json` не в списке файлов тикета). Токен — только `PIPEDRIVE_API_TOKEN`; имя файла `--out` обязано кончаться на `.pipedrive-export.json` (маска в `.gitignore`), права файла 0600; `--only` и `--used-within-days` вместе не принимаются; относительные пути — от папки вызова (`INIT_CWD`).
- Инструкция — `docs/setup/pipedrive-filters-import.md`, раздел «Выгрузка».

Мутант (пункт 4 «Done when», проверено один раз 2026-12-03): в `selectFilters` условие `typeof ms === 'number' && ms >= since` заменено на `true` (берутся все фильтры) — `pnpm vitest run apps/api/src/pipedrive-filters apps/api/src/cli/pipedrive-filters.test.ts` код 1, 5 тестов красные, среди них три теста выбора в `export.test.ts` («по умолчанию 30 дней…», «--used-within-days 7…», «граница…»). Файл восстановлен, тесты снова зелёные.

Выгрузка нашего Pipedrive (пункт 5) — не проверено: нужен токен владельца.
