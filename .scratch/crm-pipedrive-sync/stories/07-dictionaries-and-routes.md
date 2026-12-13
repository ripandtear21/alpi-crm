# Code story — crm-pipedrive-sync 07: Справочники 1:1: маршрут воронок, воронки и этапы, причины проигрыша, типы задач, каталог товаров

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 07 · PR: - · Language: ru

## 1. Что было не так

Таблица маршрутов `pipedrive_route` (тикет 02) была, но записать в неё было нечем, и справочники Pipedrive в CRM не попадали. Без воронок, этапов, причин проигрыша, типов задач и товаров нельзя записать ни сделку (тикет 11), ни задачу (13), ни товар сделки (12): им не на что ссылаться.
- Требование: [Что сделать](../issues/07-dictionaries-and-routes.md#что-сделать)

## 2. Маршрут: проект должен существовать, код воронки — свободен

Code: `apps/api/src/pipedrive-sync/routes.ts:104-135` · key lines: 109, 118, 130
```ts
  const project = await db
    .selectFrom('project')
    .select(['id', 'code'])
    .where('code', '=', input.projectCode)
    .executeTakeFirst()
  if (!project) throw new RouteError(`проекта с кодом «${input.projectCode}» нет`)

  const sameCode = await db
    .selectFrom('pipedrive_route')
    .select('pipedrive_pipeline_id')
    .where('project_id', '=', project.id)
    .where('pipeline_code', '=', pipelineCode)
    .where('pipedrive_pipeline_id', '!=', pipedrivePipelineId)
    .executeTakeFirst()
  if (sameCode) {
    throw new RouteError(
      `код воронки «${pipelineCode}» в проекте «${project.code}» уже у маршрута воронки Pipedrive ${sameCode.pipedrive_pipeline_id}`,
    )
  }
  const taken = await withProject(db, project.id, async (trx) => {
    const pipeline = await trx
      .selectFrom('pipeline')
      .select('id')
      .where('code', '=', pipelineCode)
      .executeTakeFirst()
    if (!pipeline) return false
    return (await findLinked(trx, 'pipeline', pipedrivePipelineId)) !== pipeline.id
  })
  if (taken) {
    throw new RouteError(
      `код воронки «${pipelineCode}» в проекте «${project.code}» занят воронкой, не связанной с воронкой Pipedrive ${pipedrivePipelineId}`,
    )
```

- Что делает: `setRoute` ищет проект по коду и отказывает, если его нет. Потом проверяет, что код воронки в этом проекте не занят маршрутом другой воронки Pipedrive и воронкой CRM без ссылки на эту воронку Pipedrive. Только после этого пишет маршрут (вставка или обновление по `pipedrive_pipeline_id`). `runRouteCommand` разбирает `route set <id> <код проекта> [<код воронки>]` и `route list` и возвращает текст для вывода: CLI подключит её в тикете 15.
- Почему здесь: тикет называет `routes.ts` и команду `route set|list`. У `pipedrive_route` по замыслу нет RLS (0059): неверный маршрут уводит сделки воронки в чужой проект. Поэтому оркестратор попросил проверять, что проект существует, и описать защиту. HTTP-маршрута записи нет: маршрут пишет только командная строка с доступом к `DATABASE_URL`.
- Без него: опечатка в коде проекта давала бы ошибку внешнего ключа вместо понятного отказа. Код `sync` чужой воронки молча «присвоил» бы её Pipedrive.
- Требование: [Что сделать, п. 1](../issues/07-dictionaries-and-routes.md#что-сделать)
- Риски и пробелы test-ов: кто может запускать команду, проверкой не ограничено — это доступ к серверу. Перенос маршрута в другой проект старую воронку в прежнем проекте не трогает (сделки переносит тикет 11).

## 3. Воронки: только по маршруту, код маршрута, пустые — в архив

Code: `apps/api/src/pipedrive-sync/dictionaries.ts:274-296` · key lines: 275, 277, 284, 295
```ts
  const linkedStages = await linkedIds(trx, 'stage')
  for (const route of input.routes) {
    const pd = live.get(route.pipedrivePipelineId)
    if (!pd) continue
    let pipelineId = await findLinked(trx, 'pipeline', pd.id)
    const holder = await trx
      .selectFrom('pipeline')
      .select('id')
      .where('code', '=', route.pipelineCode)
      .executeTakeFirst()
    if (holder && holder.id !== pipelineId) {
      pass.issues.push({
        entity: 'pipeline',
        pipedriveId: pd.id,
        code: PIPELINE_CODE_TAKEN,
        blocking: true,
      })
      continue
    }
    const name = fitName(pd.name, NAME_MAX, `Pipedrive ${pd.id}`)
    const position = pd.order_nr ?? 0
    const archived = input.pipelinesWithDeals && !input.pipelinesWithDeals.has(pd.id)
    if (pipelineId === null) {
```

- Что делает: обходит маршруты проекта, а не воронки Pipedrive. Поэтому воронка без маршрута в CRM не появляется, и проблема `NO_ROUTE` здесь не поднимается. Если код маршрута занят другой воронкой проекта, воронка не пишется, и поднимается блокирующая проблема `PIPELINE_CODE_TAKEN`. Если переданы сделки, воронка без сделок становится архивной; без сделок (опрос, тикет 16) архив по пустоте не трогается. Этапы пишутся в порядке `order_nr` Pipedrive, срок неактивности — `rottingDays` (1…3650, иначе `null`).
- Почему здесь: тикет — «воронка без маршрута по-прежнему — проблема `NO_ROUTE`», проверка — «проблема `NO_ROUTE` не поднимается до появления её сделок». Решение владельца по В1 — «пустые — архивными». Почему сделки передаются входом, а не читаются из Pipedrive здесь: тикет говорит «из архива или выборки», и архив делает тикет 15.
- Без него: воронка «без маршрута» оказалась бы в каком-то проекте; при занятом коде вставка падала бы на `unique (project_id, code)` и откатывала весь проект.
- Требование: [Что сделать, п. 2](../issues/07-dictionaries-and-routes.md#что-сделать)
- Риски и пробелы test-ов: имена Pipedrive длиннее 80 знаков обрезаются (ограничение `pipeline.name`). Поля v2 (`order_nr`, `is_deal_rot_enabled`, `days_to_rotten`, `is_deleted`) взяты из документации, на настоящем Pipedrive не проверены — это ручная проверка тикета 23.

## 4. Удалённое в Pipedrive: в архив или корзину, если не нужно CRM

Code: `apps/api/src/pipedrive-sync/dictionaries.ts:226-252` · key lines: 232, 239, 246
```ts
async function removeDeleted(
  pass: ProjectPass,
  kind: 'pipeline' | 'stage',
  id: string,
  pdId: string,
): Promise<void> {
  if (await inUse(pass.trx, kind, id)) {
    pass.issues.push({ entity: kind, pipedriveId: pdId, code: DELETED_IN_USE, blocking: false })
    return
  }
  if (kind === 'pipeline') {
    await pass.trx
      .updateTable('pipeline')
      .set({ archived_at: sql`coalesce(archived_at, now())`, updated_at: sql`now()` })
      .where('id', '=', id)
      .where('archived_at', 'is', null)
      .execute()
  } else {
    await pass.trx
      .updateTable('stage')
      .set({ deleted_at: sql`now()`, updated_at: sql`now()` })
      .where('id', '=', id)
      .where('deleted_at', 'is', null)
      .execute()
  }
}

```

- Что делает: воронка, которой нет в списке Pipedrive (или с `is_deleted`), уходит в архив, этап — в корзину (`deleted_at`). Если на них есть сделки (с архивом и корзиной) или этап держит правило обязательности поля, запись остаётся, и поднимается неблокирующая проблема `DELETED_IN_USE`. Проблему закрывает следующий проход, в котором её уже нет (`settleIssues`).
- Почему здесь: тикет — «удалённая в Pipedrive воронка или этап — архив/корзина CRM, если в них нет сделок, иначе проблема». Правило полей проверяется потому, что триггер `stage_keep_required_rules` (0016) не даёт удалить такой этап, и ошибка откатила бы весь проект.
- Без него: этапы, удалённые в Pipedrive, висели бы в канбане; удаление этапа со сделками потеряло бы их из списков.
- Требование: [Что сделать, п. 2](../issues/07-dictionaries-and-routes.md#что-сделать)
- Риски и пробелы test-ов: удаление «по отсутствию в списке» верно только для полного списка воронок и этапов; поэтому вход всегда полный, и это сказано в комментарии модуля. Теста на удаление воронки нет, только на удаление этапа.

## 5. Причины проигрыша: группа и причина по префиксу, ссылка — по тексту

Code: `apps/api/src/pipedrive-sync/dictionaries.ts:180-195` · key lines: 184, 191, 194
```ts
export function splitLostReason(text: string): { group: string; reason: string } {
  const key = lostReasonKey(text)
  const fit = (s: string) => fitName(s, NAME_MAX, PIPEDRIVE_LOST_REASON_GROUP)
  const ai = AI_PREFIX.exec(key)
  if (ai) return { group: `АІ ${ai[1]}`, reason: fit(ai[2] ?? '') }
  const parts = key
    .split('|')
    .map((p) => p.trim())
    .filter((p) => p !== '')
  if (parts.length >= 2) {
    const reason = parts.pop() ?? ''
    if (parts.length >= 2 && parts[0]?.toLowerCase() === FRANCH) parts.shift()
    return { group: fit(parts.join(' | ')), reason: fit(reason) }
  }
  return { group: PIPEDRIVE_LOST_REASON_GROUP, reason: fit(key) }
}
```

- Что делает: «АІ 3 Дорого» (А и І кириллицей или латиницей) — группа «АІ 3», причина «Дорого». «Франч | Ціна | Дорого» — группа «Ціна», причина «Дорого»: первая часть «Франч» — проект, а не группа. Другие тексты с «|» — группа из всех частей, кроме последней. Без префикса — группа «Pipedrive». Ссылка `lost_reason` — текст без пробелов по краям (`lostReasonKey`); если раскладка текста изменилась, ссылка переводится `relink`. «Без причини» в группе «Pipedrive» заводится в каждом проекте маршрута. `lostReasonId` для тикета 11 отдаёт причину по тексту или «Без причини» для пустого.
- Почему здесь: тикет и `crm-mvp/11` называют префиксы «АІ 1…6» и «Франч | группа | причина». Точного списка причин в репозитории нет (`docs/research/our-pipedrive.md` — «около 70», есть ещё блок «НЕ АКТУАЛЬНО | Франч | …»). Поэтому правило для остальных текстов выбрано так, чтобы ничего не терять: «НЕ АКТУАЛЬНО» остаётся в названии группы. Приведение латинского «AI» к «АІ» — решение этого тикета, чтобы не было двух одинаковых на вид групп.
- Без него: 70 причин лежали бы одним плоским списком, а «Франч | …» — отдельной группой на каждый текст.
- Требование: [Что сделать, п. 2](../issues/07-dictionaries-and-routes.md#что-сделать)
- Риски и пробелы test-ов: правило проверено на выдуманных текстах; на настоящем списке причин его нужно сверить с пробным прогоном (тикет 05).

## 6. Типы задач: отключённые — в архив, стартовый тип с тем же названием — тот же тип

Code: `apps/api/src/pipedrive-sync/dictionaries.ts:484-523` · key lines: 487, 495, 506, 521
```ts
    if (id === undefined) {
      if (!archived && taken !== undefined && !linkedTargets.has(taken)) {
        // Такой же тип CRM без ссылки (стартовый тип проекта) — это он.
        id = taken
      } else {
        // Роль приложения не вставляет archived_at: отключённый тип вставляется с временным
        // названием и сразу уходит в архив под своим.
        const row = await trx
          .insertInto('task_type')
          .values({
            project_id: currentProject,
            name: archived || taken !== undefined ? `pipedrive-${type.id}` : name,
            icon,
            sort: type.order_nr ?? 0,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
        id = row.id
      }
      await link(trx, 'task_type', id, type.id)
      linkedTargets.add(id)
    }
    if (!archived && taken !== undefined && taken !== id) {
      pass.issues.push({
        entity: 'task_type',
        pipedriveId: type.id,
        code: TASK_TYPE_NAME_TAKEN,
        blocking: false,
      })
      continue
    }
    await trx
      .updateTable('task_type')
      .set({
        name,
        icon,
        sort: type.order_nr ?? 0,
        archived_at: archived ? sql`coalesce(archived_at, now())` : null,
      })
      .where('id', '=', id)
```

- Что делает: тип без ссылки, у которого в проекте есть активный тип CRM с тем же названием и без ссылки (стартовый набор проекта), занимает этот тип. Отключённый тип вставляется с временным названием `pipedrive-<id>` и тем же запросом правки получает своё название и `archived_at`. Активный тип, чьё название занято другим связанным типом, — проблема `TASK_TYPE_NAME_TAKEN`.
- Почему здесь: у роли приложения нет права вставлять `archived_at` в `task_type` (0036, `TYPE_INSERTABLE`), а название уникально среди неархивных типов. В Pipedrive у отключённого и активного типа название может совпадать, и прямая вставка упала бы на уникальном индексе. Значок — `icon_key` Pipedrive, если он есть в `TASK_TYPE_ICONS`, иначе `task`.
- Без него: тикет просил «с отключёнными — архивными»; без временного названия первая же пара одноимённых типов откатывала бы весь проект.
- Требование: [Что сделать, п. 2](../issues/07-dictionaries-and-routes.md#что-сделать)
- Риски и пробелы test-ов: стартовые типы проекта, которых нет в Pipedrive, остаются активными — это не 1:1, вопрос в отчёте. Ветка `TASK_TYPE_NAME_TAKEN` тестом не покрыта.

## 7. Что сознательно не меняли

- CLI не трогали: его создаёт тикет 05, подкоманду подключает тикет 15; здесь только функция `runRouteCommand`.
- Миграций нет: все столбцы и права уже есть (`stage.rotting_days` — 0039, `pipedrive_route` — 0059).
- Товары пишутся во все проекты маршрутов; выбрать проекты можно входом `productProjectIds`, но кто и как решает, «где у сделок есть товары», — тикет 15.

## 8. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/dictionaries.test.ts apps/api/src/pipedrive-sync/routes.test.ts apps/api/src/pipedrive-sync/links.test.ts apps/api/src/pipedrive-sync/context.test.ts` — exit 0, 35 тестов.
- `gate fast` — exit 0 (lint и typecheck).
- Восемь мутантов (отрезание «Франч», выключенный срок неактивности, порядок этапов, поиск этапа по ссылке, проверка «нужен CRM» перед удалением, архив отключённого типа, фильтр сделок по маршрутам проекта, отказ на несуществующий проект) — каждый роняет тест.

## Проверить себя

1. Почему воронка без маршрута не создаётся, а проблема `NO_ROUTE` при этом не поднимается?
   - Ответ: проход идёт по маршрутам проекта, а не по воронкам Pipedrive; проблему поднимают сделки этой воронки (тикет 11), а у пустой воронки без маршрута проблемы нет.
   - Строки: `apps/api/src/pipedrive-sync/dictionaries.ts:275-277`
2. Зачем отключённый тип задачи вставляется под временным названием?
   - Ответ: роль приложения не может вставить `archived_at`, а название уникально среди неархивных; одноимённый активный тип сделал бы вставку невозможной. Временное имя живёт до правки в той же транзакции.
   - Строки: `apps/api/src/pipedrive-sync/dictionaries.ts:495`
3. Что защищает от маршрута, который уводит воронку в несуществующий проект или в чужую воронку?
   - Ответ: `setRoute` отказывает, если проекта с кодом нет, если код воронки занят маршрутом другой воронки Pipedrive или воронкой CRM без этой ссылки; RLS у таблицы нет, и пишет её только командная строка.
   - Строки: `apps/api/src/pipedrive-sync/routes.ts:109-130`

## 9. Что нашёл review и что осталось

> VERIFIED
>
> Act on: ничего.
>
> Consider:
> - `apps/api/src/pipedrive-sync/dictionaries.ts:270-271`, `:236-242`, `:215` — нет теста на воронку, удалённую в Pipedrive (архив без сделок или `DELETED_IN_USE` при сделках). Код общий с этапом (`removeDeleted`, тест `:433`). Закрыть одним тестом в тикете 16 (опрос изменений).
> - `apps/api/src/pipedrive-sync/dictionaries.ts:495`, `:506-513` — [low] при `TASK_TYPE_NAME_TAKEN` в проекте остаётся активный тип задачи с временным названием `pipedrive-<id>`. Лучше вставлять его сразу в архив. Теста нет.
> - `apps/api/src/pipedrive-sync/dictionaries.ts:539-571` — товар уходит в архив только по `is_deleted`; пропавший из списка v2 товар не обрабатывается. Проверить на настоящем Pipedrive (тикет 23).
>
> Noted:
> - Пункты 1–6 совпадают с тестами `dictionaries.test.ts:217`, `:296`, `:334`, `:384`, `:420`, `:515`; маршруты — `routes.test.ts:30`, `:56`, `:73`.
> - `dictionaries.test.ts:515` («`webhook_event` пуст») ловит только будущий вызов `emitEvent`; `:420` — проблемы `NO_ROUTE` в модуле нет вообще.
> - Тесты `dictionaries.test.ts` зависят от порядка и состояния базы.
> - Ограничения спецификации соблюдены: запись через `withSyncProject` ролью приложения, ссылки только через `links.ts` с `String(id)`, токен поддельный, данные выдуманы.
> - Правило групп причин проигрыша сверх примеров тикета описано в Code story; сверка — с пробным прогоном тикета 05.
>
> Проверено: vitest по 2 файлам (15 тестов) exit 0, `pnpm lint` exit 0, `pnpm typecheck` exit 0, story-check exit 0, мутант архива типа задачи — красный.
> Не удалось проверить: названия полей Pipedrive v2 и возвращает ли v2 удалённые записи (нет токена, тикет 23).
>
> Review depth: low
> Review tokens: 90216
>
> Could not verify: названия полей Pipedrive v2 и возвращает ли v2 удалённые записи (нет токена, тикет 23)

Code: `apps/api/src/pipedrive-sync/dictionaries.ts:270-271` · key lines: 270

```ts
  for (const [pdId, id] of await linkedIds(trx, 'pipeline')) {
    if (!live.has(Number(pdId))) await removeDeleted(pass, 'pipeline', id, pdId)
```

Code: `apps/api/src/pipedrive-sync/dictionaries.ts:495-495` · key lines: 495

```ts
            name: archived || taken !== undefined ? `pipedrive-${type.id}` : name,
```

Code: `apps/api/src/pipedrive-sync/dictionaries.ts:539-571` · key lines: 539

```ts
async function syncProducts(trx: Transaction<Database>, products: PdProduct[]) {
  const linked = await linkedIds(trx, 'product')
  for (const product of products) {
    const values = {
      name: fitName(product.name, PRODUCT_NAME_MAX, `Pipedrive ${product.id}`),
      ...productPrices(product),
    }
    const archived = product.is_deleted === true
    const id = linked.get(String(product.id))
    if (id === undefined) {
      const row = await trx
        .insertInto('product')
        .values({
          project_id: currentProject,
          ...values,
          archived_at: archived ? sql`now()` : null,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await link(trx, 'product', row.id, product.id)
    } else {
      await trx
        .updateTable('product')
        .set({
          ...values,
          archived_at: archived ? sql`coalesce(archived_at, now())` : null,
          updated_at: sql`now()`,
        })
        .where('id', '=', id)
        .execute()
    }
  }
  return products.length
```
