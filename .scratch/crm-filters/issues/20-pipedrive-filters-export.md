# Выгрузка фильтров нашего Pipedrive: использованные за 30 дней по last_used_time, токен владельца

Type: task
Status: claimed 2026-12-03T11:52Z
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
- [ ] Тест: выгружаются только `GET`-запросы на постоянный адрес; `429` — пауза и повтор.
- [ ] Тест: токен не попадает ни в вывод команды, ни в файл выгрузки, ни в текст ошибки при `401` (подменённый `fetch`).
- [ ] Тест красный на мутанте: если выбор не смотрит на `last_used_time` (берёт все фильтры), тест выбора падает (проверено один раз, результат в «Результат»).
- [ ] (manual) Владелец выгрузил наш Pipedrive своим токеном; сводка файла (число фильтров по сущностям и по сроку использования, без имён и email) — в «Результат»; формы условий «увійшов на етап» и «етап — був» и коды относительных дат из `/filters/helpers` переписаны в «Результат» для тикетов 09 и 15.
- [ ] `pnpm verify` зелёный.

Проверка: max-review и линза безопасности (`security`) — токен, персональные данные выгрузки.

## Результат
