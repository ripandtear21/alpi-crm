# Code story — crm-pipedrive-sync 48: Опрос Pipedrive: ошибка в одном поле не останавливает перенос изменений

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 48 · PR: - · Language: ru

## 1. Что было не так

Раз в час опрос сначала записывает поля, а потом сделки, контакты и задачи. Поле, которое база не принимает никогда, обрывало весь проход, и так при каждом опросе. То же было в ночной сверке, при перечитывании записи по id и в первичной загрузке.
- Требование: [Что сделать](../issues/48-field-error-poll.md#что-сделать)

## 2. Какая ошибка — об одном поле

Code: `apps/api/src/pipedrive-sync/fields.ts:134-143` · key lines: 135, 138, 142
```ts
export function fieldFailure(error: unknown): { problem: string; code: string } | null {
  if (error instanceof LinkTaken) {
    return { problem: error.entityType === 'field' ? FIELD_PURGED : FIELD_REJECTED, code: 'LINKED' }
  }
  if (sqlState(error) === PIPELINE_HIDDEN) {
    return { problem: FIELD_RULE_CONFLICT, code: PIPELINE_HIDDEN }
  }
  const code = recordErrorCode(error)
  return code === null ? null : { problem: FIELD_REJECTED, code }
}
```

- Что делает: отличает постоянный отказ одному полю от всего остального: номер занят, мешает правило «обязательно с этапа», база не принимает данные. Для остального отвечает `null`.
- Почему здесь: по поручению взяты готовые признаки (`recordErrorCode`), новый механизм не заводился. Ошибка, о которой ничего не известно, постоянной не считается: временная обязана повториться.
- Без него: пришлось бы либо обрывать проход из-за каждого поля, либо пропускать и взаимную блокировку.
- Требование: [Что сделать, п. 1 и 4](../issues/48-field-error-poll.md#что-сделать)
- Риски и пробелы test-ов: коды проверены таблицей, временные — пятью кодами в настоящей базе. Обрыв соединения проверен только кодом ошибки.

## 3. Вторая попытка — по одному полю

Code: `apps/api/src/pipedrive-sync/fields.ts:382-393` · key lines: 388, 390, 391
```ts
async function writeFieldsApart<T>(
  db: Kysely<Database>,
  projectId: string,
  write: (trx: Transaction<Database>, apart: boolean) => Promise<T>,
): Promise<T> {
  try {
    return await withSyncProject(db, projectId, (trx) => write(trx, false))
  } catch (error) {
    if (fieldFailure(error) === null) throw error
    return withSyncProject(db, projectId, (trx) => write(trx, true))
  }
}
```

- Что делает: первый раз пишет поля, как раньше. Был постоянный отказ — начинает транзакцию снова, уже с отдельной точкой сохранения у каждого поля.
- Почему здесь: обычный проход остаётся прежним; точки сохранения нужны только после отказа (решение записано в тикете).
- Без него: одно плохое поле откатывало бы все поля проекта и обрывало проход до сделок.
- Требование: [Что сделать, п. 2](../issues/48-field-error-poll.md#что-сделать)
- Риски и пробелы test-ов: при отказе поля проекта пишутся дважды; время на полном объёме не измерялось.

## 4. Откатывается только одно поле

Code: `apps/api/src/pipedrive-sync/fields.ts:396-405` · key lines: 398, 402, 403
```ts
async function writeApart(trx: Transaction<Database>, write: () => Promise<void>) {
  try {
    await inSavepoint(trx, write)
    return null
  } catch (error) {
    const failure = fieldFailure(error)
    if (failure === null) throw error
    return failure
  }
}
```

- Что делает: пишет в точке сохранения и возвращает отказ, а не бросает его. Временная ошибка летит дальше и здесь.
- Почему здесь: через неё идут запись поля, одно ждавшее значение и видимость поля в конце загрузки.
- Без него: вторая попытка проглатывала бы и обрыв связи, а проход считался бы законченным.
- Требование: [Что сделать, п. 2 и 4](../issues/48-field-error-poll.md#что-сделать)
- Риски и пробелы test-ов: код 57P01 в тесте — ошибка триггера, а не настоящая остановка сервера.

## 5. Проблема открывается одна и закрывается сама

Code: `apps/api/src/pipedrive-sync/fields.ts:312-349` · key lines: 329, 333, 340
```ts
export async function syncProjectFields(
  db: Kysely<Database>,
  projectId: string,
  entity: FieldEntity,
  fields: readonly PdField[],
  filled: ReadonlySet<string>,
  { complete = false }: { complete?: boolean } = {},
): Promise<FieldSyncReport> {
  const { report, open, untried } = await writeFieldsApart(db, projectId, (trx, apart) =>
    writeProjectFields(trx, projectId, entity, fields, filled, apart),
  )

  const raise = (key: string, code: string) =>
    raiseIssue(db, fieldIssue(projectId, entity, key, code))
  for (const key of report.unmapped) await raise(key, UNMAPPED_FIELD)
  for (const key of report.deleted) await raise(key, FIELD_DELETED)
  for (const key of report.retyped) await raise(key, FIELD_TYPE_CHANGED)
  for (const { key, problem } of report.failed) await raise(key, problem)
  // Проблема, которой в этом проходе нет, закрывается (тикет 16): поле снова есть в Pipedrive,
  // вернулось к прежнему типу, записалось, или сопоставление снято (ссылки или поля CRM больше нет).
  // Поле, у которого среди изменений значений нет, не пробовали: его проблему закроет полный список.
  const still = new Set([
    ...report.deleted.map((key) => `${FIELD_DELETED}:${key}`),
    ...report.retyped.map((key) => `${FIELD_TYPE_CHANGED}:${key}`),
    ...report.failed.map(({ key, problem }) => `${problem}:${key}`),
  ])
  for (const row of open) {
    if (still.has(`${row.code}:${row.pipedrive_id}`)) continue
    if (!complete && untried.has(row.pipedrive_id)) continue
    await resolveIssue(db, {
      entity: ISSUE_ENTITY[entity],
      pipedriveId: row.pipedrive_id,
      projectId,
      code: row.code,
    })
  }
  return report
}
```

- Что делает: после записи открывает проблему с ключом поля и кодом. Закрывает прежние, которых в этом проходе нет.
- Почему здесь: опрос видит только изменённые записи. Поле без значений среди них не пробовали, поэтому его проблему закрывает полный список: ночная сверка или загрузка.
- Без него: о пропущенном поле знал бы только журнал, или проблема пропадала бы до исправления.
- Требование: [Что сделать, п. 2 и 7](../issues/48-field-error-poll.md#что-сделать)
- Риски и пробелы test-ов: в проблеме нет названия поля и значения; человек ищет поле по ключу Pipedrive.

## 6. Правило «обязательно с этапа» переживает смену воронок

Code: `apps/api/src/pipedrive-sync/fields.ts:941-954` · key lines: 948, 952
```ts
async function takeRules(trx: Transaction<Database>, fieldId: string, want: ReadonlySet<string>) {
  const rules = await trx
    .selectFrom('field_required_stage')
    .select('pipeline_id')
    .where('field_id', '=', fieldId)
    .execute()
  if (rules.length === 0) return []
  if (want.size > 0 && rules.some((rule) => !want.has(rule.pipeline_id))) return []
  return trx
    .deleteFrom('field_required_stage')
    .where('field_id', '=', fieldId)
    .returning(['project_id', 'field_id', 'pipeline_id', 'stage_id'])
    .execute()
}
```

- Что делает: при переходе между «во всех воронках» и «в выбранных» снимает правила поля и отдаёт их строки, а `writePipelines` ставит их обратно. Воронку правила убрали — не трогает ни одного.
- Почему здесь: база не меняет вид видимости, пока у поля есть правило. Само правило принадлежит CRM, и перенос его не отменяет.
- Без него: допустимая смена воронок в Pipedrive выглядела бы отказом, или правило пропадало бы молча.
- Требование: [Что сделать, п. 1 и 2](../issues/48-field-error-poll.md#что-сделать)
- Риски и пробелы test-ов: тест берёт два правила сразу: при выигрыше и с этапа. Одновременная правка правила человеком не проверена: в зеркале она закрыта.

## 7. Справочник меток не держит проход

Code: `apps/api/src/pipedrive-sync/labels.ts:451-483` · key lines: 467, 470, 473
```ts
export async function syncLabelDictionary(
  db: Kysely<Database>,
  projectIds: Iterable<string>,
  list: readonly unknown[],
): Promise<LabelDictionaryReport & { failed: FailedField[] }> {
  const total = { ...emptyReport(), failed: [] as FailedField[] }
  const field = list.map(readLabelField).find((f) => f !== null)
  if (!field) return total
  for (const projectId of projectIds) {
    let report: LabelDictionaryReport
    const rejected = fieldIssue(projectId, 'deal', LABEL_FIELD_KEY, FIELD_REJECTED)
    try {
      report = await withSyncProject(db, projectId, (trx) =>
        syncProjectLabels(trx, projectId, field),
      )
    } catch (error) {
      const failure = fieldFailure(error)
      if (failure === null) throw error
      await raiseIssue(db, rejected)
      total.failed.push({ key: LABEL_FIELD_KEY, ...failure })
      continue
    }
    await resolveIssue(db, rejected)
    const unmapped = fieldIssue(projectId, 'deal', LABEL_FIELD_KEY, UNMAPPED_FIELD)
    if (report.unmapped > 0) await raiseIssue(db, unmapped)
    else await resolveIssue(db, unmapped)
    total.created += report.created
    total.updated += report.updated
    total.deleted += report.deleted
    total.unmapped += report.unmapped
  }
  return total
}
```

- Что делает: отказ справочнику меток записывает проблемой поля меток и строкой в итог и переходит к следующему проекту.
- Почему здесь: справочник пишется в том же шаге, что и поля, и раньше обрывал проход так же.
- Без него: одно название метки остановило бы перенос сделок, контактов и задач.
- Требование: [Что сделать, п. 1 и 2](../issues/48-field-error-poll.md#что-сделать)
- Риски и пробелы test-ов: ключ в проблеме всегда `label`, хотя Pipedrive называет поле и `label_ids`; сверка загрузки ищет отказ под тем же ключом, на это есть тест.

## 8. Отказ сделке целиком виден проблемой

Code: `apps/api/src/pipedrive-sync/issues.ts:154-167` · key lines: 163, 164, 165
```ts
export async function withRejectedIssue<T>(
  db: Kysely<Database>,
  key: Omit<PipedriveIssueKey, 'code'>,
  fn: () => Promise<T>,
  other: string | null = null,
): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    const code = rejectedIssueCode(error) ?? (recordErrorCode(error) === null ? null : other)
    if (code !== null) await raiseIssue(db, { ...key, code, blocking: true })
    throw error
  }
}
```

- Что делает: базе не подошла вся новая версия сделки — открывает у сделки проблему `DEAL_REJECTED`; ошибка идёт дальше, как раньше.
- Почему здесь: поле уже заведено, и значение пишется прямо в сделку. Способ для отказов триггера был готов, к нему добавлен один код.
- Без него: отказ был бы виден только в журнале, а курсор ушёл бы дальше.
- Требование: [Что сделать, п. 5](../issues/48-field-error-poll.md#что-сделать)
- Риски и пробелы test-ов: код сделан только для сделок: отказ контакту, организации, задаче или заметке по-прежнему виден в журнале и в итоге загрузки.

## 9. Отказ при досвязывании — в итоге загрузки

Code: `apps/api/src/pipedrive-sync/load.ts:1320-1328` · key lines: 1325, 1326
```ts
    if (fetched || interrupted) {
      for (const name of ['dictionary', 'field'] as const) {
        if (!entities.has(name)) continue
        // Пишется всё заново, поэтому отказы этой записи заменяют прежние. В состояние они лягут с
        // первой же записью ниже (writeAgain): оборвётся раньше — поля пишутся ещё раз.
        const { failed } = await entityDef(name).write(ctx)
        progress.results.set(name, { ...(progress.results.get(name) ?? emptyResult()), failed })
      }
    }
```

- Что делает: после дочитывания записей поля пишутся ещё раз. Отказы этой записи заменяют прежние в итоге; в состояние они ложатся со следующей записью.
- Почему здесь: первое значение нового поля могло прийти только с дочитанной записью. Пишутся все поля, поэтому новый список отказов полный.
- Без него: загрузка закончилась бы с кодом 0, хотя поле не записано.
- Требование: [Что сделать, п. 1 и 2](../issues/48-field-error-poll.md#что-сделать)
- Риски и пробелы test-ов: проверено на контакте, дочитанном по id; обрыв в этом месте проходит общий перебор обрывов загрузки, но без отказа полю.

## 10. Что сознательно не меняли

- Миграций нет, смысл курсоров прежний.
- Описания читаются раз в час, пропущенное поле лишних чтений не вызывает.
- Конфликт с правилом и удалённое в CRM поле решает человек: перенос правил CRM не снимает.

## 11. Как проверено

Локально тесты, lint и typecheck не запускались: по условию поручения они идут только на GitHub. Прогон [51861002480](https://github.com/ripandtear21/alpi-crm/actions/runs/51861002480) на ветке bench, код `79c6a945`, зелёный целиком: формат, типы, все тесты и 49 намеренных поломок из 49.

Перебор обрывов загрузки стал вмещать 390 точек вместо 360 (`crash-sweep.ts`), перебираются по-прежнему все. По сравнению с main прибавились только записи проблем у сделок, которым в этом тесте отказывает база: две в первой загрузке, одна в продолжении. Сохранение состояния после повторной записи полей убрано как лишнее: его делает следующая запись.

После прогона в ветку влит main с #559 (символ NUL в данных Pipedrive); общих файлов нет, вместе код до CI этого PR не запускался.

## Проверить себя

1. Почему после отказа одному полю транзакция идёт второй раз, а не продолжается?
   - Ответ: первая попытка — без точек сохранения, и отказ откатил её целиком. Вторая даёт каждому полю свою точку, поэтому откатывается только плохое.
   - Строки: `apps/api/src/pipedrive-sync/fields.ts:382-393`
2. База ответила взаимной блокировкой во время записи поля. Что будет с проходом и курсорами?
   - Ответ: это не отказ полю, `fieldFailure` вернёт `null`. Проход оборвётся, курсоры останутся, следующий опрос повторит.
   - Строки: `apps/api/src/pipedrive-sync/fields.ts:134-143`
3. Когда опрос не закроет проблему поля, хотя отказа в этом проходе не было?
   - Ответ: когда поля ещё нет в CRM и среди изменённых записей его значений нет: его не пробовали. Проблему закроет ночная сверка или загрузка.
   - Строки: `apps/api/src/pipedrive-sync/fields.ts:312-349`

## 12. Что нашёл review и что осталось

> VERIFIED
>
> Act on: none — замечания первого раунда и перепроверки исправлены; последние правки (eef15a8b, 79c6a945) прочитал управляющий сессией, отдельного проверяющего на них не было.
> Consider: none
> Noted: повторы сборщиков проблемы поля; отказ целой записи контакта, организации, задачи или заметки виден только в журнале и в итоге загрузки (записано в границах тикета).
> Dismissed: SQLSTATE 22 и 23 целиком, гонки 23505 и 23503, точки сохранения, закрытие чужой проблемы — проверены, ошибок нет.
>
> Review depth: max — риск тикета, scale 2026-12
> Review tokens: 616243
