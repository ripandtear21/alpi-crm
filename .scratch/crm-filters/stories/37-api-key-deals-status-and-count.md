# Code story — crm-filters 37: Ключ API: `GET /v1/deals` без `status` — все сделки, кроме удалённых; `GET /v1/deals/count` открыт ключу

Kind: pr · Epic: crm-filters · Ticket: 37 · PR: - · Language: ru

## 1. Что было не так

Проверка API владельцем (шаг 11 приёмки) показала два расхождения с Pipedrive. Ключ API без `status` получал только открытые сделки: по шести общим фильтрам без условия статуса — 5 вместо 7 и 109 вместо 146, а экран администратора — все. `GET /v1/deals/count` ключу отвечал `403 API_KEY_NOT_ALLOWED`. Владелец решил 2026-12-05: «а) ключ API без status получает все сделки, кроме удалённых, как в API Pipedrive; б) /v1/deals/count открыть ключу». Это отменяет решение 2026-12-03 «для ключа умолчание `open` прежнее».
- Требование: [Что сделать](../issues/37-api-key-deals-status-and-count.md#что-сделать); [spec.md «API»](../spec.md#api-тикеты-04-05-17)

## 2. Умолчание статуса зависит от того, кто спрашивает

Code: `apps/api/src/deals/board.ts:264-266` · key lines: 266
```ts
  const rawStatus = c.req.query('status')
  // Умолчание: ключ API (actorId null) — any, сессия — open (комментарий в начале файла).
  const explicitStatus = oneOf(STATUS_FILTERS, rawStatus, ctx.actorId === null ? 'any' : 'open')
```
- Что делает: без параметра `status` ключ API получает `any` — открытые, выигранные и проигранные; сессия пользователя — `open`, как раньше. Явный `status=` применяется как раньше. Удалённые сделки отсекает `dealsWhere` (`deal.deleted_at is null`) при любом статусе, архивные — параметр `archived` с умолчанием `false`.
- Почему здесь: тикет называет `readFilters` в `apps/api/src/deals/board.ts`. Это одна функция разбора параметров для выдачи, счётчика и агрегатов, поэтому правило действует во всех трёх, как просит п. 1 тикета. Признак ключа — `actorId === null`, так его уже читает `readFilters` для «я» (тикет crm-api/03).
- Без него: ключ без `status` по-прежнему получал бы только открытые сделки, и выдача по общему фильтру без условия статуса не совпадала бы с экраном администратора.
- Требование: [Что сделать](../issues/37-api-key-deals-status-and-count.md#что-сделать), п. 1; [Done when](../issues/37-api-key-deals-status-and-count.md#done-when), п. 1
- Риски и пробелы test-ов: архивные ключ без `archived` не получает — это решение тикета без подтверждения владельца, записано в «Результате». Агрегаты канбана ключу закрыты (`403 API_KEY_NOT_ALLOWED`), поэтому правило в них ключом не проверить. Мутанты «всегда open» и «условие перевёрнуто» красные в `api-key.test.ts` и `filter-id.test.ts`.

## 3. Условие статуса в фильтре снимает только умолчание сессии

Code: `apps/api/src/deals/board.ts:287-291` · key lines: 288, 289
```ts
  // Условие по статусу в фильтре снимает умолчание сессии open; status= сильнее фильтра.
  const status =
    rawStatus !== undefined || combined === undefined || !mentionsField(combined, 'status')
      ? explicitStatus
      : 'any'
```
- Что делает: логика не менялась, поправлен комментарий. У ключа умолчание и так `any`, поэтому снимать нечего; у сессии условие по статусу в `filter` или `filter_id` по-прежнему меняет `open` на `any`.
- Почему здесь: п. 4 тикета просит привести описание параметров к новому правилу; прежний комментарий говорил «снимает умолчание open» для всех.
- Без него: комментарий описывал бы умолчание, которого у ключа больше нет.
- Требование: [Что сделать](../issues/37-api-key-deals-status-and-count.md#что-сделать), п. 4
- Риски и пробелы test-ов: not recorded.

## 4. Счётчик — маршрут, открытый ключу

Code: `apps/api/src/deals/openapi.ts:376-391` · key lines: 378, 383, 384
```ts
export const countDealsRoute = keyRoute({
  method: 'get',
  path: '/count',
  tags: ['Сделки'],
  summary: 'Число сделок',
  description:
    'Сколько сделок вернёт `GET /v1/deals` с теми же параметрами: тот же охват чтения роли ключа, те же `status`, `archived`, `filter` и `filter_id` (невидимый ключу фильтр — 404 FILTER_NOT_FOUND, другой сущности — 422 FILTER_TYPE_MISMATCH). До порога — точное число, выше — оценка (`approximate: true`).',
  middleware: [view],
  request: { query: CountQuerySchema },
  responses: {
    200: {
      description: 'Число сделок',
      content: json(ListCountSchema, { count: 42, approximate: false }),
    },
  },
})
```
- Что делает: `keyRoute` ставит отметку `apiKeyRoute` первым обработчиком, поэтому ключ проходит; право — «сделки: смотреть» (`view`), как у выдачи. Параметры — схема выдачи без `limit` и `cursor`, ответ — `count`, `approximate` и `unavailableConditions` с `filter_id`. Маршрут попадает в `GET /v1/openapi.json` с примером.
- Почему здесь: тикет называет `apps/api/src/deals/openapi.ts` для нового маршрута `/deals/count`; так же объявлены все маршруты сделок, открытые ключу (тикет crm-api/03).
- Без него: ключ получал бы `403 API_KEY_NOT_ALLOWED`, а маршрута не было бы в описании OpenAPI.
- Требование: [Что сделать](../issues/37-api-key-deals-status-and-count.md#что-сделать), п. 2; [Done when](../issues/37-api-key-deals-status-and-count.md#done-when), п. 2 и 3
- Риски и пробелы test-ов: схема проверяет параметры до `readFilters`: неверный `status` — `400 INVALID_DEAL` с `path`, как раньше (через `dealInputHook`). Мутант «без права `view`» красный.

## 5. Обработчик счётчика — тот же, сменился только способ регистрации

Code: `apps/api/src/deals/list-routes.ts:28-37` · key lines: 29, 30, 33, 36
```ts
  const view = requirePermission('deals', 'view')
  return new OpenAPIHono<PermissionsEnv>()
    .openapi(
      countDealsRoute,
      async (c) => {
        const outcome = await countDeals(c, await dealContext(c))
        return typed(outcome.ok ? c.json<ListCount>(outcome.value) : fail(c, outcome))
      },
      dealInputHook,
    )
```
- Что делает: `dealListRoutes` теперь `OpenAPIHono`, счётчик зарегистрирован через `openapi()`; считает прежняя `countDeals` с `dealsWhere`, поэтому охват роли ключа и правила видимости `filter_id` те же, что у выдачи. Итоги (`/totals`) и выгрузка (`/export.csv`) остались обычными маршрутами и ключу закрыты.
- Почему здесь: тикет называет `apps/api/src/deals/list-routes.ts`; без отметки на этом маршруте ключ получает 403 (`apps/api/src/middleware/api-key.ts`).
- Без него: описание маршрута не попало бы в OpenAPI, а отметка «доступно ключу» — в обработчики.
- Требование: [Что сделать](../issues/37-api-key-deals-status-and-count.md#что-сделать), п. 2
- Риски и пробелы test-ов: охват «свои», ключ без права, ключ другого проекта и невидимый `filter_id` (`404 FILTER_NOT_FOUND`) проверены тестами; оценка `approximate: true` выше порога ключом не проверялась — код подсчёта общий с сессией.

## 6. Что сознательно не меняли

- Архивные сделки: ключ без `archived` их не получает, как `GET /deals` Pipedrive. Решение не подтверждено владельцем, оно в «Результате» тикета.
- Агрегаты канбана ключу по-прежнему закрыты: тикет их не открывает.
- Документы `docs/`: примеров вызова нашего `/v1/deals` без `status` там нет.
- Комментарий `apps/api/src/middleware/api-key.ts:65` приводит `/v1/deals/count` как пример маршрута без отметки — файл не в списке тикета, это вынесено в отчёт.

## 7. Как проверено

- `pnpm vitest run apps/api/src/deals/api-key.test.ts apps/api/src/deals/filter-id.test.ts` — exit 0 (46 тестов).
- `pnpm vitest run apps/api/src/api-keys/api-keys.test.ts apps/api/src/deals/board.test.ts` — exit 0 (45 тестов).
- `gate fast` (lint и typecheck) — exit 0, `[gate] green`. Три мутанта правил тикета красные.

## Проверить себя

1. Почему ключ без `status` не получает удалённые сделки, хотя умолчание у него `any`?
   - Ответ: `any` снимает только условие по статусу; удалённые отсекает общее условие выдачи `deal.deleted_at is null`, оно не зависит от статуса.
   - Строки: `apps/api/src/deals/board.ts:266`
2. Почему условие по статусу в сохранённом фильтре ничего не меняет у ключа?
   - Ответ: оно заменяет умолчание на `any`, а у ключа умолчание уже `any`; у сессии оно по-прежнему снимает `open`.
   - Строки: `apps/api/src/deals/board.ts:288-291`
3. Что не даёт счётчику ключа посчитать сделки вне охвата роли?
   - Ответ: обработчик вызывает ту же `countDeals`, что и сессия, а она строит запрос через `dealsWhere` с охватом из контекста ключа; маршрут ещё и требует право «сделки: смотреть».
   - Строки: `apps/api/src/deals/list-routes.ts:33`

## 8. Что нашёл review и что осталось

> VERIFIED (37f3395)
>
> Линза «отчёт исполнителя» + доступ ключа. Подтверждено: ключ без status → any (open, won, lost; без удалённых и архивных), сессия → open (board.ts:266); GET /v1/deals/count открыт ключу с той же цепочкой обработчиков, что список (apiKeyRoute, затем «сделки: смотреть»; openapi.ts:376-391), выборка через тот же dealsWhere (board.ts:813-823); нового доступа сверх списка нет. Переход /count на схему zod клиентов не ломает: веб шлёт только status, archived, filter, filter_id; лишние параметры отбрасываются, ошибка — тот же 400 INVALID_DEAL.
> Low: устаревший пример в комментарии apps/api/src/middleware/api-key.ts:65; 404 «фильтр другого ключа того же проекта» для счётчика не покрыт отдельным тестом (общий readFilters).
> gate fast EXIT=0; vitest 46 + 21; story-check EXIT=0; мутант «умолчание ключа open» красный.
> Не проверено: полный verify локально — закрывает CI; решение об архивных сделках ждёт владельца.
>
> Не проверено: полный verify и e2e локально (правило проекта) — закрывает CI; решение об архивных сделках ждёт владельца.

Code: `apps/api/src/middleware/api-key.ts:65-65` · key lines: 65

```ts
 * Отметка на другом совпавшем маршруте не в счёт: `/v1/deals/count` (без отметки) обслуживает
```
