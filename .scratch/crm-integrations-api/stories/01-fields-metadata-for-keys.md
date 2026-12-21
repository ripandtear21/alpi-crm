# Code story — crm-integrations-api 01: Метаданные полей ключу API: поля и группы сделок, контактов, организаций с кодами, типами и вариантами

Kind: pr · Epic: crm-integrations-api · Ticket: 01 · PR: - · Language: ru

## 1. Что было не так

Сервисы с ключом API пишут значения пользовательских полей по коду поля и id варианта, но узнать их ключом было нельзя: `GET /v1/fields`, `GET /v1/fields/{id}` и `GET /v1/field-groups` отвечали ключу 403 `API_KEY_NOT_ALLOWED`. Коды и id вариантов пришлось бы держать в настройках каждого сервиса.
- Требование: [Что сделать](../issues/01-fields-metadata-for-keys.md#что-сделать)

## 2. Чтение открыто ключу, изменение — нет

Code: `apps/api/src/fields/fields.ts:997-1012` · key lines: 999, 1003, 1009, 1012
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
    const visible = fields.filter((f) => fieldVisible(permissions, f))
    return typed(c.json<FieldDefinitionSummary[]>(visible.map((f) => fieldFor(c, f))))
  })
  app.openapi(getFieldRoute, async (c) => typed(await readField(c)))
```
- Что делает: список и одно поле объявлены через `keyRoute` — это и отметка «доступно ключу», и строка в описании OpenAPI. Запрос проверяет схема маршрута; `refusalHook` сохраняет прежний ответ 400 с `details.path`. Право и видимость групп считает прежний код: `entityReader` берёт роль ключа так же, как роль участника. Маршруты изменения ниже остались обычными `.post`, `.put`, `.delete`, без отметки. Список групп в `groups.ts` устроен так же.
- Почему здесь: тикет называет `fields.ts` и `groups.ts` и велит сделать `fieldsRoutes` приложением `OpenAPIHono`, как `dealsRoutes`.
- Без него: ключ получает 403 `API_KEY_NOT_ALLOWED` на чтение. Без `refusalHook` ответ 400 потерял бы `details`, и сессия получала бы не тот же ответ, что раньше.
- Требование: [Что сделать, пункты 1, 3 и 4](../issues/01-fields-metadata-for-keys.md#что-сделать)
- Риски и пробелы test-ов: параметр, переданный дважды (`?entity=deal&entity=contact`), теперь 400, раньше бралось первое значение; тест проверяет это ключом и сессией. Мутанты «скрытые поля в списке», «`POST /v1/fields` открыт ключу», «`POST …/options` открыт ключу» — тест красный.

## 3. Скрытое поле не выдаёт себя

Code: `apps/api/src/fields/fields.ts:851-864` · key lines: 855, 861, 862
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
  return c.json<FieldDefinitionSummary>(fieldFor(c, field))
}
```
- Что делает: поле скрытой группы по id отвечает тем же 404, что несуществующее, и проверяется это раньше права на сущность. Поле открытой группы без права «смотреть» сущность — по-прежнему 403.
- Почему здесь: тикет требует, чтобы скрытое поле отвечало как несуществующее. Раньше первым шёл отказ 403: роль без права на контакты по разнице 403 и 404 узнавала, что скрытое поле контакта есть.
- Без него: ключ перебором id отличал бы скрытое поле от несуществующего.
- Требование: [Что сделать, пункты 1 и 2](../issues/01-fields-metadata-for-keys.md#что-сделать)
- Риски и пробелы test-ов: правило действует и для сессии: в этом одном случае она вместо 403 получает 404, и тест проверяет это ключом и сессией. Мутанты «без проверки группы», «403 раньше 404» и «без 403» — тест красный.

## 4. Текст внутренней ошибки ключу не отдаётся

Code: `apps/api/src/fields/fields.ts:842-849` · key lines: 848
```ts
/**
 * Описание поля для автора запроса. Текст ошибки индекса — внутренняя ошибка базы как есть
 * (jobs/field-index.ts): его видит только пользователь, ключу API — null, а сам сбой он видит по
 * indexState (тикет crm-integrations-api/01).
 */
function fieldFor(c: Ctx, field: FieldDefinitionSummary): FieldDefinitionSummary {
  return c.get('actor').type === 'user' ? field : { ...field, indexError: null }
}
```
- Что делает: через эту функцию проходят оба ответа с полями, открытые ключу, — список и одно поле. Пользователь получает описание как есть, ключ — с `indexError: null`; `indexState` остаётся, и `failed` ключ видит.
- Почему здесь: находка проверки PR. Фоновая задача пишет в `index_error` текст ошибки базы без разбора; сам текст нужен конструктору полей, поэтому задача не менялась, а скрывает его ответ ключу.
- Без него: интеграция видела бы имя таблицы и ограничения, а в редком случае — значение чужой записи. API обещает только добавлять поля, поэтому убрать текст после выпуска было бы нельзя.
- Требование: [Что сделать, пункт 1](../issues/01-fields-metadata-for-keys.md#что-сделать)
- Риски и пробелы test-ов: новый маршрут, который отдаст поле ключу, должен вызвать `fieldFor` сам — общая проверка этого не держит. Мутанты «ключу отдаётся текст», «список без `fieldFor`», «одно поле без `fieldFor`» и «сессии тоже null» — тест красный.

## 5. Описание для интегратора

Code: `apps/api/src/fields/openapi.ts:165-177` · key lines: 171, 172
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

## 6. Что сознательно не меняли

Код отказа — `NOT_FOUND`, а не `FIELD_NOT_FOUND` из тикета. Кода `FIELD_NOT_FOUND` в приложении нет, все маршруты полей отвечают `NOT_FOUND`, а спецификация эпика новых кодов не заводит. Состав ответа тоже прежний: ключ получает то же, что экран настроек полей, кроме текста `indexError`.

## 7. Как проверено

`pnpm vitest run apps/api/src/fields` — exit 0, прежние тесты полей без изменений. `gate fast` (lint и typecheck) — exit 0. До правки кода новые тесты чтения были красными: ключ получал 403 `API_KEY_NOT_ALLOWED`. Тест на `indexError` до правки тоже был красным. Мутанты в копии дерева — восемь в первом раунде и пять после проверки — все красные.

## Проверить себя

1. Почему проверка скрытой группы стоит раньше отказа «нет права смотреть»?
   - Ответ: иначе роль, которая не видит сущность, на скрытое поле получала бы 403, а на несуществующее — 404, и по разнице узнавала бы, что поле есть.
   - Строки: `apps/api/src/fields/fields.ts:851-864`
2. Что удержит ключ с полными правами от изменения поля?
   - Ответ: у маршрутов изменения нет отметки `keyRoute`, поэтому запрос ключа отклоняется до обработчика при любой роли — 403 `API_KEY_NOT_ALLOWED`.
   - Строки: `apps/api/src/fields/fields.ts:997-1012`
3. Почему у маршрутов полей нет права в `middleware`, как у воронок?
   - Ответ: нужное право зависит от сущности, а она приходит в запросе или известна только после чтения поля; её проверяет `entityReader` в обработчике.
   - Строки: `apps/api/src/fields/fields.ts:997-1012`

## 8. Что нашёл review и что осталось

> VERIFIED
>
> Тикет crm-integrations-api/01, голова 8d643c3f. Круг 2 проверял доработку (edbfa854..8d643c3f).
> - `indexError` для ключа API — `null` в списке полей и в одном поле, `indexState` остаётся; сессия видит текст (`apps/api/src/fields/fields.ts:847-849`, `:863`, `:1010`). Мутант «ключу отдаётся текст» красный. Другого пути к тексту у ключа нет.
> - Добавлены тесты сессией: 404 на поле скрытой группы, 400 на повторный параметр.
>
> Проверено: тесты модулей fields и openapi — 0 (80 тестов), gate fast — 0, story-check — 0. Круг 1: скрытое поле неотличимо от несуществующего, 13 изменяющих маршрутов ключу закрыты, изоляция проектов.
>
> Принятые отступления от тикета: код `NOT_FOUND` вместо `FIELD_NOT_FOUND` (такого кода нет); 404 вместо 403 для поля скрытой группы у роли, не видящей сущность.
>
> Consider: none
> Noted: `spec.md:127` и `:201` называют несуществующий `FIELD_NOT_FOUND` — исправить до шпаргалки (тикет 15).
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave, scale 2026-12
> Review tokens: 132150
> CI: прогон 50903351085 на 8d643c3f — зелёный.

Code: `apps/api/src/fields/fields.ts:847-849` · key lines: 847

```ts
function fieldFor(c: Ctx, field: FieldDefinitionSummary): FieldDefinitionSummary {
  return c.get('actor').type === 'user' ? field : { ...field, indexError: null }
}
```
