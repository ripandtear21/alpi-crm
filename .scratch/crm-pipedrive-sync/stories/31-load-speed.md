# Code story — crm-pipedrive-sync 31: Ускорить запись `pipedrive-sync load`

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 31 · PR: - · Language: ru

## 1. Что было не так

Полная загрузка по первому расчёту шла бы 14–24 часа. Профиль показал: на свободном компьютере она в несколько раз быстрее, но две вещи дорожали с каждой новой записью — поиск ссылки по id Pipedrive, пока у PostgreSQL нет статистики, и поиск закреплённых заметок. А обрыв посреди сделок заставлял пройти их все с начала.
- Требование: [Что сделать](../issues/31-load-speed.md#что-сделать)

## 2. Поиск ссылки не зависит от статистики

Code: `packages/db/migrations/0069_external_link_record_idx.ts:15-21` · key lines: 18, 20
```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create index external_link_record_idx
      on external_link (project_id, entity_id, entity_type, source)
  `.execute(db)
  await sql`drop index external_link_entity_idx`.execute(db)
}
```

- Что делает: заменяет индекс `external_link` на такой, который начинается с id записи CRM. Для поиска по id Pipedrive остаётся один подходящий — уникальный ключ таблицы.
- Почему здесь: прежний индекс и уникальный ключ начинались одинаково, и без статистики PostgreSQL выбирал не тот; причина записана в комментарии миграции. Применённая миграция 0059 не переписывалась.
- Без него: в `load --dry-run` и в первые минуты `load` каждая запись перебирала бы все ссылки своего типа.
- Требование: [Что сделать, п. 1](../issues/31-load-speed.md#что-сделать)
- Риски и пробелы test-ов: план без статистики проверяет `project-isolation.test.ts`. Один запрос стал медленнее — очистка корзины на 20 тыс. записей, 21 → 42 мс.

## 3. Заметка не читает все ссылки проекта

Code: `apps/api/src/pipedrive-sync/notes.ts:367-377` · key lines: 369, 372, 373, 374
```ts
      from note n
      left join external_link l on l.project_id = n.project_id and l.entity_type = ${ENTITY}
        and l.source = ${PIPEDRIVE_SOURCE} and l.entity_id = n.id::text
        -- Повтор условия готовыми значениями: приведение uuid к text под row-level security не
        -- уходит в индекс, и без этой строки читались бы все ссылки на заметки проекта.
        and l.entity_id = any(array(
          select own.id::text from note own
          where own.project_id = ${projectId} and ${sql.ref(`own.${record.column}`)} = ${record.id}
        ))
      where n.project_id = ${projectId} and ${sql.ref(`n.${record.column}`)} = ${record.id}
        and n.deleted_at is null
```

- Что делает: ссылки заметок записи отбираются готовым списком id, а прежнее условие соединения остаётся рядом. Строки в ответе те же.
- Почему здесь: под row-level security приведение `uuid` к `text` нельзя применить раньше правила доступа, поэтому соединение по `n.id::text` в индекс не уходило. Сравнение с готовыми значениями — можно.
- Без него: при 25 % объёма заметка писалась 9,2 мс вместо 4,9, и время росло вместе с числом заметок.
- Требование: [Что сделать, п. 1](../issues/31-load-speed.md#что-сделать)
- Риски и пробелы test-ов: отбор и закрепление держит `notes.test.ts`; сам план запроса тест не проверяет, есть только замер. Пока нет свежей статистики о заметках, лишнее чтение остаётся.

## 4. Запись частями: место и память

Code: `apps/api/src/pipedrive-sync/entities.ts:173-190` · key lines: 182, 185, 186, 188
```ts
async function writeInSteps(
  ctx: LoadContext,
  list: ArchiveList,
  only: ReadonlySet<number> | undefined,
  progress: WriteProgress | undefined,
  write: (part: unknown[], result: EntityResult) => Promise<void>,
): Promise<EntityResult> {
  const result = emptyResult()
  const from = progress?.from
  if (from) mergeResult(result, from.result)
  let done = from?.done ?? 0
  const total = progress ? await ctx.count(list) : 0
  for await (const part of inParts(ctx.items(list, done), progress?.step ?? PLACE_STEP, only)) {
    await write(part, result)
    done += part.length
    await progress?.save({ done, total, result })
  }
  return result
```

- Что делает: читает список архива по записи, пишет частями по 500 и после каждой сохраняет, сколько пройдено и с каким итогом. С сохранённого места начинает со следующей части. В памяти — одна часть, а не список.
- Почему здесь: одна функция для шести длинных сущностей; опрос и ночная сверка `progress` не передают, их списки по-прежнему в памяти.
- Без него: обрыв на последней тысяче задач означал бы пройти все 600 тысяч ещё раз, а сам список задач лежал бы в памяти целиком — загрузка росла бы до 4 ГБ.
- Требование: [Что сделать, п. 3](../issues/31-load-speed.md#что-сделать)
- Риски и пробелы test-ов: место сохраняется после записей, поэтому повторяется до 500 уже записанных; дублей нет, их версия та же. В итоге они стоят как `unchanged`, а не `created` — итог говорит об этом сам. Сколько записей держится сразу, считает `load-memory.test.ts`: списки в четыре раза длиннее — не больше трёх частей.

## 5. Продолжение дописывает то, что ждало, раньше остального

Code: `apps/api/src/pipedrive-sync/load.ts:802-822` · key lines: 806, 807, 810, 816, 822
```ts
    if (place && passed === place.done) break
    passed += 1
    const id = recordId(raw)
    if (id === null) continue
    if (failed.has(id)) retry.add(id)
    else if (waited.has(id) || healed.has(ownerOf(def.name, raw) ?? 0)) waiting.add(id)
  }
  if (retry.size + waiting.size === 0) return before
  redo.set(def.name, new Set([...left, ...retry, ...waiting]))
  if (place) places.set(def.name, place)
  await save()

  let result = before
  if (retry.size > 0) {
    const again = await def.write(ctx, retry)
    const next = emptyResult()
    mergeResult(next, retried(result, retry, again))
    mergeResult(next, { ...again, failed: [] })
    result = next
  }
  if (waiting.size > 0) result = unblocked(result, waiting, await def.write(ctx, waiting))
```

- Что делает: среди пройденных до обрыва записей находит те, которым мешала ушедшая причина, и пишет их ещё раз: записи с ошибкой, сделки, ждавшие контакт, записи ответственного, который записался только теперь. Их id сначала сохраняются в состоянии.
- Почему здесь: порядок записи должен быть тем же, что без обрыва. Поэтому это делает сама загрузка перед каждой следующей сущностью, а не досвязывание в конце; там же, по порядку, последними идут лиды.
- Без него: записи ответственного, который не записался до обрыва, пропадали: проблема стоит у пользователя, а не у них, и досвязывание их не видит.
- Требование: [Результат, шестой круг](../issues/31-load-speed.md#результат)
- Риски и пробелы test-ов: три ошибки порядка воспроизводит `load-order.test.ts`, остальное — перебор (шаг 10). Создатель записи, который записался позже неё, в карточку не попадает.

## 6. Прерванная загрузка идёт с прежними настройками

Code: `apps/api/src/pipedrive-sync/load.ts:600-610` · key lines: 605, 606, 607
```ts
async function sameScope(
  db: Kysely<Database>,
  was: LoadScope,
  projects: readonly string[],
): Promise<void> {
  const now = await loadScope(db, projects)
  if (JSON.stringify(now) === JSON.stringify(was)) return
  throw new SettingsChanged(
    `загрузка не закончена, а её настройки изменились — ${(await scopeChanges(db, was, now)).join('; ')}. Место загрузки сохранено. Либо верните прежние настройки (route set, unset, skip, unskip, --project) и запустите ту же команду: она продолжит с этого места. Либо загрузите с новыми в чистую базу. Когда загрузка дойдёт до конца, хотя бы и с потерями, настройки можно менять — кроме проекта воронки, чьи сделки уже в CRM`,
  )
}
```

- Что делает: при первой записи загрузка запоминает проекты, маршруты с кодами воронок и список «не переносить». При продолжении и при каждом сохранении места сверяет их с нынешними; стали другими — останавливается с перечнем отличий, место остаётся.
- Почему здесь: настройки решают, в какой проект пойдёт запись, а половина записей уже по прежним. Между законченными загрузками менять их можно, кроме проекта воронки, чьи сделки уже в CRM (шаг 12).
- Без него: сделки, записанные до обрыва, остались бы в прежнем проекте, а загрузка закончилась бы кодом 0.
- Требование: [Результат, восьмой круг](../issues/31-load-speed.md#результат)
- Риски и пробелы test-ов: `load-changed.test.ts` проверяет отказ с нетронутой базой и продолжение после возврата настроек. Сделок воронки, у которой маршрут сняли, загрузка не убирает: это потеря, код 1.

## 7. Повторная запись не теряет ошибку

Code: `apps/api/src/pipedrive-sync/load.ts:719-743` · key lines: 727, 730, 731, 741
```ts
async function writeAgain(
  ctx: LoadContext,
  def: EntityDef,
  progress: LoadState,
  ids: ReadonlySet<number>,
  count: boolean,
  save: () => Promise<void>,
): Promise<void> {
  for (const id of ids) putId(progress.redo, def.name, id)
  const all = progress.redo.get(def.name)
  if (!all) return
  await save()
  const again = await def.write(ctx, all)
  progress.results.set(
    def.name,
    retried(progress.results.get(def.name) ?? emptyResult(), all, again),
  )
  if (count) {
    const total = progress.relinked.get(def.name) ?? emptyResult()
    mergeResult(total, { ...again, failed: [] })
    progress.relinked.set(def.name, total)
  }
  progress.redo.delete(def.name)
  await save()
}
```

- Что делает: сначала сохраняет id записей, которые сейчас будут писаться второй раз, потом пишет их, и одним сохранением заменяет их прежние ошибки новыми и снимает id. После обрыва посередине следующий запуск напишет их снова.
- Почему здесь: состояние загрузки хранит `load.ts`; тикет называет его среди своих файлов. Через эту функцию идут досвязывание и организации без владельца; записи из шага 5 (`catchUp`) пользуются той же отметкой `redo`.
- Без него: сделка дождалась контакта и записалась, её метку база отклонила, и тут обрыв: проблема `PENDING_LINK` уже закрыта, ошибки в состоянии нет, код выхода 0.
- Требование: [Результат, пятый круг](../issues/31-load-speed.md#результат)
- Риски и пробелы test-ов: обрыв на каждой записи проверяет перебор (шаг 10). Лиды через эту функцию не идут: они пишутся последними, и повтор пишет их целиком.

## 8. Проблема записи — в её транзакции

Code: `apps/api/src/pipedrive-sync/issues.ts:58-66` · key lines: 63, 64
```ts
export async function withIssues<T>(
  trx: Transaction<Database>,
  issues: PendingIssues,
  fn: () => Promise<T>,
): Promise<T> {
  const result = await fn()
  await flushIssues(trx, issues)
  return result
}
```

- Что делает: пишет копию записи и открывает или закрывает её проблемы одной транзакцией.
- Почему здесь: все записи копий собирали проблемы в общий `PendingIssues` и открывали их своими транзакциями уже после записи. Отказ, который откатывает запись, по-прежнему поднимает проблему отдельно (`withRejectedIssue`).
- Без него: обрыв между записью и проблемой оставил бы сделку без организации и без `PENDING_LINK`: та же версия второй раз не пишется, и заметить это было бы нечем.
- Требование: [Результат, пятый круг](../issues/31-load-speed.md#результат)
- Риски и пробелы test-ов: откат и фиксацию проверяет `issues.test.ts`. Правило действует и для опроса с ночной сверкой: их тесты зелёные.

## 9. Сверка архива с CRM

Code: `apps/api/src/pipedrive-sync/load-check.ts:683-694` · key lines: 686, 688, 689, 693, 694
```ts
      seen.add(key)
      // Ошибка строки товара — под номером её сделки.
      const failedId = list === 'deal_products' ? String(raw.deal_id) : id
      const verdict = failed.has(failedId) ? 'failed' : await verdictOf(raw, id)
      if (typeof verdict === 'object') {
        out.skipped[verdict.skipped] = (out.skipped[verdict.skipped] ?? 0) + 1
        addCase(verdict.skipped, ofOpenDeal(list, raw), id)
        continue
      }
      out[verdict] += 1
      if (verdict === 'written' && waits(id)) out.waiting += 1
      if (verdict === 'missing' && out.missingIds.length < MAX_IDS) out.missingIds.push(id)
```

- Что делает: в конце читает каждый список архива и для каждой записи ищет след в базе: одну живую запись в её проекте (сделка — по маршруту воронки, задача и заметка — там, где сделка), причину пропуска или ошибку. Без следа — код выхода 1. Причину `addCase` ищет в закрытом списке `REASONS`: потеря (код 1), случай для человека (3) или справка; незаписанная открытая сделка, её задача и заметка — потеря.
- Почему здесь: счётчикам загрузки сверка не верит, поэтому читает архив и базу заново. Причины, которой нет в списке, — потеря: новая не должна пройти молча.
- Без него: открытая сделка с проблемой считалась бы «пропущенной с причиной», и загрузка закончилась бы кодом 0.
- Требование: [Результат, шестой круг](../issues/31-load-speed.md#результат)
- Риски и пробелы test-ов: корзину CRM (удалил пользователь или синхронизация), список «не переносить» и неизвестную причину проверяет `load-check.test.ts`. Копий контакта бывает несколько, сверка требует хотя бы одну. Время на полном объёме, 1–2 минуты, — расчёт.

## 10. Перебор всех обрывов

Code: `apps/api/src/pipedrive-sync/testing/crash.ts:83-91` · key lines: 86, 88, 89
```ts
  async commit(): Promise<void> {
    this.#crash.alive()
    const { rows } = await sql<{ id: string | null }>`
      select pg_current_xact_id_if_assigned()::text as id
    `.execute(this.#conn)
    if (rows[0]?.id != null) this.#crash.reach([...this.#wrote].join(', ') || 'запрос')
    await sql`commit`.execute(this.#conn)
    this.#inside = false
  }
```

- Что делает: подключение тестов обрывает загрузку перед фиксацией любой транзакции, которая что-то записала. Точки считает сама загрузка, поэтому новый шаг попадает в перебор без правки тестов.
- Почему здесь: обрыв перед записью N — это и обрыв после записи N−1, других состояний на диске нет. Такие же точки — перед записью файла архива, посреди неё, внутри читаемой части и на её границе.
- Без него: тесты обрывали загрузку в местах, выбранных вручную, и три раза подряд пропускали следующее место.
- Требование: [Результат, пятый круг](../issues/31-load-speed.md#результат)
- Риски и пробелы test-ов: после обрыва загрузка продолжается той же командой или другим набором и полной; сравниваются все таблицы, наборы записей со связями, ошибки, код выхода и строки итога. Перебор разделён на 20 файлов, `load-crash.test.ts` проверяет, что вместе они проходят все точки. В выгрузке есть контакт с двумя открытыми сделками в одной воронке и лидом: все три должны остаться открытыми. Обрыв самого PostgreSQL не проверяется.

## 11. Содержимое базы то же

Code: `apps/api/src/pipedrive-sync/load-resume.test.ts:294-303` · key lines: 296, 297, 298, 300
```ts
/** Содержимое обеих баз совпало во всех таблицах; возвращает его. */
async function expectSame() {
  const expected = await dbContent(even.owner, startedAt)
  const actual = await dbContent(torn.owner, startedAt)
  expect(Object.keys(actual)).toEqual(Object.keys(expected))
  for (const [table, rows] of Object.entries(expected)) {
    expect(actual[table], table).toEqual(rows)
  }
  return actual
}
```

- Что делает: сравнивает все таблицы двух баз: одна записана без остановок и с прежним индексом, другая — с обрывом посреди пяти сущностей.
- Почему здесь: тикет требует повторяемого сравнения. Случайные id заменяет `testing/db-content.ts`, время «сейчас» прощается только в названных столбцах.
- Без него: ускорение, которое теряет дату или автора, прошло бы незамеченным.
- Требование: [Done when](../issues/31-load-speed.md#done-when)
- Риски и пробелы test-ов: обе базы пишет нынешний код; против базы, написанной прежним кодом, сравнение сделано один раз.

## 12. Проект загруженной воронки не меняется

Code: `apps/api/src/pipedrive-sync/routes.ts:138-166` · key lines: 145, 151, 152
```ts
async function loadedElsewhere(
  db: Kysely<Database>,
  routes: readonly PipedriveRoute[],
): Promise<LoadedElsewhere[]> {
  const found: LoadedElsewhere[] = []
  if (routes.length === 0) return found
  for (const project of await db.selectFrom('project').select(['id', 'code']).execute()) {
    const others = routes.filter((route) => route.projectId !== project.id)
    if (others.length === 0) continue
    const { rows } = await withProject(db, project.id, (trx) =>
      sql<{ pipeline: string; code: string; deals: number }>`
        select w.external_id as pipeline, p.code, count(*)::int as deals
        from external_link w join pipeline p on p.id = w.entity_id::uuid
          join deal d on d.pipeline_id = p.id
        where w.project_id = ${project.id} and d.project_id = ${project.id}
          and w.source = ${PIPEDRIVE_SOURCE} and w.entity_type = 'pipeline'
          and w.external_id in (${sql.join(others.map((route) => String(route.pipedrivePipelineId)))})
        group by w.external_id, p.code
      `.execute(trx),
    )
    for (const { pipeline, code, deals } of rows) {
      const route = others.find((r) => String(r.pipedrivePipelineId) === pipeline)
      if (!route) continue
      const loadedIn = { projectId: project.id, projectCode: project.code, pipelineCode: code }
      found.push({ loadedIn, deals, route })
    }
  }
  return found.sort((a, b) => a.route.pipedrivePipelineId - b.route.pipedrivePipelineId)
}
```

- Что делает: находит воронки, чей маршрут ведёт в один проект, а сделки уже лежат в другом. `route set` тогда отказывает, а загрузка, опрос и ночная сверка останавливаются до первой записи.
- Почему здесь: маршрут хранит `routes.ts`, и отказ у источника закрывает весь класс случаев. Перенос записей между проектами каждый круг находил новое место, где терялось удалённое или правленое в CRM.
- Без него: после смены маршрута живая задача могла уйти в корзину, а сделка — остаться в прежнем проекте с кодом 0.
- Требование: [Результат, девятый круг](../issues/31-load-speed.md#результат)
- Риски и пробелы test-ов: корзина в счёт, поэтому сделка, перенесённая в самом Pipedrive, отказа не даёт: её старая копия — в воронке прежнего проекта, а та на месте. Все 42 перехода между семью наборами настроек, отказ и чистая загрузка, — `load-changed.test.ts`. Ошибся с привязкой — только чистая база.

## 13. Что сознательно не меняли

Каждая запись по-прежнему своя транзакция; триггеры, row-level security, роль приложения и `change_log` не тронуты. Чтение ссылок пачкой по 500 и другие отложенные правки — предложениями с оценкой в [«Результате»](../issues/31-load-speed.md#результат): расчёт уже около двух часов. Опрос и ночная сверка пишут в прежнем порядке. Правило «одна открытая сделка контакта в воронке» снял тикет crm-deals/17, здесь его кода нет. Опрос и ночная сверка держат списки в памяти, как раньше; пробный прогон (`probe`) — тоже, его предел кучи прежний.
- Требование: [Что сделать, п. 4](../issues/31-load-speed.md#что-сделать)

## 14. Как проверено

- `gate fast` (lint и typecheck) — exit 0.
- `load-changed.test.ts` (67 тестов), `load-check.test.ts` (11), `load-order.test.ts` (3), `load-resume.test.ts` (31), `archive.test.ts` (12), `load-memory.test.ts` (2) и тесты затронутых модулей `pipedrive-sync` — exit 0. Из перебора обрывов здесь пройдены два файла из 20, остальное — в CI.
- Тест красный без своей правки: задача после двух переносов сделки, лид, удалённый пользователем, сделки воронки в корзине. Без перезаписи со справочников и без записи контактов дочитанной сделки перебор красный; если читать список целиком, красный тест на память (240 записей сразу вместо не больше 60).
- Загрузка 25 % объёма на поддельном Pipedrive: контакт 3,5 мс, сделка 5,5, задача 4,1, заметка 4,9, код выхода 0. Полный объём — расчёт. Настоящий Pipedrive не запрашивался. На GitHub 10 % — 348 МБ памяти процесса, 25 % — 378 МБ; полный объём там ещё идёт.
- Требование: [Done when](../issues/31-load-speed.md#done-when)

## Проверить себя

1. Почему свежая статистика (`ANALYZE`) не заменила бы новый индекс?
   - Ответ: В `--dry-run` вся запись — одна незакрытая транзакция, и статистики её строк нет. Новый индекс убирает сам неверный выбор: поиску по id Pipedrive подходит только уникальный ключ.
   - Строки: `packages/db/migrations/0069_external_link_record_idx.ts:6-13`
2. Процесс убили между записью части и сохранением места. Что случится при повторе?
   - Ответ: До 500 уже записанных записей пройдут ещё раз без дублей: место сохраняется после записи и обогнать её не может.
   - Строки: `apps/api/src/pipedrive-sync/entities.ts:185-189`
3. Зачем в состоянии загрузки маршруты и проекты?
   - Ответ: От них зависит, куда пишется запись. Сменились посреди загрузки — часть записей уже лежит по прежним, поэтому продолжать с новыми нельзя.
   - Строки: `apps/api/src/pipedrive-sync/load.ts:600-610`
4. Сделка записалась при продолжении, а её метку база отклонила, и загрузка оборвалась снова. Откуда третий запуск узнает об ошибке?
   - Ответ: Id сделки сохранён в состоянии до повторной записи и уходит оттуда только вместе с её итогом. Третий запуск напишет её ещё раз и получит ту же ошибку.
   - Строки: `apps/api/src/pipedrive-sync/load.ts:719-743`

## 15. Что нашёл review и что осталось

> NARROW: VERIFIED
>
> Тикет crm-pipedrive-sync/31, проверена голова 44c811f8. Лид больше не попадает в пустую копию отвязанной воронки; проект загруженной воронки изменить нельзя, совет в отказе выполним.
>
> Act on: none
> CI: прогон 51429758035 на 44c811f8 — зелёный.
>
> Could not verify: настоящий Pipedrive; память и время на 100 % объёма (замер прежней головы идёт, на 10 и 25 % — до 378 МБ).
> Consider: none
> Noted: `apps/api/src/pipedrive-sync/fields.ts:311` — если привязки сменили между справочниками и первой сделкой, видимость поля остаётся за пустой копией воронки, загрузка молчит; `apps/api/src/pipedrive-filters/map.ts:388` — в том же случае перенесённый фильтр укажет на неё; оба пункта уходят в тикет crm-pipedrive-sync/32. `apps/api/src/pipedrive-sync/poll.ts:417` [low] — «исправляется командой загрузки» неточно; `load-check.ts:546` [low] — задача, правленная в обход зеркала, после переноса сделки в Pipedrive остаётся на копии в корзине.
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave, scale 2026-12
> Review tokens: 270233

Code: `apps/api/src/pipedrive-sync/fields.ts:311-311` · key lines: 311

```ts
          : pd.pipelines.flatMap((id) => pipelineLinks.get(String(id)) ?? [])
```

Code: `apps/api/src/pipedrive-filters/map.ts:388-388` · key lines: 388

```ts
  private pipelineOf(pdPipelineId: number) {
```

Code: `apps/api/src/pipedrive-sync/poll.ts:417-417` · key lines: 417

```ts
  const text = `${wrong.reason}. Исправляется командой загрузки, см. инструкцию docs/setup/pipedrive-sync.md`
```
