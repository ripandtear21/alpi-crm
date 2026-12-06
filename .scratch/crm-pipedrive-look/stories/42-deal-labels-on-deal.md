# Code story — crm-pipedrive-look 42: Метки на сделке: labelIds в ответах, поставить и снять метку по одной — сессией и ключом

Kind: pr · Epic: crm-pipedrive-look · Ticket: 42 · PR: - · Language: ru

## 1. Что было не так

Тикет 41 завёл справочник меток и таблицу `deal_label_link`, но API сделки меток не знал: в ответах сделки, списка и канбана их не было, поставить или снять метку было нечем, слияние сделок метки не переносило. Сервисы (`crm-integrations-api`) ставят и снимают метку по одной, не трогая остальные; интерфейс эпика (тикеты 01, 10, 26) ждёт `labelIds`.
- Требование: [Что сделать](../issues/42-deal-labels-on-deal.md#что-сделать), [Модель данных](../spec.md#модель-данных)

## 2. labelIds — одним запросом на страницу, в порядке справочника

Code: `apps/api/src/deals/store.ts:391-409` · key lines: 397, 399, 401, 402
```ts
export async function dealLabelIds(
  db: Kysely<Database>,
  dealIds: readonly string[],
): Promise<Map<string, string[]>> {
  const byDeal = new Map<string, string[]>()
  if (dealIds.length === 0) return byDeal
  const rows = await db
    .selectFrom('deal_label_link as l')
    .innerJoin('deal_label as d', 'd.id', 'l.label_id')
    .select(['l.deal_id', 'l.label_id'])
    .where('l.deal_id', 'in', [...dealIds])
    .orderBy('d.position')
    .orderBy('d.created_at')
    .orderBy('d.id')
    .execute()
  for (const row of rows)
    byDeal.set(row.deal_id, [...(byDeal.get(row.deal_id) ?? []), row.label_id])
  return byDeal
}
```
- Что делает: один запрос на все сделки страницы возвращает id меток каждой сделки в порядке справочника. Его зовут `dealViews` (ответ сделки) и `listDealsPage` в `board.ts` (строка списка и канбана).
- Почему здесь: тикет, пункт 1: «загрузка — одним запросом на страницу», порядок — `deal_label.position`. Файлы `store.ts` и `board.ts` названы в тикете. Чтение идёт под RLS проекта запроса, поэтому чужие связи не видны.
- Без него: на каждую сделку страницы шёл бы свой запрос, или порядок меток зависел бы от порядка постановки.
- Требование: [Done when](../issues/42-deal-labels-on-deal.md#done-when), п. 2
- Риски и пробелы test-ов: тест «labelIds — в порядке справочника, а не постановки» ставит метки в обратном порядке. Число запросов на страницу тест не считает.

## 3. PUT и DELETE: сначала сделка, потом метка

Code: `apps/api/src/deals/labels.ts:114-127` · key lines: 119, 120, 121, 123, 125
```ts
async function labelTarget(
  ctx: DealContext,
  dealId: string,
  labelId: string,
): Promise<Result<LabelTarget>> {
  const found = await writableDeal(ctx, dealId)
  if (!found.ok) return found
  if (!UUID.test(labelId)) return refuse(404, 'LABEL_NOT_FOUND')
  const label = labelId.toLowerCase()
  const locked = await lockLabels(ctx, [label])
  if (!locked.ok) return locked
  const before = (await dealLabelIds(ctx.db, [found.value.id])).get(found.value.id) ?? []
  return ok({ row: found.value, labelId: label, before })
}
```
- Что делает: `writableDeal` блокирует строку сделки FOR UPDATE и отвечает 404 вне охвата чтения (и для сделки в корзине или слитой), 403 вне охвата изменения. Затем метка ищется в справочнике проекта под FOR KEY SHARE: чужая, неизвестная или не uuid — `404 LABEL_NOT_FOUND`. Метки сделки до изменения читаются уже под блокировкой сделки.
- Почему здесь: тикет, пункт 3: право «сделки: изменять» (middleware маршрута) и сделка в охвате изменения (`writableDeal`); закрытые и архивные — как правка полей, то есть без отдельной проверки статуса.
- Без него: ключ проекта B по id чужой сделки узнал бы, что метки нет, раньше, чем что сделки нет. Две постановки на одну сделку читали бы метки одновременно и вместе проскочили бы предел 20.
- Требование: [Done when](../issues/42-deal-labels-on-deal.md#done-when), п. 3 и 4
- Риски и пробелы test-ов: тест ключа с охватом чтения «все», изменения «свои» на сделке менеджера ждёт 403, ключа с охватом «свои» — 404. Гонку двух постановок на 19 метках тест не воспроизводит, порядок держит блокировка строки сделки.

## 4. Постановка: повтор без записи, предел 20, история и «Час оновлення»

Code: `apps/api/src/deals/labels.ts:130-156` · key lines: 133, 137, 138, 152, 153
```ts
async function labelsChanged(ctx: DealContext, target: LabelTarget): Promise<DealView> {
  await ctx.db
    .updateTable('deal')
    .set({ updated_at: sql`now()` })
    .where('id', '=', target.row.id)
    .execute()
  const after = await dealView(ctx, await reloadDeal(ctx, target.row.id))
  await recordChanges(ctx, { type: 'deal', id: target.row.id }, [
    { field: LABELS_HISTORY_FIELD, before: target.before, after: after.labelIds },
  ])
  return after
}

/** `PUT /v1/deals/:id/labels/:labelId` — поставить метку. */
export async function putDealLabel(
  ctx: DealContext,
  dealId: string,
  labelId: string,
): Promise<Result<DealView>> {
  const target = await labelTarget(ctx, dealId, labelId)
  if (!target.ok) return target
  const { row, before } = target.value
  if (before.includes(target.value.labelId)) return ok(await dealView(ctx, row))
  if (before.length >= MAX_LABELS_PER_DEAL) return refuse(422, 'DEAL_LABEL_LIMIT_REACHED')
  await insertDealLabels(ctx, row.id, [target.value.labelId])
  return ok(await labelsChanged(ctx, target.value))
}
```
- Что делает: метка уже стоит — ответ сделкой без записи и без сдвига `updated_at`. Двадцать меток уже стоят — `422 DEAL_LABEL_LIMIT_REACHED`. Иначе ставит связь от имени автора запроса (пользователь или ключ), сдвигает «Час оновлення» и пишет в `change_log` поле `labels` «было → стало» списками id. `deleteDealLabel` устроен так же: не стояла — 200 без записи.
- Почему здесь: тикет, пункты 3 и 4. События не пишутся: «Событий нет» (пункт 4) и spec.md, «Вне эпика». Поле истории называется `labels`, а не `labelIds`, по тексту пункта 4.
- Без него: повторный `PUT` от сервиса, который ставит метку при каждом вебхуке, засорял бы историю или падал бы на первичном ключе связи (500).
- Требование: [Done when](../issues/42-deal-labels-on-deal.md#done-when), п. 1 и 6
- Риски и пробелы test-ов: мутанты «повтор не проверяется», «`>` вместо `>=`» и «снятие не стоявшей пишет» роняют `labels.test.ts`. Откат ключа за период (`history/undo`) поле `labels` не откатывает: долг, записан в «Результате».

## 5. POST /v1/deals с labelIds — метки проверяются до новой сделки

Code: `apps/api/src/deals/deals.ts:574-581` · key lines: 575, 576, 579, 580
```ts
  // Метки (тикет crm-pipedrive-look/42) — до новой сделки и нового контакта: чужая — 404.
  const labelIds = readLabelIds(body.labelIds)
  if (!labelIds.ok) return labelIds
  const labels = labelIds.value ?? []
  if (labels.length > 0) {
    const locked = await lockLabels(ctx, labels)
    if (!locked.ok) return locked
  }
```
- Что делает: `readLabelIds` схлопывает повторы, не uuid — `400 INVALID_DEAL` с путём `labelIds.<n>`, больше 20 — `422 DEAL_LABEL_LIMIT_REACHED`. `lockLabels` проверяет, что все метки есть в справочнике проекта, иначе `404 LABEL_NOT_FOUND`. Связи ставятся после вставки сделки внутри `rollbackOnRefusal`, без строки истории.
- Почему здесь: тикет, пункт 2. Проверка до `rollbackOnRefusal` — чтобы отказ не оставил новый контакт, созданный тем же запросом.
- Без него: сделка с чужой меткой упала бы на внешнем ключе связи (500) уже после создания контакта.
- Требование: [Done when](../issues/42-deal-labels-on-deal.md#done-when), п. 2
- Риски и пробелы test-ов: мутанты «без проверки найденных меток» и «без предела в теле» роняют `labels.test.ts`; тест проверяет, что после 404 нет ни сделки, ни контакта.

## 6. Слияние: объединение меток, лишние — в итоге

Code: `apps/api/src/merge/deal-registry.ts:394-412` · key lines: 397, 400, 405, 407, 410
```ts
  async plan(actor, pair) {
    const labels = await dealLabelIds(actor.db, [pair.survivorId, pair.mergedId])
    const present = new Set(labels.get(pair.survivorId) ?? [])
    const fresh = (labels.get(pair.mergedId) ?? []).filter((id) => !present.has(id))
    if (fresh.length === 0) return []
    // FOR KEY SHARE: метку не удалят из справочника, пока строка у оставшейся не записана.
    await actor.db
      .selectFrom('deal_label')
      .select('id')
      .where('id', 'in', fresh)
      .orderBy('id')
      .forKeyShare()
      .execute()
    const room = Math.max(0, MAX_LABELS_PER_DEAL - present.size)
    return [
      ...fresh.slice(0, room).map((id) => moved('deal_label', { itemId: id })),
      ...fresh.slice(room).map((id) => moved('deal_label_over_limit', { itemId: id })),
    ]
  },
```
- Что делает: план берёт метки слитой, которых нет у оставшейся, в порядке справочника. Первые до предела переходят (`apply` ставит оставшейся свои связи от имени сливающего), остальные записываются видом `deal_label_over_limit`. Их id отдаются в `overLimitLabelIds` итога слияния (`merge/deal-core.ts`) и предпросмотра (`merge/deals.ts`). У слитой связи остаются, поэтому откат возвращает ей метки без записи.
- Почему здесь: тикет, пункт 5 — новый элемент `DEAL_MERGE_REGISTRY`, образец — `PRODUCTS`. Связь не меняют, а ставят: у роли приложения нет `update` на `deal_label_link` (миграция 0050). Правки `merge/deal-core.ts` и `merge/deals.ts` разрешил оркестратор по ранней проверке.
- Без него: метки слитой остались бы у скрытой сделки (ADR 0005, «Последствия»), а у оставшейся могло бы оказаться больше 20.
- Требование: [Done when](../issues/42-deal-labels-on-deal.md#done-when), п. 5
- Риски и пробелы test-ов: мутант «без предела» роняет тест на 19 + 3 метках. `restore` снимает перенесённую связь, снятую после слияния пропускает (`changed`), удалённую из справочника — `gone`; метку, снятую и снова поставленную после слияния, откат снимет (`shortcut:` в коде).

## 7. История меток при слиянии и откате

Code: `apps/api/src/merge/deal-core.ts:157-162` · key lines: 158, 160
```ts
function labelChanges(before: Snapshot<DealView>, after: Snapshot<DealView>): FieldChange[] {
  return diffFields(before.view, after.view, ['labelIds']).map((change) => ({
    ...change,
    field: LABELS_HISTORY_FIELD,
  }))
}
```
- Что делает: сравнивает `labelIds` снимков сделки до и после и пишет изменение полем `labels`, как постановка и снятие. Зовётся для обеих сделок при слиянии и при откате.
- Почему здесь: `labelIds` не входит в `LOGGED_FIELDS`: иначе общая история писала бы поле `labelIds`, а не `labels`. Решение оркестратора по ранней проверке — строка `labels` при слиянии и откате.
- Без него: метки оставшейся менялись бы слиянием без следа в истории.
- Требование: [Что сделать](../issues/42-deal-labels-on-deal.md#что-сделать), п. 4
- Риски и пробелы test-ов: мутант «без строки истории у оставшейся» роняет `deal-merge.test.ts`.

## 8. Что сознательно не меняли

- Откат изменений ключа за период (`history/undo/records.ts`, `history/key-undo`) для поля `labels` — вне тикета (решение оркестратора), долг в «Результате».
- `MAX_LABELS_PER_DEAL` лежит в `apps/api/src/deals/labels.ts`, не в `packages/shared`: так решил оркестратор.
- Событий `/v1` о метках нет.

## 9. Как проверено

- `pnpm vitest run apps/api/src/deals/labels.test.ts apps/api/src/merge/deal-merge.test.ts` — 45 тестов, exit 0.
- `pnpm vitest run apps/api/src/deals apps/api/src/merge apps/api/src/deal-labels` — 295 из 298 в общем прогоне; три упавших (`api-key.test.ts`, `deal-merge.test.ts`, `list-actions.test.ts`) упали по таймауту соединения под нагрузкой и по отдельности прошли, exit 0.
- `gate fast` (lint и typecheck) — exit 0.
- Мутанты (8): повтор постановки, предел `>`, снятие не стоявшей, проверка найденных меток, предел в теле, предел при слиянии, `changed`/`gone` при откате, история при слиянии — каждый роняет хотя бы один тест.

## Проверить себя

1. Почему ключ проекта B на `PUT` по сделке проекта A с меткой проекта A получает `DEAL_NOT_FOUND`, а не `LABEL_NOT_FOUND`?
   - Ответ: Сделка проверяется первой (`writableDeal`), и под RLS проекта B её нет. До проверки метки дело не доходит, поэтому ответ не выдаёт, есть ли метка.
   - Строки: `apps/api/src/deals/labels.ts:119-123`
2. Почему при слиянии оставшаяся получает новые строки `deal_label_link`, а у слитой её строки остаются?
   - Ответ: Роль приложения не может менять связь (только вставка и удаление). Новые строки у оставшейся откат снимает, а слитой ничего возвращать не нужно: её метки не трогали.
   - Строки: `apps/api/src/merge/deal-registry.ts:413-427`
3. Что не даёт двум одновременным `PUT` разных меток на сделке с 19 метками дать 21?
   - Ответ: `writableDeal` держит строку сделки FOR UPDATE до конца транзакции, и метки читаются после блокировки. Второй запрос ждёт и видит уже 20.
   - Строки: `apps/api/src/deals/labels.ts:119-125`

## 10. Что нашёл review и что осталось

> VERIFIED
> Noted: apps/api/src/merge/deal-registry.ts:430 [low] debt — у связи метки со сделкой нет своего id: метку, перенесённую слиянием, затем снятую и поставленную снова, откат слияния снимет как перенесённую (записано в «Результат» тикета).
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 68049
> could not verify: 8 мутантов исполнителя не повторены поимённо — сделан свой равноценный (writableDeal store.ts:380 → красный тест «охват изменения "свои" — 403»); пункт 8 (pnpm verify) — по зелёному CI PR #236 на 8e6a78c (ci-ok); полные pnpm test и e2e локально не запускались по правилу проекта.

Code: `apps/api/src/merge/deal-registry.ts:430-430` · key lines: 430

```ts
    // shortcut: строка метки без своего id — метку, которую сняли и снова поставили после
```
