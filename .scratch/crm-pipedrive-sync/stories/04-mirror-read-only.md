# Code story — crm-pipedrive-sync 04: Режим зеркала: записи из Pipedrive только для чтения до дня перехода

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 04 · PR: - · Language: ru

## 1. Что было не так

До дня перехода данные ALPI и «Франча» приходят из Pipedrive синхронизацией, а CRM должна их только показывать (решение владельца 2, ADR 0008). Флаг `project.pipedrive_mirror` уже был в базе (миграция 0059), но API его не читал: сессия и ключ API могли менять сделки, контакты и задачи проекта в зеркале, приём регистраций писал во входящие, а интерфейс не говорил, что данные только для просмотра.
- Требование: [Что сделать](../issues/04-mirror-read-only.md#что-сделать)

## 2. Один список разделов только для чтения

Code: `apps/api/src/middleware/mirror-mode.ts:24-52` · key lines: 27, 37, 42, 47, 49, 51
```ts
export const MIRROR_READ_ONLY_PREFIXES = [
  // Сделки с заметками, файлами, товарами сделки, участниками, метками сделки, слиянием,
  // корзиной (восстановление, окончательное удаление).
  '/v1/deals',
  '/v1/contacts',
  '/v1/organizations',
  '/v1/tasks',
  '/v1/products',
  // Воронки и этапы.
  '/v1/pipelines',
  '/v1/lost-reasons',
  '/v1/task-types',
  // Справочник меток сделок: метки сделок в Pipedrive — варианты поля сделки.
  '/v1/deal-labels',
  '/v1/fields',
  '/v1/field-groups',
  // Откат слияний и «не дубль».
  '/v1/merges',
  '/v1/duplicates',
  '/v1/trash',
  '/v1/bulk-jobs',
  // Откат истории: операции и изменения ключа API за период.
  '/v1/history',
  '/v1/api-keys/*/undo',
  // Передача сделок участника (members/transfer.ts).
  '/v1/members',
  // «Провести заново входящие»: создаёт контакты и сделки.
  '/v1/inbound',
] as const
```

- Что делает: перечисляет префиксы путей, запись в которые в зеркале запрещена. `*` — один любой сегмент: `/v1/api-keys/*/undo` закрывает откат изменений ключа, но не создание и отзыв ключа.
- Почему здесь: тикет требует «один массив префиксов путей в этом файле», разделы — из spec («Режим только чтения»). Сверх spec закрыты `/v1/deal-labels`, `/v1/duplicates` и `/v1/api-keys/*/undo`: метки сделок в Pipedrive — варианты поля сделки, «не дубль» — часть «слияний и дублей», откат ключа — откат истории. Решение принято при реализации, в spec его нет.
- Без него: запросы к этим разделам проходили бы в проекте в зеркале.
- Требование: [Что сделать, п. 1](../issues/04-mirror-read-only.md#что-сделать), [Режим только чтения](../spec.md#режим-только-чтения-тикет-04)
- Риски и пробелы test-ов: новый раздел записи, не внесённый ни сюда, ни в явный список разрешённых теста, роняет тест покрытия. Раздел, по ошибке внесённый в разрешённые, тест не поймает.

## 3. Что считается записью и как сравнивается путь

Code: `apps/api/src/middleware/mirror-mode.ts:71-84` · key lines: 73, 74, 75, 76, 83
```ts
export function isMirrorReadOnlyPath(path: string): boolean {
  const parts = segments(path)
  return PREFIX_SEGMENTS.some(
    (prefix) =>
      prefix.length <= parts.length &&
      prefix.every((segment, index) => segment === '*' || segment === parts[index]),
  )
}

/** Запрос меняет данные раздела только для чтения: метод записи и путь из списка. */
function isMirrorWrite(c: Context): boolean {
  // c.req.path — тот же путь, по которому Hono выбирает маршрут (процент-кодирование раскрыто).
  return !READ_METHODS.has(c.req.method.toUpperCase()) && isMirrorReadOnlyPath(c.req.path)
}
```

- Что делает: путь режется на сегменты в нижнем регистре без пустых, префикс совпадает по границе сегмента. Запись — любой метод, кроме `GET`, `HEAD`, `OPTIONS`.
- Почему здесь: тикет перечисляет `POST`, `PUT`, `PATCH`, `DELETE`; дополнение (любой другой метод — тоже запись) не даёт обойти запрет незнакомым методом. `c.req.path` Hono раскрывает процент-кодирование так же, как при выборе маршрута: `/v1/%64eals/:id` попадает под `/v1/deals`.
- Без него: `/v1/deals-x` совпал бы с `/v1/deals` по простому `startsWith`, а `/v1//deals` или `/V1/DEALS` — нет.
- Требование: [Done when, п. 7](../issues/04-mirror-read-only.md#done-when)
- Риски и пробелы test-ов: лишнее совпадение (регистр, пустые сегменты) делает запрет шире, а не уже. Маршрут Hono, который совпадёт с путём, не начинающимся с префикса из списка, слой не увидит; тест покрытия перебирает шаблоны всех маршрутов записи, а не все возможные строки запроса.

## 4. Слой: флаг проекта и отказ 409

Code: `apps/api/src/middleware/mirror-mode.ts:90-105` · key lines: 92, 93, 98, 99, 100
```ts
export function mirrorMode() {
  return createMiddleware<ProjectEnv>(async (c, next) => {
    if (isMirrorWrite(c)) {
      const project = await c
        .get('db')
        .selectFrom('project')
        .select('pipedrive_mirror')
        .where('id', '=', c.get('projectId'))
        .executeTakeFirst()
      if (project?.pipedrive_mirror !== false) {
        return problem(c, 409, 'PROJECT_MIRROR_READ_ONLY')
      }
    }
    await next()
  })
}
```

- Что делает: только у запроса записи к разделу из списка читает `pipedrive_mirror` транзакцией проекта и отвечает `409 PROJECT_MIRROR_READ_ONLY` (RFC 9457). Нет строки проекта — тоже отказ.
- Почему здесь: тикет называет файл и код ответа; роль приложения читает `project` (0059 права не меняла).
- Без него: флаг зеркала ничего не делает.
- Требование: [Что сделать, п. 1](../issues/04-mirror-read-only.md#что-сделать)
- Риски и пробелы test-ов: запись в обход HTTP (синхронизация, фоновые задачи pg-boss, поставленные до включения зеркала) слой не останавливает — по п. 6 тикета это так и задумано для синхронизации; про задачи, поставленные раньше, — в разделе «Что сознательно не меняли».

## 5. Место в цепочке: после контекста проекта, до Idempotency-Key

Code: `apps/api/src/app.ts:318-322` · key lines: 318, 322
```ts
      .use('*', projectContext(db))
      // Режим зеркала Pipedrive (тикет crm-pipedrive-sync/04, ADR 0008): запись в разделы данных
      // проекта в зеркале — 409 PROJECT_MIRROR_READ_ONLY; до Idempotency-Key и всех разделов
      // проекта ниже, включая /v1/bulk-jobs, /v1/history, /v1/members и /v1/inbound.
      .use('*', mirrorMode())
```

- Что делает: ставит слой на все пути после `projectContext`, поэтому он действует и на `/v1/bulk-jobs`, `/v1/history`, `/v1/members`, `/v1/inbound`, и на всё `/v1`.
- Почему здесь: тикет — «после `projectContext`». До `idempotency()` — чтобы отказ 409 не запомнился ответом на ключ: после дня перехода тот же `Idempotency-Key` проходит (тест).
- Без него: слой не подключён; поставленный после `idempotency()`, он сделал бы отказ повторяемым ответом.
- Требование: [Что сделать, п. 2](../issues/04-mirror-read-only.md#что-сделать)
- Риски и пробелы test-ов: ключ API на маршрут без отметки `apiKeyRoute` получает 403 `API_KEY_NOT_ALLOWED` раньше этого слоя (загрузка файла, массовая операция, восстановление из корзины) — запись не проходит и так.

## 6. Приём регистраций

Code: `apps/api/src/intake/auth.ts:102-124` · key lines: 114, 115, 119, 123
```ts
    const mirror = await withProject(db, source.projectId, async (trx) => {
      await trx
        .updateTable('intake_source')
        .set({ last_used_at: sql`now()` })
        .where('id', '=', source.id)
        .where((eb) =>
          eb.or([
            eb('last_used_at', 'is', null),
            eb('last_used_at', '<', sql<Date>`now() - ${LAST_USED_PRECISION}::interval`),
          ]),
        )
        .execute()
      const project = await trx
        .selectFrom('project')
        .select('pipedrive_mirror')
        .where('id', '=', source.projectId)
        .executeTakeFirst()
      return project?.pipedrive_mirror !== false
    })
    // Проект в зеркале Pipedrive (тикет crm-pipedrive-sync/04, ADR 0008): регистрации до дня
    // перехода идут в Pipedrive — отказ до обработчика, строки во входящих нет.
    if (mirror) return problem(c, 409, 'PROJECT_MIRROR_READ_ONLY')
    c.set('intakeSource', source)
```

- Что делает: после проверки ключа источника и лимита читает флаг проекта источника той же транзакцией, что отмечает `last_used_at`, и отвечает 409 до обработчика — строки `inbound_request` нет. Касается `/intake/registrations` и `/intake/webinar-views`.
- Почему здесь: тикет называет файл; spec — «приём регистраций в проект в зеркале — тот же отказ». Проверка после ключа: неверный ключ получает прежний 401 и не узнаёт режим проекта.
- Без него: регистрация писалась бы во входящие и создавала контакт и сделку в проекте в зеркале.
- Требование: [Что сделать, п. 3](../issues/04-mirror-read-only.md#что-сделать)
- Риски и пробелы test-ов: отметка `last_used_at` источника обновляется и при отказе.

## 7. Режим проекта в ответе `GET /project`

Code: `apps/api/src/projects/projects.ts:96-104` · key lines: 97, 100, 103
```ts
      .get('/', async (c) => {
        const { pipedrive_mirror, ...project } = await c
          .get('db')
          .selectFrom('project')
          .select(['id', 'code', 'name', 'timezone', 'pipedrive_mirror'])
          .where('id', '=', c.get('projectId'))
          .executeTakeFirstOrThrow()
        return c.json<CurrentProject>({ ...project, pipedriveMirror: pipedrive_mirror })
      })
```

- Что делает: `GET /project` отдаёт `pipedriveMirror` вместе с прежними полями проекта.
- Почему здесь: тикет называет `projects.ts` и `currentProjectRoutes`. Тип ответа `CurrentProject` объявлен здесь же: `ProjectSummary` в `packages/shared` вне списка файлов тикета и не менялся.
- Без него: клиенту неоткуда узнать режим проекта.
- Требование: [Что сделать, п. 4](../issues/04-mirror-read-only.md#что-сделать)
- Риски и пробелы test-ов: `GET /project` закрыт ключу API (маршрут без отметки `apiKeyRoute`); сервису режим виден только по ответу 409.

## 8. Полоса над страницей

Code: `apps/web/src/layout/mirror-banner.tsx:51-68` · key lines: 55, 57, 62, 65
```tsx
export function MirrorBanner({ api }: { api: MirrorApi }) {
  const { t } = useTranslation('layout')
  const { current } = useCurrentProject()
  const projectId = current?.id ?? ''
  const mirror = useQuery({
    queryKey: projectQueryKey(projectId, 'pipedrive-mirror'),
    queryFn: () => api.isMirror(projectId),
    enabled: projectId !== '',
    retry: false,
    staleTime: STALE_MS,
  })
  if (mirror.data !== true) return null
  return (
    <div className="app-layout__alerts">
      <Notice kind="status">{t('mirror.text')}</Notice>
    </div>
  )
}
```

- Что делает: читает режим проекта из адреса через `GET /api/project` и показывает полосу только при `true`. `AppLayout` по умолчанию берёт настоящий клиент `MIRROR_API`.
- Почему здесь: тикет называет `mirror-banner.tsx` и `app-layout.tsx`. Клиент по умолчанию, а не проп из `router.tsx`/`main.tsx`, потому что этих файлов нет в списке тикета; так же сделан колокольчик уведомлений (настоящий клиент по умолчанию, `test/setup.ts`).
- Без него: менеджер видит ошибку 409 без объяснения.
- Требование: [Что сделать, п. 5](../issues/04-mirror-read-only.md#что-сделать)
- Риски и пробелы test-ов: кнопки изменения не прячутся (spec: не в этом эпике). Ошибка запроса режима полосу не показывает.

## 9. Что сознательно не меняли

- Миграции нет: столбцы 0059 и `setPipedriveMirror` использованы как есть.
- `setPipedriveMirror(…, false)` при повторном вызове перезаписывает `pipedrive_switched_at` (`packages/db/src/project.ts`) — тикету это не нужно, не трогали.
- Фоновые задачи (массовая операция, откат, «провести заново»), поставленные в очередь до включения зеркала, доработают — слой действует только на HTTP.
- `router.tsx`, `main.tsx` и `packages/shared` не трогали.

## 10. Как проверено

- `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts apps/api/src/projects/projects.test.ts apps/api/src/intake/registrations.test.ts apps/api/src/intake/webinar-views.test.ts apps/api/src/intake/intake-sources.test.ts apps/api/src/deals/api-key.test.ts apps/web/src/layout/mirror-banner.test.tsx apps/web/src/layout/app-layout.test.tsx` — exit 0, 125 тестов.
- `gate fast` — exit 0 (lint и typecheck).
- Мутанты: `PATCH` в `READ_METHODS`, убран префикс `/v1/deals`, убран префикс `/v1/bulk-jobs`, убран отказ приёма регистраций, `pipedriveMirror` всегда `false`, флаг проекта не читается, полоса при любом ответе — каждый роняет тест.

## Проверить себя

1. Почему слой стоит до `idempotency()`, а не после?
   - Ответ: иначе отказ 409 запомнился бы ответом на `Idempotency-Key`, и после дня перехода повтор с тем же ключом снова получал бы 409 вместо записи.
   - Строки: `apps/api/src/app.ts:318-322`
2. Почему `/v1/deals-x` не попадает под запрет, а `/v1//deals/1` и `/V1/Deals/1` попадают?
   - Ответ: путь сравнивается по сегментам, без пустых и без учёта регистра: `deals-x` — другой сегмент, а лишняя косая черта и регистр сегменты не меняют. Лишнее совпадение безопасно — оно только расширяет запрет.
   - Строки: `apps/api/src/middleware/mirror-mode.ts:71-84`
3. Почему регистрация с неверным ключом в проект в зеркале получает 401, а не 409?
   - Ответ: флаг проекта читается только после проверки ключа источника — проект известен лишь из источника, и ответ не выдаёт режим проекта тому, у кого нет ключа.
   - Строки: `apps/api/src/intake/auth.ts:102-124`

## 11. Что нашёл review и что осталось

> VERIFIED
>
> Act on: ничего.
>
> Consider:
> - Пункт 1: ключ API получает 409 на сделку, контакт и задачу, а на файл, массовую операцию и восстановление из корзины — 403 `API_KEY_NOT_ALLOWED`. Эти маршруты закрыты ключу и вне зеркала (`apps/api/src/middleware/mirror-mode.test.ts:603`), запись не происходит (`:388`, снимок базы). Отклонение допустимо.
> - Пункт 5: тест перебирает все маршруты Hono из `createApp(...).routes` (`mirror-mode.test.ts:115`), а не только OpenAPI — шире заказанного; обработчиков `.all()`/`.mount()` вне перебора нет, кроме 404 в `apps/api/src/intake/auth.ts:162`.
> - `mirror-mode.test.ts:441` — GET проверен на 29 путях, без `/v1/registrations`, `/v1/notifications`, `/v1/view-settings`, `/v1/search`, `/audit`, `/v1/merges`; слой не трогает GET/HEAD/OPTIONS (`mirror-mode.ts:55`).
> - `apps/api/src/projects/projects.ts:82` — [low] JSDoc `currentProjectRoutes` остался над новым `interface CurrentProject`.
>
> Noted:
> - Обход не найден: слой после `projectContext` и до `idempotency()` (`apps/api/src/app.ts:322`); выше пишут только `/auth/*`, `/me/preferences`, `/projects`, `/system-audit`. Переопределения метода нет; путь `/v1/%64eals/:id` закрыт.
> - Приём регистраций: отказ после проверки ключа источника (`apps/api/src/intake/auth.ts:102-123`); `last_used_at` обновляется и в зеркале.
> - Без строки проекта слой закрывает запись (`mirror-mode.ts:99`).
> - Задачи pg-boss, поставленные до включения зеркала, выполнятся — долг тикета 15.
>
> Проверено: vitest по 3 файлам (31 тест) exit 0, `pnpm lint` exit 0, `pnpm typecheck` exit 0, story-check exit 0, мутант PATCH в `READ_METHODS` — 4 теста красные.
> Не удалось проверить: скриншоты полосы в светлой и тёмной теме; задачи очереди после включения зеркала.
>
> Review depth: low
> Review tokens: 77681
>
> Could not verify: скриншоты полосы в светлой и тёмной теме; задачи очереди после включения зеркала

Code: `apps/api/src/middleware/mirror-mode.test.ts:603-603` · key lines: 603

```ts
    it('ключ API: открытые ключу запросы проходят; файл, массовая операция и корзина закрыты ключу и вне зеркала', async () => {
```

Code: `apps/api/src/intake/auth.ts:162-162` · key lines: 162

```ts
      .all('*', (c) => problem(c, 404, 'NOT_FOUND'))
```

Code: `apps/api/src/projects/projects.ts:82-82` · key lines: 82

```ts

```

Code: `apps/api/src/app.ts:322-322` · key lines: 322

```ts
      .use('*', mirrorMode())
```

Code: `apps/api/src/intake/auth.ts:102-123` · key lines: 102

```ts
    const mirror = await withProject(db, source.projectId, async (trx) => {
      await trx
        .updateTable('intake_source')
        .set({ last_used_at: sql`now()` })
        .where('id', '=', source.id)
        .where((eb) =>
          eb.or([
            eb('last_used_at', 'is', null),
            eb('last_used_at', '<', sql<Date>`now() - ${LAST_USED_PRECISION}::interval`),
          ]),
        )
        .execute()
      const project = await trx
        .selectFrom('project')
        .select('pipedrive_mirror')
        .where('id', '=', source.projectId)
        .executeTakeFirst()
      return project?.pipedrive_mirror !== false
    })
    // Проект в зеркале Pipedrive (тикет crm-pipedrive-sync/04, ADR 0008): регистрации до дня
    // перехода идут в Pipedrive — отказ до обработчика, строки во входящих нет.
    if (mirror) return problem(c, 409, 'PROJECT_MIRROR_READ_ONLY')
```
