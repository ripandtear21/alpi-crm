# Code story — crm-pipedrive-sync 24: Метки сделок из Pipedrive

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 24 · PR: - · Language: ru

## 1. Что было не так

Модель меток (`deal_label`, `deal_label_link`, тикеты `crm-pipedrive-look/41` и `42`) уже была в `main`, но синхронизация с Pipedrive меток не переносила. Варианты системного поля сделки «Мітка» не читались, а `label_ids` сделки отбрасывались. Пункт приёмки 14 эпика («метки старой сделки — те же, что в Pipedrive») был недостижим.
- Требование: [Что сделать](../issues/24-deal-labels.md#что-сделать)

## 2. Справочник читается вместе с описаниями полей

Code: `apps/api/src/pipedrive-sync/labels.ts:111-121` · key lines: 114, 116, 117, 120
```ts
export async function fetchDealLabelField(
  client: Pick<PipedriveSyncClient, 'getAllCursor'>,
): Promise<PdLabelField[]> {
  for await (const page of client.getAllCursor('/api/v2/dealFields')) {
    for (const raw of page) {
      const field = readLabelField(raw)
      if (field) return [field]
    }
  }
  return []
}
```

- Что делает: из `/api/v2/dealFields` берёт системное поле с ключом `label` (или `label_ids`) и его варианты. Результат — список архива `deal_labels` из одного поля или пустой. Функцию вызывает `fetchAll` сущности `field` реестра (`entities.ts:549`). Поэтому опрос держит поле в том же часовом кэше описаний полей, что и пользовательские поля, и poll.ts не правился.
- Почему здесь: тикет, п. 1 и п. 3 — справочник «с описаниями полей раз в час»; файл `labels.ts` назван в «Where in code».
- Без него: справочника меток в CRM не было бы, а опрос читал бы `dealFields` лишний раз за каждый проход.
- Требование: [Что сделать, пп. 1, 3](../issues/24-deal-labels.md#что-сделать)
- Риски и пробелы test-ов: ключ поля (`label`) и вид вариантов (`id`, `label`, `color`) взяты из тикета; настоящий ответ Pipedrive не проверен — токена нет, пробный прогон (тикет 05) поле меток не снимает.

## 3. Удалённый в Pipedrive вариант — метка CRM удаляется

Code: `apps/api/src/pipedrive-sync/labels.ts:268-277` · key lines: 269, 271, 275
```ts
  for (const [optionId, labelId] of links) {
    if (options.has(optionId) && byId.has(labelId)) continue
    if (byId.has(labelId)) {
      await trx.deleteFrom('deal_label').where('id', '=', labelId).execute()
      byId.delete(labelId)
      report.deleted += 1
    }
    await unlinkOption(trx, optionId)
    links.delete(optionId)
  }
```

- Что делает: ссылка `deal_label`, чьего варианта больше нет в Pipedrive, уносит свою метку CRM; связи со сделками уходят каскадом (0050_deal_labels). Ссылка на метку, которой уже нет, снимается. Шаг идёт до создания новых меток, поэтому освобождённые места сразу доступны в пределе 100. Пустой список поля сюда не доходит: `syncLabelDictionary` выходит раньше (`if (!field) return total`).
- Почему здесь: решение владельца 2026-12-04 «всё как в Pipedrive, настройки 1:1»; правило удаления в тикете не записано — решено без владельца, в «Результате».
- Без него: удалённая в Pipedrive метка навсегда оставалась бы в справочнике CRM.
- Требование: [Что сделать, п. 1](../issues/24-deal-labels.md#что-сделать)
- Риски и пробелы test-ов: если Pipedrive при удалении варианта не меняет `update_time` сделок, связь снимет каскад — тест это и проверяет; ответ Pipedrive без поля меток справочник не трогает (тест «поля меток нет в ответе»).

## 4. Предел 100 меток в проекте

Code: `apps/api/src/pipedrive-sync/labels.ts:327-330` · key lines: 327, 328
```ts
    if (byId.size >= MAX_DEAL_LABELS_PER_PROJECT) {
      report.unmapped += 1
      continue
    }
```

- Что делает: новая метка заводится, только пока в проекте меньше 100 меток. Считаются все метки проекта, и чужие (метка лида) тоже: это предел API меток. Вариант сверх предела не ложится, и после транзакции открывается проблема `UNMAPPED_FIELD` поля `label` (не блокирующая). Вернулось в предел — проблема закрывается. Счёт идёт под той же рекомендательной блокировкой `deal_label:<проект>`, что у создания метки в API (`deal-labels.ts`).
- Почему здесь: тикет, п. 1 — «модель вне предела 100 меток — проблема `UNMAPPED_FIELD`».
- Без него: синхронизация завела бы больше меток, чем пускает API, и настройка меток показала бы справочник, который нельзя пополнить.
- Требование: [Что сделать, п. 1](../issues/24-deal-labels.md#что-сделать)
- Риски и пробелы test-ов: какие варианты ложатся при пределе — первые по порядку Pipedrive; другой выбор не рассматривался.

## 5. Метки на сделке — после записи сделки, в реестре

Code: `apps/api/src/pipedrive-sync/entities.ts:634-637` · key lines: 634, 636, 637
```ts
          const writes = await upsertDeal(dealCtx, raw)
          // Метки сделки — сразу после её записи (labels.ts): исход `labels`, если связи менялись.
          const labels = await writeDealLabels(ctx.db, raw, writes)
          return [...writes.map((w) => w.outcome), ...labels]
```

- Что делает: после записи сделки реестр приводит её метки к `label_ids`. `writeDealLabels` берёт итог `upsertDeal`: где копия записана или не изменилась, пишет метки; где копия ушла в корзину или перенесена, закрывает проблемы меток. Запись сделки зовут и загрузка, и досвязывание, и опрос, и перечитывание по id, и сверка. Поэтому poll.ts, reconcile.ts и load.ts не правились.
- Почему здесь: тикет, п. 3 — «вызов из записи сделки — через реестр `entities.ts`, `deals.ts` не правится». Отдельной сущности «после сделок» нет: ей понадобились бы свои вызовы в опросе, сверке, перечитывании и досвязывании. Это отступление от буквы тикета записано в «Результате» как решённое без владельца.
- Без него: метки ставила бы только первичная загрузка, а сделку, записанную досвязыванием или перечитыванием, метки догоняли бы в лучшем случае ночью.
- Требование: [Что сделать, п. 3](../issues/24-deal-labels.md#что-сделать)
- Риски и пробелы test-ов: ошибка записи меток одной записи (SQLSTATE 22, 23) попадает в `failed` той же сделки, хотя сама сделка уже записана; путь опроса проверен только тем, что поле меток лежит в часовом кэше (`prepareContext`), полный опрос с метками на `sync-fake.ts` не гонялся.

## 6. Состав меток сделки — как в Pipedrive, первые 20

Code: `apps/api/src/pipedrive-sync/labels.ts:430-468` · key lines: 431, 438, 448, 452, 460, 461, 462
```ts
  // Более новая версия сделки уже в CRM: её метки и её проблемы.
  if (new Date(deal.updated_at).getTime() > pd.updatedAt.getTime()) return false

  const links = await linkedIds(trx, 'deal_label')
  const wanted = new Set<string>()
  let pending = false
  for (const id of pd.labelIds) {
    const labelId = links.get(String(id))
    if (labelId === undefined) pending = true
    else wanted.add(labelId)
  }
  const ordered =
    wanted.size === 0
      ? []
      : await trx
          .selectFrom('deal_label')
          .select('id')
          .where('id', 'in', [...wanted])
          .orderBy('position')
          .orderBy('id')
          .execute()
  if (ordered.length < wanted.size) pending = true
  const keep = new Set(ordered.slice(0, MAX_LABELS_PER_DEAL).map((r) => r.id))

  const current = await trx
    .selectFrom('deal_label_link')
    .select('label_id')
    .where('deal_id', '=', deal.id)
    .execute()
  const present = new Set(current.map((r) => r.label_id))
  const remove = [...present].filter((id) => !keep.has(id))
  const add = [...keep].filter((id) => !present.has(id))
  if (remove.length > 0) {
    await trx
      .deleteFrom('deal_label_link')
      .where('deal_id', '=', deal.id)
      .where('label_id', 'in', remove)
      .execute()
  }
```

- Что делает: копия новее пришедшей версии не трогается. Иначе варианты сделки переводятся в метки проекта по ссылкам и сортируются по порядку справочника; остаются первые 20 (`MAX_LABELS_PER_DEAL` из `deals/labels.ts`). Лишние связи снимаются, недостающие ставятся, автор — ответственный сделки или первый администратор проекта (`firstAdmin`, теперь экспорт `leads.ts`). Больше 20 — `DEAL_LABEL_LIMIT`; метки нет в справочнике — `PENDING_LABEL`. Обе проблемы не блокирующие, обе закрываются, когда причины нет. Сверка переписывает сделки с открытыми проблемами — так метка, появившаяся в Pipedrive позже часового чтения описаний, всё же ставится.
- Почему здесь: тикет, п. 2 — «состав приводится к Pipedrive; больше 20 — первые 20 по порядку, проблема не блокирующая; автор — ответственный или первый администратор». Порядок «по справочнику», а не по `label_ids`, — как у объединения сделок (`merge/deal-registry.ts`); в тикете не записано.
- Без него: снятая в Pipedrive метка оставалась бы на сделке, опоздавшая старая версия возвращала бы её, а 21-я метка нарушила бы предел API.
- Требование: [Что сделать, п. 2](../issues/24-deal-labels.md#что-сделать), [Done when, пп. 1–2](../issues/24-deal-labels.md#done-when)
- Риски и пробелы test-ов: проблемы меток сделки, убранной в корзину перечитыванием по id (404), не закрываются — `trashLinked` в deals.ts знает только свои коды; записано в «Результате» как не закрытое.

## 7. Что сознательно не меняли

- `deals.ts`, `poll.ts`, `reconcile.ts`, `load.ts` и модель меток `apps/api/src/deal-labels/**` не правились.
- Вне «Where in code» — две строки: в `archive.ts` новый список `deal_labels`, в `leads.ts` слово `export` у `firstAdmin`.
- Миграции нет: права роли приложения на `deal_label` и `deal_label_link` уже даёт 0050.

## 8. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/labels.test.ts` — exit 0, 16 тестов (поддельный Pipedrive, настоящий PostgreSQL, запись ролью приложения через реестр).
- `pnpm vitest run` по `entities`, `archive`, `leads`, `load`, `poll`, `reconcile`, `deals`, `fields`, `probe`, `cli/pipedrive-sync` и `deal-labels/deal-labels.test.ts` — exit 0.
- 8 мутантов `labels.ts` в копии дерева (без снятия лишних, без проверки версии, без предела 20, без предела 100, без связывания по названию, без удаления ушедших вариантов, пустой список как поле без вариантов, запись неизменившейся строки) — каждый роняет `labels.test.ts`.
- `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. Почему опрос не читает `/api/v2/dealFields` ради меток каждые 10 минут?
   - Ответ: поле меток — список сущности `field`, а её списки опрос берёт из часового кэша описаний полей.
   - Строки: `apps/api/src/pipedrive-sync/labels.ts:111-121`
2. Метку сняли в Pipedrive, затем пришла опоздавшая старая версия сделки с этой меткой. Что будет в CRM?
   - Ответ: ничего — у копии `updated_at` новее версии, `setDealLabels` выходит до чтения меток.
   - Строки: `apps/api/src/pipedrive-sync/labels.ts:430-468`
3. Сделку записал проход досвязывания загрузки. Почему её метки ставятся без правки load.ts?
   - Ответ: метки пишет та же запись сделки в реестре сразу после `upsertDeal`, а досвязывание зовёт именно её.
   - Строки: `apps/api/src/pipedrive-sync/entities.ts:634-637`
