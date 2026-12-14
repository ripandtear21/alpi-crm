# Code story — crm-pipedrive-sync 16: Опрос изменений и ночная полная сверка: удаления, объединения, очередь перечитывания

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 16 · PR: - · Language: ru

## 1. Что было не так

После первичной загрузки (тикет 15) CRM не узнавала об изменениях в Pipedrive: не было ни опроса «изменённых с курсора», ни ночной сверки, которая находит удалённое, объединённое и пропущенное. Очередь `pipedrive_inbox` никто не разбирал, переменных окружения для токена и расписаний не было. Вдобавок волна оставила двенадцать долгов прошлых тикетов: проблема синхронизации не знала версию записи и закрывалась старой версией, записи синхронизации могли взаимно блокироваться (40P01), задачи по запросу могли писать в проект, который уже стал зеркалом. Ревью первого круга нашло ещё: отключение пользователя Pipedrive отключало чужие учётные записи по email и ломало тест тикета 06, сверка навсегда клала в корзину живой лид, курсор сделок сдвигался при остановке расхода на товарах, объединения персон и сделок не переносили сделки и задачи, ошибка одной записи роняла весь опрос. Ревью второго круга: путь записи по id (удаление, перенос между проектами) ещё обходил все проекты, а не только зеркала; ответ 401 считался отказом по одной записи; список пропавших лидов сохранялся только в конце сверки.
- Требование: [Что сделать](../issues/16-poll-and-nightly-reconcile.md#что-сделать)

## 2. Версия у проблемы: старая версия не закрывает новую

Code: `packages/db/migrations/0060_pipedrive_issue_version.ts:52-68` · key lines: 53, 65
```ts
    create function public.pipedrive_account_issue_resolve(
      p_entity text, p_pipedrive_id text, p_code text, p_source_time timestamptz
    ) returns integer
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    declare
      v_count integer;
    begin
      update public.pipedrive_issue i set resolved_at = now()
        where i.project_id is null and i.entity = p_entity and i.pipedrive_id = p_pipedrive_id
          and i.code = p_code and i.resolved_at is null
          and (p_source_time is null or i.source_time is null or i.source_time <= p_source_time);
      get diagnostics v_count = row_count;
      return v_count;
    end
```

- Что делает: у `pipedrive_issue` теперь есть `source_time` — `update_time` записи Pipedrive, которая подняла проблему (при повторе хранится самая новая). Закрытие с версией закрывает только проблемы без версии или не новее её. Для проблем проекта то же условие — `notNewerThan` в `links.ts`.
- Почему здесь: проблемы без проекта пишет только функция `security definer` (тикет 02), поэтому версия нужна и в её подписи. Общий бриф волны, долг 1 — долги (а)–(г) тикета 11.
- Без него: опоздавшая версия T2, записанная в ALPI, закрывала проблему версии T3, заблокированной во «Франче», — заблокированная сделка пропадала из списка проблем.
- Требование: [Что сделать](../issues/16-poll-and-nightly-reconcile.md#что-сделать)
- Риски и пробелы test-ов: `deals.test.ts` — два теста «версия у проблемы»; `project-isolation.test.ts` — B не меняет версию A, старая версия не закрывает новую. Мутанты фильтра версии и закрытия в проекте без копии — красные.

## 3. Опрос: курсор сделок — после всех зависимых чтений

Code: `apps/api/src/pipedrive-sync/poll.ts:489-494` · key lines: 493
```ts
    // Курсор сделок — после всех чтений, которые от них зависят (товары, задачи и заметки
    // перенесённых сделок): остановка расхода там (429, 403) оставляет его на месте, и
    // следующий опрос перечитает эти сделки. Курсор — по изменённым: перечитанные вытесненные
    // его не двигают.
    await done('deal', deals, result)
    await done('deal_product', [], products)
```

- Что делает: сначала читаются все изменённые списки, потом сущности пишутся по порядку зависимостей; курсор сущности (`greatest` прежнего и наибольшего `update_time` пачки) пишется только после её записи. Курсор сделок — последним шагом блока сделок, после чтения их товаров и задач и заметок перенесённых сделок. `PipedriveBlocked`, дневной лимит и предел токенов `runSyncJob` превращает в запись журнала и конец задачи без ошибки; текст ошибки — без токена.
- Почему здесь: тикет, п. 1 — «сдвиг курсора только после записи пачки», п. 5 — `PipedriveBlocked` завершает задачу.
- Без него: блокировка Cloudflare на товарах сделок сдвигала курсор сделок, и изменение строки товара терялось до ночной сверки (проба ревью P1).
- Требование: [Что сделать, п. 1 и 5](../issues/16-poll-and-nightly-reconcile.md#что-сделать)
- Риски и пробелы test-ов: `poll.test.ts` — «PipedriveBlocked — задача завершается…» и «PipedriveBlocked на товарах сделок (после записи сделок) — курсор сделок не сдвинут, следующий опрос дописывает строку товара»; мутант «курсор сделок сразу после записи сделок» красный.

## 4. Одна запись по id: удалена, объединена или изменена

Code: `apps/api/src/pipedrive-sync/poll.ts:287-306` · key lines: 293, 295, 300, 304
```ts
export async function refreshRecord(
  opts: SyncOptions,
  ctx: LoadContext,
  entity: RefreshEntity,
  id: number,
): Promise<'trashed' | 'merged' | 'written' | 'skipped'> {
  const raw = await fetchRecord(opts.client, entity, id)
  if (raw === null || raw === undefined) {
    await trashRecord(opts.db, entity, id, ctx.projects)
    return 'trashed'
  }
  const winner = idField(raw, 'merged_to_id')
  if (winner !== null && winner !== id) {
    await mergeRecord(opts.db, entity, id, winner, ctx.projects)
    return 'merged'
  }
  if (recordId(raw) !== id) return 'skipped'
  await writeRecords(opts, ctx, entity, [raw])
  return 'written'
}
```

- Что делает: перечитывает запись Pipedrive по id чтением реестра (`fetchOne` в `entities.ts`, у задач и заметок тоже). Нет (404, 410) — копии в корзину, `merged_to_id` — объединение, иначе — запись обычным путём, где модуль сам сравнивает версии. Корзина и объединение — только в проектах контекста, то есть зеркала. Контекст получает пользователей и справочники (в том числе типы задач) до очереди и перечитывания.
- Почему здесь: тикет, п. 1 (строка `pipedrive_inbox` — «перечитать запись по id и записать») и п. 2; решение владельца по В4 — удалённое в корзину, не стирать.
- Без него: опоздавшее событие писало бы своё тело поверх более новой копии; удалённое в Pipedrive оставалось бы живым в CRM; перечитанная задача без типов задач в контексте получала блокирующую `PENDING_LINK` и не писалась (проба ревью F1).
- Требование: [Что сделать, п. 1–2](../issues/16-poll-and-nightly-reconcile.md#что-сделать)
- Риски и пробелы test-ов: `poll.test.ts` — «событие со старым update_time после нового», «строка pipedrive_inbox обработана один раз», «перечитанная задача пишется», «запись удалена, стёрта очисткой корзины и восстановлена»; `reconcile.test.ts` — «корзина только в проектах зеркала». События о лидах (id — uuid) только отмечаются: клиент Pipedrive не пускает путь с uuid — записано в «Результат».

## 5. Запись сделок, задач и заметок — только в проектах зеркала

Code: `apps/api/src/pipedrive-sync/deals.ts:868-889` · key lines: 870, 889
```ts
export async function upsertDeal(ctx: DealSyncContext, raw: unknown): Promise<DealWrite[]> {
  const pd = toDeal(raw)
  if (pd.deleted) return deleteDeal(ctx.db, pd, ctx.projects)
  const route = await findRoute(ctx.db, pd.pipelinePipedriveId)
  if (!route) {
    await raiseIssue(ctx.db, {
      ...dealKey(null, pd.pipedriveId, NO_ROUTE),
      blocking: true,
      version: pd.updatedAt,
    })
    return [{ projectId: null, id: null, outcome: 'blocked' }]
  }
  await resolveIssue(ctx.db, { ...dealKey(null, pd.pipedriveId, NO_ROUTE), version: pd.updatedAt })
  const { projectId } = route

  // Один проход по проектам: копии сделки и её открытые проблемы. Копия в другом проекте новее
  // этой версии — версия устаревшая (сделку с тех пор перенесли): в проекте маршрута не пишется,
  // иначе живых копий было бы две.
  const others: { projectId: string; copy: boolean; issues: boolean }[] = []
  let own: DealRow | null = null
  let stale = false
  for (const id of await projectIds(ctx.db, ctx.projects)) {
```

- Что делает: контексты записи сделок, задач и заметок получают `projects` — проекты зеркала из контекста опроса и сверки (`entities.ts`). Удаление в Pipedrive (`is_deleted`, у заметок `active_flag = false`) и перенос копии между проектами (копия в другом проекте уходит в корзину, когда в новом живая копия этой версии) обходят только их. Так же устроены `upsertTask`/`trashTask` (`tasks.ts`) и `upsertNote`/`deleteNote` (`notes.ts`). Без `projects` (загрузка, тесты модулей) — все проекты, как раньше.
- Почему здесь: решение «опрос пишет только в проекты зеркала» в «Решено без владельца»; в первом круге им следовали только `trashLinked` и `mergeLinked`, ревью второго круга (C10) нашло обход на пути записи.
- Без него: удалённая в Pipedrive сделка, задача или заметка уходила в корзину и в проекте вне зеркала, а правка записи — уводила туда в корзину копию «перенесённой» записи.
- Требование: [Результат](../issues/16-poll-and-nightly-reconcile.md#результат)
- Риски и пробелы test-ов: `reconcile.test.ts` — «запись и удаление (active_flag = false) заметки — только в проектах зеркала…» и «запись и удаление (is_deleted) задачи и сделки — только в проектах зеркала…». Мутанты: без `projects` в цикле по проектам, в удалении и в контексте `entities.ts` — по каждой из трёх сущностей, все красные.

## 6. Отказ по одной записи не останавливает проход

Code: `apps/api/src/pipedrive-sync/poll.ts:181-196` · key lines: 190, 192, 193
```ts
export async function oneRecord<T>(
  failed: RecordFailure[],
  entity: RefreshEntity,
  id: number,
  fn: () => Promise<T>,
): Promise<T | null> {
  try {
    return await fn()
  } catch (error) {
    const status = pipedriveStatus(error)
    // 401 — токен недействителен, 429 — лимит: это не отказ по записи, а остановка прохода.
    if (isPipedriveStop(error) || status === null || status === 401 || status === 429) throw error
    failed.push({ entity, id, code: `HTTP_${status}` })
    return null
  }
}
```

- Что делает: чтение одной записи по id (очередь, вытесненные сделки, контакты перенесённых сделок, исчезнувшие из списка при сверке) обёрнуто: ответ Pipedrive с кодом (403 без 429, 500) — в итог `failed` и журнал (сущность, id, код — без данных записи), проход идёт дальше. Остановка расхода, 401 (токен не принят), 429 и ошибки базы прерывают проход без сдвига курсора; строка очереди остаётся неотмеченной. Код ответа разбирает одна функция `pipedriveStatus` (`entities.ts`) — ею же `isNotFound` узнаёт 404 и 410.
- Почему здесь: в тикете не записано; правило — из ревью первого круга (C7), 401 — из ревью второго круга.
- Без него: одна запись, на которую Pipedrive отвечает 500, роняла каждый опрос, и курсоры стояли; с отозванным токеном опрос, наоборот, отмечал бы строки очереди и двигал курсоры, ничего не прочитав.
- Требование: [Результат](../issues/16-poll-and-nightly-reconcile.md#результат)
- Риски и пробелы test-ов: `poll.test.ts` и `reconcile.test.ts` — «отказ Pipedrive по одной записи (500)»; `poll.test.ts` — «ответ 401 (токен отозван) на запись по id обрывает опрос…». Мутанты «любая ошибка прерывает проход» и «без условия 401» красные. Отдельного теста на 403 без 429 нет: путь кода тот же.

## 7. Сверка удаляет только после проверки по id

Code: `apps/api/src/pipedrive-sync/reconcile.ts:250-279` · key lines: 257, 263, 271, 272
```ts
  // Живые копии, которых нет в полном списке: перечитать по id. Ссылка проигравшей объединения
  // ведёт на копию победителя (mergeLinked) — это копия записи из списка, не исчезнувшая.
  const listed = new Set<string>()
  for (const [id, found] of copies) {
    if (!pd.has(id)) continue
    for (const c of found) if (c.live) listed.add(`${c.projectId}:${c.entityId}`)
  }
  const gone = [...copies]
    .filter(
      ([id, found]) =>
        !pd.has(id) && found.some((c) => c.live && !listed.has(`${c.projectId}:${c.entityId}`)),
    )
    .map(([id]) => id)
  const liveCount = [...copies.values()].filter((found) => found.some((c) => c.live)).length
  if (gone.length > SUSPICIOUS_GONE && gone.length > liveCount / 5) {
    opts.log(
      `Сверка Pipedrive: ${def.name} — ${gone.length} живых копий нет в списке Pipedrive (из ${liveCount}); удаление пропущено, проверьте список`,
    )
    return entry
  }
  for (const id of gone) {
    const outcome = await oneRecord(failed, entity, id, () => refreshRecord(opts, ctx, entity, id))
    if (outcome !== null) entry.gone[outcome] += 1
  }
  // Перечитывание заменило список сущности одной записью: следующим шагам нужен полный.
  if (gone.length > 0) {
    ctx.setList(list, records)
    if (entity === 'deal') ctx.setList('deal_products', dealProducts)
  }
  return entry
```

- Что делает: живая копия, которой нет в полном списке Pipedrive, перечитывается по id (шаг 4) — в корзину она уходит только по ответу 404/410. Подозрительно много таких копий (больше 200 и больше пятой части живых) — шаг удаления пропускается с записью в журнал. Ссылка проигравшей объединения, которая уже ведёт на копию победителя, исчезнувшей не считается. После каждой сущности сверка отпускает списки, которые следующим шагам не нужны (`releaseExcept`).
- Почему здесь: тикет, п. 2 (удаление — `trashLinked`, объединение — `mergeLinked`); проверка удаления по id и порог — решение без владельца, в «Результат». Линза безопасности тикета — «удаления и объединения (потеря данных)».
- Без него: неполный список Pipedrive (обрыв страниц, сбой API) уводил бы в корзину живые записи; объединённая запись перечитывалась бы каждую ночь.
- Требование: [Что сделать, п. 2](../issues/16-poll-and-nightly-reconcile.md#что-сделать)
- Риски и пробелы test-ов: `reconcile.test.ts` — удалённая сделка, объединённые контакт, организация и сделка, заглушка `no-person:`. Порог SUSPICIOUS_GONE тестом не покрыт: в фейке 50 сделок. Освобождение списков тестом не проверяется — только что сверка проходит до конца.

## 8. Лид — в корзину только после двух сверок подряд без него

Code: `apps/api/src/pipedrive-sync/reconcile.ts:357-362` · key lines: 359, 360, 362
```ts
  let trashed = 0
  for (const id of missing) {
    if (!before.has(id)) continue
    if ((await trashLead(opts.db, id, null, projects)).length > 0) trashed += 1
  }
  return { trashed, missing: [...missing] }
```

- Что делает: лиды, которых нет ни в активных, ни в архивных списках, запоминаются в строке `reconcile` (`leadsMissing`); в корзину — только те, кого не было и в прошлую сверку, и только в проектах зеркала. Лид, который снова в списке, а его копия в корзине той же версии, запись возвращает из корзины (`leads.ts`, `comeBack`). Это по-прежнему до записи сделок: сделка из превращённого лида не упирается в сделку-лид.
- Почему здесь: лид по id не перечитывается (клиент Pipedrive не пускает путь с uuid), поэтому подтверждение удаления — вторая сверка; правило из ревью первого круга (C1), записано в «Решено без владельца».
- Без него: лид, на одну ночь выпавший из списка (сдвиг страниц), уходил в корзину, а вернувшись той же версией, писался `unchanged` и через 30 дней стирался очисткой корзины (проба ревью P3).
- Требование: [Результат, лиды](../issues/16-poll-and-nightly-reconcile.md#результат)
- Риски и пробелы test-ов: `reconcile.test.ts` — «лид, на одну сверку пропавший…», «лид, которого нет две сверки подряд…», «лид, превращённый в сделку: после второй сверки подряд…». Цена: превращённый лид уходит в корзину на вторую ночь.

## 9. Список пропавших лидов: стирается в начале сверки, пишется сразу после проверки

Code: `apps/api/src/pipedrive-sync/reconcile.ts:370-393` · key lines: 378, 381, 388, 390, 391
```ts
async function takeMissingLeads(db: Kysely<Database>): Promise<Set<string>> {
  const row = await db
    .selectFrom('pipedrive_cursor')
    .select('backfill_state')
    .where('entity', '=', RECONCILE_STATE_ENTITY)
    .executeTakeFirst()
  const value = row?.backfill_state?.leadsMissing
  await sql`
    update pipedrive_cursor set backfill_state = backfill_state - 'leadsMissing'
    where entity = ${RECONCILE_STATE_ENTITY}
  `.execute(db)
  return new Set(Array.isArray(value) ? value.filter((v) => typeof v === 'string') : [])
}

/** Запомнить лиды, которых нет в списках Pipedrive (`leadsMissing`), сразу после проверки. */
async function saveMissingLeads(db: Kysely<Database>, missing: string[]): Promise<void> {
  const state = JSON.stringify({ leadsMissing: missing })
  await sql`
    insert into pipedrive_cursor (entity, backfill_state)
    values (${RECONCILE_STATE_ENTITY}, ${state}::jsonb)
    on conflict (entity) do update set backfill_state =
      coalesce(pipedrive_cursor.backfill_state, '{}'::jsonb) || excluded.backfill_state
  `.execute(db)
}
```

- Что делает: сверка забирает список прошлой сверки и стирает его до первого запроса к Pipedrive (`reconcile.ts:153`); свой список пишет сразу после проверки лидов (`reconcile.ts:172`), не дожидаясь итога. Итог в конце пишет тот же список ещё раз вместе с числами.
- Почему здесь: правило «две сверки подряд» верно, только если «прошлая» сверка — та, что дошла до лидов прямо перед этой (ревью второго круга, проба P3b).
- Без него: сверка, оборвавшаяся на чтении списков (лид в это время вернулся), оставляла следующей список позапрошлой ночи, и лид уходил в корзину после одной ночи без него; сверка, оборвавшаяся после лидов, наоборот, теряла свой список, и удаление откладывалось на ночь.
- Требование: [Результат, лиды](../issues/16-poll-and-nightly-reconcile.md#результат)
- Риски и пробелы test-ов: `reconcile.test.ts` — «сверка, оборвавшаяся до проверки лидов, не оставляет следующей старый список пропавших» и «сверка, оборвавшаяся после проверки лидов, свой список пропавших сохраняет…». Мутанты «список не стирается» и «список пишется только в итоге» красные.

## 10. Отключённый пользователь Pipedrive: только своя учётная запись и только при смене состояния

Code: `apps/api/src/pipedrive-sync/users.ts:222-239` · key lines: 222, 224, 226, 230, 238
```ts
    if (existing.hasPassword || isSystemOwner(existing))
      return { synced, ...SAME, keepsAccess: true }
    const ban = banned && !existing.banned
    const unban = !banned && existing.banned && existing.banReason === SYNC_BAN_REASON
    if (!ban && !unban) return { synced, ...SAME }
    // Чужую учётную запись (конфликт ссылок, п. 4 тикета 06 — ensureMember вернёт UNKNOWN_USER)
    // не блокирует и не разблокирует.
    const links = await userLinkState(trx, existing.id, pdUser.id)
    if (links === 'conflict') return { synced, ...SAME }
    await trx
      .updateTable('user')
      .set({ banned: ban, ban_reason: ban ? SYNC_BAN_REASON : null, updated_at: sql`now()` })
      .where('id', '=', existing.id)
      .execute()
    const kept =
      options.memberships && links === 'linked'
        ? await switchMemberships(trx, existing.id, ban)
        : []
```

- Что делает: участия переключаются только в момент блокировки синхронизацией или её снятия, только у учётной записи, на которую ведёт ссылка `user` этого id Pipedrive, и только в проходе пользователей синхронизации (флаг `memberships`). Отключён — включённые участия проектов зеркала отключаются, сессии удаляются, когда включённых не осталось; снова активен — включаются участия, отключённые синхронизацией. Учётную запись с паролем и администратора системы (`isSystemOwner` из `projects.ts`: `admin` среди ролей через запятую; роль приходит из `lockAccount` тем же запросом) проход пользователей не блокирует и их участий не трогает — проблема `USER_KEEPS_ACCESS`. `revokeDisabledUser` удалён.
- Почему здесь: правило ревью первого круга (B) по spec.md («ручные изменения администратора не трогает») и решению владельца по тикету 06; записано в «Решено без владельца».
- Без него: администратор CRM терял сессии на каждом опросе, ручное включение участия отменялось, двойник по email отключал чужое участие, а тест тикета 06 (`members.test.ts:1211`) падал в CI.
- Требование: [Результат, долг 2](../issues/16-poll-and-nightly-reconcile.md#результат)
- Риски и пробелы test-ов: `users.test.ts` — пять тестов «смена состояния пользователя в проходе синхронизации» (администратор системы — с ролью `user,admin`; мутант `role === 'admin'` красный); `members.test.ts` — без изменений, зелёный. Пробел: `ensureMember` по-прежнему отключает участие учётной записи с паролем и администратора системы, неактивных в Pipedrive, в проекте, где пишется их сделка или контакт (тест тикета 06 этого требует) — в «Не сделано» тикета.

## 11. Объединение персон: открытая сделка, упёршаяся в сделку победителя, вытесняется

Code: `apps/api/src/pipedrive-sync/deals.ts:681-688` · key lines: 681, 683, 685
```ts
    if (other && !laterThan(pd, other)) {
      // Соперница не позже: сделка блокируется, а с `displace` — вытесняется в архив.
      if (displace) issues.raise.push({ ...key(OPEN_DEAL_CONFLICT), blocking: true })
      else verdict(OPEN_DEAL_CONFLICT, false)
      displaced = displace
    } else if (other?.pipedriveId !== undefined) {
      rival = { id: other.id, pipedriveId: other.pipedriveId }
    }
```

- Что делает: объединение персон (`contacts.ts`, `moveContactRefs`) переносит на победителя сделки, людей задач и заметки проигравшего, кроме открытой сделки, у победителя которой уже открытая сделка в той же воронке (`deal_one_open_per_contact`). Такую сделку сверка переписывает (копия на контакте в корзине — признак `attached` у сделки): контакт — победитель, и если соперница не позже — сделка уходит в архив CRM с блокирующей `OPEN_DEAL_CONFLICT`, а не блокируется на контакте в корзине. Объединение сделок так же переносит задачи проигравшей (`task.deal_id`).
- Почему здесь: правило ревью первого круга (C4, C5) и правило В12 для двух открытых сделок контакта (`deals.ts`).
- Без него: после объединения персон сделка оставалась на проигравшем контакте в корзине и через 30 дней теряла контакт; задача объединённой сделки оставалась на сделке в корзине (пробы ревью F3 и P2).
- Требование: [Результат, долг 6](../issues/16-poll-and-nightly-reconcile.md#результат)
- Риски и пробелы test-ов: `reconcile.test.ts` — «контакт, объединённый в Pipedrive… без смены их версии» (сделки, задача, заметка, вытесненная сделка выиграна и снята из архива), «сделка, объединённая в Pipedrive…». Заметки проигравшей сделки переносит перезапись сверки: у роли приложения нет права менять `note.deal_id`.

## 12. Вытесненная сделка перечитывается, только когда соперницы нет

Code: `apps/api/src/pipedrive-sync/deals.ts:525-541` · key lines: 526, 533, 538, 539
```ts
export function openLiveDeal(alias: string): RawBuilder<boolean> {
  return sql<boolean>`(${sql.ref(`${alias}.status`)} = 'open' and ${sql.ref(`${alias}.archived_at`)} is null and ${sql.ref(`${alias}.deleted_at`)} is null)`
}

/**
 * У контакта `contact` в воронке и проекте сделки `alias` есть другая открытая сделка
 * (openLiveDeal) — соперница по индексу deal_one_open_per_contact.
 */
export function hasOpenRival(alias: string, contact: Expression<unknown>): RawBuilder<boolean> {
  return sql<boolean>`exists (
    select 1 from deal r
    where r.project_id = ${sql.ref(`${alias}.project_id`)}
      and r.pipeline_id = ${sql.ref(`${alias}.pipeline_id`)}
      and r.primary_contact_id = ${contact} and r.id <> ${sql.ref(`${alias}.id`)}
      and ${openLiveDeal('r')}
  )`
}
```

- Что делает: из сделок с открытой `OPEN_DEAL_CONFLICT` опрос перечитывает по id только те, у которых в CRM больше нет открытой соперницы того же контакта в той же воронке (её закрыли или убрали этим же опросом); такая сделка снова открывается той же версией. «Открытая соперница» записана один раз (`openLiveDeal`, `hasOpenRival`): ею пользуются `openRival` при записи сделки, вытесненные сделки опроса (`poll.ts:599`) и перенос сделок при объединении персон (`contacts.ts`, `moveContactRefs`).
- Почему здесь: правило ревью первого круга (C6).
- Без него: каждый опрос тратил запрос на каждую вытесненную сделку — 288 запросов в сутки на одну, при тысячах — дневной лимит.
- Требование: [Результат](../issues/16-poll-and-nightly-reconcile.md#результат)
- Риски и пробелы test-ов: `poll.test.ts` — «вытесненная сделка (OPEN_DEAL_CONFLICT) открывается, когда соперницу закрыли»: пока соперница открыта, запроса `/api/v2/deals/1003` нет; мутант без условия соперницы красный. Мутант `r.id <> ` → `r.id = ` в `hasOpenRival` роняет 13 тестов опроса, сверки и контактов.

## 13. Что сознательно не меняли

- `docker-compose.yml`: переменные `PIPEDRIVE_*` сервису `api` не передаются — файл вне тикета, шаг выпуска в «Результат».
- Клиент Pipedrive (`pipedrive-filters/client.ts`): путь с uuid лида не разрешён; события о лидах в `pipedrive_inbox` только отмечаются.
- Возврат из корзины той же версией — только у лидов. У сделок и контактов тесты тикетов 09 и 11 требуют, чтобы копия той же версии в корзине оставалась `unchanged`.
- Задачи по запросу (`bulk-job`, `field-purge`, `field-retype`, `inbound-replay`) проверяют флаг зеркала перед работой (`jobs.ts`, `refuseInMirror`, долг 10); тест — по каждой из четырёх очередей.
- Ревью первого круга, «не делать сейчас»: копия `writeDictionaries`, копии `openPendingLinks`, `sync-fake` поверх `load-fake`, общий кэш описаний полей, вторая правка в ту же секунду `update_time`, keepalive соединения `trySyncLock`.

## 14. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/ apps/api/src/cli/pipedrive-sync.test.ts apps/api/src/config.test.ts apps/api/src/deals/pipedrive-id.test.ts apps/api/src/jobs/jobs.test.ts apps/api/src/members/members.test.ts apps/api/src/middleware/mirror-mode.test.ts apps/api/src/pipedrive-filters/ apps/api/src/search/search.test.ts apps/api/src/trash/ packages/db/src/project-isolation.test.ts` — exit 0, 40 файлов, 714 тестов (круг 2).
- Мутанты в копии дерева по каждой находке ревью — все красные; один сначала выжил (перенос заметки объединением персон: заметку переписывала и сверка) — тест проверяет, что задачу и заметку перенесло объединение, а не перезапись. Круг 2: 15 мутантов, все красные; сначала выжили «список пропавших лидов только в итоге» и проекты на пути сделок и задач (тест был только на заметки) — дописаны тесты «сверка, оборвавшаяся после проверки лидов…» и «запись и удаление (is_deleted) задачи и сделки…».
- `pnpm lint` — exit 0; `pnpm typecheck` — exit 0; `gate fast` — exit 0.

## Проверить себя

1. Почему повтор той же версии сделки без записи (`unchanged`) может закрыть проблему во «Франче», а опоздавшая записанная версия — нет?
   - Ответ: закрытие идёт с версией записи и закрывает только проблемы без версии или не новее её; проблема версии T3 новее и опоздавшей T2, и повтора T2 — её не закроет ни то, ни другое, а проблему версии T1 закроют оба.
   - Строки: `packages/db/migrations/0060_pipedrive_issue_version.ts:62-65`
2. Лида нет в списках Pipedrive одну ночь, на следующую он снова есть. Что с его копией в CRM?
   - Ответ: ничего — в первую ночь он только запомнен в `leadsMissing`, в корзину уходят лишь пропавшие две сверки подряд; во вторую ночь его нет среди пропавших.
   - Строки: `apps/api/src/pipedrive-sync/reconcile.ts:357-362`
3. Синхронизация отключила участие пользователя, отключённого в Pipedrive, а администратор включил его обратно. Что сделает следующий опрос, пока пользователь в Pipedrive всё ещё отключён?
   - Ответ: ничего — учётная запись уже заблокирована синхронизацией, смены состояния нет, и `upsertUser` возвращается до переключения участий.
   - Строки: `apps/api/src/pipedrive-sync/users.ts:224-226`

## 15. Что нашёл review и что осталось

> NARROW: VERIFIED
>
> Узкий круг 3 (cf21e9fd..ba7d3ffa): находки круга 2 исправлены.
>
> - «Результат» тикета: правило B больше не обещает полный доступ учётной записи с паролем. Остаток `ensureMember` занесён в «Не сделано» (строка 80). Отказ возвращать из корзины сделки и контакты той же версии записан (строка 76).
> - Удаление (`is_deleted`) и перенос копии затрагивают только проекты зеркала (`deals.ts:870`, `tasks.ts:677`, `notes.ts:775`, `entities.ts:609/766/798`). Проба P4 зелёная.
> - `leadsMissing` сохраняется сразу после проверки лидов (`reconcile.ts:172`, `:378`). Проба P3b зелёная.
> - Ответ 401 обрывает проход (`poll.ts:192`).
> - Одна функция `pipedriveStatus` (`entities.ts:91-95`). Одно выражение «открытая соперница» (`deals.ts:525-541`), его используют `openRival`, `displacedDeals` и `moveContactRefs`.
>
> Act on: ничего.
>
> Проверено: `pnpm lint` exit 0, `pnpm typecheck` exit 0, `pnpm vitest run` (26 файлов, 440 тестов) exit 0. Мутанты `poll.ts:192`, `notes.ts:775`, `deals.ts:870`, `tasks.ts:677`, `reconcile.ts:172`, `:378`, `users.ts:222` — exit 1. `story-check --head ba7d3ffa` exit 0. Evidence-коммит 044d34f5 в ветке.
> Не удалось проверить: настоящий Pipedrive — токена нет; полный `pnpm test` локально — только CI по правилу владельца.
