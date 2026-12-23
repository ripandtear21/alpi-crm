# Code story — crm-pipedrive-sync 31: Ускорить запись `pipedrive-sync load`

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 31 · PR: - · Language: ru

## 1. Что было не так

Полная загрузка по первому расчёту шла бы 14–24 часа. Профиль показал: на свободном компьютере она в несколько раз быстрее, но две вещи дорожали с каждой новой записью — поиск ссылки по id Pipedrive, пока у PostgreSQL нет статистики, и поиск закреплённых заметок. А обрыв посреди сделок заставлял пройти их все с начала.
- Требование: [Что сделать](../issues/31-load-speed.md#что-сделать)

## 2. Поиск ссылки не зависит от статистики

Code: `packages/db/migrations/0067_external_link_record_idx.ts:15-21` · key lines: 18, 20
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

Code: `apps/api/src/pipedrive-sync/notes.ts:361-371` · key lines: 363, 366, 367, 368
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

## 4. Место внутри сущности

Code: `apps/api/src/pipedrive-sync/entities.ts:160-175` · key lines: 167, 168, 170, 172
```ts
async function writeInSteps(
  records: readonly unknown[],
  progress: WriteProgress | undefined,
  write: (part: unknown[], result: EntityResult) => Promise<void>,
): Promise<EntityResult> {
  const result = emptyResult()
  const from = progress?.from
  if (from) mergeResult(result, from.result)
  for (let done = from?.done ?? 0; done < records.length; ) {
    const part = records.slice(done, done + (progress?.step ?? PLACE_STEP))
    await write(part, result)
    done += part.length
    await progress?.save({ done, total: records.length, result })
  }
  return result
}
```

- Что делает: пишет записи частями по 500 и после каждой части сохраняет, сколько пройдено и с каким итогом. С сохранённого места начинает со следующей части, а прежний итог добавляет к новому.
- Почему здесь: одна функция для шести длинных сущностей; опрос и ночная сверка `progress` не передают и идут прежним путём.
- Без него: обрыв на последней тысяче задач означал бы пройти все 600 тысяч ещё раз.
- Требование: [Что сделать, п. 3](../issues/31-load-speed.md#что-сделать)
- Риски и пробелы test-ов: место сохраняется после записей, поэтому повторяется до 500 уже записанных; дублей нет, их версия та же. В итоге они стоят как `unchanged`, а не `created` — итог говорит об этом сам.

## 5. Продолжение дописывает то, что ждало, раньше остального

Code: `apps/api/src/pipedrive-sync/load.ts:724-743` · key lines: 727, 728, 731, 737, 743
```ts
  for (const raw of (await ctx.list(list)).slice(0, place?.done)) {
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

## 6. Когда сохранённому месту верить нельзя

Code: `apps/api/src/pipedrive-sync/load.ts:557-565` · key lines: 559, 560, 561
```ts
/** Почему сущность нельзя продолжить с места `place`; null — можно. */
function staleReason(place: LoadPlace, scope: string, stamp: string): string | null {
  if (place.scope === '') return 'заново записано то, что идёт раньше неё'
  if (place.scope !== scope) return 'изменились проекты или маршруты воронок'
  if (place.stamp !== stamp) {
    return 'изменились файлы её списков в архиве (так бывает после полного --dry-run)'
  }
  return null
}
```

- Что делает: называет причину, по которой сущность надо писать с начала, а не с места: заново записано то, что идёт раньше неё; сменились проекты, маршруты или список «не переносить»; файлы её списков в архиве другие.
- Почему здесь: место лежит в состоянии загрузки, в `pipedrive_cursor`. Первую причину ставит `restartAfter`: сущность записана — у всех следующих за ней место больше не подходит. Файлы сравниваются по размеру и времени, без чтения.
- Без него: владелец завёл недостающий маршрут после обрыва, а сделки этой воронки из пройденной части остались бы незаписанными; то же с новой меткой после `--entities deal`.
- Требование: [Что сделать, пп. 3 и 4](../issues/31-load-speed.md#что-сделать)
- Риски и пробелы test-ов: все три причины проверяет `load-resume.test.ts`. Полный `--dry-run` между обрывом и продолжением и копия архива меняют время файлов: сущность начнётся сначала, без дублей.

## 7. Повторная запись не теряет ошибку

Code: `apps/api/src/pipedrive-sync/load.ts:643-667` · key lines: 651, 654, 655, 658, 665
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

Code: `apps/api/src/pipedrive-sync/load-check.ts:531-542` · key lines: 534, 536, 537, 540, 542
```ts
      seen.add(id)
      // Ошибка строки товара — под номером её сделки.
      const failedId = list === 'deal_products' ? String(raw.deal_id) : id
      const verdict = failed.has(failedId) ? 'failed' : verdictOf(raw, id)
      if (typeof verdict === 'object') {
        out.skipped[verdict.skipped] = (out.skipped[verdict.skipped] ?? 0) + 1
        addCase(verdict.skipped, ofOpenDeal(list, raw), id)
        continue
      }
      out[verdict] += 1
      if (verdict === 'written' && waits(id)) out.waiting += 1
      if (verdict === 'missing' && out.missingIds.length < MAX_IDS) out.missingIds.push(id)
```

- Что делает: в конце читает каждый список архива и для каждой записи ищет след в базе: живую запись, причину пропуска или ошибку. Без следа — код выхода 1. Причину `addCase` ищет в закрытом списке `REASONS`: потеря (код 1), случай для человека (3) или справка; незаписанная открытая сделка, её задача и заметка — потеря.
- Почему здесь: счётчикам загрузки сверка не верит, поэтому читает архив и базу заново. Причины, которой нет в списке, — потеря: новая не должна пройти молча.
- Без него: открытая сделка с проблемой считалась бы «пропущенной с причиной», и загрузка закончилась бы кодом 0.
- Требование: [Результат, шестой круг](../issues/31-load-speed.md#результат)
- Риски и пробелы test-ов: корзину CRM (удалил пользователь или синхронизация), список «не переносить» и неизвестную причину проверяет `load-check.test.ts`. Копий контакта бывает несколько, сверка требует хотя бы одну. Время на полном объёме, 1–2 минуты, — расчёт.

## 10. Перебор всех обрывов

Code: `apps/api/src/pipedrive-sync/testing/crash.ts:76-84` · key lines: 79, 81, 82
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
- Почему здесь: обрыв перед записью N — это и обрыв после записи N−1, других состояний на диске нет. Перед появлением каждого файла архива — такая же точка.
- Без него: тесты обрывали загрузку в местах, выбранных вручную, и три раза подряд пропускали следующее место.
- Требование: [Результат, пятый круг](../issues/31-load-speed.md#результат)
- Риски и пробелы test-ов: после обрыва загрузка продолжается той же командой или другим набором и полной; сравниваются все таблицы, наборы записей со связями, ошибки, код выхода и строки итога. Перебор разделён на 20 файлов, `load-crash.test.ts` проверяет, что вместе они проходят все точки. Двух открытых сделок одного контакта в одной воронке в переборе нет. Обрыв самого PostgreSQL не проверяется.

## 11. Содержимое базы то же

Code: `apps/api/src/pipedrive-sync/load-resume.test.ts:286-295` · key lines: 288, 289, 290, 292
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

## 12. Что сознательно не меняли

Каждая запись по-прежнему своя транзакция; триггеры, row-level security, роль приложения и `change_log` не тронуты. Чтение ссылок пачкой по 500 и другие отложенные правки — предложениями с оценкой в [«Результате»](../issues/31-load-speed.md#результат): расчёт уже около двух часов. Опрос и ночная сверка пишут в прежнем порядке. Правило «одна открытая сделка контакта в воронке» снимает отдельный PR, здесь его кода нет. Память загрузки не переделана — тоже отдельно.
- Требование: [Что сделать, п. 4](../issues/31-load-speed.md#что-сделать)

## 13. Как проверено

- `gate fast` (lint и typecheck) — exit 0.
- `load-order.test.ts` (3 теста), `load-check.test.ts` (6), `load-resume.test.ts` (31) и тесты затронутых модулей `pipedrive-sync` — exit 0. Перебор обрывов целиком (20 файлов) и полный набор тестов прошли в CI на коммите 3d726972.
- На прежнем коде все случаи `load-order.test.ts` красные. Возврат любой из трёх ошибок порядка даёт красный тест; первые две краснеют и в переборе.
- Загрузка 25 % объёма на поддельном Pipedrive: контакт 3,5 мс, сделка 5,5, задача 4,1, заметка 4,9, код выхода 0. Полный объём — расчёт. Настоящий Pipedrive не запрашивался. В последних трёх кругах скорость не измерялась.
- Требование: [Done when](../issues/31-load-speed.md#done-when)

## Проверить себя

1. Почему свежая статистика (`ANALYZE`) не заменила бы новый индекс?
   - Ответ: В `--dry-run` вся запись — одна незакрытая транзакция, и статистики её строк нет. Новый индекс убирает сам неверный выбор: поиску по id Pipedrive подходит только уникальный ключ.
   - Строки: `packages/db/migrations/0067_external_link_record_idx.ts:6-13`
2. Процесс убили между записью части и сохранением места. Что случится при повторе?
   - Ответ: До 500 уже записанных записей пройдут ещё раз без дублей: место сохраняется после записи и обогнать её не может.
   - Строки: `apps/api/src/pipedrive-sync/entities.ts:168-173`
3. Зачем рядом с местом хранить маршруты и проекты?
   - Ответ: От них зависит, куда пишется запись. Сменились — пройденные записи могли бы попасть в другой проект, и сущность надо пройти с начала.
   - Строки: `apps/api/src/pipedrive-sync/load.ts:547-555`
4. Сделка записалась при продолжении, а её метку база отклонила, и загрузка оборвалась снова. Откуда третий запуск узнает об ошибке?
   - Ответ: Id сделки сохранён в состоянии до повторной записи и уходит оттуда только вместе с её итогом. Третий запуск напишет её ещё раз и получит ту же ошибку.
   - Строки: `apps/api/src/pipedrive-sync/load.ts:643-667`
