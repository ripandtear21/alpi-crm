# Code story — crm-pipedrive-sync 17: Лиды Pipedrive (Leads Inbox)

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 17 · PR: - · Language: ru

## 1. Что было не так

Лиды Pipedrive (около 9,7 тыс., Leads Inbox) в CRM не переносились: в реестре первичной загрузки (тикет 15) не было ни сущности, ни списков архива для них. Сущности «лид» в CRM нет — лид должен стать сделкой; архивные лиды по решению владельца остаются только в архиве JSON. Заметки лида (тикет 14) уже искали сделку по ссылке `lead`, но писать её было некому.
- Требование: [Что сделать](../issues/17-leads.md#что-сделать)

## 2. Основная воронка ALPI и её первый этап

Code: `apps/api/src/pipedrive-sync/leads.ts:257-276` · key lines: 260, 261, 266, 267, 268, 269, 270, 272
```ts
export async function mainStage(
  trx: Transaction<Database>,
): Promise<{ pipelineId: string; stageId: string } | null> {
  const pipelines = [...(await linkedIds(trx, 'pipeline')).values()]
  if (pipelines.length === 0) return null
  const row = await trx
    .selectFrom('pipeline as p')
    .innerJoin('stage as s', 's.pipeline_id', 'p.id')
    .select(['p.id as pipelineId', 's.id as stageId'])
    .where('p.id', 'in', pipelines)
    .where('p.archived_at', 'is', null)
    .where('p.is_upsell', '=', false)
    .where('s.deleted_at', 'is', null)
    .orderBy('p.position')
    .orderBy('p.id')
    .orderBy('s.position')
    .orderBy('s.id')
    .executeTakeFirst()
  return row ?? null
}
```

- Что делает: среди воронок проекта, пришедших из Pipedrive (ссылка `pipeline`), не архивных и не допродажных, берёт первую по порядку Pipedrive (`order_nr` справочник пишет в `position`), в ней — первый живой этап. Нет ни одной — null: лид получает блокирующую PENDING_LINK.
- Почему здесь: тикет, п. 1 и `spec.md`, «Воронка лидов» — у лида Pipedrive воронки нет, лиды идут на первый этап основной воронки ALPI. Что такое «основная воронка», не записано: выбор «первая по порядку Pipedrive» — решение без владельца, в «Результат» тикета.
- Без него: лиду некуда встать — у сделки CRM воронка и этап обязательны.
- Требование: [Что сделать, п. 1](../issues/17-leads.md#что-сделать)
- Риски и пробелы test-ов: в тесте основная воронка — Pipedrive 4 с `order_nr` 1, вторая — 1 с `order_nr` 2, этапы основной перечислены не по порядку; мутанты порядка воронок и этапов красные. Архивная и допродажная основная воронка (лид идёт во вторую) и удалённый первый этап (следующий живой) — в тесте «основная воронка»; мутанты этих трёх условий красные.

## 3. Правило одной открытой сделки: лид ждёт

Code: `apps/api/src/pipedrive-sync/leads.ts:414-422` · key lines: 416, 417, 418, 419
```ts
  // Другая открытая сделка контакта в воронке (deal_one_open_per_contact): лид её не вытесняет.
  // OPEN_DEAL_CONFLICT закрывает только состоявшаяся запись.
  if (target !== null && contactId !== null) {
    const rival = await openRival(trx, target.pipelineId, contactId, row?.id ?? null)
    if (rival) {
      issues.raise.push({ ...key(OPEN_DEAL_CONFLICT), blocking: true })
      blocked = true
    }
  }
```

- Что делает: у контакта в той же воронке уже есть живая открытая не архивная сделка (`openRival` из `deals.ts`) — лид не пишется, у него блокирующая `OPEN_DEAL_CONFLICT` (сущность `lead`, ключ — id лида). Проверка идёт до первой записи: заблокированный лид не заводит участие ответственному.
- Почему здесь: тикет, п. 4 — «правило одной открытой сделки — как в тикете 11». Что лид не вытесняет сделку (в отличие от пары сделок тикета 11, где открыта последняя изменённая) — решение без владельца: `deals.ts` сделку-лид тоже не вытесняет (у неё нет ссылки `deal`), и обратное вытеснение сделкой-лидом оставило бы сделку Pipedrive в архиве CRM без пути назад.
- Без него: вставка второй открытой сделки упала бы на индексе `deal_one_open_per_contact` (ошибка 23505 вместо проблемы).
- Требование: [Что сделать, п. 4](../issues/17-leads.md#что-сделать)
- Риски и пробелы test-ов: тест — контакт с открытой сделкой Pipedrive; два лида одного контакта (первый записанный выигрывает) тестом не проверены.

## 4. Ссылка `lead`, версия в `updated_at`, метка

Code: `apps/api/src/pipedrive-sync/leads.ts:484-492` · key lines: 486, 487, 489, 490
```ts
    id = inserted.id
    // Ссылки нет — создаётся; ведёт на стёртую очисткой корзины сделку — переводится.
    await relink(trx, 'lead', id, pd.pipedriveId)
    await trx.updateTable('deal').set({ updated_at: pd.updatedAt }).where('id', '=', id).execute()
  }
  await attachLeadLabel(trx, projectId, id, owner.ownerId)
  await writeUnmappedSection(trx, ENTITY, pd.pipedriveId, STANDARD_FIELDS_KEY, pd.unmapped)
  issues.resolve.push(key(OPEN_DEAL_CONFLICT))
  return { id, outcome: row ? 'updated' : 'created' }
```

- Что делает: новая сделка-лид связывается ссылкой `lead` (id лида — uuid) и получает версию — `update_time` лида — в `updated_at` отдельным UPDATE (вставлять `updated_at` роли приложения нельзя). Затем метка «Лід з Pipedrive» (заводится в справочнике проекта, если её нет; автор связи — ответственный или первый администратор) и стандартные поля лида без места в сделке — в `pipedrive_unmapped` лида.
- Почему здесь: тикет, п. 1 (метка, автор — как у тикета 24) и п. 2 (ссылка `lead`, чтобы повтор не создавал дубль). Почему версия не через `applySourceTimes`: функция базы `pipedrive_apply_source_times` (0059) принимает только запись со ссылкой `deal`; в транзакции синхронизации триггер `deal_touch` `updated_at` не сдвигает, и право на UPDATE этого столбца у роли есть (0010).
- Без него: повтор создавал бы вторую сделку; без версии каждая следующая запись лида либо переписывала бы сделку, либо (с временем записи вместо времени Pipedrive) пропускала бы изменения, сделанные в Pipedrive между выгрузкой архива и записью.
- Требование: [Что сделать, п. 1–2](../issues/17-leads.md#что-сделать)
- Риски и пробелы test-ов: `created_at` сделки-лида — время записи, `add_time` лида лежит в `pipedrive_unmapped` (долг в «Результат»: нужна миграция функции времени). Мутант без записи версии красный (тест сверяет `updated_at` с `update_time`).

## 5. Архив и удаление лида — корзина, а не запись

Code: `apps/api/src/pipedrive-sync/leads.ts:500-525` · key lines: 508, 509, 513, 514, 522
```ts
async function retireIn(
  db: Kysely<Database>,
  projectId: string,
  pipedriveId: string,
  updatedAt: Date | null,
): Promise<LeadWrite> {
  return withSyncProject(db, projectId, async (trx) => {
    const row = await leadRow(trx, pipedriveId)
    if (row && updatedAt !== null && isNewer(row.updated_at, updatedAt)) {
      return { projectId, id: row.id, outcome: 'unchanged' }
    }
    let outcome: LeadOutcome = 'skipped'
    if (row) {
      outcome = (await trashRow(trx, 'deal', row.id)) ? 'trashed' : 'unchanged'
      if (updatedAt !== null && isNewer(updatedAt, row.updated_at)) {
        await trx
          .updateTable('deal')
          .set({ updated_at: updatedAt })
          .where('id', '=', row.id)
          .execute()
      }
    }
    await resolveLeadIssues(trx, pipedriveId)
    return { projectId, id: row?.id ?? null, outcome }
  })
}
```

- Что делает: архивный лид (`upsertLead`) и удалённый лид (`trashLinked`, в том числе превращённый в сделку — Pipedrive при этом лид удаляет) не пишутся: записанная раньше сделка-лид уходит в корзину с временем Pipedrive, проблемы лида закрываются. Копия новее этой версии не трогается; более старая живая версия копию из корзины не вернёт.
- Почему здесь: тикет, п. 2 («сделка-лид уходит в корзину») и п. 3 («архивные лиды в CRM не пишутся»); решение владельца по В4 — удалённое в корзину, не стирать.
- Без него: после превращения лида сделка-лид оставалась бы открытой, и сделка Pipedrive того же контакта навсегда упиралась бы в неё (`OPEN_DEAL_CONFLICT`).
- Требование: [Что сделать, п. 2–3](../issues/17-leads.md#что-сделать)
- Риски и пробелы test-ов: кто зовёт `trashLinked`, решает тикет 16 (сверка, вебхук). Если сделка из лида записана раньше удаления лида, она блокируется и проходит повтором той же версии после `trashLinked` — так в тесте; в сверке тикета 16 нужен этот порядок, иначе сделка ждёт следующей сверки.

## 6. Лиды в реестре — после сделок

Code: `apps/api/src/pipedrive-sync/entities.ts:595-609` · key lines: 595, 596, 597, 599, 602, 603, 604, 609
```ts
    name: 'lead',
    linkTypes: ['lead'],
    lists: ['leads', 'archived_leads'],
    needs: ['users', 'deal_fields', 'leads', 'archived_leads'],
    cursorList: 'leads',
    // Досвязывание (load.ts) ведёт записи по числовым id, а id лида — uuid: лид, ждущий
    // контакт (PENDING_LINK), допишет опрос или сверка (тикет 16).
    issueEntity: null,
    fetchAll: async (client) => ({
      leads: await fetchLeads(client),
      archived_leads: await fetchArchivedLeads(client),
    }),
    // Архивные — без updated_since: их опрос не читает, лид, ушедший в архив, догоняет сверка
    // (полный список, тикет 16).
    fetchChanged: async (client, since) => ({ leads: await fetchLeads(client, v2Since(since)) }),
```

- Что делает: сущность `lead` стоит сразу после `deal` — до задач и заметок, чтобы заметка лида нашла сделку-лид. Первичная загрузка выгружает оба списка в архив (`leads`, `archived_leads` добавлены в `archive.ts`), опрос — только активные с `updated_since`. Запись — в проект по умолчанию; он вне загрузки — `outside`.
- Почему здесь: тикет, п. 5 — «добавить сущность в реестр `entities.ts` после сделок»; общий бриф волны — порядок зависимостей. `issueEntity: null`: досвязывание `load.ts` работает с числовыми id, а у лида uuid — решение этого тикета.
- Без него: загрузка и опрос лидов не видели бы.
- Требование: [Что сделать, п. 5](../issues/17-leads.md#что-сделать)
- Риски и пробелы test-ов: формат `updated_since` у `/v1/leads` (RFC 3339) и вид пользовательских полей лида v1 взяты из документации, настоящий ответ не проверен. Ошибка записи одного лида попадает в итог с его uuid (`failed`), поэтому тип id в `EntityResult` и `failedRecords` (`load.ts`) — `number | string`.

## 7. Что сознательно не меняли

- `deals.ts`: только экспорт `linkedParty`, `openRival`, `calendarDate`; сделку-лид модуль сделок по-прежнему считает сделкой не из Pipedrive и не вытесняет.
- `fields.ts`: `mapCustomValues` получил необязательный `unmappedAs` — куда писать `pipedrive_unmapped` для записи без числового id; остальное поведение то же.
- Миграции нет: время создания сделки-лида из Pipedrive ждёт миграции функции `pipedrive_apply_source_times` (номера в волне не было).
- Лид без персоны — `NO_CONTACT` без контакта-заглушки; решения без владельца перечислены в «Результат» тикета.

## 8. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/leads.test.ts` — exit 0, 10 тестов.
- `pnpm vitest run apps/api/src/pipedrive-sync/leads.test.ts apps/api/src/pipedrive-sync/entities.test.ts` — exit 0, 17 тестов.
- `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts apps/api/src/pipedrive-sync/fields.test.ts apps/api/src/pipedrive-sync/archive.test.ts apps/api/src/pipedrive-sync/load.test.ts` — exit 0, 96 тестов; `apps/api/src/cli/pipedrive-sync.test.ts` — exit 0, 14 тестов.
- Мутанты `leads.ts` (10): порядок воронок и этапов, автор метки без ответственного, отсечение старой версии, проверка валюты, соперница, запись версии, корзина не новее копии, корзина, архивный лид — все красные. Второй круг (6): без условий «воронка не в архиве», «не допродажная», «этап не удалён» (по одному и все три), без закрытия NO_CONTACT и PENDING_LINK при записи — все красные.
- `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. Почему версия лида пишется в `deal.updated_at` отдельным UPDATE, а не через `applySourceTimes`, как у сделок?
   - Ответ: функция базы принимает время только у записи со ссылкой `deal`, у сделки-лида ссылка `lead`; вставить `updated_at` роль не может, а обновить может, и в транзакции синхронизации триггер его не сдвигает.
   - Строки: `apps/api/src/pipedrive-sync/leads.ts:484-492`
2. Сделка из превращённого лида пришла раньше, чем удаление лида. Что с ней будет и что её пропустит?
   - Ответ: она упрётся в открытую сделку-лид того же контакта и получит `OPEN_DEAL_CONFLICT`; после `trashLinked` (сделка-лид в корзине) повтор той же версии сделки её запишет.
   - Строки: `apps/api/src/pipedrive-sync/leads.ts:500-525`
3. Почему у сущности `lead` в реестре `issueEntity: null`, хотя лид может ждать контакт?
   - Ответ: досвязывание первичной загрузки ищет записи по числовым id, а id лида — uuid; ждущий лид допишет опрос или сверка.
   - Строки: `apps/api/src/pipedrive-sync/entities.ts:595-609`

## 9. Что нашёл review и что осталось

> NARROW: VERIFIED
>
> Узкий круг (86d129fa..1eb46b08): дельта — только `apps/api/src/pipedrive-sync/leads.test.ts` и файл тикета (хэши evidence a4816819 → 9315cf3f); `leads.ts` и `users.ts` не менялись.
>
> - UNKNOWN_USER: тест берёт пользователя 699 (`PD_UNMATCHED`, `leads.test.ts:34`), до записи лида открытых проблем нет (`:512`); мутант `users.ts:342-348` (без открытия проблемы в `ensureOwner`) красный.
> - PENDING_LINK: персона 999 приходит в CRM через `upsertContact`, сделка-лид получает её контакт (`leads.test.ts:536-545`); мутант `leads.ts:411` (без закрытия PENDING_LINK) красный.
>
> Act on: ничего.
>
> Проверено: `pnpm lint` exit 0, `pnpm typecheck` exit 0, `pnpm vitest run apps/api/src/pipedrive-sync/leads.test.ts` exit 0 (10/10), оба мутанта exit 1, `story-check --head 1eb46b08` exit 0, evidence-коммит 9315cf3f в ветке, `apps/` после него не менялся.
> Не удалось проверить: полный `pnpm test` локально — только CI по правилу владельца.
