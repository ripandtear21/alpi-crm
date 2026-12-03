# Code story — crm-filters 04: API /v1/filters: список, один фильтр, создание, изменение, удаление — сессией и ключом; «Обране» и закреплённые

Kind: pr · Epic: crm-filters · Ticket: 04 · PR: - · Language: ru

## 1. Что было не так

Сохранённые фильтры жили на пути `/v1/saved-filters` (`apps/api/src/filters/saved.ts`). Он работал только по сессии: ключ API получал `403 API_KEY_NOT_ALLOWED`. Изменения фильтра (`PATCH`) не было. Не было и «Обране», закреплённых фильтров и журнала. Тикет 01 добавил в базу владельца-ключа, встроенные фильтры и таблицы `filter_favorite` и `filter_pin`. Этот PR открывает их через API `/v1/filters` — сессией и ключом. Старый путь до тикета 08 отвечает теми же функциями.
- Требование: [Что сделать](../issues/04-filters-api.md#что-сделать), [API](../spec.md#api-тикеты-04-05-17)

## 2. Видимость — одно условие для списка, фильтра по id и filter_id тикета 05

Code: `apps/api/src/saved-filters/store.ts:95-106` · key lines: 97, 101, 104
```ts
function visibleTo(eb: ExpressionBuilder<Database, 'saved_filter'>, viewer: SavedFilterViewer) {
  if (viewer.type === 'api_key') {
    return eb.or([eb('visibility', '=', 'project'), eb('api_key_id', '=', viewer.apiKeyId)])
  }
  return eb.or([
    eb('visibility', '=', 'project'),
    eb('owner_id', '=', viewer.userId),
    ...(viewer.teamId === null
      ? []
      : [eb.and([eb('visibility', '=', 'team'), eb('team_id', '=', viewer.teamId)])]),
  ])
}
```
- Что делает: ключ видит фильтры проекта и свои. Пользователь видит фильтры проекта, свои и фильтры своей команды. Встроенный фильтр всегда с видимостью «проект» (ограничение базы тикета 01), поэтому отдельной ветки для него нет. Проект ограничивает row-level security.
- Почему здесь: тикет называет `apps/api/src/saved-filters/**` новым модулем и просит экспортировать загрузку видимого фильтра для тикета 05 (пункт 6). Список, `GET /:id`, изменение, удаление, «Обране» и закреплённые ходят через `findVisibleFilter` и `listVisibleFilters` с этим условием.
- Без него: ключ увидел бы личные фильтры пользователей. Чужой личный фильтр открывался бы по id.
- Требование: [Ключ API и видимость](../spec.md#api-тикеты-04-05-17), [Done when](../issues/04-filters-api.md#done-when), пункты 1, 3, 8
- Риски и пробелы test-ов: мутант «без `visibleTo` в `findVisibleFilter`» даёт красный тест чужого личного фильтра (пункт 8). Видимость ключа проверяет `api-key.test.ts`.

## 3. Кто меняет и удаляет: встроенный — никто, администратор — любой видимый, автор — пока есть право

Code: `apps/api/src/saved-filters/store.ts:176-185` · key lines: 181, 182, 184
```ts
export function canEditFilter(
  access: MemberAccess,
  viewer: SavedFilterViewer,
  row: Pick<SavedFilterRow, 'owner_id' | 'api_key_id' | 'builtin_key' | 'visibility'>,
): boolean {
  if (row.builtin_key !== null) return false
  if (access.isAdmin) return true
  if (!isFilterAuthor(viewer, row)) return false
  return row.visibility === 'personal' || hasStandalone(access.permissions, 'shared_filters')
}
```
- Что делает: даёт `canEdit` в ответе и право на `PATCH` и `DELETE`. Автор — пользователь по `owner_id` или ключ по `api_key_id`. Общий фильтр (команда, проект) автор меняет, только пока у его роли есть «общие фильтры».
- Почему здесь: правило из spec.md («API», `PATCH`): «как удаление сейчас (`canDelete`)», плюс автор-ключ и встроенный только для чтения.
- Без него: администратор мог бы удалить встроенный фильтр. Именно это позволял старый `canDelete` (ранний обзор, пункт 2).
- Требование: [Done when](../issues/04-filters-api.md#done-when), пункт 2
- Риски и пробелы test-ов: мутанты «встроенный не проверяется» (`legacy.test.ts`) и «автору не нужно право» (`filters.test.ts`) красные.

## 4. Встроенный — свой код отказа, до проверки прав

Code: `apps/api/src/saved-filters/service.ts:222-228` · key lines: 225, 226
```ts
async function writableFilter(req: FilterRequest, id: string) {
  const found = await readableFilter(req, id, true)
  if (!found.ok) return found
  if (found.value.row.builtin_key !== null) return refuse(403, 'BUILTIN_FILTER_READONLY')
  if (!canEditFilter(req.access, req.viewer, found.value.row)) return denied()
  return found
}
```
- Что делает: для изменения и удаления. Невидимый фильтр — 404 `FILTER_NOT_FOUND`. Фильтр задач — 422. Без права смотреть список — 403. Встроенный — 403 `BUILTIN_FILTER_READONLY`. Остальное решает `canEditFilter`. Строка блокируется до конца транзакции (`lock`).
- Почему здесь: коды ошибок перечислены в spec.md («Ошибки»). Проверки идут до первой записи: ответ 4xx фиксирует транзакцию запроса (так же сказано в `apps/api/src/tasks/tasks.ts`).
- Без него: встроенный фильтр отвечал бы общим `PERMISSION_DENIED`, и клиент не мог бы предложить «скопировать».
- Требование: [Done when](../issues/04-filters-api.md#done-when), пункт 2
- Риски и пробелы test-ов: мутант «без проверки встроенного» красный в `filters.test.ts`.

## 5. Команда: у ключа её нет, чужая — только с охватом «все»

Code: `apps/api/src/saved-filters/service.ts:124-139` · key lines: 125, 129, 131, 138
```ts
async function teamFor(req: FilterRequest, requested: string | undefined): Promise<Result<string>> {
  if (req.viewer.type === 'api_key') return refuse(422, 'NO_TEAM', { path: 'teamId' })
  if (!hasStandalone(req.access.permissions, 'shared_filters')) return denied()
  const own = req.viewer.teamId
  if (requested === undefined || requested.toLowerCase() === own) {
    return own === null ? refuse(422, 'NO_TEAM', { path: 'teamId' }) : ok(own)
  }
  if (!sharesWithProject(req.access)) return denied()
  const team = await req.c
    .get('db')
    .selectFrom('team')
    .select('id')
    .where('id', '=', requested.toLowerCase())
    .executeTakeFirst()
  return team ? ok(team.id) : refuse(422, 'TEAM_NOT_FOUND', { path: 'teamId' })
}
```
- Что делает: фильтр команды сохраняется для своей команды по праву «общие фильтры». Для чужой команды нужен ещё охват сделок «все». Ключ получает `422 NO_TEAM` сразу. Команда другого проекта не видна из-за RLS и отвечает `TEAM_NOT_FOUND`.
- Почему здесь: правила видимости team взяты из старого `saved.ts` и spec.md («Ключ API и видимость»: «`team` ключу недоступен (`422 NO_TEAM`)»).
- Без него: `POST` ключа с видимостью team дошёл бы до записи и упал на ограничении базы `saved_filter_api_key_visibility` ответом 500. Изменение чужого фильтра ключа эта ветка не закрывает: там проверяется запрос, а не владелец фильтра — это делает шаг 6.
- Требование: [Done when](../issues/04-filters-api.md#done-when), пункт 3
- Риски и пробелы test-ов: мутант «без ветки ключа» красный в `api-key.test.ts`.

## 6. Фильтр ключа не становится командным, кто бы его ни менял

Code: `apps/api/src/saved-filters/service.ts:251-256` · key lines: 254, 255
```ts
  const visibility = input.visibility ?? row.visibility
  // У фильтра ключа команды нет, кто бы его ни менял (администратор-пользователь тоже):
  // иначе запись упала бы на ограничении базы saved_filter_api_key_visibility (500).
  if (row.api_key_id !== null && visibility === 'team') {
    return refuse(422, 'NO_TEAM', { path: 'visibility' })
  }
```
- Что делает: `PATCH` фильтра, владелец которого — ключ, с новой видимостью team отвечает `422 NO_TEAM`. Так же отвечает и администратору-пользователю, которому `teamFor` разрешил бы любую команду проекта.
- Почему здесь: доработка по проверке PR (раунд 1): `teamFor` смотрит на автора запроса, а не на владельца фильтра. Ограничение базы — `packages/db/migrations/0039_saved_filter_model.ts:70-71`; правило «`team` ключу недоступен» — spec.md, «Ключ API и видимость».
- Без него: администратор, сменив видимость фильтра ключа на team, получал `500 INTERNAL` от ограничения базы.
- Требование: [Ключ API и видимость](../spec.md#api-тикеты-04-05-17), [Done when](../issues/04-filters-api.md#done-when), пункт 3
- Риски и пробелы test-ов: тест администратора с явной и с неуказанной командой в `api-key.test.ts`; мутант «без этой проверки» даёт `expected 500 to be 422`.

## 7. «Я» в условиях ключа — 400 с путём

Code: `apps/api/src/saved-filters/service.ts:113-116` · key lines: 114, 115
```ts
  if (req.viewer.type === 'api_key') {
    const me = pathOfMe(entity, parsed.filter, custom)
    if (me !== null) return invalid(`conditions${me}`, 'значения «я» у ключа API нет')
  }
```
- Что делает: обходит разобранное дерево условий (`pathOfMe` в `store.ts`). Если у поля-пользователя (системного или пользовательского) значение «я», ключ получает `400 INVALID_FILTER` с путём `conditions…`.
- Почему здесь: у ключа нет «я» (тикет, пункт 2). Свой обход, а не `readFilterParam` из `compile.ts`: этот файл правит тикет 13, а предел 20 000 символов рассчитан на параметр запроса (ранний обзор, пункт 4).
- Без него: сохранённый ключом фильтр с «я» при применении выбирал бы общую очередь (`deals/board.ts`, комментарий у `owner=me`).
- Требование: [Done when](../issues/04-filters-api.md#done-when), пункт 3
- Риски и пробелы test-ов: мутант «без проверки» красный. Проверены `eq` и `in` по `owner`. Пользовательского поля-пользователя в тесте нет.

## 8. Журнал — общие фильтры и фильтры ключа

Code: `apps/api/src/saved-filters/service.ts:154-155` · key lines: 155
```ts
const logged = (row: Pick<SavedFilterRow, 'visibility' | 'api_key_id'>) =>
  row.visibility !== 'personal' || row.api_key_id !== null
```
- Что делает: создание, изменение и удаление пишутся `recordInRequest` с автором — пользователем или ключом. Пишутся только общие фильтры (до или после изменения) и фильтры ключей. Коды: `saved_filter.created|updated|deleted` (`packages/shared/src/audit.ts`), подписи — `apps/web/src/locales/{uk,ru}/audit.json`.
- Почему здесь: spec.md («API», «События»): «Создание, изменение и удаление общего (`team`, `project`) фильтра и фильтра ключа пишется в журнал». Файлы журнала добавлены в «Where in code» по решению оркестратора на раннем обзоре.
- Без него: изменение общего фильтра ключом не оставило бы следа, кроме общей записи `api_key.request`.
- Требование: [Done when](../issues/04-filters-api.md#done-when), пункт 7
- Риски и пробелы test-ов: записи сессией и ключом сверяет `toEqual` в `filters.test.ts` и `api-key.test.ts`. Строки экрана журнала проверяет `audit-page.test.tsx`.

## 9. «Обране»: человек — только из «Власники»

Code: `apps/api/src/saved-filters/routes.ts:237-240` · key lines: 238, 239
```ts
async function ownersOf(req: FilterRequest, c: Ctx): Promise<FavoriteTarget[]> {
  if (!can(req.access.permissions, 'deals', 'view')) return []
  return dealOwners(await dealContext(c))
}
```
- Что делает: `PUT /v1/filter-favorites/users/:userId` принимает только людей из `GET /v1/deals/owners` смотрящего, иначе `404 USER_NOT_FOUND`. `GET /v1/filter-favorites` не отдаёт тех, кто выпал из охвата. Маршруты «Обране» и закреплённых — без отметки `apiKeyRoute`, поэтому ключ получает `403 API_KEY_NOT_ALLOWED`.
- Почему здесь: тикет, пункт 3: «Человек в «Обране» — только из тех, кого смотрящий видит во «Власники» (охват чтения сделок, `GET /v1/deals/owners`)».
- Без него: менеджер с охватом «свои» мог бы добавить в «Обране» любого участника.
- Требование: [Done when](../issues/04-filters-api.md#done-when), пункты 4, 5
- Риски и пробелы test-ов: мутанты «без проверки охвата» и «без проверки списка порядка закреплённых» красные в `favorites.test.ts`.

## 10. Что сознательно не меняли

- Отчёт администратора о личных фильтрах отозванного ключа (spec.md, «Ключ API и видимость») — отдельный тикет (решение оркестратора на раннем обзоре).
- `apps/api/src/filters/compile.ts`, `lists.test.ts`, `custom-fields.test.ts` — файлы тикета 13. Не трогали. Старый путь проверяют они же и новый `legacy.test.ts`.
- Старый путь `/v1/saved-filters` сохраняет прежний контракт (`entity`, `filter`, `canDelete`). У фильтра ключа и встроенного `ownerId` — пустая строка: тип `SavedFilterSummary` в файле тикета 13 не допускает `null`.

## 11. Как проверено

- `pnpm vitest run apps/api/src/saved-filters/` — exit 0, 28 тестов в 4 файлах.
- `pnpm vitest run apps/api/src/filters/lists.test.ts apps/api/src/filters/custom-fields.test.ts packages/shared/src/saved-filters/index.test.ts apps/web/src/routes/settings/audit-page.test.tsx` — exit 0, 51 тест.
- `pnpm vitest run apps/api/src/saved-filters/filters.test.ts apps/api/src/http/http.test.ts -t OpenAPI` — exit 0: валидатор OpenAPI принимает описание с новыми маршрутами.
- Десять мутантов (видимость; встроенный в `canEditFilter` и в `writableFilter`; право автора; охват «все»; «я» у ключа; команда у ключа при создании и у фильтра ключа при изменении; охват «Обране»; порядок закреплённых) — каждый даёт exit 1.
- `gate fast` — exit 0 (lint, typecheck).

## Проверить себя

1. Почему в `visibleTo` нет отдельной ветки для встроенных фильтров, а ключ их всё равно видит?
   - Ответ: встроенный фильтр всегда с видимостью `project` (ограничение базы тикета 01), а условие `visibility = 'project'` есть в обеих ветках.
   - Строки: `apps/api/src/saved-filters/store.ts:97-100`
2. Администратор-пользователь меняет видимость фильтра, созданного ключом, на team с командой проекта. Что ответит API и почему недостаточно проверки ключа в `teamFor`?
   - Ответ: `422 NO_TEAM`. `teamFor` проверяет, кто шлёт запрос, а администратору любая команда разрешена. Владельца фильтра проверяет `updateFilter`: у фильтра с `api_key_id` команды быть не может, иначе запись упала бы на ограничении базы ответом 500.
   - Строки: `apps/api/src/saved-filters/service.ts:251-256`
3. Почему личный фильтр пользователя не пишется в журнал, а личный фильтр ключа — пишется?
   - Ответ: `logged` пропускает только общие фильтры и фильтры с `api_key_id`. Так требует spec.md: журнал — для общих фильтров и фильтров ключа.
   - Строки: `apps/api/src/saved-filters/service.ts:154-155`
