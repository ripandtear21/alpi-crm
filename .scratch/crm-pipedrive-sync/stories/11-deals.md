# Code story — crm-pipedrive-sync 11: Сделки: запись 1:1 с датами Pipedrive, правила CRM как проблемы синхронизации

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 11 · PR: - · Language: ru

## 1. Что было не так

Синхронизация уже переносила пользователей, справочники, поля, организации и контакты, но не сделки — главное, ради чего менеджеры переходят из Pipedrive. Сделка должна лечь 1:1, со временем Pipedrive, в проект маршрута своей воронки, а правила CRM (одна открытая сделка контакта в воронке, валюты EUR/UAH/USD, контакт обязателен) — стать проблемами синхронизации, а не частичной записью.
- Требование: [Что сделать](../issues/11-deals.md#что-сделать)

## 2. Проект — по маршруту, устаревшая версия ничего не пишет

Code: `apps/api/src/pipedrive-sync/deals.ts:954-983` · key lines: 956, 958, 981, 983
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

  // Один проход по проектам: копии сделки и её открытые проблемы. Копия в другом проекте новее
  // этой версии — версия устаревшая (сделку с тех пор перенесли): в проекте маршрута не пишется,
  // иначе живых копий было бы две.
  const others: { projectId: string; copy: boolean; issues: boolean }[] = []
  let own: DealRow | null = null
  let stale = false
  for (const id of await projectIds(ctx.db)) {
    const seen = await withProject(ctx.db, id, async (trx) => ({
      row: await dealRow(trx, pd.pipedriveId),
      issues: id !== projectId && (await hasDealIssues(trx, pd.pipedriveId)),
    }))
    if (id === projectId) {
      own = seen.row
      continue
    }
    others.push({ projectId: id, copy: seen.row !== null, issues: seen.issues })
    if (seen.row && isNewer(seen.row.updated_at, pd.updatedAt)) stale = true
  }
  if (stale) return [{ projectId, id: own?.id ?? null, outcome: 'unchanged' }]
```

- Что делает: удалённую в Pipedrive сделку отдаёт `deleteDeal`; иначе находит маршрут воронки. Маршрута нет — проблема аккаунта `NO_ROUTE`, ничего не пишется. Один проход по проектам читает копии сделки: копия в другом проекте новее пришедшей версии — версия устаревшая, в проекте маршрута не пишется.
- Почему здесь: тикет, п. 1 и 4 — проект по маршруту, перенос между проектами; проект выбирает модуль, а не вызывающий (урок ревью тикета 09: запись не принимает «голые» id проектов, дающие право на участие). Проверка устаревшей версии — решение без владельца, записано в «Результате» тикета.
- Без него: опоздавшая старая версия сделки, уже перенесённой во «Франч», завела бы вторую живую копию в ALPI.
- Требование: [Что сделать, п. 1, 4](../issues/11-deals.md#что-сделать)
- Риски и пробелы test-ов: копии читаются и проблемы закрываются по транзакции на проект на каждую сделку (`shortcut:` у `projectIds`) — скорость первичной загрузки не проверялась.

## 3. Вторая открытая сделка: открыта последняя изменённая

Code: `apps/api/src/pipedrive-sync/deals.ts:685-692` · key lines: 689, 690, 691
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
- Риски и пробелы test-ов: равное время и сделка CRM без ссылки проверены тестами (в обоих порядках прохода); соперница в другой воронке не проверялась — индекс считает только одну воронку.

## 4. Проигравшая — в архив CRM с блокирующей проблемой

Code: `apps/api/src/pipedrive-sync/deals.ts:845-862` · key lines: 846, 847, 849, 855, 859
```ts
  const blocked = { id: row?.id ?? null, outcome: 'blocked', current: false } as const
  const resolved = await check(trx, projectId, pd, row, ctx.noContact ?? NO_CONTACT_MODE, issues)
  if (resolved === null) return blocked
  const owner = await resolveOwner(trx, projectId, pd.ownerPipedriveId, ctx.users, issues)
  if (owner.blocked) return blocked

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

- Что делает: сначала все проверки без записи (`check`) и ответственный; любая блокирующая проблема — сделка не тронута, соседняя тоже, и копии в других проектах не трогаются (`current: false`). Если пришедшая сделка позже соперницы, соперница уходит в архив CRM и получает `OPEN_DEAL_CONFLICT` (блокирующую).
- Почему здесь: `spec.md`, «Конфликты» — запись не пишется и не меняется частично. Архив, а не корзина, — решение без владельца: корзину через 30 дней чистит `trash-purge`, архив не чистится, а индекс `deal_one_open_per_contact` архивные не считает.
- Без него: вставка второй открытой сделки упала бы на уникальном индексе и прервала весь проход.
- Требование: [Что сделать, п. 3](../issues/11-deals.md#что-сделать)
- Риски и пробелы test-ов: вытесненная сделка открывается снова, только когда её перечитали (`displacedByConflict`); опрос `updated_since` её сам не перечитает — долг тикета 16 в «Результате».

## 5. Время Pipedrive и вход в этап

Code: `apps/api/src/pipedrive-sync/deals.ts:888-943` · key lines: 896, 911, 925, 935, 937, 942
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
    if (row.primary_contact_id !== contactId) await trashStubContact(trx, row.primary_contact_id)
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
  issues.resolve.push(dealKey(projectId, pd.pipedriveId, OPEN_DEAL_CONFLICT))
  return { id, outcome: row ? 'updated' : 'created', current: true }
```

- Что делает: обновление пишет этап и `stage_changed_at` одним `UPDATE` — триггер `deal_stage_entry` берёт время входа из строки. У новой сделки триггер пишет «сейчас», и `applySourceTimes` ставит ей и входу в этап время Pipedrive. Открытая архивная сделка вставляется выигранной и в той же транзакции становится открытой архивной: `archived_at` роль приложения при вставке не пишет. Строка `pipedrive_unmapped` пишется в той же транзакции, что и ссылка сделки. `OPEN_DEAL_CONFLICT` снимает только состоявшаяся запись.
- Почему здесь: тикет, п. 6 — порядок записи времени этапа; права вставки — `packages/db/migrations/0010_deals.ts:42-58`; очистка корзины тикета 28 стирает `pipedrive_unmapped` без живой ссылки.
- Без него: `updated_at` и вход в этап были бы «сейчас», а архивная открытая сделка контакта с живой открытой сделкой в той же воронке не вставилась бы.
- Требование: [Что сделать, п. 6](../issues/11-deals.md#что-сделать)
- Риски и пробелы test-ов: смена `stage_change_time` без смены этапа меняет время последнего входа в этап — тестом не проверено.

## 6. Перенос: копии в других проектах — в корзину, и при повторе той же версии

Code: `apps/api/src/pipedrive-sync/deals.ts:986-1013` · key lines: 991, 1000, 1002, 1009
```ts
  const { current, ...write } = await withSyncProject(ctx.db, projectId, (trx) =>
    writeDeal(trx, ctx, projectId, pd, raw, issues),
  )
  await flushIssues(ctx.db, projectId, issues)
  const writes: DealWrite[] = [{ projectId, ...write }]
  if (!current) return writes

  // В проекте маршрута живая копия этой версии — копии в других проектах в корзину, и при
  // повторе той же версии (прерванный перенос доделывается: копия, убранная в корзину сейчас,
  // закрывает свои не блокирующие проблемы). Остальные проблемы других проектов закрывает
  // только состоявшаяся запись (`written`): повтор версии без записи не закрывает проблемы
  // более новой версии, заблокированной там. Опоздавшая записанная версия
  // их закроет — у проблемы нет версии сделки (долг тикета 16). Проект без копии и без
  // открытых проблем сделки не трогается.
  const written = write.outcome === 'created' || write.outcome === 'updated'
  for (const other of others) {
    if (!other.copy && !(written && other.issues)) continue
    const retired = await retireIn(
      ctx.db,
      other.projectId,
      pd.pipedriveId,
      pd.updatedAt,
      false,
      written,
    )
    if (retired.id !== null) writes.push({ projectId: other.projectId, ...retired })
  }
  return writes
```

- Что делает: в проекте маршрута живая копия этой версии (`current`) — в остальных проектах копия уходит в корзину. Копия, убранная в корзину сейчас, закрывает свои не блокирующие проблемы — так повтор доделывает прерванный перенос; блокирующую могла поднять более новая версия, которую не записали. Проблемы проекта без копии и копии, уже лежащей в корзине, закрывает только состоявшаяся запись (`written`): повтор старой версии не закрывает проблемы более новой, заблокированной в другом проекте. Проект без копии и без открытых проблем сделки не трогается — первый проход чтения отдаёт оба признака. Повтор той же версии делает то же, поэтому перенос, прерванный между транзакциями, доделывается. Запись заблокирована — другие проекты не трогаются.
- Почему здесь: тикет, п. 4 — «ссылки в обоих проектах корректны»; каждая транзакция — один проект (`withSyncProject`), общей транзакции на два проекта нет.
- Без него: сбой между записью в новом проекте и корзиной в старом оставил бы две живые копии навсегда — повтор той же версии ничего бы не делал.
- Требование: [Что сделать, п. 4](../issues/11-deals.md#что-сделать)
- Риски и пробелы test-ов: прерванный перенос проверен повтором версии после ручного возврата копии; сбой транзакции не моделировался.

## 7. Удаление и уход из проекта: копия в корзину с временем Pipedrive

Code: `apps/api/src/pipedrive-sync/deals.ts:432-467` · key lines: 432, 433, 436, 437, 464, 465
```ts
  if (await unlinkMerged(trx, row.id, pipedriveId)) return 'unlinked'
  if (updatedAt !== null && isNewer(row.updated_at, updatedAt)) return 'unchanged'
  const moved = await trashRow(trx, row.id)
  // И когда копию раньше убрал в корзину пользователь CRM: сделки в Pipedrive здесь больше нет.
  await trashStubContact(trx, row.primary_contact_id)
  if (deletion) await unlinkAbsorbed(trx, row.id, pipedriveId)
  if (updatedAt !== null && isNewer(updatedAt, row.updated_at)) {
    await applySourceTimes(trx, 'deal', row.id, { updated_at: updatedAt })
  }
  return moved ? 'trashed' : 'unchanged'
}

/**
 * Сделка уходит из проекта `projectId` (retireCopy) — своя транзакция. С `resolve` проблемы
 * сделки там закрываются, и когда копии нет (сделку там так и не записали); не закрываются, если
 * копия новее версии `updatedAt` — сделка там жива, проблемы её. Без `resolve` копия, ушедшая в
 * корзину сейчас (перенос не был доделан), закрывает только не блокирующие проблемы: их оставляет
 * лишь состоявшаяся запись копии, а её версия не новее этой. Блокирующую могла поднять более
 * новая версия, которую не записали.
 */
async function retireIn(
  db: Kysely<Database>,
  projectId: string,
  pipedriveId: number,
  updatedAt: Date | null,
  deletion: boolean,
  resolve: boolean,
): Promise<Omit<DealWrite, 'projectId'>> {
  return withSyncProject(db, projectId, async (trx) => {
    const row = await dealRow(trx, pipedriveId)
    const outcome = row ? await retireCopy(trx, row, pipedriveId, updatedAt, deletion) : 'skipped'
    const newer = row !== null && updatedAt !== null && isNewer(row.updated_at, updatedAt)
    if (resolve && !newer) await resolveDealIssues(trx, pipedriveId)
    else if (outcome === 'trashed') await resolveDealIssues(trx, pipedriveId, true)
    return { id: row?.id ?? null, outcome }
  })
```

- Что делает: удалён не основной id копии (проигравший при объединении) — снимается только его ссылка. Копия новее версии — не трогается. Иначе копия в корзину вместе со своей заглушкой контакта, и её `updated_at` = время удаления или переноса: более старая живая версия её не вернёт. При удалении снимаются ссылки перенесённых в копию id. Копия, ушедшая в корзину сейчас, закрывает свои не блокирующие проблемы; с `resolve` (удаление, состоявшаяся запись) — и когда копии там нет, но не когда копия новее версии. Заглушка ищется по контакту копии и уходит в корзину, даже если копию раньше убрал пользователь CRM.
- Почему здесь: урок ревью тикета 09 (`unlinkMerged`/`unlinkAbsorbed` в `contacts.ts`): удаление победителя раньше проигравшего и удаление проигравшего не должны терять живую копию.
- Без него: старая версия удалённой сделки вернула бы её из корзины; заглушка удалённой сделки осталась бы живым контактом; `PENDING_LINK` в проекте без копии висел бы после переноса.
- Требование: [Что сделать, п. 4, 5](../issues/11-deals.md#что-сделать)
- Риски и пробелы test-ов: `trashLinked` без времени удаления (`updatedAt` null) не защищает от старой живой версии — так у тикета 16 при удалении без записи.

## 8. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` — exit 0, 36 тестов.
- `pnpm vitest run` по `deals.test.ts`, `contacts.test.ts`, `links.test.ts`, `apps/api/src/trash/purgers.test.ts` — exit 0, 97 тестов.
- `gate fast` (lint, typecheck) — exit 0. Мутанты условий `deals.ts` (вытеснение, ничья, сделка CRM без ссылки, устаревшая версия, прерванный перенос, проблемы без копии, удаление старше копии, заглушка в корзину, организация той же версией, копия контакта или организации в корзине, сделка в корзине, повтор старой версии, проблемы проигравшей при объединении) — красные.

## Проверить себя

1. Почему проигравшая из пары открытых сделок уходит в архив CRM, а не в корзину?
   - Ответ: корзину через 30 дней стирает очистка, а архив не чистится и не мешает индексу одной открытой сделки.
   - Строки: `apps/api/src/pipedrive-sync/deals.ts:852-857`
2. Что не даёт опоздавшей версии сделки, уже перенесённой в другой проект, завести вторую живую копию?
   - Ответ: копия в другом проекте новее пришедшей версии — версия считается устаревшей и ничего не пишет.
   - Строки: `apps/api/src/pipedrive-sync/deals.ts:971-983`
3. Как доделывается перенос, прерванный после записи в новом проекте?
   - Ответ: повтор той же версии видит живую копию в проекте маршрута (`current`) и снова кладёт копии других проектов в корзину.
   - Строки: `apps/api/src/pipedrive-sync/deals.ts:991-1012`

## 9. Что нашёл review и что осталось

> NARROW: VERIFIED
>
> Узкий круг 5 (30c8099d..429b1e8d): все утверждения отчёта исполнителя подтвердились.
>
> Act on: ничего.
>
> Noted:
> - `apps/api/src/pipedrive-sync/deals.ts:464-465`: при `resolve && !newer` закрываются все проблемы; иначе копия, ушедшая в корзину, закрывает только неблокирующие (`:353`). `retireCopy` (`:436`) не кладёт в корзину копию новее версии, поэтому путь с `resolve=true` не изменился.
> - Цена: блокирующая проблема самой старой версии остаётся открытой до следующей записи — долг (г) в «Результате» тикета вместе с требованием к тикету 16 (версия Pipedrive в `pipedrive_issue`).
>
> Проверено: vitest `deals.test.ts` с тестами ревью M1/R1/R2/R4 — 39 из 40 (красный только R2, принятый долг (а)); без них 36/36; 13 мутантов красные; `pnpm lint` exit 0; `pnpm typecheck` exit 0; story-check exit 0.
> Не удалось проверить: полный `pnpm test` локально — только CI по правилу владельца.
>
> Could not verify: настоящий Pipedrive (тесты на поддельном); вызовы из тикетов 15/16 ещё не написаны.

Code: `apps/api/src/pipedrive-sync/deals.ts:464-465` · key lines: 464

```ts
    if (resolve && !newer) await resolveDealIssues(trx, pipedriveId)
    else if (outcome === 'trashed') await resolveDealIssues(trx, pipedriveId, true)
```
