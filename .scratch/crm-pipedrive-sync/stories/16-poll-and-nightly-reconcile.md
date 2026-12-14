# Code story — crm-pipedrive-sync 16: Опрос изменений и ночная полная сверка: удаления, объединения, очередь перечитывания

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 16 · PR: - · Language: ru

## 1. Что было не так

После первичной загрузки (тикет 15) CRM не узнавала об изменениях в Pipedrive: не было ни опроса «изменённых с курсора», ни ночной сверки, которая находит удалённое, объединённое и пропущенное. Очередь `pipedrive_inbox` никто не разбирал, переменных окружения для токена и расписаний не было. Вдобавок волна оставила двенадцать долгов прошлых тикетов: проблема синхронизации не знала версию записи и закрывалась старой версией, записи синхронизации могли взаимно блокироваться (40P01), задачи по запросу могли писать в проект, который уже стал зеркалом. Ревью первого круга нашло ещё: отключение пользователя Pipedrive отключало чужие учётные записи по email и ломало тест тикета 06, сверка навсегда клала в корзину живой лид, курсор сделок сдвигался при остановке расхода на товарах, объединения персон и сделок не переносили сделки и задачи, ошибка одной записи роняла весь опрос.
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

Code: `apps/api/src/pipedrive-sync/poll.ts:488-493` · key lines: 492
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

Code: `apps/api/src/pipedrive-sync/poll.ts:286-305` · key lines: 292, 294, 299, 303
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
  const winner = mergedTo(raw)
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

## 5. Отказ по одной записи не останавливает проход

Code: `apps/api/src/pipedrive-sync/poll.ts:174-189` · key lines: 182, 184, 185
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
    if (!(error instanceof PipedriveError) || isPipedriveStop(error)) throw error
    const status = /^Pipedrive ответил (\d{3}) /.exec(error.message)?.[1]
    if (status === undefined || status === '429') throw error
    failed.push({ entity, id, code: `HTTP_${status}` })
    return null
  }
}
```

- Что делает: чтение одной записи по id (очередь, вытесненные сделки, контакты перенесённых сделок, исчезнувшие из списка при сверке) обёрнуто: ответ Pipedrive с кодом (403 без 429, 500) — в итог `failed` и журнал (сущность, id, код — без данных записи), проход идёт дальше. Остановка расхода, 429 и ошибки базы прерывают проход, как раньше.
- Почему здесь: в тикете не записано; правило — из ревью первого круга (C7).
- Без него: одна запись, на которую Pipedrive отвечает 500, роняла каждый опрос, и курсоры стояли.
- Требование: [Результат](../issues/16-poll-and-nightly-reconcile.md#результат)
- Риски и пробелы test-ов: `poll.test.ts` и `reconcile.test.ts` — «отказ Pipedrive по одной записи (500)»; мутант «любая ошибка прерывает проход» красный. Отдельного теста на 403 без 429 нет: путь кода тот же.

## 6. Сверка удаляет только после проверки по id

Code: `apps/api/src/pipedrive-sync/reconcile.ts:245-274` · key lines: 252, 258, 266, 267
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

## 7. Лид — в корзину только после двух сверок подряд без него

Code: `apps/api/src/pipedrive-sync/reconcile.ts:350-356` · key lines: 353, 354, 356
```ts
  const before = await previousMissingLeads(opts.db)
  let trashed = 0
  for (const id of missing) {
    if (!before.has(id)) continue
    if ((await trashLead(opts.db, id, null, projects)).length > 0) trashed += 1
  }
  return { trashed, missing: [...missing] }
```

- Что делает: лиды, которых нет ни в активных, ни в архивных списках, запоминаются в итоге сверки (`leadsMissing`); в корзину — только те, кого не было и в прошлую сверку, и только в проектах зеркала. Лид, который снова в списке, а его копия в корзине той же версии, запись возвращает из корзины (`leads.ts`, `comeBack`). Это по-прежнему до записи сделок: сделка из превращённого лида не упирается в сделку-лид.
- Почему здесь: лид по id не перечитывается (клиент Pipedrive не пускает путь с uuid), поэтому подтверждение удаления — вторая сверка; правило из ревью первого круга (C1), записано в «Решено без владельца».
- Без него: лид, на одну ночь выпавший из списка (сдвиг страниц), уходил в корзину, а вернувшись той же версией, писался `unchanged` и через 30 дней стирался очисткой корзины (проба ревью P3).
- Требование: [Результат, лиды](../issues/16-poll-and-nightly-reconcile.md#результат)
- Риски и пробелы test-ов: `reconcile.test.ts` — «лид, на одну сверку пропавший…», «лид, которого нет две сверки подряд…», «лид, превращённый в сделку: после второй сверки подряд…». Цена: превращённый лид уходит в корзину на вторую ночь.

## 8. Отключённый пользователь Pipedrive: только своя учётная запись и только при смене состояния

Code: `apps/api/src/pipedrive-sync/users.ts:223-241` · key lines: 223, 226, 228, 232, 239
```ts
    if (existing.hasPassword || role === 'admin') {
      return { synced, keepsAccess: true, kept: [] as string[] }
    }
    const ban = banned && !existing.banned
    const unban = !banned && existing.banned && existing.banReason === SYNC_BAN_REASON
    if (!ban && !unban) return { synced, keepsAccess: false, kept: [] as string[] }
    // Чужую учётную запись (конфликт ссылок, п. 4 тикета 06 — ensureMember вернёт UNKNOWN_USER)
    // не блокирует и не разблокирует.
    const links = await userLinkState(trx, existing.id, pdUser.id)
    if (links === 'conflict') return { synced, keepsAccess: false, kept: [] as string[] }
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

- Что делает: участия переключаются только в момент блокировки синхронизацией или её снятия, только у учётной записи, на которую ведёт ссылка `user` этого id Pipedrive, и только в проходе пользователей синхронизации (флаг `memberships`). Отключён — включённые участия проектов зеркала отключаются, сессии удаляются, когда включённых не осталось; снова активен — включаются участия, отключённые синхронизацией. Учётная запись с паролем и администратор системы доступ сохраняют — проблема `USER_KEEPS_ACCESS`. `revokeDisabledUser` удалён.
- Почему здесь: правило ревью первого круга (B) по spec.md («ручные изменения администратора не трогает») и решению владельца по тикету 06; записано в «Решено без владельца».
- Без него: администратор CRM терял сессии на каждом опросе, ручное включение участия отменялось, двойник по email отключал чужое участие, а тест тикета 06 (`members.test.ts:1211`) падал в CI.
- Требование: [Результат, долг 2](../issues/16-poll-and-nightly-reconcile.md#результат)
- Риски и пробелы test-ов: `users.test.ts` — пять тестов «смена состояния пользователя в проходе синхронизации»; `members.test.ts` — без изменений, зелёный. Пробел: `ensureMember` по-прежнему отключает участие учётной записи с паролем, отключённой в Pipedrive (тест тикета 06 этого требует).

## 9. Объединение персон: открытая сделка, упёршаяся в сделку победителя, вытесняется

Code: `apps/api/src/pipedrive-sync/deals.ts:659-666` · key lines: 659, 660, 661
```ts
    if (other && !laterThan(pd, other) && displace) {
      issues.raise.push({ ...key(OPEN_DEAL_CONFLICT), blocking: true })
      displaced = true
    } else if (other && !laterThan(pd, other)) {
      verdict(OPEN_DEAL_CONFLICT, false)
    } else if (other?.pipedriveId !== undefined) {
      rival = { id: other.id, pipedriveId: other.pipedriveId }
    }
```

- Что делает: объединение персон (`contacts.ts`, `moveContactRefs`) переносит на победителя сделки, людей задач и заметки проигравшего, кроме открытой сделки, у победителя которой уже открытая сделка в той же воронке (`deal_one_open_per_contact`). Такую сделку сверка переписывает (копия на контакте в корзине — признак `attached` у сделки): контакт — победитель, и если соперница не позже — сделка уходит в архив CRM с блокирующей `OPEN_DEAL_CONFLICT`, а не блокируется на контакте в корзине. Объединение сделок так же переносит задачи проигравшей (`task.deal_id`).
- Почему здесь: правило ревью первого круга (C4, C5) и правило В12 для двух открытых сделок контакта (`deals.ts`).
- Без него: после объединения персон сделка оставалась на проигравшем контакте в корзине и через 30 дней теряла контакт; задача объединённой сделки оставалась на сделке в корзине (пробы ревью F3 и P2).
- Требование: [Результат, долг 6](../issues/16-poll-and-nightly-reconcile.md#результат)
- Риски и пробелы test-ов: `reconcile.test.ts` — «контакт, объединённый в Pipedrive… без смены их версии» (сделки, задача, заметка, вытесненная сделка выиграна и снята из архива), «сделка, объединённая в Pipedrive…». Заметки проигравшей сделки переносит перезапись сверки: у роли приложения нет права менять `note.deal_id`.

## 10. Вытесненная сделка перечитывается, только когда соперницы нет

Code: `apps/api/src/pipedrive-sync/poll.ts:589-604` · key lines: 599, 602, 603
```ts
      sql<{ pipedrive_id: string }>`
        select distinct i.pipedrive_id
        from pipedrive_issue i
        join external_link l
          on l.project_id = i.project_id and l.entity_type = 'deal'
          and l.source = ${PIPEDRIVE_SOURCE} and l.external_id = i.pipedrive_id
        join deal d on d.id = l.entity_id::uuid and d.project_id = l.project_id
        where i.project_id = ${projectId}::uuid and i.entity = 'deal'
          and i.code = ${OPEN_DEAL_CONFLICT} and i.resolved_at is null
          and d.deleted_at is null
          and not exists (
            select 1 from deal r
            where r.project_id = d.project_id and r.pipeline_id = d.pipeline_id
              and r.primary_contact_id = d.primary_contact_id and r.id <> d.id
              and r.status = 'open' and r.archived_at is null and r.deleted_at is null
          )
```

- Что делает: из сделок с открытой `OPEN_DEAL_CONFLICT` опрос перечитывает по id только те, у которых в CRM больше нет открытой соперницы того же контакта в той же воронке (её закрыли или убрали этим же опросом); такая сделка снова открывается той же версией.
- Почему здесь: правило ревью первого круга (C6).
- Без него: каждый опрос тратил запрос на каждую вытесненную сделку — 288 запросов в сутки на одну, при тысячах — дневной лимит.
- Требование: [Результат](../issues/16-poll-and-nightly-reconcile.md#результат)
- Риски и пробелы test-ов: `poll.test.ts` — «вытесненная сделка (OPEN_DEAL_CONFLICT) открывается, когда соперницу закрыли»: пока соперница открыта, запроса `/api/v2/deals/1003` нет; мутант без условия соперницы красный.

## 11. Что сознательно не меняли

- `docker-compose.yml`: переменные `PIPEDRIVE_*` сервису `api` не передаются — файл вне тикета, шаг выпуска в «Результат».
- Клиент Pipedrive (`pipedrive-filters/client.ts`): путь с uuid лида не разрешён; события о лидах в `pipedrive_inbox` только отмечаются.
- Возврат из корзины той же версией — только у лидов. У сделок и контактов тесты тикетов 09 и 11 требуют, чтобы копия той же версии в корзине оставалась `unchanged`.
- Задачи по запросу (`bulk-job`, `field-purge`, `field-retype`, `inbound-replay`) проверяют флаг зеркала перед работой (`jobs.ts`, `refuseInMirror`, долг 10); тест — по каждой из четырёх очередей.
- Ревью первого круга, «не делать сейчас»: копия `writeDictionaries`, копии `openPendingLinks`, `sync-fake` поверх `load-fake`, общий кэш описаний полей, вторая правка в ту же секунду `update_time`, keepalive соединения `trySyncLock`.

## 12. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/ apps/api/src/cli/pipedrive-sync.test.ts apps/api/src/config.test.ts apps/api/src/deals/pipedrive-id.test.ts apps/api/src/jobs/jobs.test.ts apps/api/src/members/members.test.ts apps/api/src/middleware/mirror-mode.test.ts apps/api/src/pipedrive-filters/ apps/api/src/search/search.test.ts apps/api/src/trash/ packages/db/src/project-isolation.test.ts` — exit 0, 40 файлов, 709 тестов.
- Мутанты в копии дерева по каждой находке ревью — все красные; один сначала выжил (перенос заметки объединением персон: заметку переписывала и сверка) — тест проверяет, что задачу и заметку перенесло объединение, а не перезапись.
- `pnpm lint` — exit 0; `pnpm typecheck` — exit 0; `gate fast` — exit 0.

## Проверить себя

1. Почему повтор той же версии сделки без записи (`unchanged`) может закрыть проблему во «Франче», а опоздавшая записанная версия — нет?
   - Ответ: закрытие идёт с версией записи и закрывает только проблемы без версии или не новее её; проблема версии T3 новее и опоздавшей T2, и повтора T2 — её не закроет ни то, ни другое, а проблему версии T1 закроют оба.
   - Строки: `packages/db/migrations/0060_pipedrive_issue_version.ts:62-65`
2. Лида нет в списках Pipedrive одну ночь, на следующую он снова есть. Что с его копией в CRM?
   - Ответ: ничего — в первую ночь он только запомнен в `leadsMissing`, в корзину уходят лишь пропавшие две сверки подряд; во вторую ночь его нет среди пропавших.
   - Строки: `apps/api/src/pipedrive-sync/reconcile.ts:350-356`
3. Синхронизация отключила участие пользователя, отключённого в Pipedrive, а администратор включил его обратно. Что сделает следующий опрос, пока пользователь в Pipedrive всё ещё отключён?
   - Ответ: ничего — учётная запись уже заблокирована синхронизацией, смены состояния нет, и `upsertUser` возвращается до переключения участий.
   - Строки: `apps/api/src/pipedrive-sync/users.ts:226-228`
