# Поля 1:1 как в Pipedrive, в том числе поля «Франча»

Type: task
Status: done 2026-12-13T14:07Z
PR: #323
Branch: crm-pipedrive-sync/08
Blocked by: 01, 02
Source: решения владельца 2026-12-04 (поля 1:1 на время перехода, чистка потом; поля «Франча» завести — сейчас их нет, `packages/db/src/presets/project-preset.ts:142`; ADR 0008); .scratch/crm-pipedrive-sync/spec.md («Подтверждено владельцем 2026-12-04»: поля в проект — только с данными; «Решения при внесении ответов — подтверждены владельцем 2026-12-04»: какие поля — бронь и пакеты); ответ владельца B 2026-12-04 — бронь, оплаты, пакеты — строки товаров сделки, отдельных полей нет (тикет 27); решение владельца 2026-12-04 «как в Pipedrive» — поля платёжной страницы («Страница оплаты», «Дата (страница оплаты)», «Сделка WFP», «Планирует оплату») — обычные поля сделки 1:1, видны в карточке; docs/research/pipedrive-fields-audit.md (строки «Пакет», «Пакет послуг», «Дата брони», «Після броні», «Страница оплаты»); docs/research/pipedrive-sync.md (раздел 4.1, п. 4)

## Что сделать

`apps/api/src/pipedrive-sync/fields.ts`:

1. Описания полей сделок, контактов, организаций (`/api/v2/dealFields`, `personFields`, `organizationFields`) — только пользовательские поля (не системные Pipedrive, которые у CRM свои столбцы).
2. Соответствие типов Pipedrive → 15 типов CRM (`FIELD_TYPES`, `packages/shared/src/fields/index.ts:41`): `varchar`/`varchar_auto` → `text`, `text` → `long_text`, `double` → `number`, `monetary` → `money`, `date` → `date`, `daterange` → `date_range`, `time` → `time`, `enum` → `single_option`, `set` → `multi_option`, `phone` → `phone`, `address` → `address`, `user` → `user`; остальные (`timerange`, `org`, `people`, `autocomplete` и неизвестные) — проблема `UNMAPPED_FIELD`, значения — в `pipedrive_unmapped`. Таблица — в коде с тестом на каждый тип.
3. Поле заводится в проекте, где у него есть непустые значения в записях проекта (функция получает заполненность — от тикета 15 из архива); те же название, группа, порядок вариантов, отметка «важное», видимость по воронкам — как в Pipedrive. Ссылки: `field` — ключ-хэш, `field_option` — `<ключ>:<id варианта>`.
4. Функция `mapCustomValues(trx, entity, pdRecord)` — значения записи Pipedrive в `custom jsonb` CRM по ссылкам; чего нет — в `pipedrive_unmapped`. Ею пользуются тикеты 09 и 11.
5. **Поля брони и пакетов не заводятся** (ответ владельца B 2026-12-04): «Пакет», «Пакет послуг», «Дата брони», «Після броні» — список по названию в коде (`PURCHASE_FIELDS`), ключи сверяются с отчётом пробного прогона (тикет 05). `mapCustomValues` кладёт их значения в `pipedrive_unmapped` (ничего не теряется); строки товаров из них делает тикет 27. Проблемы `UNMAPPED_FIELD` для них нет.
6. **Поля оплаты — обычные поля сделки 1:1** (решение владельца 2026-12-04: «как в Pipedrive»): «Страница оплаты», «Дата (страница оплаты)», «Сделка WFP», «Планирует оплату» и прочие сведения об оплате, которые в Pipedrive хранятся полями сделки, заводятся по пунктам 2–3 с тем же названием, типом и группой и видны в карточке сделки; значения пишет `mapCustomValues` в `custom`, не в `pipedrive_unmapped`. В `PURCHASE_FIELDS` их нет. Покупками (строками товаров) остаются бронь, оплаты и пакеты; из полей Pipedrive строки брони и пакетов делает тикет 27, строк оплат из полей не создаётся.
7. Новый вариант или поле в Pipedrive при повторе — заводится; переименование — переименовывается; удалённое в Pipedrive поле в CRM не удаляется (проблема, не блокирующая).
8. Комментарий у пресета `franch` (`project-preset.ts:142`): поля «Франча» приходят из Pipedrive синхронизацией (ADR 0008). `docs/setup/alpi-start-fields.md` — строка статуса: на время перехода рабочие проекты получают поля 1:1 из Pipedrive, таблица — план чистки после перехода.

## Where in code

- `apps/api/src/pipedrive-sync/fields.ts` (новое) и тест
- `packages/db/src/presets/project-preset.ts` — только комментарий у `franch`
- `docs/setup/alpi-start-fields.md` — строка статуса
- читает: `apps/api/src/fields/**` (проверки конструктора полей) — не правит

## Done when

- [ ] Тест (поддельный Pipedrive): поля сделки всех поддержанных типов заведены с тем же названием, группой и порядком вариантов; неподдержанный тип — `UNMAPPED_FIELD`, значение в `pipedrive_unmapped`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/fields.test.ts` exit 0 · mac - · b4f9df9fc7774c8299acc7b9875972d8fbab490e
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/fields.test.ts` exit 0 · mac - · 4aee26b80931f084b46db705353d8cf2ca4fa448
- [ ] Тест: поле с данными только в сделках воронки «Франч» заведено только в проекте «Франч»; поле без данных не заведено нигде.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/fields.test.ts` exit 0 · mac - · b4f9df9fc7774c8299acc7b9875972d8fbab490e
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/fields.test.ts` exit 0 · mac - · 4aee26b80931f084b46db705353d8cf2ca4fa448
- [ ] Тест: `mapCustomValues` — вариант по id Pipedrive, несколько вариантов, сумма с валютой, интервал дат.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/fields.test.ts` exit 0 · mac - · b4f9df9fc7774c8299acc7b9875972d8fbab490e
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/fields.test.ts` exit 0 · mac - · 4aee26b80931f084b46db705353d8cf2ca4fa448
- [ ] Тест: повтор — без дублей; новый вариант — добавлен; переименование — переименовано.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/fields.test.ts` exit 0 · mac - · b4f9df9fc7774c8299acc7b9875972d8fbab490e
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/fields.test.ts` exit 0 · mac - · 4aee26b80931f084b46db705353d8cf2ca4fa448
- [ ] Тест: поля «Пакет», «Пакет послуг», «Дата брони», «Після броні» и прочие из `PURCHASE_FIELDS` не заведены ни в одном проекте, их значения — в `pipedrive_unmapped`, проблемы `UNMAPPED_FIELD` нет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/fields.test.ts` exit 0 · mac - · b4f9df9fc7774c8299acc7b9875972d8fbab490e
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/fields.test.ts` exit 0 · mac - · 4aee26b80931f084b46db705353d8cf2ca4fa448
- [ ] Тест: поля «Страница оплаты» (ссылка), «Дата (страница оплаты)», «Сделка WFP», «Планирует оплату» заведены в проекте, где у них есть значения, с тем же названием и типом; значения сделки — в `deal.custom` и видны в `GET /v1/deals/{id}`; в `pipedrive_unmapped` их нет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/fields.test.ts` exit 0 · mac - · b4f9df9fc7774c8299acc7b9875972d8fbab490e
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/fields.test.ts` exit 0 · mac - · 4aee26b80931f084b46db705353d8cf2ca4fa448
- [ ] Тест `apps/api/src/cli/project-preset.test.ts` проходит без правок (данные пресетов не менялись).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli/project-preset.test.ts` exit 0 · mac - · b4f9df9fc7774c8299acc7b9875972d8fbab490e
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/49117679898 · ci - · 2debf1730d994334ca6c3d409a7309b999139708

## Результат

- Решение без владельца (подтвердить): поле, которое в Pipedrive видно только в воронках без маршрута в этот проект, в CRM видно во всех воронках проекта — значения в проекте у него есть, скрыть их было бы хуже (`apps/api/src/pipedrive-sync/fields.ts`, `syncProjectFields`).
- У полей Pipedrive нет группы в API — все поля сущности в группе «Pipedrive» (решение оркестратора, подтвердить владельцу). — отменено 2026-12-24, 13.0.5, тикет crm-pipedrive-sync/34: поля раскладываются по группам, как в Pipedrive, по таблице в коде.
- Смена типа поля в Pipedrive не переносится: тип CRM остаётся прежним, значения нового вида — в `pipedrive_unmapped`, проблема `FIELD_TYPE_CHANGED` (не блокирующая).
