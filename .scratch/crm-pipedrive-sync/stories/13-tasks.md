# Code story — crm-pipedrive-sync 13: Задачи (activities)

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 13 · PR: - · Language: ru

## 1. Что было не так

Задачи Pipedrive (activities) в CRM не переносились: были сделки (тикет 11), контакты и организации (тикет 09), типы задач (тикет 07), но модуля записи задач не было. Задача CRM требует тип, ответственного-участника проекта и дату в часовом поясе проекта, а Pipedrive отдаёт тип ключом, срок — датой и временем UTC с длительностью, и задача может быть без сделки.
- Требование: [Что сделать](../issues/13-tasks.md#что-сделать)

## 2. Проект задачи — по её данным

Code: `apps/api/src/pipedrive-sync/tasks.ts:400-423` · key lines: 402, 407, 410, 412, 416, 418, 419, 420, 422
```ts
async function targetProject(db: Kysely<Database>, pd: PdTask): Promise<string | null> {
  if (pd.dealPipedriveId !== null) {
    const copies = await projectsWithLiveCopy(db, 'deal', pd.dealPipedriveId)
    let best: (typeof copies)[number] | undefined
    for (const copy of copies) {
      if (!best || isNewer(new Date(copy.updatedAt), best.updatedAt)) best = copy
    }
    return best?.projectId ?? null
  }
  const parties: [LinkedEntity, number][] = []
  const person = pd.personPipedriveIds[0]
  if (person !== undefined) parties.push(['contact', person])
  if (pd.organizationPipedriveId !== null) {
    parties.push(['organization', pd.organizationPipedriveId])
  }
  const fallback = await defaultProjectId(db)
  if (parties.length === 0) return fallback
  for (const party of parties) {
    const projects = (await projectsWithLiveCopy(db, ...party)).map((c) => c.projectId)
    if (projects.length === 1) return projects[0] ?? null
    if (projects.length > 1) return projects.includes(fallback) ? fallback : (projects[0] ?? null)
  }
  return null
}
```

- Что делает: задача со сделкой — в проект живой копии сделки (копий две, перенос не доделан — более новой). Без сделки — в проект живой копии основной персоны; её нет ни в одном проекте (персону удалили в Pipedrive или она ещё не пришла) — в проект организации; копии в нескольких проектах — ALPI (`defaultProjectId`); без связей — ALPI. Копия в корзине не считается (`projectsWithLiveCopy` берёт только `deleted_at is null`). null — проект не определить: вызывающий поднимает PENDING_LINK аккаунта и задачу не пишет.
- Почему здесь: тикет, п. 3 — «проект — проект сделки; без сделки — проект контакта или организации; копии в двух проектах — ALPI»; спецификация, «Подтверждено владельцем 2026-12-04» — копию задачи в оба проекта не делаем, чтобы её не выполняли дважды. Переход к организации, когда контакта нет живым, и ALPI для задачи без связей — решения без владельца, в «Результат» тикета.
- Без него: задача попала бы в проект, где её сделки нет, или в оба проекта; задача удалённого контакта с организацией навсегда висела бы с блокирующей проблемой аккаунта.
- Требование: [Что сделать, п. 3](../issues/13-tasks.md#что-сделать)
- Риски и пробелы test-ов: в тесте «Франч» по порядку id раньше ALPI — выбор ALPI не совпадает с «первым по порядку»; организация удалённого контакта — только во «Франче», так что и «ALPI по умолчанию» вместо проекта организации тест ловит. Персона в двух проектах, но не в ALPI (по правилам контактов тикета 09 такого не бывает), — первый по id проект; не проверено.

## 3. Сроки — в часовом поясе проекта

Code: `apps/api/src/pipedrive-sync/tasks.ts:278-296` · key lines: 282, 283, 286, 289, 291, 294
```ts
export function scheduleOf(
  pd: Pick<PdTask, 'dueDate' | 'dueTime' | 'durationMinutes' | 'createdAt'>,
  timeZone: string,
): Schedule {
  if (pd.dueDate === null) {
    const { date } = zoned(pd.createdAt, timeZone)
    return { start_date: date, start_time: null, end_date: date, end_time: null }
  }
  if (pd.dueTime === null) {
    return { start_date: pd.dueDate, start_time: null, end_date: pd.dueDate, end_time: null }
  }
  const start = new Date(`${pd.dueDate}T${pd.dueTime}Z`)
  const from = zoned(start, timeZone)
  if (!pd.durationMinutes) {
    return { start_date: from.date, start_time: from.time, end_date: from.date, end_time: null }
  }
  const to = zoned(new Date(start.getTime() + pd.durationMinutes * 60_000), timeZone)
  return { start_date: from.date, start_time: from.time, end_date: to.date, end_time: to.time }
}
```

- Что делает: `due_date` + `due_time` Pipedrive — момент UTC; начало и конец (через длительность) переводятся в пояс проекта (`project.timezone`) и могут уйти на следующий день. Без `due_time` — задача на день с той же датой; без длительности — без времени конца (как задача CRM без `endTime`); без даты — день создания (в CRM дата обязательна).
- Почему здесь: модель задачи `crm-tasks` хранит время в поясе проекта (`0036_tasks.ts`, .scratch/crm-tasks/spec.md); то, что `due_time` в UTC, — `docs/research/integrations/franch-server.md`. Задача без даты на день создания — решено без владельца, записано в «Результат» тикета.
- Без него: задача на 07:30 UTC показывалась бы в Киеве в 07:30 вместо 09:30 (зимой) или 10:30 (летом).
- Требование: [Что сделать, п. 1](../issues/13-tasks.md#что-сделать)
- Риски и пробелы test-ов: имена и формат полей v2 (`due_time` `HH:MM`, `duration` `HH:MM`) взяты из документации, настоящего ответа нет — проверят тикеты 05 и 15.

## 4. Та же версия: досвязать или вернуть при переносе обратно

Code: `apps/api/src/pipedrive-sync/tasks.ts:527-548` · key lines: 536, 539, 540, 543, 544, 546
```ts
async function writeTask(
  trx: Transaction<Database>,
  ctx: TaskSyncContext,
  projectId: string,
  pd: PdTask,
  liveElsewhere: boolean,
  issues: PendingIssues,
): Promise<TargetWrite> {
  const row = await taskRow(trx, pd.pipedriveId)
  if (row && !isNewer(pd.updatedAt, row.updated_at)) {
    const same = sameTime(pd.updatedAt, row.updated_at)
    const live = row.deleted_at === null
    if (!(same && !live && liveElsewhere)) {
      // Более старую версию обычно отсекает upsertTask до транзакции; `same` здесь — от гонки
      // двух записей (копию между чтением и блокировкой переписала более новая версия; долг
      // тикетов 15/16): устаревшая версия связи не досвязывает.
      if (live && same && (await hasOpenIssue(trx, pd.pipedriveId, PENDING_LINK))) {
        await fillPendingLinks(trx, projectId, pd, row, issues)
      }
      return { id: row.id, outcome: 'unchanged', current: live }
    }
  }
```

- Что делает: версия не новее копии — ничего не пишет, кроме двух случаев той же версии. Живая копия с открытой PENDING_LINK — досвязать организацию и людей, которых раньше не было. Копия в корзине, а живая копия задачи есть в другом проекте — это перенос сделки обратно: задача переписывается и возвращается из корзины. Удалённую в Pipedrive задачу та же версия не вернёт: после удаления живых копий нигде нет.
- Почему здесь: у задачи `update_time` в Pipedrive не меняется, когда её сделку переносят в воронку другого проекта, поэтому переход задачи за сделкой делает та же версия (общие правила волны: «повтор той же версии доделывает прерванный перенос»).
- Без него: после переноса сделки обратно задача осталась бы в корзине своего проекта, а живая — в проекте, где сделки уже нет.
- Требование: [Что сделать, п. 4–5](../issues/13-tasks.md#что-сделать)
- Риски и пробелы test-ов: условие `same` при досвязывании тестом не ловится — в обычном ходе более старую версию раньше отсекает `upsertTask`, а гонку двух записей тест не воспроизводит (комментарий у строки). Задачи, чья сделка переехала, сами не переезжают, пока синхронизация не перечитает задачу: это дело опроса и сверки (тикет 16).

## 5. Копии в других проектах — в корзину, когда в проекте задачи живая копия этой версии

Code: `apps/api/src/pipedrive-sync/tasks.ts:700-723` · key lines: 700, 704, 707, 708, 711, 716, 718, 719
```ts
  const liveElsewhere = seen.some(
    (s) => s.projectId !== projectId && s.row !== null && s.row.deleted_at === null,
  )
  const issues = newIssues()
  const { current, ...write } = await withSyncProject(ctx.db, projectId, (trx) =>
    writeTask(trx, ctx, projectId, pd, liveElsewhere, issues),
  )
  const written = write.outcome === 'created' || write.outcome === 'updated'
  if (current) issues.resolve.push(accountKey)
  await flushIssues(ctx.db, issues)
  const writes: TaskWrite[] = [{ projectId, ...write }]
  if (!current) return writes

  // В проекте задачи живая копия этой версии — копии в других проектах в корзину, и при повторе
  // той же версии (прерванный перенос доделывается). Проблемы других проектов закрывает только
  // состоявшаяся запись; проект без копии и без проблем задачи не трогается.
  for (const other of seen) {
    if (other.projectId === projectId) continue
    if (other.row === null && !(written && other.issues)) continue
    const retired = await retireIn(ctx.db, other.projectId, pd.pipedriveId, pd.updatedAt, written)
    if (retired.id !== null) writes.push({ projectId: other.projectId, ...retired })
  }
  return writes
}
```

- Что делает: запись — в транзакции `withSyncProject` (триггер `deal_touch` не сдвигает `updated_at` сделки, событий нет); проблемы — после неё. Когда в проекте задачи живая копия этой версии, копии в других проектах уходят в корзину (`retireIn`, их `updated_at` — время версии) — и при повторе той же версии. Повтор без записи (`written` ложно) закрывает в старом проекте только не блокирующие проблемы копии, ушедшей в корзину сейчас; блокирующие закрывает только состоявшаяся запись. Проблемы аккаунта задачи (PENDING_LINK «проект не определить») закрываются, когда задача на месте.
- Почему здесь: тот же порядок, что у сделок (`upsertDeal`, тикет 11); общие правила волны: проблемы в проекте без копии не оставлять навсегда, блокирующие закрывает только состоявшаяся запись.
- Без него: после переноса сделки задачу выполняли бы в двух проектах.
- Требование: [Что сделать, п. 2, 4, 5](../issues/13-tasks.md#что-сделать)
- Риски и пробелы test-ов: у `pipedrive_issue` нет версии — проблему более новой версии в другом проекте закроет опоздавшая записанная версия (известный долг тикета 16, как у сделок).

## 6. Что сознательно не меняли

- Справочник типов (`dictionaries.ts`, тикет 07) связывает тип по id; задача называет тип ключом `key_string`. Соответствие ключ → id строит `taskTypeIds` в `tasks.ts` из того же ответа `/v1/activityTypes`, `dictionaries.ts` не тронут.
- Общий помощник `trashRow` (`trash-links.ts`) принимает ещё `'task'` — одна строка типа; остальные помощники объединения про задачи не знают: задачи в Pipedrive не объединяются.
- Важность (id варианта Pipedrive), «Результат», `done_by`, связь с лидом, `NO_OWNER`, ответственный-автор, ALPI для задачи без связей — решения без владельца, перечислены в «Результат» тикета.

## 7. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/tasks.test.ts apps/api/src/pipedrive-sync/trash-links.test.ts` — exit 0, 33 теста.
- Мутанты `tasks.ts`, первый круг (11): сделка в корзине считается связью; без возврата той же версии при переносе обратно; первый проект вместо ALPI; корзина без времени удаления; сроки в UTC вместо пояса проекта; PENDING_LINK закрывается и при недостающих людях; без ответственного-автора; проблема аккаунта не закрывается; без отсечения устаревшей версии; автор — ответственный — 10 убиты, выжил один (`same`, шаг 4).
- Мутанты доработки (5): без перехода к организации; ALPI вместо блокировки, когда ни контакта, ни организации нет; копия, ушедшая в корзину без записи, не закрывает проблемы; закрывает и блокирующие; первый проект вместо ALPI — все убиты.
- `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. Сделку перенесли из ALPI во «Франч», задача сделки в Pipedrive не менялась. Что делает следующая запись той же версии задачи и почему без неё задача осталась бы в ALPI?
   - Ответ: проект задачи — проект живой копии сделки, «Франч»; там копии нет — задача создаётся, а копия ALPI уходит в корзину. `update_time` задачи при переносе сделки не меняется, так что ждать более новой версии бесполезно.
   - Строки: `apps/api/src/pipedrive-sync/tasks.ts:700-723`
2. Почему та же версия возвращает задачу из корзины только при живой копии в другом проекте?
   - Ответ: так отличается перенос обратно от удаления: удаление кладёт в корзину копии во всех проектах, и тогда живой копии нигде нет — та же версия удалённую задачу не вернёт.
   - Строки: `apps/api/src/pipedrive-sync/tasks.ts:527-548`
3. Контакт задачи без сделки удалили в Pipedrive, его организация есть во «Франче». Куда идёт задача и что с проблемами?
   - Ответ: во «Франч» — живой копии контакта нет, проект берётся у организации; задача пишется без контакта, с не блокирующей PENDING_LINK в проекте, а не с блокирующей проблемой аккаунта.
   - Строки: `apps/api/src/pipedrive-sync/tasks.ts:400-423`

## 8. Что нашёл review и что осталось

> NARROW: VERIFIED
>
> Узкий круг (c2142aee..724d50d8): находки первого круга исправлены.
>
> - `13-tasks.md:45-49` — под «Решено без владельца, подтвердить» все четыре решения: NO_OWNER (`tasks.ts:57`, `:579`), автор вместо ответственного (`:577`), ALPI для задачи без связей (`:416`), проект организации при мёртвом контакте (`:409-422`).
> - `tasks.ts:409-422` — задача без сделки, контакт которой нигде не жив, пишется в проект организации без контакта, с не блокирующей PENDING_LINK; проблемы аккаунта нет (тест `tasks.test.ts:558-569`).
> - `tasks.ts:661` — тест прерванного переноса (`tasks.test.ts:756-778`): корзина без записи закрывает только не блокирующую проблему, обратный перенос — обе.
> - `tasks.ts:540-542` — комментарий у `same`: защита от гонки двух записей (долг 15/16).
>
> Регрессии нет: контакт снова жив в ALPI → задача новой версии пишется в ALPI с контактом, копия «Франча» в корзине, её PENDING_LINK закрыта (пробный тест).
>
> Act on: ничего.
>
> Consider:
> - [low] `tasks.ts:411-413` — приоритет контакта над организацией не закреплён тестом (мутант порядка выживает); добавить при следующей правке модуля.
>
> Проверено: `pnpm lint` exit 0, `pnpm typecheck` exit 0, `pnpm vitest run apps/api/src/pipedrive-sync/tasks.test.ts` exit 0 (13), `story-check` exit 0; мутанты `:412`, `:420`, `:422`, `:661` (оба) красные.
> Не удалось проверить: полный `pnpm test` локально — только CI по правилу владельца; гонку двух одновременных записей тестом не воспроизвести.
>
> Could not verify: полный pnpm test локально — только CI по правилу владельца.
