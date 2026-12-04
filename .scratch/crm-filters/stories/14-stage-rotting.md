# Code story — crm-filters 14: Срок неактивности этапа «Неактивна (днів)» и отметка застоявшейся сделки на канбане

Kind: pr · Epic: crm-filters · Ticket: 14 · PR: - · Language: ru

## 1. Что было не так

Столбец `stage.rotting_days` (тикет 01) и выражение SQL «сделка застоялась» (тикет 13) уже были в коде, но срок этапа нельзя было задать ни через API, ни на экране воронок. Канбан не знал, какие сделки застоялись. Владелец решил 2026-12-03: настройка этапа «Неактивна (днів)» и красная отметка на карточке, как в Pipedrive.
- Требование: [Что сделать](../issues/14-stage-rotting.md#что-сделать)

## 2. PUT этапа: название и срок по отдельности, журнал — только изменившееся

Code: `apps/api/src/pipelines/pipelines.ts:366-405` · key lines: 374, 376, 379, 390, 395
```ts
async function updateStage(c: Ctx) {
  const body = await readBody(c)
  const change: { name?: string; rotting_days?: number | null } = {}
  if (body && 'name' in body) {
    const name = readName(body.name)
    if (!name) return invalid(c, 'name')
    change.name = name
  }
  if (body && 'rottingDays' in body) {
    const days = body.rottingDays
    if (days !== null && !isStageRottingDays(days)) return invalid(c, 'rottingDays')
    change.rotting_days = days
  }
  if (change.name === undefined && change.rotting_days === undefined) return invalid(c, 'name')
  const db = c.get('db')
  const pipeline = await lockPipeline(db, c.req.param('id') ?? '')
  const stage = pipeline && (await lockStage(db, pipeline.id, c.req.param('stageId') ?? ''))
  if (!pipeline || !stage) return fail(c, 404, 'NOT_FOUND')
  const before: Record<string, unknown> = {}
  const after: Record<string, unknown> = {}
  if (change.name !== undefined && change.name !== stage.name) {
    before.name = stage.name
    after.name = change.name
  }
  if (change.rotting_days !== undefined && change.rotting_days !== stage.rotting_days) {
    before.rottingDays = stage.rotting_days
    after.rottingDays = change.rotting_days
  }
  const updated = { ...stage, ...change }
  if (Object.keys(after).length > 0) {
    await db
      .updateTable('stage')
      .set({ name: updated.name, rotting_days: updated.rotting_days, updated_at: sql`now()` })
      .where('id', '=', stage.id)
      .execute()
    await recordInRequest(c, {
      action: 'stage.updated',
      entity: { type: 'stage', id: stage.id },
      details: { pipeline: pipeline.name, before, after },
    })
```
- Что делает: читает из тела `name` и `rottingDays` независимо. Срок — целое 1…3650 (`isStageRottingDays`) или `null`, иначе 400 по `rottingDays`. Пустое тело по-прежнему 400 по `name`. В журнал `stage.updated` пишутся только поля, которые действительно изменились; без изменений нет ни записи, ни UPDATE.
- Почему здесь: тикет называет `updateStage` и требует право `pipelines: edit` и журнал, как у переименования. Почему название стало необязательным, в тикете не записано: так экран воронок шлёт один срок, не трогая название.
- Без него: срок этапа нельзя было бы задать; 0 или 4000 отклоняла бы только проверка базы (`stage_rotting_days_range`) ответом 500, а не 400.
- Требование: [Done when](../issues/14-stage-rotting.md#done-when), пункт 1
- Риски и пробелы test-ов: мутанты «без проверки диапазона» и «журнал при неизменном сроке» роняют тесты `pipelines.test.ts`. Тест 403 был зелёным до изменения: право проверяет middleware маршрута, тест оставлен как страховка.

## 3. Выдача доски: rottenSince тем же выражением, что фильтр

Code: `apps/api/src/deals/board.ts:481-487` · key lines: 481, 485
```ts
      'deal.updated_at',
    ])
    .select(timeKey('deal.stage_changed_at').text.as('stage_changed_at'))
    // То же выражение, что у фильтра «час неактивності» (filters/custom.ts).
    .select(dealRottenSinceSql(now, filters.timezone).as('rotten_since'))
    .select(key.text.as('sort_value'))
    .where((eb) => dealsWhere(eb, ctx, filters, extra))
```
- Что делает: добавляет к каждой сделке выдачи `updated_at` и `rotten_since` — момент «Час оновлення» плюс срок этапа в календарных днях пояса проекта; `null`, если у этапа нет срока, сделка не открыта или ещё не застоялась. Момент `now` один на запрос и на метку следующей задачи.
- Почему здесь: тикет требует считать `rottenSince` той же функцией SQL тикета 13, что и фильтр «час неактивності» (`dealRottenSinceSql`, `apps/api/src/filters/custom.ts`); файл `board.ts` назван в тикете.
- Без него: канбан не знал бы, какие карточки помечать, а своя формула на клиенте могла бы разойтись с фильтром «Застояні».
- Требование: [Done when](../issues/14-stage-rotting.md#done-when), пункты 2 и 4
- Риски и пробелы test-ов: тест сравнивает отмеченные сделки с выдачей по фильтру «status=open И updatedAt раньше rotting» на тех же данных; дата 2025-11-10 выбрана без перехода времени. Переход на летнее время проверяет тест тикета 13 в `lists.test.ts`.

## 4. Экран воронок: «Неактивна (днів)» с переключателем «вимкнено»

Code: `apps/web/src/routes/settings/pipelines-page.tsx:383-394` · key lines: 391, 392, 393
```ts
  const [off, setOff] = useState(stage.rottingDays === null)
  const [days, setDays] = useState(stage.rottingDays === null ? '' : String(stage.rottingDays))
  return (
    <form
      className="directory__settings"
      aria-label={t('pipelines.rotting.of', { name: stage.name })}
      onSubmit={(event: FormEvent) => {
        event.preventDefault()
        const value = off ? null : Number(days)
        if (value !== null && !isStageRottingDays(value)) return
        if (value !== stage.rottingDays) onSave(value)
      }}
```
- Что делает: переключатель «вимкнено» отправляет `null`, иначе число из поля; число вне 1…3650 не уходит (поле ещё ограничено `min`/`max`). Если срок не изменился, запроса нет. Форма пересоздаётся по `key` со сроком из ответа.
- Почему здесь: тикет называет `pipelines-page.tsx` и описывает поле с переключателем, как в Pipedrive.
- Без него: срок можно было бы задать только запросом к API.
- Требование: [Done when](../issues/14-stage-rotting.md#done-when), пункт 3
- Риски и пробелы test-ов: сообщение об отказе API берётся из общих текстов справочника: на `INVALID_INPUT` оно говорит про название и код. Поле не даёт ввести неверное число, поэтому отдельного текста нет.

## 5. Канбан: красная отметка и «Неактивна N днів»

Code: `apps/web/src/routes/deals/kanban-page.tsx:958-969` · key lines: 966, 967, 968
```ts
/**
 * Красная отметка застоявшейся сделки (тикет crm-filters/14) с подсказкой «Неактивна N днів»,
 * как в Pipedrive. N — целые сутки от «Часу оновлення» до текущего момента: канбан не знает
 * срока этапа, а «дни с rottenSince плюс срок» дают то же число, кроме часа на переходе
 * времени (решено без владельца — подтвердить; см. «Результат» тикета 14).
 */
function RottenMark({ updatedAt }: { updatedAt: string }) {
  const { t } = useTranslation('deals')
  const days = Math.max(0, Math.floor((Date.now() - Date.parse(updatedAt)) / DAY_MS))
  const text = t('card.rotting', { count: days })
  return <span className="kanban-card__rotten" role="img" aria-label={text} title={text} />
}
```
- Что делает: у карточки с `rottenSince` обёртка получает класс `kanban-card--rotten` (красная полоса слева, `kanban.css`) и красную точку с `role="img"`, подписью и подсказкой «Неактивна N днів». N — целые сутки от `updatedAt` до текущего момента, с формами числа uk и ru.
- Почему здесь: карточку рисует `components/deal-card/deal-card.tsx`, которого нет в списке файлов тикета, поэтому отметка стоит в обёртке канбана. Формула N решена оркестратором без владельца (подтвердить): канбан не знает срока этапа, а «дни с rottenSince плюс срок» из пункта 4 тикета дают то же число, кроме часа на переходе времени.
- Без него: застоявшаяся сделка на канбане ничем не отличалась бы от прочих.
- Требование: [Done when](../issues/14-stage-rotting.md#done-when), пункты 5 и 6
- Риски и пробелы test-ов: внешний вид в светлой и тёмной темах тесты не проверяют — скриншоты снимает верификатор. Красная полоса во время перетаскивания остаётся на пустой рамке.

## 6. Что сознательно не меняли

- Общий тип `StageSummary` в `packages/shared/src/pipelines.ts`: его нет в списке файлов тикета. Срок добавлен расширениями `StageView` (apps/api) и `SettingsStage` (apps/web). Решено оркестратором без владельца; долг записан в «Результат» тикета.
- Стартовые воронки пресетов срок не получают (пункт 6 тикета): код пресетов не менялся.

## 7. Как проверено

- `pnpm vitest run apps/api/src/pipelines/pipelines.test.ts apps/api/src/deals/board.test.ts` — exit 0.
- `pnpm vitest run apps/web/src/routes/settings/pipelines-page.test.tsx apps/web/src/routes/deals/kanban-page.test.tsx apps/web/src/i18n/i18n.test.ts` — exit 0.
- Соседние тесты выдачи и ключа API (`deals/api-key`, `deals/filter-id`, `deals/next-task`, `http`, приёмка crm-tasks и crm-rates) — exit 0.
- `gate fast` (lint и typecheck) — exit 0. Шесть мутантов (диапазон срока, журнал без изменений, `rottenSince`, класс карточки, округление N, переключатель «вимкнено») — каждый роняет свой тест.

## Проверить себя

1. Почему отметка на канбане и фильтр «Застояні» не могут разойтись?
   - Ответ: выдача берёт `rottenSince` из `dealRottenSinceSql` — того же выражения, что строит условие фильтра «час неактивності»; тест сверяет оба на одних данных.
   - Строки: `apps/api/src/deals/board.ts:484-485`
2. Что запишется в журнал, если прислать тот же срок, что уже стоит у этапа?
   - Ответ: ничего: `after` пуст, поэтому нет ни UPDATE, ни записи `stage.updated`.
   - Строки: `apps/api/src/pipelines/pipelines.ts:390-395`
3. Откуда канбан берёт N в «Неактивна N днів», если срок этапа ему не приходит?
   - Ответ: из `updatedAt`: целые сутки до текущего момента. `rottenSince` решает только, показывать ли отметку.
   - Строки: `apps/web/src/routes/deals/kanban-page.tsx:966-967`

## 8. Что нашёл review и что осталось

> VERIFIED
> Noted: (low) пункт 7 «pnpm verify зелёный» — evidence ci-check допишет land по зелёному запуску CI на head; (low) directory-controls.tsx:31 — на отказ 400 по rottingDays экран показал бы общий текст, но форма не пропускает неверный срок (pipelines-page.tsx:392, :402-407)
> Dismissed: none
> Скриншоты экрана воронок и канбана в светлой и тёмной теме сняты проверяющим на e2e-стенде.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 114086
> could not verify: 5 мутантов из отчёта не повторялись (повторён kanban-page.tsx:906 — красный); полные pnpm test и pnpm e2e — их прогнал CI.
