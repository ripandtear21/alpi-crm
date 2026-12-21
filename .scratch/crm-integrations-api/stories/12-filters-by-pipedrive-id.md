# Code story — crm-integrations-api 12: Найти сохранённый фильтр по id Pipedrive: pipedrive_id в /v1/filters

Kind: pr · Epic: crm-integrations-api · Ticket: 12 · PR: - · Language: ru

## 1. Что было не так

Перенесённые из Pipedrive фильтры хранят свой прежний id в `saved_filter.source_pipedrive_id`, и `GET /v1/filters` отдаёт его полем `sourcePipedriveId`. Искать по нему через API было нельзя: сервису, который знает фильтр как «735», пришлось бы читать весь список и сверять id у себя.
- Требование: [Что сделать](../issues/12-filters-by-pipedrive-id.md#что-сделать)

## 2. Отбор добавлен поверх условия видимости

Code: `apps/api/src/saved-filters/store.ts:158-177` · key lines: 162, 169, 171
```ts
export async function listVisibleFilters(
  db: Kysely<Database>,
  viewer: SavedFilterViewer,
  entity: ConditionEntity,
  { q, pipedriveId }: { q?: string | undefined; pipedriveId?: number | undefined } = {},
): Promise<SavedFilterRow[]> {
  const text = q?.trim() ?? ''
  let query = db
    .selectFrom('saved_filter')
    .select(SAVED_FILTER_COLUMNS)
    .where('entity', '=', entity)
    .where((eb) => visibleTo(eb, viewer))
  if (text !== '') query = query.where('name', 'ilike', likePattern(text))
  if (pipedriveId !== undefined) query = query.where('source_pipedrive_id', '=', pipedriveId)
  return (await query
    .orderBy('name')
    .orderBy('id')
    .limit(SAVED_FILTERS_LIST_LIMIT)
    .execute()) as SavedFilterRow[]
}
```

- Что делает: добавляет к запросу списка ещё одно условие `source_pipedrive_id = …`. Условия `where` складываются через «И», поэтому отбор только сужает то, что смотрящий и так видит: сущность `type`, видимость `visibleTo` и поиск `q` действуют как прежде.
- Почему здесь: тикет называет `store.ts` и требует прежней видимости и сочетания с `type` и `q` через «І». Проект ограничивает row-level security (ADR 0001), отдельного условия по проекту в функции нет.
- Без него: параметр молча не действовал бы — ответом был бы весь список видимых фильтров.
- Требование: [Что сделать, пункты 1 и 3](../issues/12-filters-by-pipedrive-id.md#что-сделать)
- Риски и пробелы test-ов: тесты проверяют чужой личный фильтр (коллега по команде, участник вне её, администратор, ключ), командный фильтр, личный фильтр другого ключа и тот же id в другом проекте. id Pipedrive в тестах ставит служебное подключение, а не настоящий перенос фильтров.

## 3. Неверное и слишком большое число — 400, а не ошибка базы

Code: `apps/api/src/saved-filters/routes.ts:109-127` · key lines: 114, 116, 117, 119
```ts
      const { type, q, pipedrive_id } = c.req.valid('query') as {
        type: SavedFilterType
        q?: string
        pipedrive_id?: string
      }
      const pipedriveId = readPipedriveId(pipedrive_id)
      if (
        pipedriveId === null ||
        (pipedriveId !== undefined && pipedriveId > SOURCE_PIPEDRIVE_ID_MAX)
      ) {
        return typed(fail(c, invalid('pipedrive_id')))
      }
      return typed(
        await withRequest(c, async (req) => {
          if (!canViewList(req, type)) return fail(c, refuse(403, 'PERMISSION_DENIED'))
          const rows = await listVisibleFilters(c.get('db'), req.viewer, type, { q, pipedriveId })
          return c.json(await filterResponses(req, rows))
        }),
      )
```

- Что делает: разбирает строку готовой проверкой `readPipedriveId` (она же у контактов и организаций) и отдельно отказывает числам больше 2^31 − 1. Не цифры отсекает ещё схема запроса; отказ в обоих случаях один — `400 INVALID_FILTER` с путём `pipedrive_id`.
- Почему здесь: `readPipedriveId` пропускает числа до 2^53 − 1, потому что у записей id лежит текстом в `external_link`. У фильтра столбец — `integer`, поэтому граница своя. Код `INVALID_FILTER`, а не `INVALID_INPUT` из текста тикета: этим кодом маршруты `/v1/filters` уже отвечают на неверные `type` и `q`.
- Без него: ноль давал бы пустой список вместо отказа, а число больше границы — ошибку базы и ответ 500.
- Требование: [Что сделать, пункт 1](../issues/12-filters-by-pipedrive-id.md#что-сделать)
- Риски и пробелы test-ов: проверены обе стороны границы (2147483647 — пустой список, 2147483648 — 400). Код ошибки расходится с текстом тикета и `spec.md` — это записано в «Результате» тикета для подтверждения.

## 4. Что сознательно не меняли

Нового поля в ответе нет: id уже отдаётся как `sourcePipedriveId`, второе имя тому же значению тикет запрещает. Общая функция `readPipedriveId` и её граница у сделок, контактов и организаций не тронуты.
- Требование: [Что сделать, пункт 2](../issues/12-filters-by-pipedrive-id.md#что-сделать)

## 5. Как проверено

- `pnpm vitest run apps/api/src/saved-filters` — exit 0 (64 теста, из них 9 новых в `pipedrive-id.test.ts`; до правки 8 из 9 были красными).
- `gate fast` (lint и typecheck) — exit 0.
- Пять мутантов в копии дерева — все красные: снят отбор; снята верхняя граница; граница на единицу ниже; `null` не отказ; видимость снята при `pipedrive_id`.

## Проверить себя

1. Ключ API спрашивает `pipedrive_id` личного фильтра менеджера. Что он получит и почему не 403 или 404?
   - Ответ: пустой список с кодом 200. Отбор добавлен к запросу, который уже ограничен условием видимости, поэтому невидимый фильтр неотличим от несуществующего.
   - Строки: `apps/api/src/saved-filters/store.ts:165-171`
2. Почему одной готовой проверки `readPipedriveId` здесь мало?
   - Ответ: она допускает числа до 2^53 − 1, а столбец `source_pipedrive_id` — `integer`; число больше 2^31 − 1 дошло бы до базы и вернулось ошибкой 500.
   - Строки: `apps/api/src/saved-filters/routes.ts:114-120`

## 6. Что нашёл review и что осталось

> VERIFIED
>
> Тикет crm-integrations-api/12, голова 92363bcf.
> - Перенесённый фильтр находится по `pipedrive_id` сессией и ключом API, в ответе прежнее `sourcePipedriveId`.
> - Отбор стоит поверх видимости (`apps/api/src/saved-filters/store.ts:169-171`): чужой личный фильтр не находят ни коллега, ни администратор, ни ключ; фильтр чужого проекта ключом не находится. Невидимый фильтр неотличим от несуществующего: пустой список.
> - Неверные значения, повтор параметра и числа больше 2^31 − 1 — 400 с path `pipedrive_id`; 2147483647 — пустой список.
>
> Проверено: тесты модуля saved-filters — 0 (64), gate fast — 0, story-check — 0; два мутанта (видимость снята, граница 2^53 − 1) — красные.
>
> Принятое отступление от тикета: код `INVALID_FILTER` вместо `INVALID_INPUT` — им маршрут уже отвечает на неверные `type` и `q`.
>
> CI: прогон 50916579851 на 5a15d9f8 (слияние свежего main, код тикета прежний) — зелёный.
>
> Could not verify: изоляцию проектов мутантом не проверяли, только тестом.
> Consider: none
> Noted: повтор параметра проверен разовой пробой, постоянного теста нет.
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave, scale 2026-12
> Review tokens: 79091

Code: `apps/api/src/saved-filters/store.ts:169-171` · key lines: 169

```ts
    .where((eb) => visibleTo(eb, viewer))
  if (text !== '') query = query.where('name', 'ilike', likePattern(text))
  if (pipedriveId !== undefined) query = query.where('source_pipedrive_id', '=', pipedriveId)
```
