# Пробный прогон: числа нашего Pipedrive без персональных данных

Type: task
Status: done 2026-12-13T19:38Z
PR: #325
Risk: high
Blocked by: 01
Source: docs/research/pipedrive-sync.md (раздел 5, этап 0; «Что не проверено»); .scratch/crm-pipedrive-sync/spec.md (решения владельца 2026-12-04 по вопросам В1, В3, В5, В11, В12, В13 — их пороги проверяются этими числами; ответ владельца B — поля брони и пакетов, тикет 27)

## Что сделать

Команда `pnpm pipedrive-sync probe` (только чтение, токен — `PIPEDRIVE_API_TOKEN`) пишет отчёт `probe-<дата>.md` в папку `PIPEDRIVE_SYNC_ARCHIVE_DIR` (по умолчанию `.pipedrive-sync/` в корне, в `.gitignore`) и печатает его итог. В отчёте только числа, коды и названия воронок, этапов, полей — без имён, телефонов, email, названий сделок и организаций.

1. Число записей: сделки по воронкам и статусам (с архивными и удалёнными), контакты, организации, задачи (выполненные и нет), заметки, файлы (и их суммарный размер из списка), лиды (активные и архивные), товары каталога, сделки с товарами (`products_count > 0`), сделки с участниками и подписчиками, комментарии заметок — если их можно сосчитать без запроса на каждую запись (иначе — «не посчитано»).
2. Правила CRM: сделки без контакта; пары «контакт и воронка» с двумя и больше открытыми сделками; валюты сделок; проигранные без причины; ответственные — неизвестные среди пользователей.
3. Поля: у каждого пользовательского поля сделки, контакта, организации — тип Pipedrive и число непустых значений по воронкам (для полей «Франча» и тикета 08). Отдельно — поля брони и пакетов (ответ владельца B, тикеты 08 и 27): «Пакет», «Пакет послуг», «Дата брони», «Після броні» — и поля оплаты, которые переносятся обычными полями 1:1 (решение владельца 2026-12-04, тикет 08): «Страница оплаты», «Дата (страница оплаты)», «Сделка WFP», «Планирует оплату» — найдены ли по названию, ключ, число непустых значений и сколько сделок с «Пакетом» уже имеют товар этого пакета; названия вариантов «Пакета» и товаров каталога, которых нет среди товаров.
4. Пользователи: активные и отключённые (только числа).
5. Лимиты: заголовки `x-ratelimit-*` и другие заголовки лимита из ответа, расход этого прогона в токенах.
6. changelog: на 5–10 сделках разных лет — дата самой ранней записи и какие имена полей встречаются (есть ли `stage_id`, `status`); без значений.
7. Флаг `--max-tokens` (по умолчанию 100 000) — предел расхода прогона.
8. Инструкция `docs/setup/pipedrive-sync.md` (новое): где взять токен, как запустить `probe`, что прислать в тикет (итог отчёта), что токен и папку архива нельзя коммитить.
9. Картинки заметок (решение владельца 2026-12-04 — превью только из файлов CRM, тикеты 14 и 20): число заметок с `img`; вид адресов картинок — только хост и шаблон пути без id и имён (адрес файла Pipedrive или внешний сайт); есть ли такие файлы в `/v1/files` и как они связаны с заметкой.

## Where in code

- `apps/api/src/pipedrive-sync/probe.ts` (новое) и тест
- `apps/api/src/cli/pipedrive-sync.ts` (новое; подкоманды — таблица, следующие тикеты добавляют свои) и тест
- `apps/api/package.json` — скрипт `pipedrive-sync`
- `.gitignore` — `.pipedrive-sync/`
- `docs/setup/pipedrive-sync.md` (новое)

## Done when

- [ ] Тест (поддельный Pipedrive): отчёт содержит числа по воронкам, пары с двумя открытыми сделками, сделки без контакта, валюты, заполненность полей по воронкам, начало changelog и число заметок с картинками по видам адресов.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli/pipedrive-sync.test.ts apps/api/src/pipedrive-sync/probe.test.ts` exit 0 · mac - · ae121aa9f350e471207819d5dec3cdfd76b956a5
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli/pipedrive-sync.test.ts apps/api/src/pipedrive-sync/probe.test.ts apps/api/src/pipedrive-filters/client.test.ts` exit 0 · mac - · ada9d679d2bb326e4882b3407beb10135cd3c482
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli/pipedrive-sync.test.ts apps/api/src/pipedrive-sync/probe.test.ts apps/api/src/pipedrive-filters/client.test.ts` exit 0 · mac - · 87bdfba6c41dd6a44f55f375a4ce265af0c7bde0
- [ ] Тест: в отчёте и выводе нет ни одного имени, телефона, email, названия сделки или организации из поддельных данных и нет токена.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli/pipedrive-sync.test.ts apps/api/src/pipedrive-sync/probe.test.ts` exit 0 · mac - · ae121aa9f350e471207819d5dec3cdfd76b956a5
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli/pipedrive-sync.test.ts apps/api/src/pipedrive-sync/probe.test.ts apps/api/src/pipedrive-filters/client.test.ts` exit 0 · mac - · ada9d679d2bb326e4882b3407beb10135cd3c482
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli/pipedrive-sync.test.ts apps/api/src/pipedrive-sync/probe.test.ts apps/api/src/pipedrive-filters/client.test.ts` exit 0 · mac - · 87bdfba6c41dd6a44f55f375a4ce265af0c7bde0
- [ ] Тест: прогон не делает запросов, кроме `GET`; при `--max-tokens 50` останавливается с понятным сообщением.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli/pipedrive-sync.test.ts apps/api/src/pipedrive-sync/probe.test.ts` exit 0 · mac - · ae121aa9f350e471207819d5dec3cdfd76b956a5
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli/pipedrive-sync.test.ts apps/api/src/pipedrive-sync/probe.test.ts apps/api/src/pipedrive-filters/client.test.ts` exit 0 · mac - · ada9d679d2bb326e4882b3407beb10135cd3c482
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli/pipedrive-sync.test.ts apps/api/src/pipedrive-sync/probe.test.ts apps/api/src/pipedrive-filters/client.test.ts` exit 0 · mac - · 87bdfba6c41dd6a44f55f375a4ce265af0c7bde0
- [ ] Тест: без `PIPEDRIVE_API_TOKEN` — код выхода не 0 и сообщение, где задать токен.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli/pipedrive-sync.test.ts apps/api/src/pipedrive-sync/probe.test.ts` exit 0 · mac - · ae121aa9f350e471207819d5dec3cdfd76b956a5
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli/pipedrive-sync.test.ts apps/api/src/pipedrive-sync/probe.test.ts apps/api/src/pipedrive-filters/client.test.ts` exit 0 · mac - · ada9d679d2bb326e4882b3407beb10135cd3c482
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli/pipedrive-sync.test.ts apps/api/src/pipedrive-sync/probe.test.ts apps/api/src/pipedrive-filters/client.test.ts` exit 0 · mac - · 87bdfba6c41dd6a44f55f375a4ce265af0c7bde0
- [ ] Ручной шаг владельца: `pnpm pipedrive-sync probe` своим токеном; итог отчёта приложен в «Результат» (только числа).
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/49151898160 · ci - · cb12b9af90ebf7bcc07d0e744a1023baaf331638

Проверка: max-review и линза безопасности (`security`) — токен и персональные данные в отчёте.

Решение владельца 2026-12-13 (max-review REJECTED, PR #325 комментарий 7673510275): «Да, обе доработать» — один круг доработки с тестами: (1) совпадение картинки с файлом из `/v1/files` — только для адресов самого Pipedrive; (2) нет `products_count` у сделок — раздел «Пакет» пишет «не посчитано», а не 0; (3) исчерпанный дневной лимит (429) останавливает прогон с ненулевым кодом выхода.

## Результат

Сделано (ветка `crm-pipedrive-sync/05`): команда `pnpm --filter @alpi/api pipedrive-sync probe [--max-tokens 100000]` — `apps/api/src/cli/pipedrive-sync.ts` (подкоманды — таблица `COMMANDS`), подсчёт и отчёт — `apps/api/src/pipedrive-sync/probe.ts`, поддельный Pipedrive для тестов — `apps/api/src/pipedrive-sync/probe-fake.ts`, инструкция — `docs/setup/pipedrive-sync.md`, `.pipedrive-sync/` — в `.gitignore`.

- Всё проверено только на поддельном Pipedrive с выдуманными данными; настоящий токен не использовался. Прогон по нашему Pipedrive — ручной шаг владельца (пункт «Ручной шаг владельца» выше и тикет 23, пункты 8–12): он не отмечен, итога настоящего отчёта здесь пока нет.
- Команда запускается через `pnpm --filter @alpi/api pipedrive-sync probe`, как `pipedrive-filters`: в корневом `package.json` ярлыка `pnpm pipedrive-sync` нет — этот файл не в списке файлов тикета.
- Что проверит только настоящий прогон: есть ли у v2 параметр `include_fields` для `products_count`, `participants_count`, `followers_count` (не прислал их — отчёт пишет «не посчитано»; отказал на параметр — весь шаг сделок попадёт в раздел «Не посчитано» с кодом ответа); приходят ли все `custom_fields` в списках v2 (отчёт показывает, сколько ключей пришло из скольких полей); есть ли `GET /v1/leads/archived` и поле `note_id` у файлов; совпадают ли сутки бюджета клиента (UTC) с сутками сервера Pipedrive; какие заголовки лимита приходят на самом деле.
- Комментарии заметок не считаются: Pipedrive отдаёт их только запросом на каждую заметку.
- Доработка по max-review (решение владельца 2026-12-13): картинка сверяется с файлом из `/v1/files` только на адресе `pipedrive.com` (и поддоменах) и только по числу после `files`; без `products_count` «с товарами» и раздел «Пакет» пишут «не посчитано»; дневной лимит (`429` с ожиданием дольше минуты, ошибка клиента `PipedriveDailyLimit`) останавливает прогон с кодом 1. Заодно: архивные сделки не считаются открытыми; если шаг «сделки» не прошёл, сделок, полей и changelog в отчёте нет.
- Второй круг доработки по max-review (PR #325, комментарий 7678463917; в рамках того же решения владельца — «неизвестное — "не посчитано", а не 0»): «не посчитано» вместо 0 у товаров каталога и вариантов «Пакета» без товара (шаг «товары каталога» не прошёл), у связи картинок с файлами (шаг «файлы» не прошёл), у участников и подписчиков (`participants_count`, `followers_count` пришли не у каждой сделки — каждое поле отдельно). Шаг «поля» не прошёл — разделов полей контактов и организаций нет. Номера записей в тексте ошибок — `{id}`; расширение у адреса картинки — только из списка расширений картинок.
- Долг (оставлен по решению max-review второго круга, отдельным тикетом не заведён):
  - архивные сделки читаются в том же шаге «сделки», что и обычные: отказ `GET /api/v2/deals/archived` убирает из отчёта все числа сделок, а не только архивные (`apps/api/src/pipedrive-sync/probe.ts`, шаг «сделки»);
  - отказ changelog одной сделки убирает из отчёта все образцы changelog, а не только её; удалённые сделки могут попасть в выборку для changelog (`probe.ts`, шаг «changelog сделок»).
