# Поля 1:1 как в Pipedrive, в том числе поля «Франча»

Type: task
Status: open
Blocked by: 01, 02
Source: решения владельца 2026-12-04 (поля 1:1 на время перехода, чистка потом; поля «Франча» завести — сейчас их нет, `packages/db/src/presets/project-preset.ts:142`; ADR 0008); .scratch/crm-pipedrive-sync/spec.md («Решено без владельца — подтвердить»: поля в проект — только с данными); docs/research/pipedrive-sync.md (раздел 4.1, п. 4)

## Что сделать

`apps/api/src/pipedrive-sync/fields.ts`:

1. Описания полей сделок, контактов, организаций (`/api/v2/dealFields`, `personFields`, `organizationFields`) — только пользовательские поля (не системные Pipedrive, которые у CRM свои столбцы).
2. Соответствие типов Pipedrive → 15 типов CRM (`FIELD_TYPES`, `packages/shared/src/fields/index.ts:41`): `varchar`/`varchar_auto` → `text`, `text` → `long_text`, `double` → `number`, `monetary` → `money`, `date` → `date`, `daterange` → `date_range`, `time` → `time`, `enum` → `single_option`, `set` → `multi_option`, `phone` → `phone`, `address` → `address`, `user` → `user`; остальные (`timerange`, `org`, `people`, `autocomplete` и неизвестные) — проблема `UNMAPPED_FIELD`, значения — в `pipedrive_unmapped`. Таблица — в коде с тестом на каждый тип.
3. Поле заводится в проекте, где у него есть непустые значения в записях проекта (функция получает заполненность — от тикета 15 из архива); те же название, группа, порядок вариантов, отметка «важное», видимость по воронкам — как в Pipedrive. Ссылки: `field` — ключ-хэш, `field_option` — `<ключ>:<id варианта>`.
4. Функция `mapCustomValues(trx, entity, pdRecord)` — значения записи Pipedrive в `custom jsonb` CRM по ссылкам; чего нет — в `pipedrive_unmapped`. Ею пользуются тикеты 09 и 11.
5. Новый вариант или поле в Pipedrive при повторе — заводится; переименование — переименовывается; удалённое в Pipedrive поле в CRM не удаляется (проблема, не блокирующая).
6. Комментарий у пресета `franch` (`project-preset.ts:142`): поля «Франча» приходят из Pipedrive синхронизацией (ADR 0008). `docs/setup/alpi-start-fields.md` — строка статуса: на время перехода рабочие проекты получают поля 1:1 из Pipedrive, таблица — план чистки после перехода.

## Where in code

- `apps/api/src/pipedrive-sync/fields.ts` (новое) и тест
- `packages/db/src/presets/project-preset.ts` — только комментарий у `franch`
- `docs/setup/alpi-start-fields.md` — строка статуса
- читает: `apps/api/src/fields/**` (проверки конструктора полей) — не правит

## Done when

- [ ] Тест (поддельный Pipedrive): поля сделки всех поддержанных типов заведены с тем же названием, группой и порядком вариантов; неподдержанный тип — `UNMAPPED_FIELD`, значение в `pipedrive_unmapped`.
- [ ] Тест: поле с данными только в сделках воронки «Франч» заведено только в проекте «Франч»; поле без данных не заведено нигде.
- [ ] Тест: `mapCustomValues` — вариант по id Pipedrive, несколько вариантов, сумма с валютой, интервал дат.
- [ ] Тест: повтор — без дублей; новый вариант — добавлен; переименование — переименовано.
- [ ] Тест `apps/api/src/cli/project-preset.test.ts` проходит без правок (данные пресетов не менялись).
- [ ] `pnpm verify` зелёный.

## Результат
