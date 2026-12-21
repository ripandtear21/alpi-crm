# Code story — crm-integrations-api 01: Метаданные полей ключу API: поля и группы сделок, контактов, организаций с кодами, типами и вариантами

Kind: pr · Epic: crm-integrations-api · Ticket: 01 · PR: - · Language: ru

## 1. Что было не так

Сервисы с ключом API пишут значения пользовательских полей по коду поля и id варианта, но узнать их ключом было нельзя: `GET /v1/fields`, `GET /v1/fields/{id}` и `GET /v1/field-groups` отвечали ключу 403 `API_KEY_NOT_ALLOWED`. Коды и id вариантов пришлось бы держать в настройках каждого сервиса.
- Требование: [Что сделать](../issues/01-fields-metadata-for-keys.md#что-сделать)

## 2. Чтение открыто ключу, изменение — нет

Code: `apps/api/src/fields/fields.ts:988-1004` · key lines: 990, 994, 1001, 1004
```ts
  // Чтение открыто и ключу API — `openapi()` с keyRoute (openapi.ts); изменение — только сессии:
  // ключ получает 403 API_KEY_NOT_ALLOWED (тикет crm-integrations-api/01).
  const app = new OpenAPIHono<PermissionsEnv>({ defaultHook: refusalHook('INVALID_INPUT') })
  app.openapi(listFieldsRoute, async (c) => {
    const { entity, includeArchived } = c.req.valid('query')
    const permissions = await entityReader(c, entity)
    if (!permissions) return typed(fail(c, refuse(403, 'PERMISSION_DENIED')))
    const fields = await loadFields(c.get('db'), {
      entity,
      includeArchived: includeArchived === 'true',
    })
    // Поля скрытых от роли групп не отдаются (тикет 03).
    return typed(
      c.json<FieldDefinitionSummary[]>(fields.filter((f) => fieldVisible(permissions, f))),
    )
  })
  app.openapi(getFieldRoute, async (c) => typed(await readField(c)))
```
- Что делает: список и одно поле объявлены через `keyRoute` — это и отметка «доступно ключу», и строка в описании OpenAPI. Запрос проверяет схема маршрута; `refusalHook` сохраняет прежний ответ 400 с `details.path`. Право и видимость групп считает прежний код: `entityReader` берёт роль ключа так же, как роль участника. Маршруты изменения ниже остались обычными `.post`, `.put`, `.delete`, без отметки. Список групп в `groups.ts` устроен так же.
- Почему здесь: тикет называет `fields.ts` и `groups.ts` и велит сделать `fieldsRoutes` приложением `OpenAPIHono`, как `dealsRoutes`.
- Без него: ключ получает 403 `API_KEY_NOT_ALLOWED` на чтение. Без `refusalHook` ответ 400 потерял бы `details`, и сессия получала бы не тот же ответ, что раньше.
- Требование: [Что сделать, пункты 1, 3 и 4](../issues/01-fields-metadata-for-keys.md#что-сделать)
- Риски и пробелы test-ов: параметр, переданный дважды (`?entity=deal&entity=contact`), теперь 400, раньше бралось первое значение; теста на это нет. Мутанты «скрытые поля в списке», «`POST /v1/fields` открыт ключу», «`POST …/options` открыт ключу» — тест красный.

## 3. Скрытое поле не выдаёт себя

Code: `apps/api/src/fields/fields.ts:842-855` · key lines: 846, 852, 853
```ts
async function readField(c: Ctx) {
  const id = c.req.param('id') ?? ''
  if (!UUID.test(id)) return fail(c, notFound())
  const [field] = await loadFields(c.get('db'), { ids: [id], includeArchived: true })
  if (!field) return fail(c, notFound())
  const permissions = await entityReader(c, field.entity)
  // Поле скрытой группы — как несуществующее: ответ не выдаёт, что оно есть (тикет 03). Проверка
  // до 403 «нет права смотреть»: иначе 403 выдал бы скрытое поле роли, которая не видит и саму
  // сущность. Роль запроса entityReader оставил в `access`; нет её — нет и участия (403).
  const access = c.get('access') as MemberAccess | undefined
  if (access && !fieldVisible(access.permissions, field)) return fail(c, notFound())
  if (!permissions) return fail(c, refuse(403, 'PERMISSION_DENIED'))
  return c.json<FieldDefinitionSummary>(field)
}
```
- Что делает: поле скрытой группы по id отвечает тем же 404, что несуществующее, и проверяется это раньше права на сущность. Поле открытой группы без права «смотреть» сущность — по-прежнему 403.
- Почему здесь: тикет требует, чтобы скрытое поле отвечало как несуществующее. Раньше первым шёл отказ 403: роль без права на контакты по разнице 403 и 404 узнавала, что скрытое поле контакта есть.
- Без него: ключ перебором id отличал бы скрытое поле от несуществующего.
- Требование: [Что сделать, пункты 1 и 2](../issues/01-fields-metadata-for-keys.md#что-сделать)
- Риски и пробелы test-ов: правило действует и для сессии: в этом одном случае она вместо 403 получает 404. Мутанты «без проверки группы», «403 раньше 404» и «без 403» — тест красный.

## 4. Описание для интегратора

Code: `apps/api/src/fields/openapi.ts:164-176` · key lines: 170, 171
```ts
export const getFieldRoute = keyRoute({
  method: 'get',
  path: '/{id}',
  tags: ['Справочники'],
  summary: 'Пользовательское поле',
  description:
    'Описание одного поля, в том числе архивного. Поля нет в проекте или его группа скрыта от ' +
    'роли ключа — 404 `NOT_FOUND`. Без права «смотреть» сущность поля — 403.',
  request: { params: pathParams({ id: EXAMPLE_IDS.field }) },
  responses: {
    200: { description: 'Поле', content: jsonContent(FieldSchema, FIELD_EXAMPLE) },
  },
})
```
- Что делает: описывает маршрут, его отказы и ответ с выдуманным примером. Рядом — схемы поля, варианта, правила обязательности и группы. Права в `middleware` нет: сущность известна только из запроса или из самого поля, её проверяет обработчик.
- Почему здесь: новый файл назван в тикете, образец — `apps/api/src/pipelines/openapi.ts`.
- Без него: маршрутов нет в `/v1/openapi.json`, интегратор о них не узнает.
- Требование: [Done when](../issues/01-fields-metadata-for-keys.md#done-when)
- Риски и пробелы test-ов: схема ответа только описывает ответ: сервер с ней ответ не сверяет, новое свойство `FieldDefinitionSummary` нужно дописать сюда вручную. Тест проверяет список маршрутов, параметры и наличие примеров.

## 5. Что сознательно не меняли

Код отказа — `NOT_FOUND`, а не `FIELD_NOT_FOUND` из тикета. Кода `FIELD_NOT_FOUND` в приложении нет, все маршруты полей отвечают `NOT_FOUND`, а спецификация эпика новых кодов не заводит. Состав ответа тоже прежний: ключ получает ровно то, что экран настроек полей.

## 6. Как проверено

`pnpm vitest run apps/api/src/fields` — exit 0, прежние тесты полей без изменений. `gate fast` (lint и typecheck) — exit 0. До правки кода новые тесты чтения были красными: ключ получал 403 `API_KEY_NOT_ALLOWED`. Восемь мутантов в копии дерева — все красные.

## Проверить себя

1. Почему проверка скрытой группы стоит раньше отказа «нет права смотреть»?
   - Ответ: иначе роль, которая не видит сущность, на скрытое поле получала бы 403, а на несуществующее — 404, и по разнице узнавала бы, что поле есть.
   - Строки: `apps/api/src/fields/fields.ts:842-855`
2. Что удержит ключ с полными правами от изменения поля?
   - Ответ: у маршрутов изменения нет отметки `keyRoute`, поэтому запрос ключа отклоняется до обработчика при любой роли — 403 `API_KEY_NOT_ALLOWED`.
   - Строки: `apps/api/src/fields/fields.ts:988-1004`
3. Почему у маршрутов полей нет права в `middleware`, как у воронок?
   - Ответ: нужное право зависит от сущности, а она приходит в запросе или известна только после чтения поля; её проверяет `entityReader` в обработчике.
   - Строки: `apps/api/src/fields/fields.ts:988-1004`
