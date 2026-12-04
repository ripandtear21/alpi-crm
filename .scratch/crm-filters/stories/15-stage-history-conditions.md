# Code story — crm-filters 15: История этапов сделки: условия «етап — був» и «увійшов на етап»

Kind: pr · Epic: crm-filters · Ticket: 15 · PR: - · Language: ru

## 1. Что было не так

CRM хранила только текущий этап сделки и время последней смены (`stage_changed_at`). Условий Pipedrive «етап — був» (сделка когда-либо стояла на этапе) и «увійшов на етап» (когда вошла на этап) построить было не из чего: история смен лежала только в `change_log`, и то не для всех путей.
- Требование: [Что сделать](../issues/15-stage-history-conditions.md#что-сделать), [Язык условий](../spec.md#язык-условий-тикеты-02-13-03-16-15-17-22)

## 2. Вход на этап пишет триггер базы, а не код маршрутов

Code: `packages/db/migrations/0043_deal_stage_entry.ts:64-96` · key lines: 67, 69, 75, 85, 89, 93
```ts
  await sql`
    create function public.deal_stage_entry_record() returns trigger
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
      set plan_cache_mode = force_custom_plan
    as $$
    begin
      if tg_level = 'STATEMENT' then
        insert into public.deal_stage_entry (project_id, deal_id, stage_id, entered_at)
          select n.project_id, n.id, n.stage_id, n.stage_changed_at from new_rows n
          on conflict do nothing;
      else
        insert into public.deal_stage_entry (project_id, deal_id, stage_id, entered_at)
          values (new.project_id, new.id, new.stage_id, new.stage_changed_at)
          on conflict do nothing;
      end if;
      return null;
    end
    $$
  `.execute(db)
  await sql`revoke execute on function public.deal_stage_entry_record() from public`.execute(db)
  await sql`
    create trigger deal_stage_entry_insert after insert on deal
      referencing new table as new_rows
      for each statement execute function public.deal_stage_entry_record()
  `.execute(db)
  await sql`
    create trigger deal_stage_entry_update after update of stage_id on deal
      for each row when (old.stage_id is distinct from new.stage_id)
      execute function public.deal_stage_entry_record()
  `.execute(db)
}
```
- Что делает: при вставке сделок (одна вставка истории на оператор) и при смене `stage_id` пишет строку `deal_stage_entry` со временем `stage_changed_at`. Смена других полей, в том числе «Час оновлення» из 0040, триггер не будит. Тот же вход второй раз с тем же временем (A → B → A → B в одной транзакции) пропускается, а не падает.
- Почему здесь: тикет требует триггер, чтобы строку получали все пути смены этапа — карточка, массовая операция (`apps/api/src/deals/bulk.ts`), канбан, ключ API, откат. `SECURITY DEFINER` — потому что роли приложения выдано на таблицу только `SELECT` (шаг 3); правила таких функций — `packages/db/migrations/0003_projects.ts`.
- Без него: путь, который забыл бы записать историю, давал бы неверные «був» и «увійшов» без единой ошибки.
- Требование: [Что сделать](../issues/15-stage-history-conditions.md#что-сделать), пункт 2
- Риски и пробелы test-ов: `plan_cache_mode = force_custom_plan` — проверки внешних ключей вставленных строк планируются заново на каждую строку: общий план, закэшированный соединением, пока `deal` была маленькой, просматривал бы всю таблицу на каждую строку. Цена — время пачечной вставки: `custom-fields.test.ts` со 100 тыс. сделок — 131 с с триггером против 109 с без работы триггера. Путь отката операции отдельным тестом не проверен — он меняет этап тем же `UPDATE`.

## 3. Таблица только для чтения, изоляция — RLS и ключи

Code: `packages/db/migrations/0043_deal_stage_entry.ts:37-61` · key lines: 45, 47, 52, 55, 57, 61
```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table deal_stage_entry (
      id uuid primary key default gen_random_uuid(),
      project_id uuid not null references project (id) on delete cascade,
      deal_id uuid not null,
      stage_id uuid not null,
      entered_at timestamptz not null,
      constraint deal_stage_entry_deal_fkey foreign key (project_id, deal_id)
        references deal (project_id, id) on delete cascade,
      constraint deal_stage_entry_stage_fkey foreign key (project_id, stage_id)
        references stage (project_id, id)
    )
  `.execute(db)
  await sql`
    create unique index deal_stage_entry_idx
      on deal_stage_entry (project_id, deal_id, stage_id, entered_at desc)
  `.execute(db)
  await sql`alter table deal_stage_entry enable row level security`.execute(db)
  await sql`
    create policy project_isolation on deal_stage_entry
      using (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
      with check (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
  `.execute(db)
  await sql`grant select on deal_stage_entry to alpi_app`.execute(db)
```
- Что делает: строка истории видна только в контексте своего проекта (ADR 0001), не может ссылаться на сделку или этап другого проекта и уходит вместе со сделкой. Индекс уникален: повторное заполнение прошлого и повтор входа в одной транзакции не дублируют строк.
- Почему здесь: ключи, индекс и RLS перечислены в тикете (пункт 1); составные ключи по проекту — как у `deal_contact` (0010_deals) и товаров сделки (0011_products). Уникальный индекс — решение этого PR: повтор без дублей на уровне базы.
- Без него: роль приложения могла бы переписать историю сделки, а без RLS — увидеть историю чужого проекта.
- Требование: [Что сделать](../issues/15-stage-history-conditions.md#что-сделать), пункт 1
- Риски и пробелы test-ов: этап с историей нельзя удалить из базы окончательно — внешний ключ без каскада; окончательного удаления этапов в коде нет (только `deleted_at`).

## 4. Прошлое — из `change_log` и текущего этапа

Code: `packages/db/migrations/0043_deal_stage_entry.ts:116-141` · key lines: 118, 122, 125, 130, 135, 140
```ts
    entry as (
      -- Начальный этап — before первой смены, вход — создание сделки.
      select d.project_id, d.id as deal_id, s.id as stage_id, d.created_at as entered_at
      from change ch
      join public.deal d on d.project_id = ch.project_id and d.id = ch.deal_id
      join public.stage s on s.project_id = ch.project_id and s.id::text = ch.before_stage
      where ch.n = 1
      union all
      -- Каждая смена — вход на этап after.
      select ch.project_id, ch.deal_id, ch.stage_id, ch.occurred_at
      from change ch
      join public.deal d on d.project_id = ch.project_id and d.id = ch.deal_id
      union all
      -- Текущий этап — если смен нет или последняя смена ведёт не на него.
      select d.project_id, d.id, d.stage_id, d.stage_changed_at
      from public.deal d
      where not exists (
        select from change ch
        where ch.project_id = d.project_id and ch.deal_id = d.id
          and ch.n = ch.total and ch.stage_id = d.stage_id
      )
    )
    insert into public.deal_stage_entry (project_id, deal_id, stage_id, entered_at)
    select project_id, deal_id, stage_id, entered_at from entry
    on conflict do nothing
  `.execute(db)
```
- Что делает: сделка с двумя сменами получает три строки — начальный этап со временем создания и два входа со временами смен. Текущий этап добавляется отдельно, только если история им не кончается: смены нет вовсе или последняя смена прошла мимо `change_log`.
- Почему здесь: источники (`change_log`, поле `stageId`, текущий этап) названы в тикете, пункт 3. Правило «последняя смена ведёт не на текущий этап» — решение этого PR: так текущий вход не записывается дважды с разными временами.
- Без него: условия видели бы только смены после миграции, и старые сделки «не були» ни на одном этапе, кроме текущего.
- Требование: [Что сделать](../issues/15-stage-history-conditions.md#что-сделать), пункт 3
- Риски и пробелы test-ов: смена, которой нет в `change_log`, известна только последняя (текущий этап); промежуточные входы мимо истории восстановить нельзя.

## 5. «Був» и «увійшов на етап» — подзапросы по истории

Code: `apps/api/src/filters/compile.ts:217-244` · key lines: 218, 223, 237, 239, 242, 243
```ts
const stageEntries = (stages: RawBuilder<unknown>) => sql`from deal_stage_entry e
  where e.project_id = deal.project_id and e.deal_id = deal.id and e.stage_id = any(${stages})`

/** Этап «був»: сделка стояла на одном из этапов `condition.value` (сейчас или раньше). */
function stageWasCondition(condition: FilterCondition): RawBuilder<SqlBool> {
  const listed = Array.isArray(condition.value) ? condition.value : [condition.value]
  return sql<SqlBool>`exists (select 1 ${stageEntries(CAST_ARRAY.uuid(listed))})`
}

/**
 * «Увійшов на етап» (значение StageEntryValue, parseFilter): без времени — входила / не входила на
 * этап; со временем — время последнего входа на этот этап, как поле-дата (`dateCondition`). Не
 * входила — времени нет: «не є» верно, сравнения ложны.
 */
function stageEnteredCondition(
  condition: FilterCondition,
  viewer: FilterViewer,
): RawBuilder<SqlBool> {
  const { stage, at } = condition.value as StageEntryValue
  const entries = stageEntries(CAST_ARRAY.uuid([stage]))
  if (at === undefined) {
    const entered = sql<SqlBool>`exists (select 1 ${entries})`
    return condition.op === 'neq' ? sql<SqlBool>`(not ${entered})` : entered
  }
  // Последний вход — первая строка индекса deal_stage_entry_idx (… entered_at desc).
  const last = sql`(select max(e.entered_at) ${entries})`
  return dateCondition('deals', last, condition.op, at, viewer)
}
```
- Что делает: «був» — есть вход на один из этапов (текущий этап тоже есть в истории). «Увійшов на етап» со временем сравнивает время последнего входа так же, как поле-дату: момент ISO или относительная дата в поясе проекта.
- Почему здесь: тикет называет `apps/api/src/filters/compile.ts`. Общая `dateCondition` вынесена из `fieldCondition`, чтобы «є» (сутки, период) и сравнения у входа на этап были те же, что у дат.
- Без него: условие нельзя было бы применить ни в списке, ни на канбане, ни в счётчике.
- Требование: [Язык условий](../spec.md#язык-условий-тикеты-02-13-03-16-15-17-22), «История этапов»
- Риски и пробелы test-ов: значения идут только параметрами (общий тест `lists.test.ts` проверяет и новые условия).

## 6. Форма значения «увійшов на етап» и отступление от spec.md

Code: `packages/shared/src/filters/index.ts:432-459` · key lines: 437, 443, 447, 455
```ts
function readStageEntry(
  entity: FilterEntity,
  op: FilterOperator,
  value: unknown,
): ValueRead<StageEntryValue> {
  if (!isPlainObject(value)) return { ok: false, path: '', message: 'ожидается { stage, at }' }
  for (const key of Object.keys(value)) {
    if (key !== 'stage' && key !== 'at') {
      return { ok: false, path: `.${key}`, message: 'неизвестное поле значения' }
    }
  }
  const stage = readScalar({ type: 'id' }, value.stage)
  if (typeof stage !== 'string') return { ok: false, path: '.stage', message: 'ожидается id этапа' }
  const { at } = value
  if (at === undefined) {
    return op === 'eq' || op === 'neq'
      ? { ok: true, value: { stage } }
      : { ok: false, path: '.at', message: 'у сравнения по времени нужно время входа' }
  }
  if (isPlainObject(at)) {
    const relative = readRelativeDate(entity, op, at)
    if (!relative.ok) return { ok: false, path: `.at${relative.path}`, message: relative.message }
    // «Час неактивності» — срок текущего этапа сделки, ко входу на этап он не относится.
    if (relative.value.relative === 'rotting') {
      return { ok: false, path: '.at.relative', message: '«час неактивності» — не у входа на этап' }
    }
    return { ok: true, value: { stage, at: relative.value } }
  }
```
- Что делает: `{ stage, at? }`; без `at` — только «є» / «не є» (входила / не входила), сравнения требуют `at`. `eq` / `neq` принимают и `at` — последний вход в этот день или период.
- Почему здесь: в `spec.md` `eq`/`neq` были только без `at`, но «Done when» требует «— цей тиждень», а у «вошёл на этап» в `/v1/filters/helpers` Pipedrive операторы даты. Отступление принято на раннем обзоре; `spec.md` исправлен.
- Без него: «увійшов цього тижня» нельзя было бы записать.
- Требование: [Что сделать](../issues/15-stage-history-conditions.md#что-сделать), пункт 5; [Результат](../issues/15-stage-history-conditions.md#результат)
- Риски и пробелы test-ов: с выгрузкой владельца форма не сверена — файла выгрузки нет.

## 7. Что сознательно не меняли

- Редактор фильтра не предлагает `stageEntered` и «був» (`apps/web/src/routes/deals/list/filter-editor.tsx`): поле ввода `{ stage, at }` и списка этапов — работа тикета 07.
- Сид (`apps/api/src/seed/history-store.ts`) сдвигает `stage_changed_at` без смены этапа — время входа у сид-сделок не сдвигается.

## 8. Как проверено

- `pnpm vitest run packages/shared/src/filters packages/db/src apps/web/src/routes/deals/list apps/web/src/routes/deals/kanban-page.test.tsx` и `pnpm vitest run apps/api/src/filters` — тесты модулей; `gate fast` — exit 0.
- Мутанты, каждый красный: триггер смены этапа не срабатывает; без `plan_cache_mode`; простой ключ на сделку `deal (id)` вместо составного; вставка без `on conflict`; без начального этапа; «текущий этап — если смены на него нет вовсе»; без `security definer`; первый вход вместо последнего; «був» как текущий этап; «не входила» без отрицания; редактор без скрытия поля и оператора; `at` не обязателен у сравнений; «час неактивності» принят.

## Проверить себя

1. Почему смена `updated_at` триггером «Час оновлення» (0040) не пишет строку истории, хотя это `UPDATE` сделки?
   - Ответ: строчный триггер объявлен `after update of stage_id` с условием `old.stage_id is distinct from new.stage_id`; `deal_touch` меняет только `updated_at`.
   - Строки: `packages/db/migrations/0043_deal_stage_entry.ts:92-94`
2. Почему роль приложения не может записать строку истории, а смена этапа этой же ролью её пишет?
   - Ответ: на таблицу выдан только `SELECT`; строку пишет функция триггера с правами владельца таблиц (`security definer`).
   - Строки: `packages/db/migrations/0043_deal_stage_entry.ts:61`, `packages/db/migrations/0043_deal_stage_entry.ts:65-68`
3. Сделка входила на «Зустріч» в октябре и в конце ноября. Подходит ли она под «увійшов на „Зустріч“ до 1 листопада»?
   - Ответ: нет — сравнивается время последнего входа (`max(entered_at)`), а он в ноябре.
   - Строки: `apps/api/src/filters/compile.ts:242-243`

## 9. Что нашёл review и что осталось

> VERIFIED; debt: у пункта «pnpm verify зелёный» (.scratch/crm-filters/issues/15-stage-history-conditions.md:48) нет строки evidence ci-check — её пишет закрытие тикета по зелёному ci-ok.
> Noted: [low] debt: строка evidence ci-check для пункта 6 — закрытие тикета.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 79505
> could not verify: тест на 100 тыс. сделок (apps/api/src/filters/custom-fields.test.ts) на этой голове не перезапускался; его покрывает зелёный CI.

Code: `.scratch/crm-filters/issues/15-stage-history-conditions.md:48-48` · key lines: 48

```md
- [ ] `pnpm verify` зелёный.
```
