# Code story — crm-pipedrive-sync 16: Опрос изменений и ночная полная сверка: удаления, объединения, очередь перечитывания

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 16 · PR: - · Language: ru

## 1. Что было не так

После первичной загрузки (тикет 15) CRM не узнавала об изменениях в Pipedrive: не было ни опроса «изменённых с курсора», ни ночной сверки, которая находит удалённое, объединённое и пропущенное. Очередь `pipedrive_inbox` никто не разбирал, переменных окружения для токена и расписаний не было. Вдобавок волна оставила двенадцать долгов прошлых тикетов: проблема синхронизации не знала версию записи и закрывалась старой версией, записи синхронизации могли взаимно блокироваться (40P01), задачи по запросу могли писать в проект, который уже стал зеркалом.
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

## 3. Опрос: курсор сдвигается только после записи пачки

Code: `apps/api/src/pipedrive-sync/poll.ts:377-380` · key lines: 378
```ts
  const done = async (name: LoadEntity, records: unknown[], result: EntityResult) => {
    await saveCursor(opts.db, name, maxUpdateTime(records), startedAt)
    out.push({ name, records: records.length, result })
  }
```

- Что делает: сначала читаются все изменённые списки, потом сущности пишутся по порядку зависимостей; курсор сущности (`greatest` прежнего и наибольшего `update_time` пачки) пишется только после её записи. Сбой или `PipedriveBlocked` при чтении оставляют все курсоры на месте.
- Почему здесь: тикет, п. 1 — «сдвиг курсора только после записи пачки».
- Без него: опрос, оборванный блокировкой Cloudflare, терял бы изменения между старым и новым курсором до ночной сверки.
- Требование: [Что сделать, п. 1](../issues/16-poll-and-nightly-reconcile.md#что-сделать)
- Риски и пробелы test-ов: `poll.test.ts` — «PipedriveBlocked — задача завершается… курсор не сдвинут» и «изменённая сделка… второй опрос ничего не пишет»; мутант «курсор без времени» красный. Перечитанные записи (вытесненные сделки, задачи перенесённой сделки) курсор не двигают — проверено на курсорах персон, задач и заметок.

## 4. Одна запись по id: удалена, объединена или изменена

Code: `apps/api/src/pipedrive-sync/poll.ts:231-250` · key lines: 238, 239, 243, 244, 248
```ts
export async function refreshRecord(
  opts: SyncOptions,
  ctx: LoadContext,
  entity: RefreshEntity,
  id: number,
): Promise<'trashed' | 'merged' | 'written' | 'skipped'> {
  const raw = await fetchRecord(opts.client, entity, id)
  if (raw === null || raw === undefined) {
    await trashRecord(opts.db, entity, id, null)
    return 'trashed'
  }
  const winner = mergedTo(raw)
  if (winner !== null && winner !== id) {
    await mergeRecord(opts.db, entity, id, winner)
    return 'merged'
  }
  if (recordId(raw) !== id) return 'skipped'
  await writeRecords(opts, ctx, entity, [raw])
  return 'written'
}
```

- Что делает: перечитывает запись Pipedrive по id. Нет (404, 410) — копии во всех проектах в корзину функциями модулей (`trashLinked`), `merged_to_id` — объединение (`mergeLinked`), иначе — запись обычным путём, где модуль сам сравнивает версии.
- Почему здесь: тикет, п. 1 (строка `pipedrive_inbox` — «перечитать запись по id и записать») и п. 2; решение владельца по В4 — удалённое в корзину, не стирать.
- Без него: опоздавшее событие писало бы своё тело поверх более новой копии; удалённое в Pipedrive оставалось бы живым в CRM.
- Требование: [Что сделать, п. 1–2](../issues/16-poll-and-nightly-reconcile.md#что-сделать)
- Риски и пробелы test-ов: `poll.test.ts` — «событие со старым update_time после нового», «строка pipedrive_inbox обработана один раз», «запись удалена, стёрта очисткой корзины и восстановлена». События о лидах (id — uuid) только отмечаются: клиент Pipedrive не пускает путь с uuid — записано в «Результат».

## 5. Сверка удаляет только после проверки по id

Code: `apps/api/src/pipedrive-sync/reconcile.ts:215-245` · key lines: 220, 225, 229, 235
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
    } else {
      for (const id of gone) {
        const outcome = await refreshRecord(opts, ctx, entity, id)
        report.gone[outcome] += 1
      }
      // Перечитывание заменило список сущности одной записью: следующим шагам нужен полный.
      if (gone.length > 0) {
        ctx.setList(list, records)
        if (entity === 'deal') ctx.setList('deal_products', full.get('deal_products') ?? [])
      }
    }
    entities.push(report)
  }
```

- Что делает: живая копия, которой нет в полном списке Pipedrive, перечитывается по id (шаг 4) — в корзину она уходит только по ответу 404/410. Подозрительно много таких копий (больше 200 и больше пятой части живых) — шаг удаления пропускается с записью в журнал. Ссылка проигравшей объединения, которая уже ведёт на копию победителя, исчезнувшей не считается.
- Почему здесь: тикет, п. 2 (удаление — `trashLinked`, объединение — `mergeLinked`); проверка удаления по id и порог — решение без владельца, в «Результат». Линза безопасности тикета — «удаления и объединения (потеря данных)».
- Без него: неполный список Pipedrive (обрыв страниц, сбой API) уводил бы в корзину живые записи; объединённая запись перечитывалась бы каждую ночь.
- Требование: [Что сделать, п. 2](../issues/16-poll-and-nightly-reconcile.md#что-сделать)
- Риски и пробелы test-ов: `reconcile.test.ts` — удалённая сделка, объединённый контакт, объединённая организация, заглушка `no-person:`. Порог SUSPICIOUS_GONE тестом не покрыт: в фейке 50 сделок.

## 6. Превращённый лид — в корзину до записи сделок

Code: `apps/api/src/pipedrive-sync/reconcile.ts:160-166` · key lines: 163
```ts
  // Лиды, которых нет ни в активных, ни в архивных (удалены, в том числе превращены в сделку), —
  // в корзину до записи сделок: сделка из превращённого лида не упирается в сделку-лид
  // (OPEN_DEAL_CONFLICT) и пишется этой же сверкой.
  const leadsGone = await trashGoneLeads(opts, [
    ...(full.get('leads') ?? []),
    ...(full.get('archived_leads') ?? []),
  ])
```

- Что делает: до записи сделок кладёт в корзину копии лидов, которых нет ни в одном полном списке лидов; сделка из превращённого лида той же персоны пишется в этом же проходе.
- Почему здесь: сообщение координатора от тикета 17 (лиды), п. 2 — порядок «ушедшие лиды до записи сделок»; «Результат» тикета 17.
- Без него: сделка из лида упиралась бы в открытую сделку-лид того же контакта (`OPEN_DEAL_CONFLICT`) и ждала бы следующей ночи.
- Требование: [Результат, лиды](../issues/16-poll-and-nightly-reconcile.md#результат)
- Риски и пробелы test-ов: `reconcile.test.ts` — «лид, превращённый в сделку»; мутант «лиды в корзину после сделок» красный. Лид удаляется по отсутствию в списках, без перечитывания по id (клиент не пускает путь с uuid).

## 7. Задачи по запросу не пишут в проект зеркала

Code: `apps/api/src/jobs/jobs.ts:525-536` · key lines: 531, 532
```ts
async function refuseInMirror(db: Kysely<Database>, projectId: string): Promise<void> {
  const row = await db
    .selectFrom('project')
    .select('pipedrive_mirror')
    .where('id', '=', projectId)
    .executeTakeFirst()
  if (row?.pipedrive_mirror === true) {
    throw new ProjectInMirror(
      `PROJECT_MIRROR_READ_ONLY: проект ${projectId} в зеркале Pipedrive — задача не выполняется`,
    )
  }
}
```

- Что делает: массовая операция, удаление и смена типа поля, повтор входящих перед работой проверяют флаг зеркала и отказывают с `PROJECT_MIRROR_READ_ONLY`.
- Почему здесь: общий бриф волны, долг 10 — гонка включения зеркала: задачу могли поставить до включения, а выполнить после.
- Без него: задача, поставленная за миг до `load`, меняла бы данные проекта, который уже только зеркало Pipedrive.
- Требование: [Результат, долг 10](../issues/16-poll-and-nightly-reconcile.md#результат)
- Риски и пробелы test-ов: `jobs.test.ts` — «задача, которая меняет данные проекта, в проекте зеркала не выполняется» на очереди `field-purge`; остальные три очереди — тем же вызовом, отдельными тестами не покрыты.

## 8. Остановка расхода и ошибки задачи без токена

Code: `apps/api/src/pipedrive-sync/poll.ts:737-753` · key lines: 746, 747, 750, 752
```ts
export async function runSyncJob(
  name: string,
  fn: () => Promise<unknown>,
  secret: string,
  log: (message: string) => void,
): Promise<void> {
  try {
    await fn()
  } catch (error) {
    if (isPipedriveStop(error)) {
      log(
        `${name}: Pipedrive остановил расход — ${safeErrorText(error, secret)}; следующий запуск по расписанию`,
      )
      return
    }
    throw new Error(`${name}: ${safeErrorText(error, secret)}`)
  }
```

- Что делает: `PipedriveBlocked`, дневной лимит и предел токенов — запись в журнал и конец задачи без ошибки; другая ошибка — новая, с текстом без токена (`***`) и без DETAIL базы (только SQLSTATE), потому что pg-boss хранит ошибку задачи в своей таблице.
- Почему здесь: тикет, п. 5 и «Done when» — токен не попадает в журнал задач.
- Без него: задача, остановленная блокировкой, повторялась бы и долбила Pipedrive; токен или данные записи могли бы лечь в `pgboss.job.output`.
- Требование: [Что сделать, п. 5](../issues/16-poll-and-nightly-reconcile.md#что-сделать)
- Риски и пробелы test-ов: `poll.test.ts` — «другая ошибка задачи — без токена и без DETAIL базы»; `jobs.test.ts` — «сбой опроса: ошибка задачи и журнал — без токена» (проверяет все строки `pgboss.job` очередей синхронизации).

## 9. Что сознательно не меняли

- `docker-compose.yml`: переменные `PIPEDRIVE_*` сервису `api` не передаются — файл вне тикета, шаг выпуска в «Результат».
- Клиент Pipedrive (`pipedrive-filters/client.ts`): путь с uuid лида не разрешён; события о лидах в `pipedrive_inbox` только отмечаются.
- Расписания ставятся при заданном токене и без проекта в зеркале — задача без зеркала ничего не делает; решение без владельца, в «Результат».

## 10. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/ apps/api/src/config.test.ts apps/api/src/jobs/jobs.test.ts apps/api/src/jobs/stop.test.ts apps/api/src/bulk/bulk.test.ts apps/api/src/intake/replay-status.test.ts apps/api/src/fields/fields.test.ts apps/api/src/cli/ packages/db/src/project-isolation.test.ts` — exit 0, 34 файла, 569 тестов (после перебазирования на тикет 17).
- `pnpm vitest run apps/api/src/pipedrive-sync/poll.test.ts` — exit 0, 13 тестов; `reconcile.test.ts` — exit 0, 12 тестов.
- Мутанты (21) по долгам и пунктам «Done when» — все красные. Два сначала выжили (перечитывание задач и заметок перенесённой сделки, дописывание её контакта): тест сдвигает курсоры задач, заметок, персон и организаций за их версии — после этого оба красные.
- `pnpm lint` — exit 0; `pnpm typecheck` — exit 0; `gate fast` — exit 0.

## Проверить себя

1. Почему повтор той же версии сделки без записи (`unchanged`) может закрыть проблему во «Франче», а опоздавшая записанная версия — нет?
   - Ответ: закрытие идёт с версией записи и закрывает только проблемы без версии или не новее её; проблема версии T3 новее и опоздавшей T2, и повтора T2 — её не закроет ни то, ни другое, а проблему версии T1 закроют оба.
   - Строки: `packages/db/migrations/0060_pipedrive_issue_version.ts:62-65`
2. Pipedrive отдал неполный список сделок — 300 из 2000 пропали. Что сделает сверка?
   - Ответ: 300 больше 200 и больше пятой части живых копий — шаг удаления пропускается с записью в журнал; а будь их меньше, каждая перечитывается по id и уходит в корзину только по 404/410.
   - Строки: `apps/api/src/pipedrive-sync/reconcile.ts:228-237`
3. Опрос упал на чтении задач (`PipedriveBlocked`). Что станет с курсором сделок, если сделки уже прочитаны?
   - Ответ: ничего — все списки читаются до записи, курсор каждой сущности пишется только после записи её пачки; задача завершится записью в журнал, следующая — по расписанию.
   - Строки: `apps/api/src/pipedrive-sync/poll.ts:377-380`
