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

Code: `apps/api/src/pipedrive-sync/notes.ts:358-368` · key lines: 360, 363, 364, 365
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

## 5. Когда сохранённому месту верить нельзя

Code: `apps/api/src/pipedrive-sync/load.ts:870-877` · key lines: 870, 873, 875, 876
```ts
      const stamp = await listsStamp(root, run, def.needs)
      const place = places.get(def.name)
      let from: WritePlace | null = null
      if (place && place.scope === scope && place.stamp === stamp) {
        options.log(`Продолжение ${def.name}: пройдено записей ${place.done} из ${place.total}`)
        from = { ...place, result: await retryFailed(ctx, def, place.result) }
        await relinkPassed(ctx, def, place.done)
      }
```

- Что делает: берёт место, только если проекты загрузки, маршруты воронок и файлы списков (размер и время) те же; иначе начинает сущность с начала. Пройденные записи, которые ждали контакт, пишет раньше непройденных: порядок сделок одного контакта тот же, что без обрыва.
- Почему здесь: состояние загрузки уже хранит `load.ts` в `pipedrive_cursor`; место лежит в той же строке. Файлы не читаются, поэтому проверка не зависит от числа записей.
- Без него: владелец завёл недостающий маршрут после обрыва, а сделки этой воронки из пройденной части остались бы незаписанными.
- Требование: [Что сделать, пп. 3 и 4](../issues/31-load-speed.md#что-сделать)
- Риски и пробелы test-ов: другой маршрут и заново выгруженный список с тем же числом записей проверяет `load-resume.test.ts`. Копия архива с новым временем файлов тоже начнёт сущность сначала — это только лишнее время.

## 6. Место снимается, когда переписано то, от чего оно зависит

Code: `apps/api/src/pipedrive-sync/load.ts:435-441` · key lines: 436, 437, 439
```ts
function restartAfter({ written, places }: LoadState, name: LoadEntity): void {
  for (const later of LOAD_ENTITIES.slice(LOAD_ENTITIES.indexOf(name) + 1)) {
    written.delete(later)
    const place = places.get(later)
    if (place) places.set(later, { ...place, scope: '' })
  }
}
```

- Что делает: сущность записана — всё, что стоит после неё в порядке зависимостей, снова считается незаписанным, и сохранённые места там больше не подходят. Итоги остаются, пока их не заменит новая запись.
- Почему здесь: порядок сущностей задан одним списком. У обычной прерванной загрузки после дописанной сущности ещё ничего нет, поэтому она по-прежнему продолжает с места.
- Без него: `load --entities deal` прервалась, полная загрузка завела новую метку, а пройденные сделки её не получили — осталась только проблема `PENDING_LABEL`.
- Требование: [Результат, третий круг](../issues/31-load-speed.md#результат)
- Риски и пробелы test-ов: обрыв на каждой из шести сущностей с местом проверяет `load-resume.test.ts`. Смена набора после обрыва стоит времени: начатое пишется с начала, без дублей.

## 7. Ошибки записи переживают обрыв

Code: `apps/api/src/pipedrive-sync/load.ts:523-540` · key lines: 534, 537, 538
```ts
async function retryFailed(
  ctx: LoadContext,
  def: EntityDef,
  saved: EntityResult,
): Promise<EntityResult> {
  const list = def.issueEntity === null ? null : idList(def)
  if (list === null || saved.failed.length === 0) return saved
  const failed = new Set(saved.failed.map((f) => f.id))
  const ids = new Set<number>()
  for (const raw of await ctx.list(list)) {
    const id = recordId(raw)
    if (id !== null && failed.has(id)) ids.add(id)
  }
  const result = emptyResult()
  mergeResult(result, { ...saved, failed: saved.failed.filter((f) => !ids.has(Number(f.id))) })
  mergeResult(result, await def.write(ctx, ids))
  return result
}
```

- Что делает: при продолжении ещё раз пишет записи, которые не записались до обрыва, и у законченных сущностей, и в пройденной части. В итоге остаются только те ошибки, что не ушли.
- Почему здесь: итоги всех записанных сущностей теперь лежат в состоянии загрузки до её конца, и повтор идёт в том же порядке зависимостей.
- Без него: ошибки контактов и сделок после обрыва на задачах пропадали из итога, и команда могла закончиться кодом 0.
- Требование: [Что сделать, пп. 3 и 4](../issues/31-load-speed.md#что-сделать)
- Риски и пробелы test-ов: два обрыва подряд сравнивает с ровной загрузкой `load-resume.test.ts`. Пользователей и лиды выборочно не пишут: их ошибки остаются в итоге до новой загрузки. Состояние хранит id 1000 ошибок сущности, остальные — числом.

## 8. Содержимое базы то же

Code: `apps/api/src/pipedrive-sync/load-resume.test.ts:281-290` · key lines: 283, 284, 285, 287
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

## 9. Что сознательно не меняли

Каждая запись по-прежнему своя транзакция; триггеры, row-level security, роль приложения и `change_log` не тронуты. Чтение ссылок пачкой по 500 и другие отложенные правки — предложениями с оценкой в [«Результате»](../issues/31-load-speed.md#результат): расчёт уже около двух часов.
- Требование: [Что сделать, п. 4](../issues/31-load-speed.md#что-сделать)

## 10. Как проверено

- `gate fast` (lint и typecheck) — exit 0.
- `load-resume.test.ts` (в третьем круге 25 тестов) и `project-isolation.test.ts` (79) — exit 0, по пять прогонов. Остальные 28 файлов тестов `pipedrive-sync`, `cli/pipedrive-sync.test.ts` и `cli/local-stand.test.ts` — exit 0.
- Мутанты в копии дерева — все красные: 10 первого круга и 16 доработки (итоги, ошибки, предел, отпечаток списков, дочитанные записи). Один из 16 сначала выжил, тест усилен. Третий круг — ещё 5, все красные.
- Загрузка 25 % объёма на поддельном Pipedrive: контакт 3,5 мс, сделка 5,5, задача 4,1, заметка 4,9, код выхода 0. После доработки — короткий прогон 4 %: запросов на запись столько же. Полный объём — расчёт. Настоящий Pipedrive не запрашивался.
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
   - Строки: `apps/api/src/pipedrive-sync/load.ts:454-461`
4. Загрузка оборвалась дважды, а у сделок были ошибки. Может ли команда закончиться кодом 0?
   - Ответ: Только если при продолжении эти сделки записались. Иначе ошибки остаются в итоге, и код выхода 1 — даже когда их id не поместились в состояние.
   - Строки: `apps/api/src/pipedrive-sync/load.ts:994-1005`
