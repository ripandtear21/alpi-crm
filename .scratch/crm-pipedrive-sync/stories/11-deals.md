# Code story — crm-pipedrive-sync 11: Сделки: запись 1:1 с датами Pipedrive, правила CRM как проблемы синхронизации

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 11 · PR: - · Language: ru

## 1. Что было не так

Синхронизация уже переносила пользователей, справочники, поля, организации и контакты, но не сделки — главное, ради чего менеджеры переходят из Pipedrive. Сделка должна лечь 1:1, со временем Pipedrive, в проект маршрута своей воронки, а правила CRM (одна открытая сделка контакта в воронке, валюты EUR/UAH/USD, контакт обязателен) — стать проблемами синхронизации, а не частичной записью.
- Требование: [Что сделать](../issues/11-deals.md#что-сделать)

## 2. Проект — по маршруту, устаревшая версия ничего не пишет

Code: `apps/api/src/pipedrive-sync/deals.ts:878-900` · key lines: 881, 883, 897
```ts
export async function upsertDeal(ctx: DealSyncContext, raw: unknown): Promise<DealWrite[]> {
  const pd = toDeal(raw)
  if (pd.deleted) return deleteDeal(ctx.db, pd)
  const route = await findRoute(ctx.db, pd.pipelinePipedriveId)
  if (!route) {
    await raiseIssue(ctx.db, { ...dealKey(null, pd.pipedriveId, NO_ROUTE), blocking: true })
    return [{ projectId: null, id: null, outcome: 'blocked' }]
  }
  await resolveIssue(ctx.db, dealKey(null, pd.pipedriveId, NO_ROUTE))
  const { projectId } = route

  // Копии в других проектах (сделку переносили между проектами). Версия не новее одной из них
  // — устаревшая: в проекте маршрута не пишется, иначе две копии были бы живыми.
  const others: { projectId: string; row: DealRow }[] = []
  for (const other of (await dealCopies(ctx.db, pd.pipedriveId)).keys()) {
    if (other === projectId) continue
    const row = await copyRow(ctx.db, other, pd.pipedriveId)
    if (row) others.push({ projectId: other, row })
  }
  if (others.some((o) => !isNewer(pd.updatedAt, o.row.updated_at))) {
    const own = await copyRow(ctx.db, projectId, pd.pipedriveId)
    return [{ projectId, id: own?.id ?? null, outcome: 'unchanged' }]
  }
```

- Что делает: удалённую в Pipedrive сделку отдаёт `deleteDeal`; иначе находит маршрут воронки. Маршрута нет — проблема аккаунта `NO_ROUTE`, ничего не пишется. Есть копии сделки в других проектах (сделку переносили), и одна из них не старше пришедшей версии — версия устаревшая, в проекте маршрута копия не заводится.
- Почему здесь: тикет, п. 1 и 4 — проект по маршруту, перенос между проектами; проект выбирает модуль, а не вызывающий (урок ревью тикета 09: запись не принимает «голые» id проектов, дающие право на участие). Проверка устаревшей версии — решение без владельца, записано в «Результате» тикета.
- Без него: опоздавшая старая версия сделки, уже перенесённой во «Франч», завела бы вторую живую копию в ALPI.
- Требование: [Что сделать, п. 1, 4](../issues/11-deals.md#что-сделать)
- Риски и пробелы test-ов: копии читаются по транзакции на проект на каждую сделку (`shortcut:` у `dealCopies`) — скорость первичной загрузки не проверялась.

## 3. Вторая открытая сделка: открыта последняя изменённая

Code: `apps/api/src/pipedrive-sync/deals.ts:611-618` · key lines: 615, 616, 617
```ts
function laterThan(
  pd: PdDeal,
  rival: { updated_at: Date | string; pipedriveId: number | undefined },
): boolean {
  if (rival.pipedriveId === undefined) return false
  if (sameTime(pd.updatedAt, rival.updated_at)) return pd.pipedriveId > rival.pipedriveId
  return isNewer(pd.updatedAt, rival.updated_at)
}
```

- Что делает: решает, изменена ли пришедшая сделка позже открытой соперницы того же контакта в той же воронке. Равное время — больший id Pipedrive, чтобы итог не зависел от порядка прохода. Сделку без ссылки Pipedrive (созданную в CRM) синхронизация не вытесняет.
- Почему здесь: В12, вариант (а) — «пишется последняя изменённая, остальные — блокирующая проблема» (`spec.md`, решения владельца 2026-12-04). Правило равного времени — решение без владельца.
- Без него: первичная загрузка идёт по возрастанию `update_time`, и в CRM осталась бы открытой самая старая сделка, а не последняя.
- Требование: [Что сделать, п. 3](../issues/11-deals.md#что-сделать)
- Риски и пробелы test-ов: равное `update_time` тестом не проверено.

## 4. Проигравшая — в архив CRM с блокирующей проблемой

Code: `apps/api/src/pipedrive-sync/deals.ts:765-781` · key lines: 766, 768, 774, 777
```ts
  const resolved = await check(trx, projectId, pd, row, ctx.noContact ?? NO_CONTACT_MODE, issues)
  if (resolved === null) return { id: row?.id ?? null, outcome: 'blocked' }
  const owner = await resolveOwner(trx, projectId, pd.ownerPipedriveId, ctx.users, issues)
  if (owner.blocked) return { id: row?.id ?? null, outcome: 'blocked' }

  // Сделка изменена позже соперницы: соперница — в архив CRM с блокирующей проблемой (В12).
  if (resolved.rival) {
    await trx
      .updateTable('deal')
      .set({ archived_at: sql`now()` })
      .where('id', '=', resolved.rival.id)
      .execute()
    issues.raise.push({
      ...dealKey(projectId, resolved.rival.pipedriveId, OPEN_DEAL_CONFLICT),
      blocking: true,
    })
  }
```

- Что делает: сначала все проверки без записи (`check`) и ответственный; любая блокирующая проблема — сделка не тронута, соседняя тоже. Если пришедшая сделка позже соперницы, соперница уходит в архив CRM и получает `OPEN_DEAL_CONFLICT` (блокирующую).
- Почему здесь: `spec.md`, «Конфликты» — запись не пишется и не меняется частично. Архив, а не корзина, — решение без владельца: корзину через 30 дней чистит `trash-purge`, архив не чистится, а индекс `deal_one_open_per_contact` архивные не считает.
- Без него: вставка второй открытой сделки упала бы на уникальном индексе и прервала весь проход.
- Требование: [Что сделать, п. 3](../issues/11-deals.md#что-сделать)
- Риски и пробелы test-ов: вытесненная сделка открывается снова, только когда её перечитали (`displacedByConflict`); опрос `updated_since` её сам не перечитает — долг тикета 16 в «Результате».

## 5. Время Pipedrive и вход в этап

Code: `apps/api/src/pipedrive-sync/deals.ts:807-863` · key lines: 815, 832, 838, 849, 858
```ts
  let id: string
  if (row) {
    id = row.id
    // Этап и время входа в него — одним UPDATE: триггер deal_stage_entry берёт время из строки.
    await trx
      .updateTable('deal')
      .set({
        ...values,
        stage_changed_at: pd.stageChangedAt,
        archived_at: pd.archivedAt,
        lost_reason_text: null,
        lost_comment: null,
        deleted_at: null,
        deleted_by: null,
      })
      .where('id', '=', id)
      .execute()
    if (row.primary_contact_id !== contactId && resolved.contact !== 'stub') {
      await trashStubContact(trx, pd.pipedriveId)
    }
  } else {
    // `archived_at` роль приложения при вставке не пишет (0010_deals, DEAL_INSERTABLE).
    // Открытую архивную сделку сразу открытой не вставить: у контакта в воронке может быть
    // живая открытая сделка (deal_one_open_per_contact не считает архивные). Поэтому она
    // вставляется выигранной и в той же транзакции становится открытой архивной.
    const viaWon = pd.status === 'open' && pd.archivedAt !== null
    const inserted = await trx
      .insertInto('deal')
      .values({
        project_id: projectId,
        ...values,
        ...(viaWon ? { status: 'won', won_at: pd.archivedAt } : {}),
        created_by: pd.creatorPipedriveId
          ? (ctx.users.get(pd.creatorPipedriveId)?.userId ?? null)
          : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    id = inserted.id
    if (pd.archivedAt !== null) {
      await trx
        .updateTable('deal')
        .set({ status: pd.status, won_at: pd.wonAt, archived_at: pd.archivedAt })
        .where('id', '=', id)
        .execute()
    }
    // Ссылки нет — создаётся; ведёт на стёртую очисткой корзины сделку — переводится.
    await relink(trx, 'deal', id, pd.pipedriveId)
  }
  await writeStandardUnmapped(trx, pd.pipedriveId, pd.unmapped)
  // У новой сделки триггер записал вход в этап «сейчас» — функция ставит ему время Pipedrive.
  await applySourceTimes(trx, 'deal', id, {
    created_at: pd.createdAt,
    updated_at: pd.updatedAt,
    stage_changed_at: pd.stageChangedAt,
  })
  return { id, outcome: row ? 'updated' : 'created' }
```

- Что делает: обновление пишет этап и `stage_changed_at` одним `UPDATE` — триггер `deal_stage_entry` берёт время входа из строки. У новой сделки триггер пишет «сейчас», и `applySourceTimes` ставит ей и входу в этап время Pipedrive. Открытая архивная сделка вставляется выигранной и в той же транзакции становится открытой архивной: `archived_at` роль приложения при вставке не пишет.
- Почему здесь: тикет, п. 6 — порядок записи времени этапа; права вставки — `packages/db/migrations/0010_deals.ts:42-58`.
- Без него: `updated_at` и вход в этап были бы «сейчас», а архивная открытая сделка контакта с живой открытой сделкой в той же воронке не вставилась бы.
- Требование: [Что сделать, п. 6](../issues/11-deals.md#что-сделать)
- Риски и пробелы test-ов: смена `stage_change_time` без смены этапа меняет время последнего входа в этап — тестом не проверено.

## 6. Удаление и перенос: копия уходит в корзину с временем Pipedrive

Code: `apps/api/src/pipedrive-sync/deals.ts:405-418` · key lines: 412, 413, 415, 416
```ts
async function retireCopy(
  trx: Transaction<Database>,
  row: DealRow,
  pipedriveId: number,
  updatedAt: Date | null,
  deletion: boolean,
): Promise<DealOutcome> {
  if (await unlinkMerged(trx, row.id, pipedriveId)) return 'unlinked'
  if (updatedAt !== null && !isNewer(updatedAt, row.updated_at)) return 'unchanged'
  const moved = await trashRow(trx, row.id)
  if (deletion) await unlinkAbsorbed(trx, row.id, pipedriveId)
  if (updatedAt !== null) await applySourceTimes(trx, 'deal', row.id, { updated_at: updatedAt })
  return moved || updatedAt !== null ? 'trashed' : 'unchanged'
}
```

- Что делает: удалён не основной id копии (проигравший при объединении) — снимается только его ссылка. Иначе, если версия новее копии, — копия в корзину, и её `updated_at` = время удаления или переноса: более старая живая версия её не вернёт. При удалении снимаются ссылки перенесённых в копию id.
- Почему здесь: урок ревью тикета 09 (`unlinkMerged`/`unlinkAbsorbed` в `contacts.ts`): удаление победителя раньше проигравшего и удаление проигравшего не должны терять живую копию.
- Без него: старая версия удалённой сделки вернула бы её из корзины; удаление проигравшего после объединения отправило бы в корзину сделку победителя.
- Требование: [Что сделать, п. 4, 5](../issues/11-deals.md#что-сделать)
- Риски и пробелы test-ов: `trashLinked` без времени удаления (`updatedAt` null) не защищает от старой живой версии — так у тикета 16 при удалении без записи.

## 7. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` — exit 0, 19 тестов.
- `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts apps/api/src/pipedrive-sync/contacts.test.ts apps/api/src/pipedrive-sync/links.test.ts` — exit 0.
- `gate fast` (lint, typecheck) — exit 0. Мутанты условий `deals.ts` (вытеснение, повторная проверка вытесненной, устаревшая версия, время удаления, заглушка, вставка архивной) — красные.

## Проверить себя

1. Почему проигравшая из пары открытых сделок уходит в архив CRM, а не в корзину?
   - Ответ: корзину через 30 дней стирает очистка, а архив не чистится и не мешает индексу одной открытой сделки.
   - Строки: `apps/api/src/pipedrive-sync/deals.ts:770-776`
2. Что не даёт опоздавшей версии сделки, уже перенесённой в другой проект, завести вторую живую копию?
   - Ответ: копия в другом проекте не старше пришедшей версии — версия считается устаревшей и ничего не пишет.
   - Строки: `apps/api/src/pipedrive-sync/deals.ts:897-900`
3. Откуда вход в этап получает время Pipedrive при смене этапа?
   - Ответ: из строки сделки: `stage_id` и `stage_changed_at` пишутся одним UPDATE, и триггер берёт время из неё.
   - Строки: `apps/api/src/pipedrive-sync/deals.ts:810-815`
