# Code story — crm-pipedrive-sync 38: Загрузка из Pipedrive: важность задачи не теряется

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 38 · PR: - · Language: ru

## 1. Что было не так

Pipedrive отдаёт важность задачи номером варианта, а загрузка понимала только слова low, medium и high. Важность каждой загруженной задачи оставалась пустой, отчёт об этом молчал, а повторная загрузка той же версии задачи ничего не исправляла.
- Требование: [Что сделать](../issues/38-task-priority.md#что-сделать)

## 2. Важность — по названию варианта

Code: `apps/api/src/pipedrive-sync/task-priority.ts:50-57` · key lines: 53, 56, 57
```ts
function levelOf(text: string): TaskPriority | null {
  const words =
    text
      .normalize('NFC')
      .toLowerCase()
      .match(/\p{L}+/gu) ?? []
  const [word, ...rest] = words.filter((w) => !NOISE.has(w))
  return word === undefined || rest.length > 0 ? null : (LEVEL_OF.get(word) ?? null)
```

- Что делает: берёт название варианта, отбрасывает слова вроде «пріоритет» и смотрит на остаток. Осталось ровно одно слово, и оно среди слов важности — это она. Иначе вариант не понят.
- Почему здесь: в описании API номер варианта связан только с его названием, а что значат порядок и цвет, не сказано. По справке Pipedrive названий три: High, Medium и Low. Про перевод там молчат, поэтому понятны и украинские, и русские формы.
- Без него: пришлось бы угадывать по порядку или цвету. Ошибка была бы не видна: «Low» стала бы высокой у тысяч задач.
- Требование: [Как сопоставляется важность](../issues/38-task-priority.md#как-сопоставляется-важность)
- Риски и пробелы test-ов: тесты проверяют три языка, оба вида номера, «Вище середнього», «High / Low» и пустое название. Настоящих названий никто не видел; на другом языке вариант останется непонятым, и отчёт его назовёт.

## 3. Что ждёт справочника, а что решил менеджер

Code: `apps/api/src/pipedrive-sync/task-priority.ts:121-137` · key lines: 123, 133, 134, 136
```ts
export const priorityEdited = (taskId: RawBuilder<string>) => sql<boolean>`exists (
  select 1 from change_log c
  where c.entity_type = 'task' and c.entity_id = ${taskId} and c.field = 'priority'
)`

/**
 * Непонятый номер важности задачи `t` (запись Pipedrive `pipedriveId`), который ждёт справочника:
 * важность пуста, и в CRM её не меняли; иначе null.
 */
export const priorityLeft = (
  t: { id: RawBuilder<string>; priority: RawBuilder<string | null> },
  pipedriveId: RawBuilder<string>,
) => sql<unknown>`case when ${t.priority} is null then (
  select u.data -> ${sql.lit(STANDARD_FIELDS_KEY)} -> 'priority' from pipedrive_unmapped u
  where u.entity_type = 'task' and u.entity_id = ${pipedriveId}
    and not ${priorityEdited(t.id)}
) end`
```

- Что делает: первый запрос спрашивает у журнала изменений, меняли ли важность задачи в CRM. Второй отдаёт сохранённый номер, если важность пуста и её не меняли: такую задачу можно дописать.
- Почему здесь: загрузка и раньше складывала непонятый номер в `pipedrive_unmapped`, а журнал пишет только CRM: синхронизация о задачах туда не пишет. Поэтому новых столбцов и миграции не нужно — тикет их запрещает.
- Без него: пустая важность значила бы и «не поняли», и «менеджер снял», и загрузка вернула бы снятое.
- Требование: [Что сделать, п. 5](../issues/38-task-priority.md#что-сделать)
- Риски и пробелы test-ов: тест ставит важность и снимает её, потом делает вариант понятным: пусто остаётся пустым. Если старую копию перенесённой задачи стёрла очистка корзины, признак теряется вместе с ней — это в «Результате» тикета.

## 4. Запись не затирает важность менеджера

Code: `apps/api/src/pipedrive-sync/tasks.ts:645-650` · key lines: 645, 650
```ts
  const edited = row?.priority_edited ? row : editedElsewhere
  const values = {
    type_id: type.id,
    subject: pd.subject ?? type.name,
    ...scheduleOf(pd, project.timezone),
    priority: edited ? edited.priority : pd.priority,
```

- Что делает: новая версия задачи из Pipedrive пишет все поля, но важность, которую меняли в CRM, остаётся. Сделку перенесли в другой проект — берётся важность прежней копии.
- Почему здесь: сюда приходят и загрузка, и опрос, и ночная сверка, поэтому правило одно на всех. Файл назван в тикете.
- Без него: любое изменение темы или срока в Pipedrive возвращало бы важность Pipedrive.
- Требование: [Done when](../issues/38-task-priority.md#done-when)
- Риски и пробелы test-ов: тест меняет три задачи в CRM, потом присылает из Pipedrive новую версию с другой важностью через опрос, загрузку и сверку. Важность, исправленная потом в самом Pipedrive, в такую задачу уже не придёт: так решено в задании.

## 5. Пустая важность дописывается той же версией

Code: `apps/api/src/pipedrive-sync/tasks.ts:745-753` · key lines: 745, 748, 750
```ts
  const newer = seen.find((s) => s.row && isNewer(s.row.updated_at, pd.updatedAt))
  if (newer) {
    // Задачу правили в CRM, а важность её номера стала понятна только теперь.
    if (leftPriority(ctx, newer.row) !== null) {
      await withSyncProject(ctx.db, newer.projectId, async (trx) =>
        fillPriority(trx, ctx, pd.pipedriveId, await taskRow(trx, pd.pipedriveId)),
      )
    }
    return [{ projectId: newer.projectId, id: newer.row?.id ?? null, outcome: 'unchanged' }]
```

- Что делает: задачу правили в CRM, поэтому её время новее версии Pipedrive, и такую версию загрузка отбрасывает. Перед этим она смотрит, не стал ли понятен сохранённый номер, и дописывает только важность. Время изменения и итог «не изменилась» прежние. Для равной версии то же делает `writeTask`.
- Почему здесь: номер в служебной таблице — от последней записанной версии, поэтому неважно, с какой версией задача пришла теперь.
- Без него: задачи, загруженные с пустой важностью, остались бы пустыми, пока их не изменят в Pipedrive.
- Требование: [Что сделать, п. 5](../issues/38-task-priority.md#что-сделать)
- Риски и пробелы test-ов: тесты проверяют равную и более старую версию, задачу в корзине и то, что соседние непонятые поля остаются в служебной таблице.

## 6. Ночная сверка находит такие задачи сама

Code: `apps/api/src/pipedrive-sync/reconcile.ts:250-263` · key lines: 250, 252, 260
```ts
  const priorities = taskPriorities(entity === 'task' ? await ctx.list('activity_fields') : [])
  /** Номер важности, который раньше не поняли, теперь понятен: запись её допишет. */
  const understood = (c: Copy) =>
    c.live &&
    ctx.projects.has(c.projectId) &&
    (priorities.find(c.priorityLeft)?.priority ?? null) !== null
  const toWrite = new Set<number>()
  for (const [id, raw] of pd) {
    const found = copies.get(id) ?? []
    if (
      found.some(understood) ||
      needsWrite(entity, raw, found, issues.has(id), dealProjects, owners(id, found))
    ) {
      toWrite.add(id)
```

- Что делает: сверка пишет только то, что разошлось. К расхождениям добавлены задачи, чей сохранённый номер теперь понятен.
- Почему здесь: опрос читает только изменённые задачи, а сверка — все: дописать остальные без новой загрузки может лишь она.
- Без него: после загрузки без справочника важность появилась бы только после ещё одной полной загрузки.
- Требование: [Что сделать, п. 5](../issues/38-task-priority.md#что-сделать)
- Риски и пробелы test-ов: тест загружает с пустым справочником, возвращает его и запускает сверку: важность на месте, `updated_at` тот же.

## 7. Старый архив без справочника

Code: `apps/api/src/pipedrive-sync/load.ts:1265-1277` · key lines: 1266, 1268, 1275, 1277
```ts
    // Записанные без справочника задачи — ещё раз: важность в них пуста.
    if (missing.includes('activity_fields') && written.delete('task')) await save()
    // Нет только справочника полей задач — так в архивах, снятых до тикета 38: загрузка идёт и без него.
    const optional = missing.join() === 'activity_fields'
    if (missing.length > 0) {
      try {
        await sameAccount()
        options.log(`Выгрузка из Pipedrive: ${missing.join(', ')}`)
        for (const l of missing) await archive.fetch(l, def, options.client, ctx)
      } catch (error) {
        if (!optional || !refused(error)) throw error
        options.log(`Справочник полей задач не выгружен: ${(error as Error).message}`)
        missing.length = 0
```

- Что делает: в папке не хватает только справочника — загрузка дочитывает его одним запросом. Pipedrive отказал (`4xx`, кроме `429`) — идёт дальше без него и пишет об этом. Задачи, которые прерванная загрузка уже записала, пишутся ещё раз.
- Почему здесь: это общий шаг выгрузки недостающих списков, и чужой аккаунт здесь уже проверяется.
- Без него: архив, снятый раньше, без доступа к Pipedrive не загрузился бы совсем или загрузился бы с пустой важностью молча.
- Требование: [Что сделать, п. 3](../issues/38-task-priority.md#что-сделать)
- Риски и пробелы test-ов: тесты: дочитан один список, `403`, `500`, `429`, отказ на новой выгрузке, прерванная загрузка. Если токен уже не действует, а архив новый, ничего не меняется: справочник в нём есть.

## 8. Отчёт показывает каждое сопоставление

Code: `apps/api/src/pipedrive-sync/load.ts:1619-1638` · key lines: 1623, 1629, 1633, 1636
```ts
export function prioritySummary({ priorities }: LoadResult): string[] {
  if (priorities === null) return []
  const used = priorities.variants.filter((v) => v.tasks > 0)
  const lines: string[] = []
  const known = used.flatMap((v) =>
    v.priority ? [`${variantName(v)} → ${PRIORITY_NAMES[v.priority]} — ${v.tasks}`] : [],
  )
  if (known.length > 0) {
    lines.push(`Важность задач, вариант Pipedrive → важность CRM, задач: ${known.join('; ')}`)
  }
  const lost = used.filter((v) => v.priority === null)
  if (lost.length > 0) {
    const total = lost.reduce((sum, v) => sum + v.tasks, 0)
    lines.push(
      `Важность не перенесена, задач: ${total} (${lost.map((v) => `вариант ${variantName(v)} — ${v.tasks}`).join('; ')}). В CRM она у них пустая, номера сохранены`,
    )
  }
  if (!priorities.dictionary) {
    lines.push(
      'Справочника полей задач в архиве нет, и Pipedrive его не отдал: что значит номер важности, неизвестно. Когда он станет доступен, важность допишет новая загрузка',
```

- Что делает: строит строки вывода: какой вариант стал какой важностью и у скольких задач, какие варианты не перенесены, есть ли справочник. В файле отчёта то же стоит таблицей, вместе с вариантами без задач.
- Почему здесь: числа считает последняя сверка архива с базой: она и так проходит все задачи, лишнего чтения нет.
- Без него: неверное сопоставление никто бы не заметил. Код выхода не меняется: тикет просит загрузку не останавливать.
- Требование: [Что сделать, п. 2](../issues/38-task-priority.md#что-сделать)
- Риски и пробелы test-ов: тест сверяет обе строки и таблицу. Числа — о том, что прислал Pipedrive; у задачи, важность которой меняли в CRM, она своя, и это написано над таблицей.

## 9. Пробный прогон называет неприсланные поля

Code: `apps/api/src/pipedrive-sync/probe.ts:1377-1391` · key lines: 1379, 1385, 1388
```ts
function gapLines(result: ProbeResult): string[] {
  const lines: string[] = []
  const gaps = probeGaps(result)
  if (gaps.length > 0) {
    lines.push(
      `Не посчитано: ${gaps.join(', ')}. Отчёт неполный, причины — в его разделе «Не посчитано»`,
    )
  }
  const fields = missingFields(result)
  if (fields.length > 0) {
    lines.push(
      `Pipedrive не прислал поля: ${fields.join(', ')}. Числа о них — «не посчитано», «неизвестно» или «не меньше», повтор прогона этого не изменит`,
    )
  }
  return lines
```

- Что делает: первой строкой итога и отчёта пишет, каких полей Pipedrive не прислал и у скольких записей. Непрошедшие шаги, если есть, стоят выше.
- Почему здесь: обе строки говорят, чего в отчёте нет. Но непрошедший шаг можно повторить, а неприсланное поле — нет, поэтому код выхода считает только `probeGaps`.
- Без него: «неизвестно» стояло бы в середине отчёта, и при коде `0` его легко пропустить.
- Требование: [Что сделать, п. 7](../issues/38-task-priority.md#что-сделать)
- Риски и пробелы test-ов: тесты: одно поле, несколько полей, вместе с непрошедшим шагом, полный ответ. Замечаются только поля, без которых прогон не может посчитать число.

## 10. Строк товаров меньше, чем обещано

Code: `apps/api/src/pipedrive-sync/probe.ts:642-650` · key lines: 642, 645, 650
```ts
        const promised = unreadLines.get(dealId) ?? 0
        if (!unreadLines.delete(dealId)) continue
        const got = answered.get(dealId) ?? 0
        if (promised > 0 && got === 0) {
          lines.dealsSilent++
          continue
        }
        lines.dealsRead++
        if (got < promised) lines.dealsFewer++
```

- Что делает: хранит `products_count` сделки числом и сравнивает с числом пришедших строк. Ни одной — сделка не прочитана, как раньше. Меньше, но есть — сделка прочитана и попадает в справочное число.
- Почему здесь: здесь уже решалось, прочитана ли сделка; раньше хранилось только «товары есть».
- Без него: недостающие строки никак не проявились бы.
- Требование: [Что сделать, п. 7](../issues/38-task-priority.md#что-сделать)
- Риски и пробелы test-ов: тест проверяет две строки из пяти и полный ответ. Что именно считает `products_count`, Pipedrive не описывает, поэтому на код выхода число не влияет.

## 11. Что сознательно не меняли

Скидки, метки, причины проигрыша и результат задачи переносятся как раньше: это отдельные решения. Важность не угадывается по порядку, цвету и номеру. Миграций нет.
- Требование: [Как сопоставляется важность](../issues/38-task-priority.md#как-сопоставляется-важность)

## 12. Как проверено

- `gate fast` (lint и typecheck) — exit 0.
- `pnpm vitest run` по 21 файлу: `task-priority`, `tasks`, `entities`, `load`, `load-check`, `load-resume`, `load-changed`, `load-order`, `load-memory`, `load-crash-resumed-same-1`, `archive`, `poll`, `reconcile`, `labels`, `purchases`, `acceptance`, `probe`, `probe-incomplete`, `jobs`, `cli/pipedrive-sync`, `cli/local-stand` — exit 0, 464 теста.
- 15 поломок по одной, каждую нашёл тест: важность менеджера, перенос в другой проект, дописывание той же и старой версией, корзина, сверка, `429` и `5xx` как отказ, второй запрос справочника, лишнее слово в названии.
- Настоящий Pipedrive не запрашивался.
- Требование: [Done when](../issues/38-task-priority.md#done-when)

## Проверить себя

1. Менеджер поставил задаче важность и снял её. В Pipedrive у задачи вариант, который CRM раньше не понимала, а теперь понимает. Что сделает ночная сверка?
   - Ответ: Ничего: в журнале есть правка важности, и пустое значение — решение менеджера, а не ожидание справочника.
   - Строки: `apps/api/src/pipedrive-sync/task-priority.ts:121-137`
2. Почему отказ `403` на справочник не останавливает загрузку старого архива, а `500` останавливает?
   - Ответ: Повтор после `403` ничего не даст, а загрузить архив надо. Сбой пройдёт, и лучше подождать, чем записать пустую важность.
   - Строки: `apps/api/src/pipedrive-sync/load.ts:637-639`
3. В аккаунте вариант называется «Вище середнього». Почему важность остаётся пустой, хотя слово «середній» CRM знает?
   - Ответ: В названии два значимых слова: это уже не «средняя», а угадывать правило не берётся. Отчёт назовёт вариант и число задач.
   - Строки: `apps/api/src/pipedrive-sync/task-priority.ts:56-57`
