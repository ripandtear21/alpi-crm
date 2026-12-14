# Code story — crm-pipedrive-sync 24: Метки сделок из Pipedrive

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 24 · PR: - · Language: ru

## 1. Что было не так

Модель меток (`deal_label`, `deal_label_link`, тикеты `crm-pipedrive-look/41` и `42`) уже была в `main`, но синхронизация с Pipedrive меток не переносила. Варианты системного поля сделки «Мітка» не читались, а `label_ids` сделки отбрасывались. Пункт приёмки 14 эпика («метки старой сделки — те же, что в Pipedrive») был недостижим.
- Требование: [Что сделать](../issues/24-deal-labels.md#что-сделать)

## 2. Справочник — из того же ответа, что описания полей

Code: `apps/api/src/pipedrive-sync/entities.ts:545-554` · key lines: 547, 549, 552
```ts
    async fetchAll(client) {
      // Поле меток (тикет 24) — системное поле того же ответа dealFields: второй раз не читается.
      const dealSystem: unknown[] = []
      return {
        deal_fields: await fetchPdFields(client, 'deal', dealSystem),
        person_fields: await fetchPdFields(client, 'contact'),
        organization_fields: await fetchPdFields(client, 'organization'),
        deal_labels: labelFieldList(dealSystem),
      }
    },
```

- Что делает: `fetchPdFields` (fields.ts) теперь отдаёт в `dealSystem` описания системных полей того же ответа `/api/v2/dealFields`, а `labelFieldList` (labels.ts) берёт из них поле с ключом `label` или `label_ids`. Список архива `deal_labels` — одно поле или пусто. Это `fetchAll` сущности `field`, поэтому опрос держит поле меток в том же часовом кэше описаний полей, и poll.ts не правился.
- Почему здесь: тикет, п. 1 и п. 3 — справочник «с описаниями полей раз в час». Читать `dealFields` один раз требует ревью круга 1 (лишний запрос тратит лимит Pipedrive).
- Без него: справочника меток в CRM не было бы, а каждое чтение описаний тратило бы лишний обход `dealFields`.
- Требование: [Что сделать, пп. 1, 3](../issues/24-deal-labels.md#что-сделать)
- Риски и пробелы test-ов: ключ поля (`label`) и вид вариантов (`id`, `label`, `color`) взяты из тикета. Отдаёт ли Pipedrive системное поле меток с `include_fields=ui_visibility,important_fields` так же, как без него, не проверено: токена нет, пробный прогон (тикет 05) это поле не снимает.

## 3. Удалённый в Pipedrive вариант — метка CRM удаляется

Code: `apps/api/src/pipedrive-sync/labels.ts:324-333` · key lines: 325, 327, 331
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

- Что делает: ссылка `deal_label`, чьего варианта больше нет в Pipedrive, уносит свою метку CRM; связи со сделками уходят каскадом (0050_deal_labels). Ссылка на метку, которой уже нет, снимается. Шаг идёт до создания новых меток, поэтому освобождённые места сразу доступны в пределе 100. Пустой список поля сюда не доходит: `syncLabelDictionary` выходит раньше.
- Почему здесь: решение владельца 2026-12-04 «всё как в Pipedrive, настройки 1:1»; правило удаления в тикете не записано — решено без владельца, в «Результате».
- Без него: удалённая в Pipedrive метка навсегда оставалась бы в справочнике CRM.
- Требование: [Что сделать, п. 1](../issues/24-deal-labels.md#что-сделать)
- Риски и пробелы test-ов: ответ Pipedrive без поля меток справочник не трогает — это проверено тестом «поля меток нет в ответе».

## 4. Обмен названиями между вариантами — через временное название

Code: `apps/api/src/pipedrive-sync/labels.ts:280-300` · key lines: 285, 286, 294, 295, 296
```ts
  // Оставить только переименования, чьё название свободно или его держит другое такое же.
  for (let changed = true; changed; ) {
    changed = false
    for (const [id, key] of moves) {
      const holder = nameOwner.get(key)
      if (holder !== undefined && holder !== id && !moves.has(holder)) {
        moves.delete(id)
        changed = true
      }
    }
  }
  const wanted = new Set(moves.values())
  for (const id of moves.keys()) {
    const row = byId.get(id)
    if (!row || !wanted.has(row.name.toLowerCase())) continue
    const temp = swapName(id)
    await trx.updateTable('deal_label').set({ name: temp }).where('id', '=', id).execute()
    nameOwner.delete(row.name.toLowerCase())
    nameOwner.set(temp.toLowerCase(), id)
    row.name = temp
  }
```

- Что делает: `freeSwappedNames` собирает переименования по ссылкам (`moves`) и оставляет только те, чьё новое название свободно или занято другой меткой, которая тоже переименовывается. Повторяет, пока список меняется. Метка, чьё название нужно другой метке из списка, на время транзакции получает название `~<id метки>`; основной проход ставит окончательные названия.
- Почему здесь: находка 4 ревью круга 1 — при обмене названиями оба варианта навсегда уходили в `UNMAPPED_FIELD`, хотя связь ведётся по id варианта. Временное название `~<id>` в тикете не записано — решено без владельца.
- Без него: обмен А↔Б оставлял бы обе метки с прежними названиями. Без фильтра (строка 285) переименование, которое упирается в чужую метку или в метку лида, оставалось бы с временным названием `~<id>`.
- Требование: [Что сделать, п. 1](../issues/24-deal-labels.md#что-сделать)
- Риски и пробелы test-ов: проверены обмен двух вариантов и цепочка, упёршаяся в метку лида. Цикл из трёх и больше вариантов отдельным тестом не проверен, путь тот же.

## 5. Метка лида по названию не связывается; предел 100

Code: `apps/api/src/pipedrive-sync/labels.ts:372-389` · key lines: 376, 381, 386
```ts
    if (holder !== undefined) {
      const row = byId.get(holder)
      // Два варианта Pipedrive с одним названием (без учёта регистра) — второму метки нет. Метка
      // лида (leads.ts) ссылку не получает: её цвет и место задаёт тикет 17.
      if (!row || linkedLabels.has(holder) || isLeadLabel(row.name)) {
        report.unmapped += 1
        continue
      }
      // Метка CRM с тем же названием без ссылки — получает ссылку, а не дубль.
      await link(trx, 'deal_label', holder, option.id)
      linkedLabels.add(holder)
      await update(row, { name, color, position })
      continue
    }
    if (byId.size >= MAX_DEAL_LABELS_PER_PROJECT) {
      report.unmapped += 1
      continue
    }
```

- Что делает: вариант без ссылки, чьё название уже есть у метки CRM без ссылки, связывается с этой меткой — дубля нет. Исключение — метка лида `LEAD_LABEL_NAME` (leads.ts): такой вариант не ложится, после транзакции открывается проблема `UNMAPPED_FIELD` поля `label`. Новая метка заводится, только пока в проекте меньше 100 меток (считаются все, и метка лида), под той же рекомендательной блокировкой `deal_label:<проект>`, что у API.
- Почему здесь: тикет, п. 1 — «вне предела 100 меток — проблема `UNMAPPED_FIELD`». Исключение метки лида — находка 2 ревью круга 1: тикет 17 требует цвет `blue` и место последней. Выбор «проблема, а не своя метка» — решено без владельца: вторую метку с тем же названием не даёт уникальный индекс `deal_label_name_key`.
- Без него: вариант Pipedrive «Лід з Pipedrive» перекрашивал бы метку лидов, а его удаление в Pipedrive снимало бы её со сделок-лидов. Без предела синхронизация завела бы больше меток, чем пускает API.
- Требование: [Что сделать, п. 1](../issues/24-deal-labels.md#что-сделать)
- Риски и пробелы test-ов: метка лида узнаётся по названию (без учёта регистра); ссылки на неё нет и не будет.

## 6. Метки на сделке — после записи сделки, в реестре

Code: `apps/api/src/pipedrive-sync/entities.ts:637-640` · key lines: 637, 639, 640
```ts
          const writes = await upsertDeal(dealCtx, raw)
          // Метки сделки — сразу после её записи (labels.ts): исход `labels`, если связи менялись.
          const labels = await writeDealLabels(ctx.db, raw, writes)
          return [...writes.map((w) => w.outcome), ...labels]
```

- Что делает: после записи сделки реестр приводит её метки к `label_ids` в проекте, где копия записана или не изменилась. Запись сделки вызывают загрузка, досвязывание, опрос, перечитывание по id и сверка. Поэтому poll.ts, reconcile.ts и load.ts не правились.
- Почему здесь: тикет, п. 3 — «вызов из записи сделки — через реестр `entities.ts`». Отдельной сущности «после сделок» нет: ей понадобились бы свои вызовы в опросе, сверке, перечитывании и досвязывании. Отступление записано в «Результате» как решённое без владельца.
- Без него: метки ставила бы только первичная загрузка.
- Требование: [Что сделать, п. 3](../issues/24-deal-labels.md#что-сделать)
- Риски и пробелы test-ов: ошибка записи меток одной записи (SQLSTATE 22, 23) попадает в `failed` той же сделки, хотя сама сделка уже записана. Полный опрос с метками на `sync-fake.ts` не гонялся; проверено, что поле меток лежит в часовом кэше (`prepareContext`).

## 7. Состав меток сделки — как в Pipedrive, первые 20

Code: `apps/api/src/pipedrive-sync/labels.ts:487-525` · key lines: 488, 495, 505, 509, 517, 518, 519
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

- Что делает: копия новее пришедшей версии не трогается. Иначе варианты сделки переводятся в метки проекта по ссылкам и сортируются по порядку справочника; остаются первые 20 (`MAX_LABELS_PER_DEAL` из `deals/labels.ts`). Лишние связи снимаются, недостающие ставятся. Автор — ответственный сделки или первый администратор проекта (`firstAdmin`, теперь экспорт `leads.ts`). Больше 20 — `DEAL_LABEL_LIMIT`; метки нет в справочнике — `PENDING_LABEL`. Обе проблемы не блокирующие и закрываются, когда причины нет.
- Почему здесь: тикет, п. 2 — «состав приводится к Pipedrive; больше 20 — первые 20 по порядку, проблема не блокирующая; автор — ответственный или первый администратор». Порядок «по справочнику», а не по `label_ids`, в тикете не записан.
- Без него: снятая в Pipedrive метка оставалась бы на сделке, опоздавшая старая версия возвращала бы её, а 21-я метка нарушила бы предел API.
- Требование: [Что сделать, п. 2](../issues/24-deal-labels.md#что-сделать), [Done when, пп. 1–2](../issues/24-deal-labels.md#done-when)
- Риски и пробелы test-ов: метка, появившаяся в Pipedrive позже часового чтения описаний, встаёт только после ночной сверки (она переписывает сделки с открытой `PENDING_LABEL`).

## 8. Проблемы меток закрывает сама сделка, когда уходит

Code: `apps/api/src/pipedrive-sync/deals.ts:104-115` · key lines: 113, 114
```ts
/**
 * Проблемы сделки в проекте: закрываются, когда сделка записана, удалена или слита. Проблемы меток
 * (тикет 24) — тоже: запись меток после записи сделки (labels.ts) открывает их снова, если нужно.
 */
const DEAL_ISSUE_CODES = [
  OPEN_DEAL_CONFLICT,
  UNKNOWN_CURRENCY,
  NO_CONTACT,
  PENDING_LINK,
  DEAL_LABEL_LIMIT,
  PENDING_LABEL,
] as const
```

- Что делает: коды меток лежат в `issues.ts` и входят в список кодов сделки. Поэтому их закрывают все пути, где копия сделки уходит из проекта: удаление и перенос (`retireIn`), удаление по 404 при перечитывании (`trashLinked`), объединение в Pipedrive (`mergeLinked`). Запись сделки тоже их закрывает, а запись меток сразу после неё открывает снова, если причина осталась.
- Почему здесь: находка 1 ревью круга 1 и правило волны 6 — «проблемы в проекте без копии не оставлять навсегда». Сверка сделку, ушедшую по 404 или объединению, уже не перечитывает. Бриф волны 9 разрешает маленькую правку общего файла; коды — в `issues.ts`, чтобы deals.ts не импортировал labels.ts (тот уже зависит от deals.ts и leads.ts).
- Без него: `PENDING_LABEL` и `DEAL_LABEL_LIMIT` удалённой или слитой сделки оставались бы открытыми навсегда.
- Требование: [Что сделать, п. 2](../issues/24-deal-labels.md#что-сделать)
- Риски и пробелы test-ов: оба пути проверены тестом «сделка ушла из CRM без записи»; мутанты закрытия в `retireIn` и в `mergeLinked` роняют каждый свою проверку.

## 9. Что сознательно не меняли

- `poll.ts`, `reconcile.ts`, `load.ts` и модель меток `apps/api/src/deal-labels/**` не правились.
- Вне «Where in code» — маленькие правки общих файлов: `archive.ts` (список `deal_labels`), `leads.ts` (`export` у `firstAdmin`), `fields.ts` (необязательный параметр `system` у `fetchPdFields`), `issues.ts` (два кода), `deals.ts` (два кода в `DEAL_ISSUE_CODES`).
- Миграции нет: права роли приложения на `deal_label` и `deal_label_link` уже даёт 0050.

## 10. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/labels.test.ts` — exit 0, 19 тестов (поддельный Pipedrive, настоящий PostgreSQL, запись ролью приложения через реестр).
- `pnpm vitest run` по `deals`, `poll`, `reconcile`, `leads`, `load`, `entities`, `fields`, `deal-products`, `issues`, `cli/pipedrive-sync` — exit 0.
- Мутанты в копии дерева роняют `labels.test.ts`. Круг 0 — 8 мутантов `labels.ts`. Круг 1 — 8 мутантов: два кода меток в `DEAL_ISSUE_CODES`, закрытие в `retireIn`, закрытие в `mergeLinked`, исключение метки лида, вызов `freeSwappedNames`, фильтр переименований, сбор системных полей в `fetchPdFields`.
- `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. Почему вариант Pipedrive «Лід з Pipedrive» не получает метку в проекте, где есть метка лидов, и почему нельзя завести ему свою?
   - Ответ: метку лида связывание по названию пропускает (её цвет и место — тикет 17), а вторую метку с тем же названием не пускает уникальный индекс без учёта регистра; вариант уходит в `UNMAPPED_FIELD`.
   - Строки: `apps/api/src/pipedrive-sync/labels.ts:372-389`
2. Варианты А и Б обменялись названиями. Почему ни одна метка не остаётся с временным названием `~<id>`?
   - Ответ: временное название получает только метка, чьё название нужно другому переименованию из оставшихся после фильтра; каждое оставшееся переименование своё название получит, потому что его держит только такое же переименование.
   - Строки: `apps/api/src/pipedrive-sync/labels.ts:280-300`
3. Сделку удалили в Pipedrive, перечитывание получило 404. Кто закрывает её `PENDING_LABEL`?
   - Ответ: `trashLinked` → `retireIn` → `resolveDealIssues` закрывает все коды `DEAL_ISSUE_CODES`, а коды меток теперь в этом списке.
   - Строки: `apps/api/src/pipedrive-sync/deals.ts:104-115`
