# Code story — crm-tasks 02: Типы задач в настройках проекта и стартовый набор из Pipedrive

Kind: pr · Epic: crm-tasks · Ticket: 02 · PR: - · Language: ru

## 1. Что было не так

Таблица `task_type` появилась в тикете 01, но пустая: ни API, ни экрана, ни стартовых типов. Задачу (тикеты 04, 05) не создать без типа, а владелец решил, что каждый проект начинает с 22 активных типов нашего Pipedrive. Тикет даёт API `/v1/task-types`, стартовый набор для новых и уже созданных проектов и экран «Налаштування → Типи задач».
- Требование: [Что сделать](../issues/02-task-types-settings.md#что-сделать), [Стартовые типы задач](../spec.md#стартовые-типы-задач)

## 2. Новый проект получает набор в той же транзакции

Code: `apps/api/src/projects/projects.ts:63-72` · key lines: 63, 69, 70
```ts
        const created = await db.transaction().execute(async (trx) => {
          const { rows } = await sql<ProjectSummary>`
            select id, code, name from public.create_project(${code}, ${name}, ${user.id})
          `.execute(trx)
          const project = rows[0]
          if (!project) throw new Error('create_project не вернула проект')
          await sql`select set_config('app.project_id', ${project.id}, true)`.execute(trx)
          await insertStarterTaskTypes(trx, project.id)
          return project
        })
```
- Что делает: создаёт проект функцией базы `create_project` и в той же транзакции, в контексте нового проекта, вставляет 22 типа из `STARTER_TASK_TYPES` (`apps/api/src/task-types/starter.ts`) с порядком 1–22.
- Почему здесь: тикет называет `projects.ts` местом, где набор ставится при создании проекта. Одна транзакция и `set_config` — из диффа: роль приложения вставляет в `task_type` только под политикой RLS текущего проекта.
- Без него: новый проект начинал бы без типов, и задачу в нём нельзя было бы создать до ручной настройки.
- Требование: [Done when](../issues/02-task-types-settings.md#done-when), пункт 1
- Риски и пробелы test-ов: проект, созданный служебной функцией `createProject` из `@alpi/db` (`pnpm seed`, стенд e2e), набора не получает — записано в «Результат» для тикета 12. Тест сравнивает список нового проекта с буквальным списком из тикета, а не с `STARTER_TASK_TYPES`.

## 3. Проекты, созданные до тикета: разовая миграция

Code: `packages/db/migrations/0037_task_type_starter.ts:41-48` · key lines: 45, 46
```ts
  await sql`
    insert into task_type (project_id, name, icon, sort)
    select p.id, s.name, s.icon, s.ord
    from project p
    cross join unnest(${names}::text[], ${icons}::text[]) with ordinality as s (name, icon, ord)
    where not exists (select from task_type t where t.project_id = p.id)
    order by p.id, s.ord
  `.execute(db)
```
- Что делает: вставляет снимок набора в каждый проект, где нет ни одного типа — ни действующего, ни архивного. Порядок `sort` берётся из позиции в списке (`with ordinality`).
- Почему здесь: тикет требует «разовой вставкой новой миграцией во все существующие проекты, где типов ещё нет». Свой снимок списка вместо импорта — правило миграций проекта (как шаблоны ролей в `0004_roles.ts`): старая миграция не меняется вместе с кодом.
- Без него: два рабочих проекта, созданные до тикета, остались бы без типов задач.
- Требование: [Done when](../issues/02-task-types-settings.md#done-when), пункт 1
- Риски и пробелы test-ов: `down` типы не удаляет — после миграции их могли переименовать или поставить в задачи. Тест проверяет проект без типов, проект со своим типом и проект только с архивным типом, а также что повторный `up` не дублирует набор.

## 4. Права: менять — «воронки и этапы», ключу — только чтение

Code: `apps/api/src/task-types/task-types.ts:262-265` · key lines: 263, 264, 265
```ts
  return app
    .post('/', requirePermission('pipelines', 'create'), createType)
    .put('/order', requirePermission('pipelines', 'edit'), reorderTypes)
    .patch('/:id', requirePermission('pipelines', 'edit'), updateType)
```
- Что делает: добавление, порядок и правка типа требуют права «воронки и этапы». Эти маршруты объявлены без отметки `apiKeyRoute`, поэтому ключ API получает на них `403 API_KEY_NOT_ALLOWED`; список (`listTaskTypesRoute`, `apps/api/src/task-types/openapi.ts`) открыт ключу и требует «задачі: бачити».
- Почему здесь: тикет — «по праву на справочники проекта, как у причин проигрыша»; причины проигрыша меняются по `pipelines` (`apps/api/src/lost-reasons/lost-reasons.ts`). Право на чтение — решение исполнителя, записано в «Результат» («решено без владельца — подтвердить»).
- Без него: менеджер без права на настройки переименовывал бы и архивировал типы всего проекта, а внешняя автоматизация — меняла бы справочник ключом.
- Требование: [Done when](../issues/02-task-types-settings.md#done-when), пункты 2 и 5
- Риски и пробелы test-ов: мутант без `requirePermission` у `PATCH /:id` красит тест «без права на справочники — 403…» (`expected 200 to be 403`). Отдельного права на справочники в каталоге нет — смена права потребует правки здесь.

## 5. Тип ищется по id и проекту запроса

Code: `apps/api/src/task-types/task-types.ts:80-90` · key lines: 86, 87, 88
```ts
async function lockType(c: Ctx, id: string): Promise<Row | undefined> {
  if (!UUID.test(id)) return undefined
  return c
    .get('db')
    .selectFrom('task_type')
    .select(COLUMNS)
    .where('id', '=', id)
    .where('project_id', '=', c.get('projectId'))
    .forUpdate()
    .executeTakeFirst()
}
```
- Что делает: правка типа находит его только в проекте запроса и блокирует строку до конца транзакции; чужой или несуществующий тип — `404 NOT_FOUND`. Вторая защита — политика RLS `project_isolation` таблицы `task_type` (тикет 01).
- Почему здесь: тикет требует, чтобы поиск типа по id был ограничен проектом «в коде и RLS».
- Без него: держала бы одна RLS; при ошибке в политике или запросе служебной ролью тип проекта A менялся бы из контекста B.
- Требование: [Done when](../issues/02-task-types-settings.md#done-when), пункты 3 и 5
- Риски и пробелы test-ов: мутанты — без фильтра в коде тест `404` зелёный (держит RLS); без фильтра и без RLS — красный (`expected 200 to be 404`); RLS выключена, фильтр на месте — `404` держится.

## 6. Что сознательно не меняли

- Отдельного права «справочники» в `packages/shared/src/permissions.ts` нет и не добавлено: этот файл правит тикет 03 той же волны.
- Тип `TaskTypeSummary` объявлен и в API (`task-types.ts`), и в клиенте (`task-types-api.ts`), а не в `@alpi/shared`: тикет не называет `packages/shared` среди своих файлов.
- Сверка значков с экраном «Типы активностей» нашего Pipedrive не сделана: доступа к Pipedrive из сессии нет; значки — из таблицы `spec.md`.

## 7. Как проверено

`pnpm vitest run apps/api/src/task-types/task-types.test.ts` — exit 0, 11 тестов (API и миграция 0037). `pnpm vitest run apps/web/src/routes/settings/task-types-page.test.tsx` — exit 0, 8 тестов экрана. Тесты затронутых модулей (проекты, тесты миграций с жёсткими списками, OpenAPI ключа, `project-isolation`, экраны настроек) — exit 0, 230 тестов. Мутанты прав и изоляции — записаны в «Результат» тикета. `gate fast` (lint и typecheck) — exit 0. `pnpm verify` — три прогона, каждый exit 1 при нагрузке машины около 27: в первом упал известный нестабильный `webhook-endpoints/catch-up.test.ts` (500 в гонке), в третьем — `deals/transfer.test.ts` и `fields/values.test.ts` (тайм-аут 30 с); второй остановился на формате `task-types.ts`, исправлено. Каждый из упавших файлов отдельно — exit 0 (`catch-up` — четыре прогона). Зелёного прогона `pnpm verify` целиком нет.

## Проверить себя

1. Почему стартовые типы вставляются после `set_config('app.project_id', …)`, а не сразу после `create_project`?
   - Ответ: API ходит ролью приложения, на неё действует RLS: вставка в `task_type` проходит только для строк проекта из `app.project_id`. Без `set_config` политика отклонила бы вставку, и вся транзакция с проектом откатилась бы.
   - Строки: `apps/api/src/projects/projects.ts:69-70`
2. Проект создан до тикета, и администратор уже отправил в архив все его типы. Что сделает миграция 0037?
   - Ответ: ничего: условие `not exists` смотрит на любые строки `task_type` проекта, в том числе архивные.
   - Строки: `packages/db/migrations/0037_task_type_starter.ts:46`
3. Почему мутант без фильтра `project_id` в `lockType` не красит тест `404`, и что для этого понадобилось?
   - Ответ: строку чужого проекта прячет политика RLS; тест краснеет, только когда убраны и фильтр в коде, и RLS.
   - Строки: `apps/api/src/task-types/task-types.ts:86-87`

## 8. Что нашёл review и что осталось

> VERIFIED
> Consider: [low] apps/web/src/routes/settings/task-types-page.tsx:199 — список значков на всю ширину (ui-select width:100%), строка типа переносится на три строки; дать списку в строке width:auto в directory.css. Долг — в «Результат» тикета.
> Noted: [low] .scratch/crm-tasks/stories/02-task-types-settings.md:3 — в Code story `PR: -` вместо #106.
> Noted: решено без владельца, подтвердить: читать типы — tasks:view, менять — pipelines:create|edit; значки не сверены с Pipedrive (нет доступа), взяты из spec.md; проект из createProject @alpi/db (seed, e2e) без стартовых типов — тикету 12.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 96589
>
> Could not verify: полный pnpm verify локально не запускался (ci-ok зелёный на 8b10ae7).
> Could not verify: мутанты 404 / RLS / фильтра архива не повторялись (повторён мутант PATCH без права — красный).
> Could not verify: сверка значков с Pipedrive — нет доступа.
> Could not verify: сверка снимков с дизайн-спецификацией — выбранное направление в docs/research/crm-design-directions.md не найдено.

Code: `apps/web/src/routes/settings/task-types-page.tsx:199-199` · key lines: 199

```tsx
      className="ui-select ui-select--sm"
```

Code: `.scratch/crm-tasks/stories/02-task-types-settings.md:3-3` · key lines: 3

```md
Kind: pr · Epic: crm-tasks · Ticket: 02 · PR: - · Language: ru
```
