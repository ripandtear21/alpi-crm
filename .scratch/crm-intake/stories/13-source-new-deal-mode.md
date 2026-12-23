# Code story — crm-intake 13: Источник заявок: дополнять открытую сделку или всегда создавать новую

Kind: pr · Epic: crm-intake · Ticket: 13 · PR: - · Language: ru

## 1. Что было не так

Заявка всегда дописывалась в открытую сделку контакта в воронке источника. Консультациям и ManyChat нужно другое: каждая заявка — новая сделка. Настройки для этого не было.
- Требование: [Что сделать](../issues/13-source-new-deal-mode.md#что-сделать)

## 2. База: выбор у источника

Code: `packages/db/migrations/0068_intake_source_deal_mode.ts:12-21` · key lines: 15, 16, 19
```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table intake_source
      add column deal_mode text not null default 'open_deal'
        constraint intake_source_deal_mode_check check (deal_mode in ('open_deal', 'new_deal'))
  `.execute(db)
  await sql`
    grant select (deal_mode), insert (deal_mode), update (deal_mode) on intake_source to alpi_app
  `.execute(db)
}
```
- Что делает: добавляет источнику выбор с двумя значениями. Прежние источники получают `open_deal`, то есть прежнее поведение. Роль приложения может читать и менять этот столбец.
- Почему здесь: миграцию называет тикет, номер 0068 выдала управляющая сессия. Отдельные права нужны потому, что миграция 0025 выдала роли доступ к `intake_source` по столбцам.
- Без него: хранить выбор было бы негде, а без строки с правами API получал бы от базы отказ.
- Требование: [Что сделать](../issues/13-source-new-deal-mode.md#что-сделать)
- Риски и пробелы test-ов: проверено на базе, собранной миграциями до 0067. Мигратор требует строгого порядка номеров: PR #437 сливается позже и берёт номера после 0068.

## 3. Приём: искать открытую сделку или нет

Code: `apps/api/src/intake/process.ts:317-329` · key lines: 322, 327, 328
```ts
async function openDeal(
  trx: Kysely<Database>,
  source: IntakeSource,
  contactId: string,
): Promise<{ id: string } | null> {
  const { deal_mode } = await trx
    .selectFrom('intake_source')
    .select('deal_mode')
    .where('id', '=', source.id)
    .executeTakeFirstOrThrow()
  if (deal_mode === 'new_deal') return null
  return (await lockOpenDeal(trx, contactId, source.pipelineId)) ?? null
}
```
- Что делает: читает выбор источника. «Всегда новая» — открытые сделки не ищутся, и дальше создаётся новая. Иначе работает прежний поиск последней изменённой открытой сделки.
- Почему здесь: `resolveDeal` и `lockOpenDeal` названы в тикете. Выбор читается в обработке, а не при проверке ключа, потому что «провести заново» ключа не проверяет.
- Без него: заявка консультации легла бы в чужую по смыслу открытую сделку.
- Требование: [Что сделать](../issues/13-source-new-deal-mode.md#что-сделать)
- Риски и пробелы test-ов: на каждую новую заявку — ещё один запрос по первичному ключу. «Провести заново» с выбором «всегда новая» проверено отдельным тестом: непрошедшая заявка получает одну сделку, повторный запуск и уже принятая заявка — ни одной.

## 4. Одновременные заявки: один контакт, две сделки

Code: `apps/api/src/intake/registrations.test.ts:985-994` · key lines: 987, 989, 990, 993
```ts
      it('две разные одновременные заявки нового человека — один контакт и две сделки', async () => {
        const phone = fakePhone()
        const { a, b, deals } = await together({ phone }, { phone, email: fakeEmail() }, always.key)
        expect(b.contact_id).toBe(a.contact_id)
        expect([a.contact_created, b.contact_created]).toEqual([true, false])
        expect([a.deal_created, b.deal_created]).toEqual([true, true])
        expect(deals.sort()).toEqual([a.deal_id, b.deal_id].sort())
        expect(deals).toHaveLength(2)
        expect(await contactsWithPhone(phone)).toHaveLength(1)
      })
```
- Что делает: первая заявка создала контакт и стоит перед вставкой сделки, вторая в это время ждёт её на другом соединении. В итоге контакт один, сделок две.
- Почему здесь: случай назван в тикете. Рядом — повтор той же заявки, обычный и одновременный: `200` с теми же id и одна сделка.
- Без него: никто не заметил бы, что второй режим плодит контакты.
- Требование: [Done when](../issues/13-source-new-deal-mode.md#done-when)
- Риски и пробелы test-ов: повтор держится на прежнем правиле `event_id`, поэтому проверки повтора зелёные и до правки. Они защищают от будущей ошибки.

## 5. Настройка: изменить и записать в журнал

Code: `apps/api/src/intake/sources.ts:200-223` · key lines: 203, 205, 210, 217
```ts
async function updateSource(c: Ctx, id: string): Promise<Result<IntakeSourceSummary>> {
  const body = await readBody(c)
  if (!body) return invalid('')
  const extra = Object.keys(body).find((key) => key !== 'dealMode')
  if (extra !== undefined) return invalid(extra)
  if (!isIntakeDealMode(body.dealMode)) return invalid('dealMode')
  const locked = await lockSource(c, id)
  if (!locked.ok) return locked
  const db = c.get('db')
  const before = await sourceById(db, id)
  if (before.dealMode === body.dealMode) return ok(before)
  await db
    .updateTable('intake_source')
    .set({ deal_mode: body.dealMode })
    .where('id', '=', id)
    .execute()
  const source = await sourceById(db, id)
  await recordInRequest(c, {
    action: 'intake_source.updated',
    entity: { type: 'intake_source', id },
    details: { before: auditDetails(before), after: auditDetails(source) },
  })
  return ok(source)
}
```
- Что делает: `PATCH /v1/intake-sources/:id` меняет только выбор сделки и пишет в журнал, что было и что стало. Тот же выбор ещё раз записи не создаёт. Маршрут требует то же право «интеграции: изменять», что смена ключа и отключение.
- Почему здесь: маршруты источников названы в тикете. Название и воронку тело не принимает: их смену тикет не просит.
- Без него: выбор можно было бы задать только при создании источника.
- Требование: [Что сделать](../issues/13-source-new-deal-mode.md#что-сделать)
- Риски и пробелы test-ов: два администратора сохранили разное — действует последнее сохранение, оба видны в журнале. Отдельного теста на это нет.

## 6. Экран: одно поле в двух окнах

Code: `apps/web/src/routes/settings/intake-sources/intake-sources-page.tsx:346-365` · key lines: 355, 357
```tsx
function DealModeField({
  value,
  onChange,
}: {
  value: IntakeDealMode
  onChange: (value: IntakeDealMode) => void
}) {
  const { t } = useTranslation('intake-sources')
  return (
    <Field label={t('dealMode.label')} hint={t(`dealMode.hint.${value}`)}>
      <Select value={value} onChange={(event) => onChange(event.target.value as IntakeDealMode)}>
        {INTAKE_DEAL_MODES.map((mode) => (
          <option key={mode} value={mode}>
            {t(`dealMode.${mode}`)}
          </option>
        ))}
      </Select>
    </Field>
  )
}
```
- Что делает: поле «Угода для реєстрації» в окне создания и в окне, которое открывает кнопка карточки. Подсказка под полем объясняет выбранное значение.
- Почему здесь: тикет просит менять настройку там же, где остальные настройки источника. Сам выбор виден в карточке всем, кто видит источник.
- Без него: выбор был бы доступен только запросом к API.
- Требование: [Что сделать](../issues/13-source-new-deal-mode.md#что-сделать)
- Риски и пробелы test-ов: тесты экрана и снимки работают на подставном API.

## 7. Что сознательно не меняли

Смена воронки и этапа источника не добавлена. Сравнений по продукту, форме и названию нет. Правило «последняя изменённая», защита `event_id` и блокировки контакта остались прежними. Функция базы, которая находит источник по ключу, не тронута. Файлы синхронизации Pipedrive не тронуты.

## 8. Как проверено

- `gate fast` (lint и typecheck) — код выхода 0.
- Тесты затронутых модулей запускались по одному файлу, все с кодом 0.
- До правки приёма краснели три новые проверки из пяти: две заявки подряд, две одновременные заявки, переключение. Две проверки повтора зелёные и до неё.
- Семь правил по очереди испорчены, каждый раз тесты краснели: чтение выбора, перевёрнутый выбор, блокировка ключей контакта, право на изменение, пропуск записи в журнал, отказ на лишние поля, право роли базы.
- Снимки карточек, окна выбора и окна создания: 390 и 1440 px, светлая и тёмная тема, украинский. Горизонтальной прокрутки нет.
- Не проверено здесь: полный набор тестов и e2e, их запускает CI.

## Проверить себя

1. Человек дважды отправил форму источника «всегда новая сделка». Когда сделок будет две, а когда одна?
   - Ответ: разные `event_id` — две, это разные заявки. Тот же `event_id` — одна: выбор источника читается позже, до него повтор не доходит.
   - Строки: `apps/api/src/intake/process.ts:317-329`
2. Почему миграция отдельно выдаёт права на новый столбец?
   - Ответ: доступ роли приложения к таблице источников выдан по столбцам. Новый столбец в него сам не входит, и API не смог бы ни прочитать, ни изменить выбор.
   - Строки: `packages/db/migrations/0068_intake_source_deal_mode.ts:12-21`
3. Администратор сохранил тот же выбор, что уже стоит. Что будет в журнале?
   - Ответ: ничего. Запрос ответит `200`, но ни изменения, ни записи не будет.
   - Строки: `apps/api/src/intake/sources.ts:200-223`

## 9. Что нашёл review и что осталось

> VERIFIED
>
> Тикет crm-intake/13, проверена голова d6feb31b. Находок high и med нет.
>
> Act on: none
> CI: прогон 51410597451 на d6feb31b — зелёный.
>
> Could not verify: копия настоящих данных и восстановление базы; окно с ошибкой сервера проверено только тестом, без снимка.
> Consider: none
> Noted: `apps/api/src/deals/openapi.ts:468` — описание `GET /v1/deals` не говорит, что заявка дополняет сделку только при режиме «в открытую сделку», то же в `docs/adr/0003-crm-ne-menyaet-sdelki-sama.md:14`; `apps/web/src/routes/settings/intake-sources/intake-sources-page.tsx:131` — выбор в окне теряется, если сервер ответил ошибкой и на сохранение, и на перечитывание списка.
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave, scale 2026-12
> Review tokens: 160884

Code: `apps/api/src/deals/openapi.ts:468-468` · key lines: 468

```ts
    'Сделки в охвате чтения роли ключа: охват «свои» или «команда» у ключа — только сделки общей очереди. Курсорная выдача. Сохранённый фильтр — `filter_id` (как `GET /v1/deals?filter_id=` Pipedrive): невидимый ключу — 404 FILTER_NOT_FOUND, другой сущности — 422 FILTER_TYPE_MISMATCH.\n\nОткрытые сделки контакта в воронке: `GET /v1/contacts?phone=` (или `email=`) → `GET /v1/deals?primary_contact=<id контакта>&pipeline=<id воронки>&status=open&sort=updatedAt:desc` — их бывает несколько (архивные не считаются), первая — последняя изменённая: в неё же кладёт заявку приём регистраций. Нужна сделка по другому признаку — выбирайте среди строк ответа (название, этап, поля). Без `sort` порядок другой: сначала те, что позже перешли на этап. Пустая страница — открытых сделок нет или они вне охвата чтения роли ключа; `POST /v1/deals` этого не различит и создаст ещё одну.',
```

Code: `docs/adr/0003-crm-ne-menyaet-sdelki-sama.md:14-14` · key lines: 14

```md
Запросы, которые сами по себе означают действие, CRM выполняет полностью: приём регистрации находит или создаёт контакт и добавляет регистрацию в открытую сделку (с 2026-12-23 их может быть несколько — в последнюю изменённую) или создаёт новую на первом этапе без ответственного (ответственного можно передать в запросе); запрос телефонии «кому направить звонок» получает ответ.
```

Code: `apps/web/src/routes/settings/intake-sources/intake-sources-page.tsx:131-131` · key lines: 131

```tsx
  if (loadFailed(list)) {
```
