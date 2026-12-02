# Code story — crm-history 08: Тестовые данные: массовые операции, откаты и серия изменений тестового ключа

Kind: pr · Epic: crm-history · Ticket: 08 · PR: - · Language: ru

## 1. Что было не так

`pnpm seed` не создавал ничего для эпика истории и отката: на свежей базе экран «Історія операцій» был пуст, откатывать было нечего, у ключа API не было изменений за сутки. Владелец и автотест приёмки (тикет 10) не могли пройти сценарий на правдоподобных данных. Кроме того, два теста `--reset` в `apps/api/src/cli/seed.test.ts` иногда падали: они выбирали сделки по случайному UUID и попадали на слитую сделку, а второй тест падал следом за первым.
- Требование: [Что сделать](../issues/08-seed-operations-and-key-changes.md#что-сделать), [Done when](../issues/08-seed-operations-and-key-changes.md#done-when)

## 2. Порядок записи — порядок времени

Code: `apps/api/src/seed/history-store.ts:159-163` · key lines: 160, 161, 162
```ts
  // Порядок выполнения — порядок времени: старые операции, запросы ключа (часы назад), свежие.
  for (const op of history.operations.filter((o) => o.ageDays > 0)) await writeOperation(ctx, op)
  const key = await writeApiKey(ctx, app, origin, knownKeys)
  for (const op of history.operations.filter((o) => o.ageDays === 0)) await writeOperation(ctx, op)
  return { counts: ctx.counts, key }
```
- Что делает: сначала старые массовые операции (их время потом сдвигается на 35–45 суток назад), затем запросы тестового ключа (сдвигаются на 22–2 часа назад), затем свежие операции, ручные правки и откат — сейчас.
- Почему здесь: движок отката упорядочивает правки поля по времени вставки строки истории (`recorded_at`). Если бы запись шла в другом порядке, сдвиг времени поставил бы правку раньше той, после которой она на самом деле сделана, и отчёт отката соврал бы. Файл назван в «Where in code» (`apps/api/src/seed/**`).
- Без него: на одной и той же сделке время и порядок правок расходились бы.
- Требование: [Что сделать](../issues/08-seed-operations-and-key-changes.md#что-сделать) — «старше 30 дней — сдвигом времени операции после её выполнения»
- Риски и пробелы test-ов: наборы сделок разных операций и запросов ключа не пересекаются (план), поэтому взаимный порядок между ними тест не проверяет; проверено, что строки истории старой операции лежат старше 30 дней.

## 3. Массовая операция — исполнителем приложения, сдвиг — один раз

Code: `apps/api/src/seed/history-store.ts:186-204` · key lines: 192, 199, 200
```ts
    jobId = await startOperation(ctx, op, dealIds)
    const id = jobId
    await service(ctx, (trx) => link(trx, ctx.pid, 'bulk_job', [{ id, key: op.key }]))
    ctx.counts.operations++
  }
  // Законченную задачу исполнитель не трогает; оборванную — доделывает.
  await runBulkJob(ctx.appDb, BULK_ACTIONS, { projectId: ctx.pid, bulkJobId: jobId })
  const operationId = await operationOfJob(ctx, jobId)
  // Операция ничего не изменила (все сделки отказали) — откатывать и править нечего.
  if (!operationId) return
  if (!ops.has(op.key)) {
    const id = jobId
    await service(ctx, async (trx) => {
      if (op.ageDays > 0) await shiftBulkOperation(trx, id, operationId, op.ageDays * 24)
      await link(trx, ctx.pid, 'history_operation', [{ id: operationId, key: op.key }])
    })
  }
  for (const edit of op.edits) await writeEdit(ctx, edit, null)
  if (op.undo && !ops.has(`${op.key}/undo`)) await writeUndo(ctx, op, operationId)
```
- Что делает: задача `bulk_job` создаётся так же, как маршрутом запуска (проверка права и параметров, запись `bulk.started`), и выполняется `runBulkJob` с реестром действий API. Сдвиг времени и пометка операции идут одной транзакцией: повторный запуск видит пометку и не сдвигает второй раз. Потом — ручные правки и, для смены этапа, откат.
- Почему здесь: тикет требует создавать операции функциями приложения, а не вставкой: так у строк истории есть связь с операцией (тикет 01).
- Без него: история не была бы связана с операцией, и «Скасувати» нечего было бы откатывать.
- Требование: [Что сделать](../issues/08-seed-operations-and-key-changes.md#что-сделать)
- Риски и пробелы test-ов: оборванный между созданием задачи и пометкой запуск оставит лишнюю задачу; тест этого не воспроизводит.

## 4. Ручная правка — изменение человека без операции

Code: `apps/api/src/seed/history-store.ts:336-351` · key lines: 339, 347
```ts
  const changeId = await withProject(ctx.appDb, ctx.pid, async (trx) => {
    const access = await loadMemberAccess(trx, userId)
    if (!access) throw new Error(`ручная правка ${edit.key}: ${edit.byKey} не участник проекта`)
    const bulk: BulkContext = {
      bulkJobId: '',
      initiatorId: userId,
      access,
      viewer: await resolveViewer(trx, userId, PROJECT_TEAMS),
      params,
    }
    try {
      await EDIT_ACTIONS[change.kind].apply(trx, dealId, bulk)
    } catch (error) {
      if (error instanceof BulkRecordError) return null
      throw error
    }
```
- Что делает: правка одной сделки от имени человека тем же действием, что у массовой операции, но вне операции: в транзакции нет описания операции, строка истории получает автора-пользователя и `operation_id = null`. Для движка отката это правка человека после операции.
- Почему здесь: маршрут карточки работает только по сессии, а входа у seed нет. Решено без владельца — подтвердить (записано в «Результат» тикета).
- Без него: предпросмотр отката не показал бы пропусков, а отчёт отката seed — «змінено після операції».
- Требование: [Что сделать](../issues/08-seed-operations-and-key-changes.md#что-сделать) — «у одной свежей — ручные правки части сделок после неё»
- Риски и пробелы test-ов: это не тот же путь, что карточка сделки (нет её проверок полей); тест проверяет только итог — строку истории человека после операции и пропуск в отчёте.

## 5. Запрос ключа — настоящий HTTP-запрос к приложению

Code: `apps/api/src/seed/history-store.ts:603-636` · key lines: 603, 607, 626, 630, 636
```ts
  const answer = await keyCall(
    app,
    origin,
    key,
    `seed:${ctx.plan.code}:${request.key}`,
    call.path,
    call.body,
  )
  if (answer.status !== call.expected) {
    // В тексте — только код ответа и код ошибки: секрета ключа в нём нет.
    throw new Error(
      `запрос тестового ключа ${request.key}: ответ ${answer.status} ${String(answer.json.code ?? '')}`,
    )
  }
  const recordId =
    request.kind === 'stage' || request.kind === 'owner'
      ? ctx.dealIds.get(request.dealKey)
      : (answer.json.id as string | undefined)
  if (!recordId) throw new Error(`запрос тестового ключа ${request.key}: в ответе нет id`)
  // Операция запроса — по записи, которую он создал или изменил: и для нового ответа, и для
  // повтора сохранённого (Idempotency-Key).
  const operation = await ctx.serviceDb
    .selectFrom('history_operation as o')
    .innerJoin('history_operation_record as r', 'r.operation_id', 'o.id')
    .select('o.id')
    .where('o.project_id', '=', ctx.pid)
    .where('o.api_key_id', '=', key.apiKeyId)
    .where('r.entity_id', '=', recordId)
    .where('o.id', 'not in', [...ops.values(), '00000000-0000-0000-0000-000000000000'])
    .orderBy('o.started_at', 'desc')
    .executeTakeFirst()
  // Запрос ничего не изменил (сделка уже у этого ответственного или на этом этапе — например,
  // осталась от прошлого запуска после --reset): операции нет, помечать нечего.
  if (!operation) return
```
- Что делает: запрос идёт в `createApp` с `Authorization: Bearer` и `Idempotency-Key`: та же проверка ключа, права роли, операция истории и журнал, что снаружи. Операция запроса ищется по записи, которую он создал или изменил, — и для нового ответа, и для повтора сохранённого. Запрос, который ничего не изменил, операции не оставляет и не помечается.
- Почему здесь: тикет требует запросы ключа, а не прямую вставку. Секрет передаётся только в заголовке; текст ошибки содержит лишь код ответа.
- Без него: у изменений ключа не было бы операций `api_key_request`, и откат ключа за период не нашёл бы их.
- Требование: [Что сделать](../issues/08-seed-operations-and-key-changes.md#что-сделать), [Done when](../issues/08-seed-operations-and-key-changes.md#done-when) — секрет не в выводе и не в журнале сервера
- Риски и пробелы test-ов: сохранённый ответ по `Idempotency-Key` живёт 24 часа; запуск, оборванный между запросом и пометкой и повторённый позже, отправит запрос заново.

## 6. Сброс: какие операции — seed

Code: `apps/api/src/seed/store.ts:793-813` · key lines: 796, 806, 808, 813
```ts
  const base = await sql<{ id: string }>`
    select o.id from history_operation o
    where o.project_id = ${pid}
      and (o.id in ${marked('history_operation')} or o.bulk_job_id in ${marked('bulk_job')})
  `.execute(db)
  const baseIds = base.rows.map((r) => r.id)
  const keys = (
    await sql<{ id: string }>`select id from api_key where id in ${marked('api_key')}`.execute(db)
  ).rows.map((r) => r.id)
  const none = '00000000-0000-0000-0000-000000000000'
  const inList = (ids: string[]) => sql`(${sql.join([...ids, none])})`
  const undos = await sql<{ id: string }>`
    select u.id from history_operation u
    where u.project_id = ${pid} and u.kind = 'undo' and not (u.id = any(${[...baseIds, none]}::uuid[]))
      and (u.undo_of_id in ${inList(baseIds)} or u.undo_api_key_id in ${inList(keys)})
      and not exists (
        select 1 from history_operation t
        where t.undone_by = u.id and not (t.id = any(${[...baseIds, none]}::uuid[]))
      )
  `.execute(db)
  const ops = [...baseIds, ...undos.rows.map((r) => r.id)]
```
- Что делает: операции seed — помеченные и операции помеченных задач. К ним добавляются откаты, которые отменяют только операции seed (их мог запустить и человек). Откат ключа, который задел и чужие операции, остаётся — вместе с ключом.
- Почему здесь: `--reset` удаляет только созданное командой (тикет crm-deals/10); заметки ключа на сделках seed иначе держали бы сделки, а строки истории и операции — ключ.
- Без него: после `--reset` проект seed оставался бы целиком: `hasHandMadeData` видел бы задачи и заметки.
- Требование: [Что сделать](../issues/08-seed-operations-and-key-changes.md#что-сделать)
- Риски и пробелы test-ов: тест проверяет сброс проекта, в котором есть ручные записи, и полный сброс; ключ, которым человек сам делал запросы, тестом не покрыт.

## 7. Тесты --reset: выбор по ключу плана и чистый старт

Code: `apps/api/src/cli/seed.test.ts:1284-1294` · key lines: 1286, 1288, 1290, 1293
```ts
        .where('d.project_id', '=', alpi)
        .where('p.code', '=', 'alpi')
        .where('l.external_id', 'like', 'deal-%')
        .where('cl.external_id', 'like', 'contact-%')
        .where('d.merged_into_id', 'is', null)
        .where('d.deleted_at', 'is', null)
        .where(sql<SqlBool>`not exists (
          select 1 from merge_record m where d.primary_contact_id in (m.survivor_id, m.merged_id)
        )`)
        .orderBy('l.external_id')
        .execute()
```
- Что делает: сделки для проверки — только сделки плана (`deal-…` у контакта `contact-…`), не слитые, не в корзине, без контактов из слияний, по порядку ключа. Каждый тест `--reset` начинает с `freshSeed()`: удаляет все проекты и запускает seed заново.
- Почему здесь: дополнение владельца к тикету требует детерминированного выбора и независимых тестов.
- Без него: при неудачном UUID первой оказывалась слитая сделка; сброс оставлял её пару, тест падал, а второй тест падал из-за оставшихся записей (те же сообщения, что на main: «ожидалось 2 сделки, получено 7»).
- Требование: [Done when](../issues/08-seed-operations-and-key-changes.md#done-when) — дополнение владельца (2026-12-02)
- Риски и пробелы test-ов: `freshSeed` добавляет по запуску seed на каждый тест `--reset`. Под нагрузкой параллельных файлов растёт только время: прежний тест «--reset удаляет…» с тремя запусками seed однажды не уложился в 180 с, поэтому он разделён на два. Общих ресурсов у файлов нет — у каждого свой PostgreSQL и своя временная папка.

## 8. Название ключа seed — не то, что в тексте тикета

Code: `apps/api/src/seed/history-plan.ts:22-27` · key lines: 23, 24, 27
```ts
/**
 * Название тестового ключа API в каждом проекте seed. Не «Автоматизація (тест)»: этот ключ на
 * данных seed создаёт приёмка crm-api (`.scratch/crm-api/spec.md`, шаг 1; её автотест и e2e), а
 * название уникально среди неотозванных ключей проекта.
 */
export const SEED_API_KEY_NAME = 'Автоматизація (тестові дані)'
```
- Что делает: ключ seed называется «Автоматизація (тестові дані)».
- Почему здесь: тикет называет ключ «Автоматизація (тест)», но ключ с этим названием на данных seed создаёт сама приёмка crm-api — шаг 1 приёмки владельцем (`.scratch/crm-api/spec.md:134`), её автотест и e2e. Название уникально среди неотозванных ключей проекта. Отступление записано в «Результат» тикета — подтвердить.
- Без него: автотест `apps/api/src/acceptance/crm-api.acceptance.test.ts` получал `409 API_KEY_NAME_TAKEN` на шаге 1 и падал целиком (видно на прогоне всего пакета api); владелец получил бы тот же отказ на своей приёмке crm-api.
- Требование: [Что сделать](../issues/08-seed-operations-and-key-changes.md#что-сделать) — «Тестовый ключ API «Автоматизація (тест)»»
- Риски и пробелы test-ов: тесты seed берут название из константы; что оно не совпадает с ключом приёмки crm-api, проверяет только прогон её автотеста.

## 9. Что сознательно не меняли

Движок отката, маршруты истории и ключей, исполнитель массовых операций не менялись: seed только вызывает их. Приёмку crm-api и её ключ «Автоматизація (тест)» не трогали: это принятая спецификация другого эпика и файлы вне «Where in code».

## 10. Как проверено

`pnpm vitest run apps/api/src/cli apps/api/src/seed` — exit 0 (4 файла, 32 теста, в том числе ночной прогон полного объёма). Десять прогонов `pnpm vitest run apps/api/src/cli/seed.test.ts` подряд — все exit 0. Десять прогонов всего пакета api (`pnpm vitest run --project api`, файлы тестов идут параллельно) подряд — все exit 0 (888 тестов; до разделения теста «--reset удаляет…» один прогон из десяти упал по времени 180 с). `pnpm verify` — exit 0. Мутант старого выбора (слитая сделка первой) — тест «--reset удаляет…» красный, «--reset оставляет сделку seed…» красный; второй мутант — только во втором тесте — красный сам по себе. Мутанты самопроверки (нет сдвига времени старой операции, нет ручных правок, секрет в выводе, `--reset` без удаления истории) — каждый роняет свой тест. `gate fast` — exit 0.

## Проверить себя

1. Почему запросы ключа выполняются между старыми и свежими операциями, а не в конце?
   - Ответ: их время сдвигается на часы назад; выполненные в конце, они оказались бы по времени раньше свежих операций и правок, сделанных до них, и порядок правок для движка отката разошёлся бы с настоящим.
   - Строки: `apps/api/src/seed/history-store.ts:159-163`
2. Что не даёт повторному запуску сдвинуть старую операцию ещё на 35 суток?
   - Ответ: сдвиг и пометка операции ссылкой seed пишутся одной транзакцией; повторный запуск видит пометку и сдвиг пропускает.
   - Строки: `apps/api/src/seed/history-store.ts:186-204`
3. Какой откат `--reset` оставит, хотя он ссылается на операции seed?
   - Ответ: откат ключа за период, который отменил и операции, сделанные не seed; вместе с ним остаётся ключ.
   - Строки: `apps/api/src/seed/store.ts:793-813`

## 11. Что нашёл review и что осталось

> VERIFIED
> Noted: [low] отчёт исполнителя ссылается на мутанты по строкам apps/api/src/cli/seed.test.ts:821 и :1119 из состояния до разделения теста; на голове выбор записей — :1293 и :1627; ни от чего не зависит
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 89495
>
> could not verify: e2e не запускался (шаги 7-8 e2e/acceptance.spec.ts и приёмка crm-api проверены чтением кода); «не в журнале сервера» проверено только через консоль процесса seed

Code: `apps/api/src/cli/seed.test.ts:821-821` · key lines: 821

```ts
        ])
```
