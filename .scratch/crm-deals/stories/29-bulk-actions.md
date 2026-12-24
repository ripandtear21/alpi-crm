# Code story — crm-deals 29: Массовые действия со сделками и перенос в другую воронку

Kind: pr · Epic: crm-deals · Ticket: 29 · PR: - · Language: ru

## 1. Что было не так

Со списком сделок умели пять действий: архив и возврат из него, передача, смена этапа, корзина. Массово выиграть, проиграть, поставить метку, записать поле или перенести сделки в другую воронку было нельзя. Перенос одной сделки без обязательных полей кончался отказом, а не формой этих полей.
- Требование: [Что сделать](../issues/29-bulk-actions.md#что-сделать)

## 2. Одно устройство для новых действий

Code: `apps/api/src/deals/bulk-change.ts:125-140` · key lines: 131, 134, 137
```ts
function dealChange<T>({ keys, read, check, change }: DealChange<T>): BulkAction {
  return {
    ...dealBulkBase,
    requires: { resource: 'deals', action: 'edit' },
    async validate({ params, ...input }) {
      const extra = extraParam(params, keys)
      if (extra) return extra
      const value = read(params)
      if (!value.ok) return problemFrom(value)
      return (await check?.(input, value.value)) ?? validateFilter(input)
    },
    async apply(trx, id, ctx) {
      required(await change(dealContextOf(trx, ctx), id, parsed(read(ctx.params))))
    },
  }
}
```
- Что делает: собирает массовое действие из разбора параметров, проверки до запуска и функции карточки, которая меняет одну сделку. Лишний параметр — отказ.
- Почему здесь: пункт 7 тикета просит те же правила, что при ручной правке. Функция одна, поэтому история и события тоже одни.
- Без него: у каждого действия была бы своя копия правил, и со временем они разошлись бы с карточкой.
- Требование: [Что сделать](../issues/29-bulk-actions.md#что-сделать)
- Риски и пробелы test-ов: параметры разбираются на каждой сделке заново. На 10 тысячах сделок это незаметно, см. замер в «Результате».

## 3. Перенос заполняет только пустые поля

Code: `apps/api/src/deals/bulk-change.ts:237-259` · key lines: 246, 251, 256
```ts
export const moveDeals = dealChange<{ target: MoveTarget; custom: CustomValues }>({
  keys: ['pipelineId', 'stageId', 'custom'],
  read(params) {
    const target = readMoveTarget(params)
    if (!target.ok) return target
    const custom = params.custom === undefined ? undefined : readCustom(params)
    if (custom && !custom.ok) return custom
    const values = custom?.value ?? {}
    // Перенос только заполняет пустое: очистить им поле нельзя.
    if (Object.values(values).some((value) => value === null)) return refusal('custom')
    return { ok: true, value: { target: target.value, custom: values } }
  },
  async check(input, { target, custom }) {
    const place = await placement(input, target.pipelineId, target.stageId)
    return problemFrom(place) ?? customProblem(input, custom)
  },
  change: (ctx, id, { target, custom }) =>
    placeInPipeline(ctx, id, target, (row) =>
      Object.fromEntries(
        Object.entries(custom).filter(([code]) => customValue(row.custom, code) === null),
      ),
    ),
})
```
- Что делает: проверяет воронку, этап и поля до запуска. У каждой сделки берёт из присланных полей только те, которые у неё пусты, и переносит вместе с ними.
- Почему здесь: пункт 2 тикета: заполненное значение перенос не меняет.
- Без него: одно значение из формы затёрло бы данные тысяч сделок.
- Требование: [Что сделать](../issues/29-bulk-actions.md#что-сделать)
- Риски и пробелы test-ов: что считать пустым, решает `customValue`. Число 0 и «нет» у переключателя — заполненные значения.

## 4. Отказ по полю без его названия

Code: `apps/api/src/deals/bulk-change.ts:206-213` · key lines: 210, 212
```ts
async function customProblem(
  { db, permissions }: { db: Kysely<Database>; permissions: RolePermissions },
  custom: CustomValues,
): Promise<BulkProblem | null> {
  const rules = await loadCustomRules({ db, permissions }, 'deal', [custom], { lock: false })
  const checked = checkCustom(rules, {}, custom)
  return checked.ok ? null : problemOf(checked.code)
}
```
- Что делает: до запуска проверяет, что инициатор может писать эти поля и что значения годятся. В ответ идёт только код причины.
- Почему здесь: пункт 6 тикета. У скрытого и несуществующего поля ответ один, иначе по нему можно узнать о скрытом поле.
- Без него: операция создавалась бы и падала на каждой сделке.
- Требование: [Что сделать](../issues/29-bulk-actions.md#что-сделать)
- Риски и пробелы test-ов: право на поле могли отнять уже после запуска. Тогда откажет функция карточки, и сделка попадёт в журнал.

## 5. Задача каждой сделке

Code: `apps/api/src/deals/bulk-change.ts:281-310` · key lines: 302, 304, 308
```ts
  async apply(trx, id, ctx) {
    const template = TaskTemplateSchema.parse(ctx.params)
    const { owner_id } = await trx
      .selectFrom('deal')
      .select('owner_id')
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    const task = {
      db: trx,
      projectId: ctx.projectId,
      actorId: ctx.initiatorId,
      actorApiKeyId: null,
      permissions: ctx.access.permissions,
      viewer: ctx.viewer,
    }
    const created = required(
      await createTask(
        task,
        {
          ...(template as TaskInput),
          dealId: id,
          ownerId: template.ownerId ?? owner_id ?? ctx.initiatorId,
        },
        { notify: false },
      ),
    )
    await recordChanges(task, { type: 'task', id: created.id }, [
      { field: CREATED_FIELD, before: false, after: true },
    ])
  },
```
- Что делает: создаёт задачу тем же кодом, что карточка, и оставляет в истории задачи строку «создана операцией». Ответственный — из формы, иначе ответственный сделки, иначе тот, кто запустил.
- Почему здесь: пункты 1 и 5 тикета. По этой строке отмена находит созданные задачи; новая таблица и миграция не понадобились.
- Без него: отмена не знала бы, какие задачи убрать.
- Требование: [Что сделать](../issues/29-bulk-actions.md#что-сделать)
- Риски и пробелы test-ов: повтор после обрыва второй задачи не создаёт, потому что порция откатывается целиком. На это есть test.

## 6. Отмена находит созданные задачи

Code: `apps/api/src/history/undo/engine.ts:570-577` · key lines: 571, 573, 576
```ts
  const createdRows = sql<{ entity_id: string; created_at: Date }>`
    select entity_id, created_at from history_operation_created
    where entity_type = ${type} and entity_id in (${inIds}) and ${anyOf('operation_id', operationIds)}
    union all
    select entity_id, coalesce(recorded_at, occurred_at) from change_log
    where entity_type = ${type} and entity_id in (${inIds}) and ${anyOf('operation_id', operationIds)}
      and field = ${CREATED_FIELD}
  `
```
- Что делает: к списку записей, созданных операцией, добавляет задачи, у которых в истории есть строка создания.
- Почему здесь: пункт 5 тикета: отменяется каждое действие. Дальше работает прежнее правило: созданное уходит в корзину, а если его потом правили — остаётся.
- Без него: отмена ответила бы, что возвращать нечего.
- Требование: [Что сделать](../issues/29-bulk-actions.md#что-сделать)
- Риски и пробелы test-ов: для отмены нужно право удалять задачи. Без него задачи останутся, причина будет в отчёте.

## 7. Перенос не вернулся — его поля остаются

Code: `apps/api/src/history/bulk-undo/deal-fields.ts:249-262` · key lines: 251, 252, 260
```ts
function keepFilled(plan: RecordPlan): RecordPlan {
  const { action } = plan
  const stays = plan.items.find((i) => i.field === 'stageId' && i.outcome === 'skipped')
  if (!stays || action.kind !== 'revert') return plan
  const filled = (field: string | null) => field?.startsWith(CUSTOM_HISTORY_PREFIX) ?? false
  const values = action.values.filter(({ field }) => !filled(field))
  return {
    ...plan,
    items: plan.items.map((i) =>
      filled(i.field) && i.outcome === 'reverted' ? { ...stays, field: i.field, change: null } : i,
    ),
    action: values.length > 0 ? { kind: 'revert', values } : { kind: 'none' },
  }
}
```
- Что делает: если сделку после переноса передвинули и отмена этап не трогает, поля, которые заполнил перенос, тоже остаются.
- Почему здесь: пункт 5 тикета: то, что изменили позже, отмена не трогает. Правило про поля — решение исполнителя.
- Без него: сделка осталась бы в новой воронке с пустым обязательным полем.
- Требование: [Что сделать](../issues/29-bulk-actions.md#что-сделать)
- Риски и пробелы test-ов: касается только массовых операций. Отмена изменений ключа API работает как раньше.

## 8. Итог сделки возвращается целиком или никак

Code: `apps/api/src/history/key-undo/fields.ts:415-442` · key lines: 422, 425, 428, 441
```ts
async function closingRefusals(
  trx: Transaction<Database>,
  records: readonly UndoInspectRecord[],
  refusals: Refusals,
): Promise<void> {
  const reasons = wantedValues(records, 'lostReasonId').filter(({ value }) => UUID.test(value))
  for (const reasonId of new Set(reasons.map(({ value }) => value))) {
    const usable = await lostReasonUsable(trx, reasonId)
    if (usable.ok) continue
    for (const { id, value } of reasons) {
      if (value === reasonId) refuseField(refusals, id, 'lostReasonId', usable.code)
    }
  }
  const opening = wantedValues(records, 'status').filter(({ value }) => value === 'open')
  if (opening.length === 0) return
  const homeless = await trx
    .selectFrom('deal')
    .innerJoin('stage', 'stage.id', 'deal.stage_id')
    .select('deal.id')
    .where(
      'deal.id',
      'in',
      opening.map(({ id }) => id),
    )
    .where('stage.deleted_at', 'is not', null)
    .execute()
  for (const { id } of homeless) refuseField(refusals, id, 'status', 'STAGE_DELETED')
}
```
- Что делает: до отмены отбирает сделки, которым прежний итог не вернуть: причины проигрыша больше нет или этап сделки удалён. Статус, даты, причина и комментарий возвращаются одной группой.
- Почему здесь: пункт 5 тикета. Общие правила `key-undo` дополнены, а не скопированы.
- Без него: предпросмотр обещал бы вернуть такие сделки, а сама отмена — нет.
- Требование: [Что сделать](../issues/29-bulk-actions.md#что-сделать)
- Риски и пробелы test-ов: у изменений ключа API статус по-прежнему не возвращается.

## 9. Запуск из окна не повторяется

Code: `apps/web/src/routes/deals/list/bulk-dialog.tsx:150-167` · key lines: 154, 156, 160, 161
```tsx
  async function start(params?: BulkParams) {
    setBusy(true)
    setError(null)
    try {
      const started = await attempt.create(
        { action, selection, ...(params ? { params } : {}) },
        (input, key) => api.startBulk(projectId, input, key),
      )
      setJobId(started.id)
    } catch (caught) {
      if (caught instanceof AlreadyStartedError) {
        setEarlier(true)
        setJobId(caught.job.id)
      } else setError(refusalText(caught))
    } finally {
      setBusy(false)
    }
  }
```
- Что делает: отправляет запуск с ключом повтора. Ответ потерялся, человек нажал ещё раз — окно показывает ту же операцию. Данные за это время поменяли — показывает первую и говорит об этом.
- Почему здесь: пункт 4 тикета: повтор ничего не делает дважды.
- Без него: второе нажатие создало бы каждой сделке по второй задаче.
- Требование: [Что сделать](../issues/29-bulk-actions.md#что-сделать)
- Риски и пробелы test-ов: ключ живёт, пока открыто окно. Закрыли окно и запустили снова — это новая операция.

## 10. Перенос одной сделки доводится до конца

Code: `apps/web/src/routes/deals/$dealId/deal-dialogs.tsx:293-305` · key lines: 298, 301
```tsx
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (stageId === '') return
    const { api, projectId, deal } = card
    const stage = pipeline?.stages.find((item) => item.id === stageId)
    const failure = await place(stage?.name ?? '', (custom) =>
      pipelineId === deal.pipelineId
        ? api.changeStage(projectId, deal.id, stageId, custom)
        : api.move(projectId, deal.id, pipelineId, stageId, custom),
    )
    if (failure) setError(failure)
    else onClose()
  }
```
- Что делает: перенос идёт через ту же функцию, что смена этапа. Сервер ответил, что полей не хватает, — открывается форма этих полей, и перенос завершается с ними.
- Почему здесь: пункт 3 тикета. Вторая форма обязательных полей не понадобилась.
- Без него: человек видел бы отказ, закрывал окно и искал поля в карточке.
- Требование: [Что сделать](../issues/29-bulk-actions.md#что-сделать)
- Риски и пробелы test-ов: test идёт на подставных ответах. Настоящего сервера за экраном в нём нет.

## 11. Что сознательно не меняли

- Прежние пять действий и их запросы, порции, журнал и права ролей.
- Миграций нет.
- Отмену изменений ключа API: статус, воронка, причины и метки там не возвращаются.
- Массовые действия с задачами — отдельный тикет.
- Сумму сделки с товарами отмена не возвращает: это прежнее общее правило.

## 12. Как проверено

- `pnpm vitest run apps/api/src/deals apps/api/src/bulk apps/api/src/intake apps/api/src/pipedrive-sync/deals.test.ts apps/api/src/pipedrive-sync/tasks.test.ts apps/api/src/history/bulk-undo apps/api/src/history/key-undo` — exit 0, 1083 test-а.
- До переноса ветки на свежий main — ещё все файлы истории, задач, полей, событий, уведомлений, участников и начальных данных, exit 0.
- Экран: файлы сделок, настроек, ленты, форматов и правки без сети — `pnpm vitest run`, exit 0.
- `gate fast` (lint и typecheck) — exit 0.
- Одиннадцать намеренных поломок по одной: охват и право на каждой порции, право на задачи и на поле, запись только в пустое, повтор после обрыва, группы полей в отмене, поле с кодом `constructor`, ключ повтора в окне. Каждую поймал test.
- Замер на 10 тысячах сделок — в «Результате» тикета.
- 16 снимков 390 и 1440 px, светлая и тёмная тема: `.scratch/crm-deals/evidence/29-*`, экран на выдуманных данных без сервера.
- Не проверено: e2e и экран с живым сервером.

## Проверить себя

1. Роль инициатора сменили посреди операции. Что станет с остальными сделками?
   - Ответ: права читаются заново на каждой порции. Уже изменённые сделки остаются, остальные попадут в журнал с отказом.
   - Строки: `apps/api/src/bulk/runner.ts:270-282`
2. Обработчик упал посреди порции. Почему у сделок не окажется по две задачи?
   - Ответ: порция — одна транзакция. Упала — в базе от неё ничего нет, и повтор начинает её заново.
   - Строки: `apps/api/src/bulk/runner.ts:85-105`
3. Почему отмена возвращает воронку только вместе с этапом?
   - Ответ: этап принадлежит воронке. Вернуть одно без другого — получить этап чужой воронки.
   - Строки: `apps/api/src/history/bulk-undo/deal-fields.ts:265-274`

## 13. Что нашёл review и что осталось

> VERIFIED
>
> Проверена голова 64a8177d, вся ветка: линзы correctness и simplification, каждая на двух моделях. Находок high и med нет, CI зелёный.
>
> Act on: none
> CI: прогон 51551317374 на 4b3bd26b — зелёный.
>
> Could not verify: замер на 10 тыс. сделок не повторяли, числа — исполнителя
> Consider (следующим тикетом массовых действий, crm-tasks/17):
> - форма навсегда остаётся на «загрузке», если справочник полей, причин или меток не прочитан (`bulk-forms.tsx:189,199,247,521`);
> - в итоге операции сделка с ошибкой названа кодом, а не названием;
> - отмена выигрыша отказывает, если причина проигрыша изменилась мимо истории до операции (`key-undo/fields.ts:497`);
> - отмена метки отказывает, если метку удалили из справочника (`labels.ts:117`);
> - у каждой причины отказа проверить текст в `lists.json`;
> - повторы: `liveFields`, выражение суммы, `LOSS_KEYS`, `requiredDrafts`, `ok`/`refuse`, коды триггеров (`units.ts:21`), `dealContext`; неверная ссылка в комментарии `labels.ts:107`
> Noted: none
> Dismissed: none
> Review depth: max — Risk: high в тикете, scale 2026-12
> Review tokens: 513314
