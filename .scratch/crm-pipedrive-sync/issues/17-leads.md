# Лиды Pipedrive (Leads Inbox)

Type: task
Status: done 2026-12-14T01:36Z
PR: #352
Branch: crm-pipedrive-sync/17
Blocked by: 15
Source: .scratch/crm-pipedrive-sync/spec.md (решение владельца 2026-12-04 по вопросу В2 — лиды, вариант а; около 9,7 тыс.; «Решения при внесении ответов — подтверждены владельцем 2026-12-04» — воронка лидов); метка «Лід з Pipedrive» — модель меток `crm-pipedrive-look/41`, `42` (к началу этого эпика в `main`); docs/research/pipedrive-sync.md (раздел 2, «Лиды»; раздел 6, вопрос 7); GLOSSARY.md («Сделка»: отдельной сущности «лид» нет)

## Что сделать

Решение владельца 2026-12-04 по вопросу В2 (`spec.md`): активные лиды — сделками, архивные — только в архив JSON (вариант а). Воронка — основная воронка ALPI (решение оркестратора, подтверждено владельцем 2026-12-04: у лида Pipedrive воронки нет).

`apps/api/src/pipedrive-sync/leads.ts`:

1. Активные лиды (`/v1/leads`, `updated_since`) — сделки на первом этапе основной воронки ALPI, с меткой «Лід з Pipedrive» (метка заводится в справочнике проекта, если её нет; связь — в `deal_label_link` модели `crm-pipedrive-look/41`, автор — как у тикета 24), контакт и организация — по ссылкам, ответственный, сумма, пользовательские поля лида.
2. Ссылка `lead` (новый `entity_type`), чтобы повтор не создавал дубль; лид, ставший сделкой в Pipedrive, — сделка тикета 11, сделка-лид уходит в корзину.
3. Архивные лиды в CRM не пишутся, остаются в архиве JSON (тикет 15).
4. Правило одной открытой сделки — как в тикете 11 (`OPEN_DEAL_CONFLICT`).
5. Добавить сущность в реестр `entities.ts` после сделок.

## Where in code

- `apps/api/src/pipedrive-sync/leads.ts` (новое) и тест
- `apps/api/src/pipedrive-sync/entities.ts`

## Done when

- [ ] Тест (поддельный Pipedrive): активный лид — открытая сделка на первом этапе с пометкой; архивный — нет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/leads.test.ts` exit 0 · mac - · 9315cf3f
- [ ] Тест: лид превращён в сделку в Pipedrive — одна сделка в CRM, сделка-лид в корзине.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/leads.test.ts` exit 0 · mac - · 9315cf3f
- [ ] Тест: контакт с открытой сделкой в той же воронке — `OPEN_DEAL_CONFLICT`, вторая открытая не создана.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/leads.test.ts` exit 0 · mac - · 9315cf3f
- [ ] Тест: повтор — без дублей.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/leads.test.ts` exit 0 · mac - · 9315cf3f
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/49192322684 · ci - · 1eb46b088ab93baf0112ed7b31163997a2ec7e60

## Результат

- `apps/api/src/pipedrive-sync/leads.ts`: `toLead` (лид `/v1/leads`), `leadCustomFields` (поля лида v1 — ключи-хэши верхнего уровня, сумма с `<ключ>_currency`, интервал с `<ключ>_until` — в вид `custom_fields` v2), `fetchLeads` / `fetchArchivedLeads`, `mainStage`, `upsertLead`, `trashLinked` (удаление лида — для сверки и вебхука, тикет 16). Тест — `leads.test.ts`.
- Реестр `entities.ts`: сущность `lead` сразу после `deal` (до задач и заметок: заметка лида пишется к сделке-лиду по ссылке `lead`, тикет 14); списки архива `leads` и `archived_leads` (`archive.ts`), курсор опроса — по `leads`. Опрос (`fetchChanged`) читает только `/v1/leads?updated_since=` (RFC 3339): у архивных нет `updated_since`, лид, ушедший в архив, догоняет сверка по полному списку. Поля сделок, заполненные только у лидов, заводятся в проекте по умолчанию (`filledByProject`).
- Лид пишется в проект по умолчанию (ALPI) на первый живой этап основной воронки; воронку и этап при следующих версиях не меняет. Метка «Лід з Pipedrive» заводится в справочнике проекта, если её нет (цвет `blue`, последней по порядку, `created_by` null); автор связи — ответственный, без него — первый администратор проекта. Уточнено 2026-12-24, 13.0.5, тикет crm-pipedrive-sync/37: контакт и организация лида получают копию в этом проекте, даже если все их сделки — в другом; ответственному такого лида участие не заводится.
- Ссылка `lead`, повтор той же версии — `unchanged`, без второй сделки, метки и ссылки. Архивный лид в CRM не пишется; записанная раньше копия уходит в корзину. Более старая версия ничего не возвращает и не трогает.
- Лид, превращённый в сделку: Pipedrive удаляет лид — `trashLinked` кладёт сделку-лид в корзину, сделку пишет `deals.ts`. Если сделка пришла раньше удаления лида, она упирается в сделку-лид (`OPEN_DEAL_CONFLICT` у сделки) и проходит повтором той же версии после `trashLinked` — тест `leads.test.ts`, «лид превращён в сделку». Порядок для тикета 16: в сверке удалённые лиды обрабатывать до записи сделок или повторять сделки с `OPEN_DEAL_CONFLICT` после — иначе сделка из лида ждёт следующей сверки.
- Правки общих модулей (малые): `deals.ts` — экспорт `linkedParty`, `openRival`, `calendarDate`; `fields.ts` — у `mapCustomValues` необязательный `unmappedAs` (лид — тип `lead` и id-uuid в `pipedrive_unmapped`); `archive.ts` — два списка; `load.ts` — id в `failedRecords` может быть uuid лида; `load-fake.ts` — пустые `/v1/leads` и `/v1/leads/archived`; `docs/setup/pipedrive-sync.md` — `lead` в списке сущностей `--entities`.
- Решено без владельца, подтвердить:
  - «основная воронка ALPI» — первая по порядку Pipedrive (`order_nr`) не архивная и не допродажная воронка ALPI из Pipedrive (`leads.ts:257`);
  - лид не вытесняет открытую сделку контакта в воронке (в том числе другую сделку-лид): он получает `OPEN_DEAL_CONFLICT` и ждёт (`leads.ts:419`); `deals.ts` сделку-лид тоже не вытесняет (у неё нет ссылки `deal`) — у сделки Pipedrive тогда `OPEN_DEAL_CONFLICT`. Правило «открыта последняя изменённая» тикета 11 к паре «лид — сделка» не применено;
  - лид без персоны — блокирующая `NO_CONTACT`, без контакта-заглушки (вариант «issue» вопроса В11; `leads.ts:395`; отменено 2026-12-24, 13.0.5, тикет crm-pipedrive-sync/35);
  - лид без суммы — сумма 0 в `EUR` (`DEFAULT_CURRENCY`);
  - метки лида Pipedrive (`label_ids`), `source_name`, `origin`, `channel` и `add_time` — в `pipedrive_unmapped` лида (`standard_fields`).
- Долг: `created_at` сделки-лида — время записи, не `add_time` лида: функция базы `pipedrive_apply_source_times` (0059) принимает время только у записи со ссылкой `deal`. Нужна миграция, которая принимает и ссылку `lead`; номера миграции в волне не было. Версия лида держится в `deal.updated_at` (UPDATE в транзакции синхронизации).
- Досвязывание первичной загрузки (`load.ts`) лиды не повторяет: оно ведёт записи по числовым id. Лид, ждущий контакт (PENDING_LINK), допишет опрос или сверка.
- Вид ответа `/v1/leads` (пользовательские поля верхним уровнем, формат `updated_since`) взят из документации, не из настоящего ответа: проверит пробный прогон или загрузка.
