# Личные настройки вида из Pipedrive: колонки, сортировка, выбранный фильтр, язык и формат

Type: task
Status: done 2026-12-14T01:18Z
PR: #349
Branch: crm-pipedrive-sync/26
Blocked by: 05, 06, 15
Source: решение оркестратора 2026-12-04 — перенос личных настроек передан сюда из эпика `crm-pipedrive-look` (сверка, строка 18.7: «перенос — `crm-pipedrive-sync`; где хранить — тикеты 13, 14 и `crm-filters/24`»); модель — `crm-filters/24` (настройки вида, сортировка канбана), `crm-pipedrive-look/03` (язык и формат даты пользователя), `13` (воронка и выбор канбана), `14` (колонки списков) (к началу этого эпика — в `main`, новый порядок эпиков — решение владельца 2026-12-04); после `crm-filters/24`, `crm-pipedrive-look/03`, `crm-pipedrive-look/13`, `crm-pipedrive-look/14` (номера других эпиков — здесь, а не в `Blocked by`: `epic-status` их не разбирает); .scratch/crm-pipedrive-sync/spec.md («Метки, закреплённые заметки, личные настройки вида»; вопрос В14 — заменён новым порядком эпиков; решение владельца 2026-12-04 по вопросу В16 — вариант а)

## Что сделать

**Начинать после слияния в `main` тикетов `crm-filters/24`, `crm-pipedrive-look/03`, `13`, `14`** — по новому порядку эпиков они в `main` до начала этого эпика, тикет идёт в своей волне 7. Решение владельца 2026-12-04 по вопросу В16 (`spec.md`) — вариант а. Номера тикетов других эпиков в `Blocked by` не читаются — зависимость записана здесь и в `Source:`.

Публичный API Pipedrive, насколько известно исследованию, отдаёт личные настройки только владельца токена (`GET /v1/userSettings`), а у других пользователей — только язык и локаль в `GET /v1/users` (**проверить** пробным прогоном, тикет 05: добавить в отчёт, какие поля есть у `userSettings` и `users`). Ниже — по решению В16 (вариант а).

1. Каждому перенесённому пользователю — язык (`uk`/`ru` из языка Pipedrive, иначе по умолчанию проекта) и формат даты и времени из локали Pipedrive — в личные настройки (`crm-pipedrive-look/03`), только если у пользователя их ещё нет.
2. Владельцу токена — то, что отдаёт `userSettings` и что имеет пару в настройках вида CRM (колонки списков, сортировка, выбранная воронка или фильтр — что найдётся); остальное — в отчёт «не перенесено».
3. Остальным пользователям настройки вида не задаются: работают значения по умолчанию (колонки списка — поля, отмеченные «важными» в Pipedrive, тикет 08), каждый настраивает сам.
4. Подкоманда `pnpm pipedrive-sync view-settings [--dry-run]` (разовый шаг после `load`), `apps/api/src/pipedrive-sync/view-settings.ts`; повтор не перезаписывает то, что пользователь уже поменял в CRM.

## Where in code

- `apps/api/src/pipedrive-sync/view-settings.ts` (новое) и тест
- `apps/api/src/cli/pipedrive-sync.ts` и тест
- читает: `apps/api/src/view-settings/**`, `apps/api/src/preferences/**` (модели других эпиков) — не правит

## Done when

- [ ] Тест (поддельный Pipedrive): пользователь с языком `ru` — язык `ru` в личных настройках; пользователь, уже поменявший язык в CRM, — не тронут.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/view-settings.test.ts apps/api/src/cli/pipedrive-sync.test.ts` exit 0 · mac - · dca85d961a0ac5f64b08653ef1320bae42e3e8c5
- [ ] Тест: настройки владельца токена с колонками списка сделок — набор колонок в настройках вида; неизвестная колонка — в отчёте «не перенесено».
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/view-settings.test.ts apps/api/src/cli/pipedrive-sync.test.ts` exit 0 · mac - · dca85d961a0ac5f64b08653ef1320bae42e3e8c5
- [ ] Тест: повтор — без изменений; `--dry-run` — база не меняется.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/view-settings.test.ts apps/api/src/cli/pipedrive-sync.test.ts` exit 0 · mac - · dca85d961a0ac5f64b08653ef1320bae42e3e8c5
- [ ] Пункт приёмки `spec.md` 16 проходит.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/view-settings.test.ts apps/api/src/cli/pipedrive-sync.test.ts` exit 0 · mac - · dca85d961a0ac5f64b08653ef1320bae42e3e8c5
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/49190176830 · ci - · b1c07c0c35766f42f2ad75482abff240b3e109a0

## Результат

- Подкоманда `pnpm --filter @alpi/api pipedrive-sync view-settings [--dry-run]` (`apps/api/src/cli/pipedrive-sync.ts`), модуль `apps/api/src/pipedrive-sync/view-settings.ts`. Читает Pipedrive (`GET /v1/users`, `/v1/users/me`, `/v1/userSettings`), потом пишет ролью приложения; `--dry-run` — та же запись в транзакции, которая откатывается (`withDryRun` из `load.ts`).
- Пользователь Pipedrive сопоставляется с учётной записью CRM по нормализованному email, как в `upsertUser` (`users.ts`); без учётной записи — только счётчик в итоге.
- Язык и формат пишутся в `user_preference` вставкой `on conflict do nothing`: строка настроек уже есть (пользователь что-то поменял в CRM или прошлый запуск) — не трогается. (дополнено 2026-12-24, тикет crm-tasks/20: строка бывает и из-за окна следующей задачи, поэтому язык и формат переносятся и в неё, если они ещё по умолчанию) Всё по умолчанию CRM (язык не `uk`/`ru`, формат не `en_US`) — строка не пишется.
- Настройки вида владельца токена пишутся в `view_setting` каждого проекта-зеркала (`pipedrive_mirror`), где он действующий участник, тоже только новой строкой: колонки списков (системные — по таблице `PD_COLUMNS`, поля-хэши — `custom.<id>` по ссылке поля в проекте) и воронка канбана — только в проекте маршрута этой воронки Pipedrive.
- Итог в выводе: счётчики, имена полей `/v1/users` и ключей `/v1/userSettings` (проверка API, о которой просит «Что сделать»), что записано владельцу токена и список «не перенесено» — только ключи, без значений и email. В отчёт пробного прогона (`probe.ts`, тикет 05) поля `userSettings` не добавлены: этого файла нет в «Where in code»; их показывает первый запуск `view-settings --dry-run`.
- Решено без владельца, подтвердить:
  - Имена ключей `userSettings` с колонками (`deal_list_columns`, `person_list_columns`, `organization_list_columns`, `activity_list_columns`) и воронкой (`current_pipeline_id`) — предположение: документация Pipedrive их не описывает, а настоящего токена нет. Первый настоящий `view-settings --dry-run` покажет все ключи; при других именах правится только таблица `SETTING_LISTS` и `PIPELINE_SETTING`.
  - Язык — из `language.language_code` пользователя Pipedrive, иначе из начала `locale`; формат `us` и 12 часов — только для `en_US`, остальные локали — `dmy` и 24 часа.
  - Сортировка канбана и выбранный фильтр не переносятся: пары для них в `userSettings` не известно, а сопоставления id фильтров Pipedrive с сохранёнными фильтрами CRM нет — такие ключи попадают в «не перенесено».
  - «Не перезаписывать то, что пользователь поменял» держится на существовании строки настроек: пользователь, который сбросил колонки к значениям по умолчанию, тоже считается поменявшим — повтор его не трогает.
- `pnpm verify` (пункт 5) подтверждает CI PR (`ci-ok`); локально — `gate fast` (lint и typecheck) и тесты затронутых файлов.
