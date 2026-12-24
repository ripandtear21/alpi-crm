# Code story — crm-deals 25: Проигрыш без причины: требовать её — настройка проекта

Kind: pr · Epic: crm-deals · Ticket: 25 · PR: - · Language: ru

## 1. Что было не так

Проиграть сделку без причины не давали ни API, ни проверка базы. Поэтому загрузка из Pipedrive писала сделкам придуманную причину «Без причини». Владелец решил: причину можно пропустить, а проект, которому она нужна, включает требование сам.
- Требование: [Что сделать](../issues/25-lost-without-reason.md#что-сделать)

## 2. База: причин не больше одной, настройки проекта — отдельная таблица

Code: `packages/db/migrations/0073_lost_without_reason.ts:18-39` · key lines: 24, 31, 37
```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table deal
      drop constraint deal_lost_reason,
      add constraint deal_lost_reason check (
        case
          when status = 'lost' then num_nonnulls(lost_reason_id, lost_reason_text) <= 1
          else lost_reason_id is null and lost_reason_text is null and lost_comment is null
        end
      )
  `.execute(db)

  await sql`
    create table project_setting (
      project_id uuid primary key references project (id) on delete cascade,
      lost_reason_required boolean not null default false,
      updated_at timestamptz not null default now()
    )
  `.execute(db)
  await sql`alter table project_setting enable row level security`.execute(db)
  await sql`
    create policy project_isolation on project_setting
```
- Что делает: у проигранной сделки разрешает ноль или одну причину вместо ровно одной. Заводит таблицу настроек проекта, по умолчанию требование выключено, и включает на ней row-level security.
- Почему здесь: пункты 1 и 2 тикета. Отдельная таблица, а не столбец `project`: на `project` нет row-level security, и роль приложения её только читает; это записано в шапке миграции.
- Без него: база отвергала бы проигрыш без причины, что бы ни решил API.
- Требование: [Что сделать](../issues/25-lost-without-reason.md#что-сделать)
- Риски и пробелы test-ов: на копии настоящих данных миграция не запускалась. База не требует причину и при включённой настройке: это делает только API.

## 3. Откат отказывает, пока есть сделки без причины

Code: `packages/db/migrations/0073_lost_without_reason.ts:52-66` · key lines: 55, 61
```ts
export async function down(db: Kysely<unknown>): Promise<void> {
  // Без записи в сделки до конца миграции: иначе сделка без причины могла бы появиться после
  // подсчёта.
  await sql`lock table deal in share row exclusive mode`.execute(db)
  const { rows } = await sql<{ n: number }>`
    select count(*)::int as n from deal
      where status = 'lost' and lost_reason_id is null and lost_reason_text is null
  `.execute(db)
  const without = rows[0]?.n ?? 0
  if (without > 0) {
    throw new Error(
      `откат 0073_lost_without_reason невозможен: проигранных сделок без причины — ${without}. Укажите им причину или откройте их заново; данные не изменены.`,
    )
  }
  await sql`drop table project_setting`.execute(db)
```
- Что делает: закрывает запись в сделки, считает проигранные без причины и, если они есть, останавливает откат с их числом.
- Почему здесь: пункт 1 тикета.
- Без него: откат упал бы на прежней проверке с общей ошибкой базы, без числа и без совета.
- Требование: [Что сделать](../issues/25-lost-without-reason.md#что-сделать)
- Риски и пробелы test-ов: удачный откат удаляет и саму настройку. Одновременная запись во время отката тестом не проверена.

## 4. API: повтор не стирает причину, требование действует только на новый проигрыш

Code: `apps/api/src/deals/deals.ts:972-986` · key lines: 977, 983, 986
```ts
  const given = reasonId !== null || reasonText !== null
  return changeDeal(ctx, id, async (row) => {
    const wasLost = row.status === 'lost'
    // У открытой и выигранной сделки все три поля пусты (проверка базы deal_lost_reason).
    const set = {
      lost_reason_id: given || lostReasonId === null ? reasonId : row.lost_reason_id,
      lost_reason_text: given || lostReasonText === null ? reasonText : row.lost_reason_text,
      lost_comment: comment === undefined ? row.lost_comment : comment,
    } satisfies DealSet
    const withoutReason = (fields: typeof set) =>
      fields.lost_reason_id === null && fields.lost_reason_text === null
    if (withoutReason(set) && !(wasLost && withoutReason(row))) {
      const { lostReasonRequired } = await projectSettings(ctx.db, ctx.projectId)
      if (lostReasonRequired) {
        return refuse(422, 'LOST_REASON_REQUIRED', { path: 'lostReasonId' })
```
- Что делает: новая причина заменяет прежнюю, непереданная остаётся, `null` снимает своё поле. Если в итоге причины нет, а раньше сделка не была проигранной без причины, спрашивает настройку проекта и при включённой отказывает.
- Почему здесь: пункт 2 тикета, файл назван в тикете. Правило «непереданная остаётся» — решение исполнителя, записано в «Результате».
- Без него: повторный запрос без причины у проигранной сделки молча стёр бы указанную раньше.
- Требование: [Что сделать](../issues/25-lost-without-reason.md#что-сделать)
- Риски и пробелы test-ов: настройку включили в тот же миг, когда сделку проигрывают без причины, — проигрыш может пройти. Этот случай тестом не проверен.

## 5. Кто меняет настройку

Code: `apps/api/src/projects/projects.ts:116-136` · key lines: 116, 128
```ts
      .put('/settings', requireStandalone('project_settings'), async (c) => {
        const body = await readBody(c)
        const extra = Object.keys(body ?? {}).find((key) => key !== 'lostReasonRequired')
        const lostReasonRequired = body?.lostReasonRequired
        if (extra !== undefined || typeof lostReasonRequired !== 'boolean') {
          return problem(c, 400, 'INVALID_INPUT', {
            details: { path: extra ?? 'lostReasonRequired' },
          })
        }
        const db = c.get('db')
        const projectId = c.get('projectId')
        const before = await projectSettings(db, projectId)
        if (before.lostReasonRequired !== lostReasonRequired) {
          await saveProjectSettings(db, projectId, { lostReasonRequired })
          await recordInRequest(c, {
            action: 'project.settings_updated',
            entity: { type: 'project', id: projectId },
            details: { before, after: { lostReasonRequired } },
          })
        }
        return c.json<ProjectSettings>({ lostReasonRequired })
```
- Что делает: принимает одно поле, проверяет право «доступ к настройкам проекта», пишет настройку и запись журнала, только если значение изменилось.
- Почему здесь: пункт 2 тикета: включает тот, кто меняет настройки проекта.
- Без него: требование включал бы любой участник, а в журнале не было бы видно, кто это сделал.
- Требование: [Что сделать](../issues/25-lost-without-reason.md#что-сделать)
- Риски и пробелы test-ов: ключу API адрес закрыт. Два одновременных изменения могут дать неточное «было» в журнале; тестом это не проверено.

## 6. Окно проигрыша: пропустить можно, потерять введённое нельзя

Code: `apps/web/src/routes/deals/lost-dialog.tsx:99-111` · key lines: 99, 106
```tsx
  const blocked = choice === null && (reasonRequired || text !== '')

  function submit(event: FormEvent) {
    event.preventDefault()
    if (blocked) return
    const reason =
      choice === null
        ? {}
        : choice.kind === 'reason'
          ? { lostReasonId: choice.id }
          : { lostReasonText: choice.text }
    const note = comment.trim()
    onSubmit(note === '' ? reason : { ...reason, lostComment: note })
```
- Что делает: кнопка закрыта, если проект требует причину и она не выбрана, или если текст введён, но не выбран в списке. Без причины запрос уходит без неё.
- Почему здесь: пункт 3 тикета, файл назван в тикете. Второе условие — решение исполнителя, записано в «Результате».
- Без него: менеджер набрал бы причину, не выбрал пункт списка, и сделка проигралась бы без неё молча.
- Требование: [Что сделать](../issues/25-lost-without-reason.md#что-сделать)
- Риски и пробелы test-ов: пока ответ о настройке не пришёл, окно считает причину необязательной; лишний запрос остановит API.

## 7. Что сознательно не меняли

Загрузка из Pipedrive по-прежнему пишет «Без причини»: это убирает тикет crm-pipedrive-sync/35. Выгрузка, слияние сделок, отмена слияния, отмена массовых действий и изменений ключа понимали пустую причину и без правок, для них добавлены только тесты. Отбор «пусто» находит и открытые, и выигранные сделки, как раньше. Прежние сделки не переписаны.

## 8. Как проверено

- Тесты затронутых модулей API, базы и интерфейса запускались по одному запуску за раз, код выхода 0.
- Быстрая проверка Harness (gate fast) — код выхода 0.
- Восемь правил по очереди убраны из кода, и каждый раз тесты краснели: требование настройки, исключение для уже проигранной, сохранение причины при повторе, право на настройку, отказ отката, изоляция настроек по проектам, оба условия кнопки в окне.
- Снимки окна, настройки и карточки: 390 и 1440 px, светлая тема на украинском и тёмная на русском. Настоящие API и база, вымышленные данные seed. Горизонтальной прокрутки нет.
- Не проверено здесь: полный набор тестов и e2e — их запускает CI; копия настоящих данных.

## Проверить себя

1. Внешний сервис повторил запрос на проигрыш без причины, а менеджер уже указал её. Что останется у сделки?
   - Ответ: причина менеджера. Поле, которого нет в запросе, остаётся прежним; снимает его только `null`.
   - Строки: `apps/api/src/deals/deals.ts:972-986`
2. Проект включил требование. Что будет со сделками, проигранными без причины раньше?
   - Ответ: ничего. Они остаются как есть, и комментарий у них можно менять: отказ получает только запрос, после которого причины нет, а раньше она была или сделка не была проиграна.
   - Строки: `apps/api/src/deals/deals.ts:972-986`
3. Почему требование проверяет API, а не база?
   - Ответ: база знает только верхний предел — не больше одной причины. Настройка не действует на уже проигранные сделки и на загрузку из Pipedrive, а проверка таблицы сработала бы и для них.
   - Строки: `packages/db/migrations/0073_lost_without_reason.ts:18-39`

## 9. Что нашёл review и что осталось

> VERIFIED
>
> PR #473, проверена голова 52c1f159. Проиграть сделку можно без причины; требование причины — настройка проекта, по умолчанию выключена. Две мелкие находки первого круга исправлены: окно на канбане ждёт ответа и сохраняет набранное, переключатель виден всем, кому разрешено менять настройку.
>
> Act on: none
> CI: прогон 51480796083 на 52c1f159 — зелёный.
>
> Could not verify: время миграции на настоящем объёме; отказ в окне в живом браузере
> Consider: none
> Noted: пустая причина в событии `deal.lost` значит и «причина текстом», и «причины нет»; различает поле `lostReasonText` сделки, это описано в документе для внешних сервисов
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave, scale 2026-12
> Review tokens: 426754
