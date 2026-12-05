# Code story — crm-filters 41: Видимость фильтра проекта меняет только администратор

Kind: pr · Epic: crm-filters · Ticket: 41 · PR: - · Language: ru

## 1. Что было не так

Фильтр проекта (видимость `project`, в меню «Увесь проєкт») сохранял и делал проектным любой с правом «общие фильтры» и охватом сделок «все» — например, роль «Керівник» (`head`). Решение владельца 2026-12-05: «тимлид может менять условия общего фильтра проекта, но не его видимость — видимость фильтра проекта меняет только администратор». Поставить `project` (при создании или смене) и снять её — только администратор проекта; название и условия фильтра проекта с прежней видимостью — как после тикета 31. Фильтр ключа API — без изменений.
- Требование: [Что сделать](../issues/41-project-visibility-admin-only.md#что-сделать)

## 2. Одно правило «кто ставит и снимает project»

Code: `apps/api/src/saved-filters/store.ts:190-194` · key lines: 191, 192, 193
```ts
export function setsProjectVisibility(access: MemberAccess, viewer: SavedFilterViewer): boolean {
  return viewer.type === 'user'
    ? access.isAdmin && hasStandalone(access.permissions, 'shared_filters')
    : sharesWithProject(access)
}
```
- Что делает: пользователь ставит и снимает `project`, только если его роль — администратор проекта (у администратора «общие фильтры» есть всегда: сервер отдаёт ему все права). Ключ API — по прежнему правилу `sharesWithProject`: «общие фильтры» и охват сделок «все» роли ключа.
- Почему здесь: тикет называет `sharesWithProject` в `store.ts` местом прежнего правила. `sharesWithProject` не тронут: он же решает, может ли пользователь сохранить фильтр для чужой команды, а это тикет не меняет.
- Без него: руководитель по-прежнему сохраняет фильтры проекта.
- Требование: [Что сделать](../issues/41-project-visibility-admin-only.md#что-сделать), п. 1
- Риски и пробелы test-ов: мутанты «ключ по правилу администратора» (красный в `api-key.test.ts`) и «без проверки `isAdmin`» (красный в `filters.test.ts`).

## 3. Поставить project — при создании и при смене

Code: `apps/api/src/saved-filters/service.ts:168-179` · key lines: 175, 176
```ts
async function placement(
  req: FilterRequest,
  visibility: SavedFilterVisibility,
  teamId: string | undefined,
): Promise<Result<string | null>> {
  if (visibility !== 'team' && teamId !== undefined) return invalid('teamId')
  if (visibility === 'personal') return ok(null)
  if (visibility === 'project') {
    return setsProjectVisibility(req.access, req.viewer) ? ok(null) : denied()
  }
  return teamFor(req, teamId)
}
```
- Что делает: `placement()` вызывают и `POST /v1/filters`, и `PATCH`, когда видимость меняется; для `project` теперь нужно правило из шага 2, иначе `403 PERMISSION_DENIED`.
- Почему здесь: тикет называет `service.ts`; `placement()` — единственная проверка видимости при создании и смене.
- Без него: правило шага 2 есть, но никто его не спрашивает.
- Требование: [Done when](../issues/41-project-visibility-admin-only.md#done-when), п. 1
- Риски и пробелы test-ов: мутант «`placement` по `sharesWithProject`» красный в `filters.test.ts`.

## 4. Снять project — то же право

Code: `apps/api/src/saved-filters/service.ts:305-312` · key lines: 308, 309, 310
```ts
  const unchanged = visibility === row.visibility && sameTeam
  if (!unchanged && (input.visibility !== undefined || input.teamId !== undefined)) {
    // Снять видимость project — то же право, что поставить её (тикет crm-filters/41).
    const leavesProject = row.visibility === 'project' && visibility !== 'project'
    if (leavesProject && !setsProjectVisibility(req.access, req.viewer)) {
      return denied()
    }
    const teamId = await placement(req, visibility, input.teamId)
```
- Что делает: `PATCH`, который переводит фильтр из `project` в `personal` или `team`, без права шага 2 — `403`. Тело с прежней видимостью `project` сюда не попадает (`unchanged`, тикет 31): название и условия фильтра проекта меняет и тимлид, и автор-руководитель. `project` с `teamId` — не снятие, его по-прежнему отклоняет `placement()` с `400`.
- Почему здесь: `placement()` смотрит только на новую видимость; снятие видно только в `updateFilter`, где есть и старая строка, и новая видимость.
- Без него: тимлид делает стартовый фильтр личным или командным, руководитель — свой фильтр проекта личным.
- Требование: [Что сделать](../issues/41-project-visibility-admin-only.md#что-сделать), п. 1; [Done when](../issues/41-project-visibility-admin-only.md#done-when), п. 1
- Риски и пробелы test-ов: мутант «проверки снятия нет» красный в `filters.test.ts` и `starter.test.ts`. Тесты `starter.test.ts`, где тимлид делал стартовый личным или командным, теперь делают это администратором и проверяют `403` тимлида.

## 5. «Увесь проєкт» в меню — только администратору

Code: `apps/web/src/components/filter-menu/selection.ts:102-130` · key lines: 104, 105, 109, 128
```ts
function hasAllPermissions(permissions: RolePermissions): boolean {
  return (
    STANDALONE_PERMISSIONS.every((p) => hasStandalone(permissions, p)) &&
    SCOPED_RESOURCES.every((r) => {
      const scope = permissions.scopes[r]
      return scope.read === 'all' && scope.write === 'all'
    }) &&
    RESOURCES.every((r) => ACTIONS.every((a) => can(permissions, r, a)))
  )
}

/**
 * Видимости, с которыми пользователь может сохранить фильтр (как проверяет API,
 * apps/api/src/saved-filters/service.ts): «Тільки я» — всегда; «Моя команда» — с правом «общие
 * фильтры» и своей командой (`teamId` из `GET /project/access`; тикет crm-filters/31 — список
 * команд проекта менеджеру и тимлиду не отдаётся); «Увесь проєкт» — только администратору
 * (тикет crm-filters/41, решение владельца 2026-12-05).
 */
export function allowedVisibilities(
  permissions: RolePermissions,
  teamId: string | null,
): SavedFilterVisibility[] {
  if (!hasStandalone(permissions, 'shared_filters')) return ['personal']
  return [
    'personal',
    ...(teamId !== null ? (['team'] as const) : []),
    ...(hasAllPermissions(permissions) ? (['project'] as const) : []),
  ]
}
```
- Что делает: «Увесь проєкт» предлагается только роли со всеми правами — так сервер отдаёт права администратора (`effectivePermissions` в `apps/api/src/roles/access.ts`). Шаблон «Керівник» видит «Тільки я» и «Моя команда».
- Почему здесь: тикет называет `allowedVisibilities` в `selection.ts`. Признака «администратор» в `GET /project/access` нет, а вызовы `allowedVisibilities` (списки сделок, канбан, «Задачі») передают только права и команду; эти файлы — в чужих тикетах волны.
- Без него: руководитель видит «Увесь проєкт», выбирает и получает «Не вдалося зберегти фільтр.».
- Требование: [Что сделать](../issues/41-project-visibility-admin-only.md#что-сделать), п. 2; [Done when](../issues/41-project-visibility-admin-only.md#done-when), п. 2
- Риски и пробелы test-ов: роль, которой вручную включили все права, сочтётся администратором: меню предложит «Увесь проєкт», а сервер ответит `403` (комментарий `shortcut:` над функцией). Мутант «прежнее условие по охвату сделок» красный в `selection.test.ts`.

## 6. У фильтра проекта без права выбор видимости заблокирован

Code: `apps/web/src/components/filter-menu/save-filter-form.tsx:50-55` · key lines: 55
```tsx
  const offered = [
    ...new Set<SavedFilterVisibility>(['personal', ...visibilities, initialVisibility]),
  ]
  // Видимость фильтра проекта ставит и снимает только администратор (тикет crm-filters/41): без
  // права на «Увесь проєкт» её видно, но не сменить.
  const locked = initialVisibility === 'project' && !visibilities.includes('project')
```
- Что делает: когда открыт фильтр `project`, а «Увесь проєкт» пользователю недоступен, список «Хто бачить» показывает текущую видимость и выключен (`disabled={locked}`). «Зберегти» шлёт прежнюю `project` — сервер принимает её как «без изменения» (шаг 4). Подставной API меню (`fake-filter-menu-api.ts`) теперь тоже отвечает `403` на снятие `project` без этого права.
- Почему здесь: тикет: «у фильтра, который уже `project`, неадминистратор видит текущую видимость, но сменить её не может»; форма названа в тикете.
- Без него: тимлид выбирает «Тільки я» у стартового фильтра и получает «Не вдалося зберегти фільтр.».
- Требование: [Что сделать](../issues/41-project-visibility-admin-only.md#что-сделать), п. 2
- Риски и пробелы test-ов: новый `save-filter-form.test.tsx`; мутант «список не выключен» в нём красный. Варианты в выключенном списке остаются прежними — экранный тест `list-menu.test.tsx` (тикет 31) их проверяет.

## 7. Что сознательно не меняли

- Ключ API: `project` ставит и снимает по «общим фильтрам» и охвату сделок «все» роли ключа (тикет: «Фільтр ключа API — без изменений»).
- Фильтр для чужой команды — по-прежнему по `sharesWithProject`.
- Описание `POST /v1/filters` в OpenAPI (`apps/api/src/saved-filters/openapi.ts`) ещё говорит «project — с охватом сделок „все“»: файла нет в списке файлов тикета.
- `pnpm seed` никого не лишает права: его участники — администратор, тимлиды и менеджеры; фильтры проекта seed пишет с автором-администратором (раздел «Результат» тикета).

## 8. Как проверено

- `pnpm vitest run --testTimeout=60000 --hookTimeout=400000 apps/api/src/saved-filters/filters.test.ts apps/api/src/saved-filters/starter.test.ts apps/api/src/saved-filters/favorites.test.ts apps/api/src/saved-filters/api-key.test.ts apps/api/src/saved-filters/columns.test.ts` — exit 0 (54 теста).
- `pnpm vitest run --testTimeout=60000 apps/web/src/components/filter-menu/` — exit 0; `list-menu.test.tsx`, `lists.test.tsx`, `filter-editor.test.tsx`, `tasks-page.test.tsx` — exit 0.
- `gate fast` (lint и typecheck) — exit 0. Шесть мутантов правил тикета — все красные.

## Проверить себя

1. Почему тимлид по-прежнему может сохранить новые условия стартового фильтра из формы, которая всегда шлёт `visibility: "project"`?
   - Ответ: видимость в теле равна сохранённой — это `unchanged`, и в ветку с проверкой снятия и `placement()` запрос не заходит.
   - Строки: `apps/api/src/saved-filters/service.ts:305-306`
2. Почему проверка снятия стоит в `updateFilter`, а не в `placement()`?
   - Ответ: `placement()` получает только новую видимость; что фильтр был `project`, знает лишь строка `row` в `updateFilter`.
   - Строки: `apps/api/src/saved-filters/service.ts:308-310`
3. Почему ключ API с ролью «Керівник» по-прежнему создаёт фильтр проекта, а человек с той же ролью — нет?
   - Ответ: для ключа `setsProjectVisibility` берёт прежнее правило `sharesWithProject`, а для пользователя требует `isAdmin`.
   - Строки: `apps/api/src/saved-filters/store.ts:191-193`

## 9. Что нашёл review и что осталось

> VERIFIED
> Noted: [low, долг] apps/api/src/saved-filters/openapi.ts:214,230 — описания POST/PATCH /v1/filters не говорят, что видимость `project` у пользователя меняет только администратор (руководитель по документации получит 403). [low, долг] packages/shared/src/permissions.ts:52-53,259-261 — комментарии про shared_filters устарели. [low] apps/web/src/.../selection.ts:102-111 — «администратор» = роль со всеми правами (shortcut:); роль, которой вручную включили все права, увидит «Увесь проєкт» и получит 403 от сервера.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 135728
>
> Скриншоты (светлая и тёмная темы, тимлид и администратор): /tmp/cpl-wave/verify-f41/screens/.
> Не проверено: тесты API вне saved-filters локально (по правилу лёгких прогонов, CI зелёный).

Code: `apps/api/src/saved-filters/openapi.ts:214-214` · key lines: 214

```ts
    'personal — каждый, кто видит список; team и project — с правом «общие фильтры» (project — ещё и с охватом сделок «все»). Ключ сохраняет personal (только для себя) и project; team — 422 NO_TEAM. Значение «я» в условиях ключа — 400. Условие или столбец по полю, которого роль не видит, — 422 CUSTOM_FIELD_UNKNOWN. `columns` — столбцы списка, которые выбор фильтра ставит в списке (прав не добавляет).',
```

Code: `packages/shared/src/permissions.ts:52-53` · key lines: 52

```ts

/**
```
