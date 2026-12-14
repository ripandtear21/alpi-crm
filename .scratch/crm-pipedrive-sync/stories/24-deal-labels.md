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

Code: `apps/api/src/pipedrive-sync/labels.ts:332-341` · key lines: 333, 335, 339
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

Code: `apps/api/src/pipedrive-sync/labels.ts:287-308` · key lines: 292, 293, 301, 302, 303, 308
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
  return new Map([...moves].map(([id, key]) => [key, id]))
```

- Что делает: `freeSwappedNames` собирает переименования по ссылкам (`moves`) и оставляет только те, чьё новое название свободно или занято другой меткой, которая тоже переименовывается. Повторяет, пока список меняется. Переименование в название метки лида в список не попадает вовсе. Метка, чьё название нужно другой метке из списка, на время транзакции получает название `~<id метки>`. Функция возвращает закреплённые названия: новое название → метка, которая его получит; основной проход (раздел 5) отдаёт такое название только ей.
- Почему здесь: находка 4 ревью круга 1 — при обмене названиями оба варианта навсегда уходили в `UNMAPPED_FIELD`, хотя связь ведётся по id варианта. Находка 2 ревью круга 2 — новый вариант с тем же названием, стоящий в списке раньше, занимал его, и метка оставалась с `~<id>` навсегда. Ревью предлагало вернуть прежнее название; в его же сценарии прежнее название уже у партнёра по обмену, поэтому название закрепляется заранее — решено без владельца, в «Результате».
- Без него: обмен А↔Б оставлял бы обе метки с прежними названиями. Без фильтра (строка 292) переименование, которое упирается в чужую метку, оставалось бы с временным названием `~<id>`; без возврата закреплённых названий (строка 308) — то же при новом варианте с таким названием.
- Требование: [Что сделать, п. 1](../issues/24-deal-labels.md#что-сделать)
- Риски и пробелы test-ов: проверены обмен двух вариантов, обмен с новым вариантом раньше в списке и цепочка, упёршаяся в название метки лида (в проекте с меткой лида и без неё). Цикл из трёх и больше вариантов отдельным тестом не проверен, путь тот же.

## 5. Название метки лида не занимается; закреплённые названия; предел 100

Code: `apps/api/src/pipedrive-sync/labels.ts:372-406` · key lines: 373, 379, 386, 393, 403
```ts
    // Название закреплено за переименованием другой метки (обмен названиями) — не для этого варианта.
    const taken = reserved.has(key) && reserved.get(key) !== links.get(String(option.id))
    const labelId = links.get(String(option.id))
    const own = labelId === undefined ? undefined : byId.get(labelId)
    if (own) {
      // Название занято другой меткой, закреплено за переименованием другой или это название
      // метки лида — прежнее название остаётся, проблема поля.
      const free = !isLeadLabel(name) && !taken && (holder === undefined || holder === own.id)
      if (!free) report.unmapped += 1
      await update(own, { name: free ? name : own.name, color, position })
      continue
    }
    // Метки с названием метки лида синхронизация не заводит и не связывает: её заводит запись лида
    // (leads.ts, тикет 17) — своим цветом и последней. Справочник пишется раньше лидов.
    if (isLeadLabel(name) || taken) {
      report.unmapped += 1
      continue
    }
    if (holder !== undefined) {
      const row = byId.get(holder)
      // Два варианта Pipedrive с одним названием (без учёта регистра) — второму метки нет.
      if (!row || linkedLabels.has(holder)) {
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

- Что делает: название метки лида `LEAD_LABEL_NAME` (leads.ts, без учёта регистра) синхронизация меток не занимает никогда. Связанная метка в него не переименовывается (строка 379). Вариант без ссылки с таким названием не связывается с меткой и не заводит свою (строка 386) — и когда метка лида уже есть, и когда её ещё нет. После транзакции открывается проблема `UNMAPPED_FIELD` поля `label`. Название, закреплённое за обменом другой метки, этому варианту тоже не достаётся. Остальной вариант без ссылки, чьё название уже есть у метки CRM без ссылки, связывается с ней — дубля нет. Новая метка заводится, только пока в проекте меньше 100 меток, под той же рекомендательной блокировкой `deal_label:<проект>`, что у API.
- Почему здесь: тикет 17 требует для метки лида цвет `blue` и место последней. Находка 2 ревью круга 1 — связывание по названию с уже заведённой меткой лида. Находка 1 ревью круга 2 — при загрузке справочник (сущность `field`) пишется раньше лидов, поэтому вариант «Лід з Pipedrive» заводил связанную метку своего цвета, лид находил её по названию (`attachLeadLabel`), а удаление варианта снимало её с лидов. Выбор «проблема, а не своя метка» — решено без владельца: вторую метку с тем же названием не даёт уникальный индекс `deal_label_name_key`. Предел 100 — тикет, п. 1.
- Без него: вариант Pipedrive «Лід з Pipedrive» перекрашивал бы метку лидов, а его удаление в Pipedrive снимало бы её со сделок-лидов. Без `taken` новый вариант раньше в списке забирал бы название обмена. Без предела синхронизация завела бы больше меток, чем пускает API.
- Требование: [Что сделать, п. 1](../issues/24-deal-labels.md#что-сделать)
- Риски и пробелы test-ов: метка лида узнаётся по названию (без учёта регистра); ссылки на неё нет и не будет. Тест «справочник записан раньше лида» идёт без заранее заведённой метки лида: она появляется из записи настоящего лида через реестр.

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

Code: `apps/api/src/pipedrive-sync/labels.ts:504-542` · key lines: 505, 512, 522, 526, 534, 535, 536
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

- `pnpm vitest run apps/api/src/pipedrive-sync/labels.test.ts` — exit 0, 21 тест (поддельный Pipedrive, настоящий PostgreSQL, запись ролью приложения через реестр).
- `pnpm vitest run` по `deals`, `poll`, `reconcile`, `leads`, `load`, `entities`, `fields`, `deal-products`, `issues`, `cli/pipedrive-sync` — exit 0.
- Мутанты в копии дерева роняют `labels.test.ts`. Круг 0 — 8 мутантов `labels.ts`. Круг 1 — 8 мутантов: два кода меток в `DEAL_ISSUE_CODES`, закрытие в `retireIn`, закрытие в `mergeLinked`, исключение метки лида, вызов `freeSwappedNames`, фильтр переименований, сбор системных полей в `fetchPdFields`. Круг 2 — 4 мутанта: проверка названия метки лида у варианта без ссылки, у связанной метки и в `freeSwappedNames`, проверка закреплённого названия (`taken`).
- `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. При загрузке метки лида в проекте ещё нет, а в Pipedrive есть вариант «Лід з Pipedrive». Почему синхронизация не заводит ему метку?
   - Ответ: справочник пишется раньше лидов; заведённую вариантом метку лид нашёл бы по названию, и она пришла бы с цветом и местом Pipedrive, а удаление варианта сняло бы её с лидов. Поэтому название метки лида синхронизация меток не занимает, вариант уходит в `UNMAPPED_FIELD`, а метку заводит запись лида.
   - Строки: `apps/api/src/pipedrive-sync/labels.ts:372-406`
2. Варианты А и Б обменялись названиями, а новый вариант с названием А стоит в списке раньше Б. Почему ни одна метка не остаётся с временным названием `~<id>`?
   - Ответ: временное название получает только метка, чьё название нужно другому переименованию из оставшихся после фильтра, а названия этих переименований закреплены за ними: новый вариант название А не получает и уходит в `UNMAPPED_FIELD`.
   - Строки: `apps/api/src/pipedrive-sync/labels.ts:287-308`
3. Сделку удалили в Pipedrive, перечитывание получило 404. Кто закрывает её `PENDING_LABEL`?
   - Ответ: `trashLinked` → `retireIn` → `resolveDealIssues` закрывает все коды `DEAL_ISSUE_CODES`, а коды меток теперь в этом списке.
   - Строки: `apps/api/src/pipedrive-sync/deals.ts:104-115`

## 11. Что нашёл review и что осталось

> NARROW: VERIFIED
>
> Узкий круг проверки на голове 4525c3a4 (код — 65f68d01). Оба исправления круга 2 работают, новых дефектов в diff 3c217e98..65f68d01 нет.
>
> - Метка лида «Лід з Pipedrive»: синхронизация не берёт её название ни в одном пути — переименование (labels.ts:379), связывание варианта без ссылки (:386), обмен названиями (:283). Новый тест «справочник записан раньше лида» повторяет реальный порядок загрузки.
> - Обмен названиями: freeSwappedNames резервирует названия переименований (labels.ts:308), основной проход не отдаёт их другим вариантам (:373). Временное название ~<id> после коммита не остаётся.
> - Evidence и Code story указывают на 65f68d01; story-check --head 4525c3a4 — exit 0.
>
> Мутанты (в копии дерева): lead-nonown, lead-free, lead-swap, taken — каждый роняет свой тест (exit 1).
>
> Consider [low]: вариант Pipedrive с названием «Лід з Pipedrive» навсегда остаётся в UNMAPPED_FIELD, его сделки — в PENDING_LABEL. Это решение без владельца, записано в «Результат»; уйдёт владельцу на подтверждение.
>
> Ran: pnpm lint — 0; pnpm typecheck — 0; pnpm vitest run labels, leads, entities — 0 (39 тестов); мутанты — 4 × exit 1; story-check — 0.
