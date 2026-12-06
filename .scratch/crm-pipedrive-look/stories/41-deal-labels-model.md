# Code story — crm-pipedrive-look 41: Метки сделок: таблицы, RLS и справочник /v1/deal-labels

Kind: pr · Epic: crm-pipedrive-look · Ticket: 41 · PR: - · Language: ru

## 1. Что было не так

Меток сделок (Pipedrive: Label) в модели CRM не было: ни таблиц, ни справочника. Интерфейс эпика (тикеты 01, 10, 25, 26) и перенос из Pipedrive (`crm-pipedrive-sync/24`) ждут таблицы `deal_label`, `deal_label_link` и справочник `/v1/deal-labels` с пределами и правами, которые владелец подтвердил 2026-12-04.
- Требование: [Что сделать](../issues/41-deal-labels-model.md#что-сделать), [Модель данных](../spec.md#модель-данных)

## 2. Метка на сделке — только того же проекта и ровно с одним автором

Code: `packages/db/migrations/0050_deal_labels.ts:61-78` · key lines: 72, 73, 74, 76, 77
```ts
    create table deal_label_link (
      project_id uuid not null references project (id) on delete cascade,
      deal_id uuid not null,
      label_id uuid not null,
      created_at timestamptz not null default now(),
      created_by text references "user" (id),
      created_by_api_key_id uuid,
      primary key (deal_id, label_id),
      constraint deal_label_link_one_author check (
        num_nonnulls(created_by, created_by_api_key_id) = 1
      ),
      constraint deal_label_link_deal_fkey foreign key (project_id, deal_id)
        references deal (project_id, id) on delete cascade,
      constraint deal_label_link_label_fkey foreign key (project_id, label_id)
        references deal_label (project_id, id) on delete cascade,
      constraint deal_label_link_api_key_fkey foreign key (project_id, created_by_api_key_id)
        references api_key (project_id, id)
    )
```
- Что делает: первичный ключ `(deal_id, label_id)` не даёт поставить метку дважды. Сделка, метка и ключ API связаны составными ключами `(project_id, …)`. Проверка `deal_label_link_one_author` требует ровно одного автора: пользователя или ключ API. Удаление метки и окончательное удаление сделки уносят связи каскадом.
- Почему здесь: тикет называет новую миграцию и перечисляет эти ограничения в пункте 1 «Что сделать». Составные ключи — тот же приём, что у задачи (`0036_tasks.ts`).
- Без него: внешний ключ проверяется ролью владельца таблиц, и RLS на него не действует. С простым ключом `label_id → deal_label(id)` связь в проекте B с меткой проекта A вставилась бы. Без проверки автора появилась бы связь без автора или с двумя авторами.
- Требование: [Done when](../issues/41-deal-labels-model.md#done-when), п. 1 и 4
- Риски и пробелы test-ов: мутанты «простой ключ метки», «простой ключ сделки» и «`>= 1` вместо `= 1`» роняют `project-isolation.test.ts`. Удаление ключа API со связями упрётся в `deal_label_link_api_key_fkey` без `on delete`: это долг тикета 42, записанный в «Результате».

## 3. RLS на обеих таблицах

Code: `packages/db/migrations/0050_deal_labels.ts:85-92` · key lines: 86, 88, 89, 90
```ts
  for (const table of projectTables) {
    await sql`alter table ${sql.table(table)} enable row level security`.execute(db)
    await sql`
      create policy project_isolation on ${sql.table(table)}
        using (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
        with check (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
    `.execute(db)
  }
```
- Что делает: включает row-level security и политику `project_isolation`: строка видна и пишется только в контексте своего проекта (`app.project_id`).
- Почему здесь: правило `rules.md` и ADR 0001: каждая новая таблица с данными проекта получает `project_id` и RLS. Текст политики — как в `0001_project_isolation.ts`.
- Без него: запрос `select * from deal_label_link` без фильтра в коде вернул бы связи всех проектов.
- Требование: [Done when](../issues/41-deal-labels-model.md#done-when), п. 1
- Риски и пробелы test-ов: мутант «без RLS на `deal_label_link`» роняет пять тестов `project-isolation.test.ts`.

## 4. Предел 100 меток — под блокировкой проекта

Code: `apps/api/src/deal-labels/deal-labels.ts:132-143` · key lines: 133, 141, 142
```ts
  // До конца транзакции: следующее создание в проекте ждёт и считает метки уже с этой.
  await sql`select pg_advisory_xact_lock(hashtextextended(${`deal_label:${projectId}`}, 0))`.execute(
    db,
  )
  const stats = await db
    .selectFrom('deal_label')
    .select((eb) => [eb.fn.countAll<string>().as('count'), eb.fn.max('position').as('max')])
    .where('project_id', '=', projectId)
    .executeTakeFirst()
  if (Number(stats?.count ?? 0) >= MAX_DEAL_LABELS_PER_PROJECT) {
    return fail(c, 422, 'LABEL_LIMIT_REACHED')
  }
```
- Что делает: перед подсчётом берёт рекомендательную блокировку проекта до конца транзакции. Сотая метка создаётся, 101-я получает `422 LABEL_LIMIT_REACHED`. Позиция новой метки — максимум плюс один.
- Почему здесь: предел записан в спецификации («Подтверждено владельцем 2026-12-04»). Блокировка — приём из `contacts.ts` (`pg_advisory_xact_lock`); почему предел держит API, а не база, записано в комментарии миграции: это правило продукта.
- Без него: два одновременных создания на 99 метках оба увидели бы 99 и вместе дали бы 101.
- Требование: [Done when](../issues/41-deal-labels-model.md#done-when), п. 2
- Риски и пробелы test-ов: мутант «`>` вместо `>=`» роняет тест 101-й метки. Гонку двух запросов тест не воспроизводит, это видно только по коду.

## 5. Повтор названия — 409, и при гонке

Code: `apps/api/src/deal-labels/deal-labels.ts:117-122` · key lines: 119, 120
```ts
function nameTaken(error: unknown): boolean {
  return (
    sqlState(error) === UNIQUE_VIOLATION &&
    (error as { constraint?: unknown }).constraint === NAME_INDEX
  )
}
```
- Что делает: нарушение уникального индекса `deal_label_name_key` (код 23505) превращается в `409 LABEL_NAME_TAKEN`. Предварительной проверки нет: вставка и правка идут в точке сохранения, и отказ базы — единственный путь к 409.
- Почему здесь: решение оркестратора по ранней проверке: гонка двух запросов с одним названием тоже даёт 409, а не 500.
- Без него: повтор названия отвечал бы `500 INTERNAL`.
- Требование: [Done when](../issues/41-deal-labels-model.md#done-when), п. 2
- Риски и пробелы test-ов: мутант «другое имя индекса» роняет тест 409. Регистр сравнивает индекс по `lower(name)`; тест проверяет «vip КЛІЄНТ» против «VIP клієнт».

## 6. Удаление настоящее, ответ — число сделок

Code: `apps/api/src/deal-labels/deal-labels.ts:250-262` · key lines: 251, 257, 258
```ts
  // Метка заблокирована (FOR UPDATE): новая связь с ней ждёт конца транзакции, счёт точен.
  const links = await db
    .selectFrom('deal_label_link')
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('label_id', '=', label.id)
    .where('project_id', '=', projectId)
    .executeTakeFirst()
  const dealCount = Number(links?.count ?? 0)
  await db
    .deleteFrom('deal_label')
    .where('id', '=', label.id)
    .where('project_id', '=', projectId)
    .execute()
```
- Что делает: считает связи заблокированной метки, затем удаляет метку. Связи уходят каскадом, ответ — `{ dealCount }`. В журнал пишется `deal_label.deleted` с названием, цветом и числом сделок.
- Почему здесь: контракт спецификации: удаление настоящее, не в архив, ответ — число сделок, с которых метка снята.
- Без него: клиент (тикет 25) не смог бы сказать, со скольких сделок метка снята.
- Требование: [Done when](../issues/41-deal-labels-model.md#done-when), п. 2
- Риски и пробелы test-ов: метка заблокирована `FOR UPDATE`: новая связь с ней ждёт конца транзакции, поэтому счёт точен. Связей пока ставит только служебное подключение теста: API меток на сделке — тикет 42.

## 7. Права: читать — ключом и сессией, менять — только сессией с правом «воронки»

Code: `apps/api/src/deal-labels/deal-labels.ts:272-285` · key lines: 274, 279, 281, 282, 283
```ts
export function dealLabelsRoutes() {
  const app = new OpenAPIHono<PermissionsEnv>()
  app.openapi(listDealLabelsRoute, async (c) =>
    c.json<DealLabelSummary[], 200>(await listDealLabels(c.get('db'), c.get('projectId')), 200),
  )
  return (
    app
      .post('/', requirePermission('pipelines', 'create'), createLabel)
      // …/order — до …/:id: иначе «order» читался бы как id метки.
      .put('/order', requirePermission('pipelines', 'edit'), reorderLabels)
      .patch('/:id', requirePermission('pipelines', 'edit'), updateLabel)
      .delete('/:id', requirePermission('pipelines', 'delete'), deleteLabel)
  )
}
```
- Что делает: `GET` объявлен через `keyRoute` (`openapi.ts`, право «угоди: бачити»): он открыт ключу API и попадает в `/v1/openapi.json`. `POST`, `PUT /order`, `PATCH`, `DELETE` зарегистрированы обычными методами: ключ получает `403 API_KEY_NOT_ALLOWED`, сессия без права `pipelines` — `403 PERMISSION_DENIED`.
- Почему здесь: тикет, пункт 3 «Что сделать»; образец — `task-types.ts` и `lost-reasons.ts`.
- Без него: ключ API или менеджер могли бы менять общий справочник проекта.
- Требование: [Done when](../issues/41-deal-labels-model.md#done-when), п. 2, 3 и 5
- Риски и пробелы test-ов: мутант «удаление по праву `deals:view`» роняет тест менеджера. `deals/api-key.test.ts` фильтрует пути по `/deals`, и `/deal-labels` туда не попадает; описание проверяет `deal-labels.test.ts`.

## 8. Что сознательно не меняли

- Метки на сделке (`labelIds`, `PUT`/`DELETE /v1/deals/:id/labels/:labelId`, предел 20) — тикет 42. Здесь связи только в модели.
- `PUT /order` пишет в журнал `deal_label.reordered`. В пункте 4 тикета этого кода нет: это решение оркестратора, записанное в «Результате».
- `apps/web/src/routes/settings/audit-page.test.tsx` не в перечне файлов тикета: подписи журнала для меток отдельным тестом экрана не проверены.

## 9. Как проверено

- `pnpm vitest run packages/db/src/project-isolation.test.ts apps/api/src/deal-labels/deal-labels.test.ts` — 76 тестов, exit 0.
- `pnpm vitest run apps/web/src/routes/settings/audit-page.test.tsx packages/shared/src/permissions.test.ts` — exit 0.
- `gate fast` (lint и typecheck) — exit 0.
- `pnpm vitest run apps/api/src/deals/deals.test.ts` — exit 0: тест отката 0010_deals первым откатывает 0050_deal_labels (раунд 1 после красного CI; без этого `drop table deal` отказывал из-за `deal_label_link`).
- Мутанты (8): простые ключи метки и сделки, без RLS на связи, автор `>= 1`, предел `>`, имя индекса названия, неполный порядок, право удаления — каждый роняет хотя бы один тест.

## Проверить себя

1. Почему для связи метки со сделкой мало RLS и нужен составной внешний ключ?
   - Ответ: внешний ключ проверяется с правами владельца таблиц, на которого RLS не действует. Простой ключ пустил бы в проекте B связь с меткой проекта A; составной `(project_id, label_id)` требует метку того же проекта.
   - Строки: `packages/db/migrations/0050_deal_labels.ts:61-78`
2. Зачем перед подсчётом меток брать рекомендательную блокировку, если строки и так читаются в транзакции?
   - Ответ: в READ COMMITTED два одновременных создания видят по 99 меток и оба вставляют. Блокировка проекта ставит их в очередь, и второе считает уже с первой.
   - Строки: `apps/api/src/deal-labels/deal-labels.ts:132-143`
3. Откуда ответ удаления знает число сделок, если связи уходят каскадом?
   - Ответ: связи считаются до удаления, пока метка заблокирована `FOR UPDATE`. Новая связь ждёт конца транзакции, поэтому число точное.
   - Строки: `apps/api/src/deal-labels/deal-labels.ts:250-262`

## 10. Что нашёл review и что осталось

> VERIFIED
> Noted: [low] пункт «pnpm verify зелёный (CI)» без строки evidence ci-check — её пишет land из state file при закрытии тикета; [low] (security) первичный ключ deal_label_link (deal_id, label_id) без project_id — маршрут постановки меток (тикет 42) должен отвечать одинаково на повтор связи и на чужие id; [low] deal_label_link_api_key_fkey без on delete — долг тикету 42 (записан в «Результате»).
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 44035 + 60904 = 104939
> Не проверено (could not verify):
> - not verified: гонка двух запросов у предела 100 и у уникальности названия тестом не воспроизведена (защита — advisory lock и 23505 → 409).
> - not verified: подписи deal_label.* на экране журнала (audit-page.tsx:180-235) прочитаны, не отрисованы.
> - not verified: из 8+1 мутантов исполнителя повторён один (deal-labels.ts:141, красный).
> - not verified: полные pnpm verify и e2e локально не запускались — зелёный CI на 1798f3e.
> - not verified (security): мутации миграций не делались; маршрута записи deal_label_link через API в PR нет.
