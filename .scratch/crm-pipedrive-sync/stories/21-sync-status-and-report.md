# Code story — crm-pipedrive-sync 21: Состояние синхронизации, проблемы и отчёт сверки для администратора

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 21 · PR: - · Language: ru

## 1. Что было не так

Перед днём перехода спецификация требует 0 расхождений и 0 блокирующих проблем, но увидеть их администратору было негде: проблемы лежали только в `pipedrive_issue`, отчёт сверки — в `pipedrive_cursor.backfill_state`. Отказы триггеров записи (этап удалён — DL001, причина проигрыша в архиве — DL002, товар в архиве — DP001) попадали только в итог загрузки, без проблемы; неудачные записи сверки не сохранялись; `docker-compose.yml` не передавал сервису `api` токен и настройки синхронизации.
- Требование: [Что сделать](../issues/21-sync-status-and-report.md#что-сделать)

## 2. Только администратор проекта и только сессией

Code: `apps/api/src/pipedrive-sync/status-routes.ts:146-158` · key lines: 152, 153
```ts
export const syncStatusRoute = createRoute({
  method: 'get',
  path: '/status',
  tags: ['Синхронизация с Pipedrive'],
  summary: 'Состояние синхронизации проекта',
  description: `Проект в зеркале ли, время последнего опроса, полной сверки и события вебхука, предупреждения, открытые проблемы по кодам (блокирующие отдельно), отчёт последней сверки по воронкам и этапам проекта (число и сумма сделок в CRM и в Pipedrive, разница), ход загрузки истории и файлов. ${ACCESS_NOTE}`,
  security: [{ [SESSION]: [] }],
  middleware: [requireProjectAdmin],
  responses: {
    ...SESSION_RESPONSES,
    200: { description: 'Состояние', content: jsonContent(SyncStatusSchema, STATUS_EXAMPLE) },
  },
})
```

- Что делает: оба маршрута проверяют `is_admin` роли участника (`requireProjectAdmin`, `status-routes.ts:33-37`) и отвечают `403 PERMISSION_DENIED` менеджеру. Маршруты не отмечены `apiKeyRoute`, поэтому ключ API получает `403 API_KEY_NOT_ALLOWED` раньше этой проверки при любой роли. В OpenAPI у них схема безопасности `session` (cookie входа), а не `bearer`.
- Почему здесь: тикет называет `status-routes.ts` и требует «только администратор проекта сессией; ключу API — 403». Почему администратор — именно `is_admin` роли, не записано: так же решён повтор регистраций, в «Результате» — «Решено без владельца, подтвердить».
- Без него: менеджер видел бы проблемы синхронизации всего проекта, а ключ с правами чтения — состояние зеркала.
- Требование: [Что сделать, п. 2](../issues/21-sync-status-and-report.md#что-сделать)
- Риски и пробелы test-ов: контракт `http.test.ts` раньше требовал, чтобы в описании были только маршруты ключа; теперь маршруты со схемой `session` разрешены, и тест сверяет, что их ровно два и ни один не открыт ключу.

## 3. Отчёт сверки — только воронки этого проекта

Code: `apps/api/src/pipedrive-sync/status.ts:231-253` · key lines: 250, 251
```ts
  const reportRow = (row: z.infer<typeof pipelineRowSchema>): ReportRow => {
    const diff = {
      count: row.crm.count - row.pipedrive.count,
      cents: row.crm.cents - row.pipedrive.cents,
    }
    return {
      pipelineId: row.pipelineId,
      stageId: row.stageId,
      crmPipelineId:
        row.pipelineId === null ? null : (links.pipeline.get(String(row.pipelineId)) ?? null),
      crmStageId: links.stage.get(String(row.stageId)) ?? null,
      currency: row.currency,
      pipedrive: row.pipedrive,
      crm: row.crm,
      diff: diff.count === 0 && diff.cents === 0 ? null : diff,
    }
  }
  const routeOf = (row: z.infer<typeof pipelineRowSchema>) =>
    row.pipelineId === null ? undefined : routes.get(row.pipelineId)
  const own = rows.filter((row) => routeOf(row) === projectId).map(reportRow)
  const report: SyncReport | null = state.success
    ? { at: state.data.at, rows: own, differences: own.filter((r) => r.diff !== null).length }
    : null
```

- Что делает: отчёт сверки общий на аккаунт; строка уходит в проект, только если маршрут её воронки (`pipedrive_route`) ведёт в этот проект. `diff` — CRM минус Pipedrive, `null`, когда число и сумма совпадают. Id воронки и этапа CRM — по ссылкам этого проекта, имён нет: экран берёт их из воронок проекта.
- Почему здесь: тикет называет `status.ts`; то, что проект строки решает маршрут воронки, — урок волны 6 («проект записи определяется её данными: сделка — маршрут воронки»).
- Без него: администратор «Франча» видел бы числа и суммы воронок ALPI.
- Требование: [Done when, отчёт сверки](../issues/21-sync-status-and-report.md#done-when)
- Риски и пробелы test-ов: строка воронки, у которой маршрут сменили после сверки, до следующей сверки показывается в новом проекте.

## 4. Часть аккаунта — только администратору системы

Code: `apps/api/src/pipedrive-sync/status.ts:260-269` · key lines: 261, 264, 265
```ts
  let account: AccountStatus | null = null
  if (systemOwner) {
    const failed = state.success ? valid(failureSchema, state.data.failed) : []
    account = {
      issues: await countIssues(db, sql`pipedrive_account_issues() where resolved_at is null`),
      unroutedRows: rows.filter((row) => routeOf(row) === undefined).map(reportRow),
      failed: failed.map((f) => ({ entity: f.entity, id: String(f.id), code: f.code })),
      failedTotal: state.success ? (state.data.failedTotal ?? failed.length) : 0,
    }
  }
```

- Что делает: проблемы без проекта (`NO_ROUTE`, `UNKNOWN_USER`, `USER_KEEPS_ACCESS`), строки воронок без маршрута и неудачные записи сверки читаются только при `systemOwner` — через функцию `pipedrive_account_issues()`, политики строк их роли приложения не показывают. Список проблем (`listIssues`) добавляет проблемы аккаунта тем же условием; проблемы проекта ограничены `project_id` в самом запросе — вторая линия к политикам строк.
- Почему здесь: тикет — «аккаунтные без проекта — только администратору системы».
- Без него: администратор любого проекта видел бы, какие пользователи отключены в Pipedrive и сохраняют доступ к CRM.
- Требование: [Что сделать, п. 2](../issues/21-sync-status-and-report.md#что-сделать)
- Риски и пробелы test-ов: в ответе нет имён и email, но id Pipedrive пользователя — есть; это id, а не данные клиента.

## 5. Проекту вне зеркала таблицы аккаунта не показываются

Code: `apps/api/src/pipedrive-sync/status.ts:183-194` · key lines: 183, 184
```ts
  const shared = mirror || systemOwner
  const cursors = shared
    ? await db
        .selectFrom('pipedrive_cursor')
        .select(['entity', 'last_poll_at', 'last_full_at', 'backfill_state'])
        .where('entity', 'in', [
          ...POLL_ENTITIES,
          RECONCILE_STATE_ENTITY,
          ...Object.values(BACKFILL_ENTITIES),
        ])
        .execute()
    : []
```

- Что делает: курсоры опроса и сверки, итог сверки и очередь вебхука общие на все проекты. Проекту вне зеркала они не относятся: его администратор получает `null` во временах, отчёте и ходе загрузки; администратор системы видит их в любом проекте.
- Почему здесь: `spec.md` эпика, «Модель данных» — общие таблицы читают только синхронизация и администратор системы; находка ревью безопасности круга 1 (проект C видел время события проекта B).
- Без него: администратор проекта, не связанного с Pipedrive, видел бы время событий и ход загрузки чужих проектов.
- Требование: [Результат](../issues/21-sync-status-and-report.md#результат)
- Риски и пробелы test-ов: проект в зеркале видит общие времена опроса и вебхука — они общие на все проекты зеркала по устройству синхронизации.

## 6. Отказ триггера — блокирующая проблема в проекте записи

Code: `apps/api/src/pipedrive-sync/issues.ts:90-102` · key lines: 98, 99, 100
```ts
export async function withRejectedIssue<T>(
  db: Kysely<Database>,
  key: Omit<PipedriveIssueKey, 'code'>,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    const code = rejectedIssueCode(error)
    if (code !== null) await raiseIssue(db, { ...key, code, blocking: true })
    throw error
  }
}
```

- Что делает: запись сделки (`deals.ts:946`) и строк товаров (`deal-products.ts`) обёрнута так, что отказ триггера DL001, DL002 или DP001 заводит блокирующую проблему (`STAGE_DELETED`, `LOST_REASON_ARCHIVED`, `PRODUCT_ARCHIVED`) в проекте маршрута своей транзакцией — запись к этому моменту уже откатилась — и пробрасывает ошибку дальше в `failed`, как раньше. Удачная запись закрывает такую проблему в своей же транзакции (`resolveRejected`, с версией — только не новее).
- Почему здесь: долг 1 общего брифа волны 9 — «DL002 и DP001 видны только в итоге загрузки, без pipedrive_issue». Правка общих `deals.ts` и `deal-products.ts` — минимальная, названа в «Результате».
- Без него: сделка с архивной причиной проигрыша не попадала бы в CRM, а среди блокирующих проблем дня перехода её бы не было.
- Требование: [Результат, долг 1](../issues/21-sync-status-and-report.md#результат)
- Риски и пробелы test-ов: проблема заводится отдельной транзакцией после отката; если упадёт и она, отказ останется только в итоге, как до тикета. Отказ DP001 в тесте — настоящий триггер базы: тестовый триггер раньше него архивирует товар строки (гонка архивации с записью).

## 7. Ушедшая сделка закрывает и отказ её строк товаров

Code: `apps/api/src/pipedrive-sync/deals.ts:344-358` · key lines: 352
```ts
  await trx
    .updateTable('pipedrive_issue')
    .set({ resolved_at: sql`now()` })
    .where((eb) =>
      eb.or([
        eb.and([eb('entity', '=', ENTITY), eb('code', 'in', [...DEAL_ISSUE_CODES])]),
        // Отказ DP001 строк товаров (тикет 21): сделка ушла из проекта (удалена, слита,
        // перенесена) — её строки здесь больше не пишутся, и сверка ушедшую сделку не перечитает.
        eb.and([eb('entity', '=', DEAL_PRODUCT_ENTITY), eb('code', '=', PRODUCT_ARCHIVED)]),
      ]),
    )
    .where('pipedrive_id', '=', String(pipedriveId))
    .where('resolved_at', 'is', null)
    .where(notNewerThan(version))
    .execute()
```

- Что делает: когда сделка уходит из проекта — удалена в Pipedrive, слита с другой или перенесена в воронку другого проекта, — вместе с проблемами сделки закрывается и `PRODUCT_ARCHIVED` её строк товаров (сущность `deal_product`, id — тот же id сделки).
- Почему здесь: `resolveDealIssues` вызывают `retireIn` (удаление и перенос) и `mergeLinked` (объединение); ночная сверка ушедшую сделку не перечитывает, поэтому другого места, где эта проблема закрылась бы, нет (находка ревью круга 1).
- Без него: блокирующая проблема удалённой или слитой сделки висела бы всегда, и условие «0 блокирующих проблем в день перехода» было бы недостижимо.
- Требование: [Результат, долг 1](../issues/21-sync-status-and-report.md#результат)
- Риски и пробелы test-ов: `PENDING_LINK` строк товаров ушедшей сделки здесь не закрывается — её закрывает проход строк (`settleDeal`); это поведение тикета 12 не менялось.

## 8. Сверка сохраняет неудачные записи

Code: `apps/api/src/pipedrive-sync/reconcile.ts:569-570` · key lines: 569, 570
```ts
    failed: failed.slice(0, FAILED_IN_REPORT),
    failedTotal: failed.length,
```

- Что делает: в строку итога сверки ложатся первые 200 неудачных записей (сущность, id, код, без данных) и их общее число.
- Почему здесь: долг 4 брифа — «неудачные записи (failed) показать администратору»; первые 200 — чтобы строка итога оставалась небольшой при массовом отказе (комментарий у `FAILED_IN_REPORT`).
- Без него: экрану нечего показать — список жил только в памяти задачи сверки.
- Требование: [Результат, долг 4](../issues/21-sync-status-and-report.md#результат)
- Риски и пробелы test-ов: нет.

## 9. Экран: предупреждения сверху

Code: `apps/web/src/routes/settings/pipedrive-sync-page.tsx:98-102` · key lines: 98, 100
```tsx
      {state.warnings.map((warning) => (
        <Notice key={warning} kind="alert">
          {t(`pipedriveSync.warnings.${warning}`)}
        </Notice>
      ))}
```

- Что делает: `POLL_STALE` (опроса не было больше часа) и `WEBHOOK_SILENT` (вебхук молчит больше суток) API считает сам; экран показывает их плашками над всем остальным. Ниже — зеркало и времена, проблемы по кодам, список проблем со ссылкой на запись Pipedrive по номеру, таблица сверки с подсветкой строк с разницей, ход истории и файлов.
- Почему здесь: тикет называет `pipedrive-sync-page.tsx`, п. 4 — предупреждения.
- Без него: опрос, тихо остановившийся из-за токена, был бы виден только в журнале сервера.
- Требование: [Что сделать, пп. 3–4](../issues/21-sync-status-and-report.md#что-сделать)
- Риски и пробелы test-ов: «вебхук включён» понят как «от него было хоть одно событие»; приёмника ещё нет (эпик запуска), поэтому второе предупреждение пока не появится.

## 10. Сумма строки отчёта без валюты CRM — числом

Code: `apps/web/src/routes/settings/pipedrive-sync-page.tsx:375-380` · key lines: 376, 378
```tsx
  const money = (cents: number, currency: string) =>
    PRODUCT_CURRENCIES.some((known) => known === currency)
      ? format.formatMoney(cents / 100, currency)
      : format.formatNumber(cents / 100, { maximumFractionDigits: 2 })
  const totals = (count: number, cents: number, currency: string) =>
    `${format.formatNumber(count)} · ${money(cents, currency)}`
```

- Что делает: валюта строки отчёта приходит из Pipedrive как есть; пустую или не из валют CRM (`USDT`) экран показывает числом без знака валюты.
- Почему здесь: на таком коде `Intl.NumberFormat` бросает `RangeError`, и весь экран не рисовался (находка ревью круга 1; пустая валюта — `pipeline-report.ts`, сделки без суммы).
- Без него: одна сделка с непривычной валютой делала экран состояния недоступным.
- Требование: [Что сделать, п. 3](../issues/21-sync-status-and-report.md#что-сделать)
- Риски и пробелы test-ов: нет.

## 11. Токен и настройки — сервису api из окружения

Code: `docker-compose.yml:53-59` · key lines: 56
```yaml
      # Синхронизация с Pipedrive (эпик crm-pipedrive-sync, docs/setup/pipedrive-sync.md): токен —
      # только из .env сервера или окружения, в репозитории его нет; пусто — опрос и ночная
      # сверка не ставятся. Пустые настройки — значения по умолчанию (apps/api/src/config.ts).
      PIPEDRIVE_API_TOKEN: ${PIPEDRIVE_API_TOKEN:-}
      PIPEDRIVE_SYNC_POLL_MINUTES: ${PIPEDRIVE_SYNC_POLL_MINUTES:-}
      PIPEDRIVE_SYNC_RECONCILE_CRON: ${PIPEDRIVE_SYNC_RECONCILE_CRON:-}
      PIPEDRIVE_SYNC_BACKGROUND_SHARE: ${PIPEDRIVE_SYNC_BACKGROUND_SHARE:-}
```

- Что делает: сервис `api` получает токен и три настройки синхронизации подстановкой из `.env` сервера; пустое значение — опрос и сверка выключены или берут значения по умолчанию.
- Почему здесь: долг 3 брифа — «docker-compose.yml не передаёт сервису api PIPEDRIVE_API_TOKEN и PIPEDRIVE_SYNC_*; токен — только из окружения».
- Без него: на сервере опрос и ночная сверка не включились бы.
- Требование: [Результат, долг 3](../issues/21-sync-status-and-report.md#результат)
- Риски и пробелы test-ов: `config.test.ts` сверяет список с переменными, которые читает `config.ts`; новая переменная синхронизации без строки здесь уронит тест.

## 12. Что сознательно не меняли

- Миграции нет: экран читает существующие `pipedrive_issue`, `pipedrive_cursor`, `pipedrive_inbox`, `pipedrive_route` и функцию `pipedrive_account_issues()`.
- Ход загрузки истории и файлов — только чтение `backfill_state` строк `deal_history` и `file`; заполнять их будут тикеты 19 и 20 (тикет 19 добавляет `done` и `total` в своё состояние — решение оркестратора). Лишние поля состояния разбору не мешают.
- `MEMBER_NEEDS_REVIEW` теперь видна администратору проекта, но закрывать её автоматически этот тикет не стал.

## 13. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/status-routes.test.ts` — exit 0, 13 тестов (настоящий PostgreSQL, API ролью приложения).
- `pnpm vitest run apps/web/src/routes/settings/pipedrive-sync-page.test.tsx` — exit 0, 11 тестов.
- Круг 1 доработки: `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/deals/deals.test.ts apps/api/src/deals/labels.test.ts apps/api/src/deals/api-key.test.ts apps/api/src/merge/deal-merge.test.ts apps/api/src/http/http.test.ts apps/api/src/api-keys/api-keys.test.ts apps/api/src/contacts/api-key.test.ts apps/api/src/intake apps/api/src/filters apps/api/src/config.test.ts apps/web/src/routes/settings apps/web/src/layout/app-layout.test.tsx apps/web/src/i18n/i18n.test.ts apps/web/src/format` — exit 0, 68 файлов, 1148 тестов (после перебазирования на main с тикетом 24).
- 16 мутантов первого круга и 9 мутантов круга 1 (валюта, дата курсора, предел страницы, закрытие `PRODUCT_ARCHIVED`, заведение DP001, разбор хода загрузки, проект вне зеркала, явный список строк, проба администратора) в копии дерева — каждый роняет тест.
- `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. Почему ключ API с полной ролью администратора получает 403, хотя проверка роли его бы пропустила?
   - Ответ: маршруты не отмечены `apiKeyRoute`, ключ отсекается раньше проверки роли; в OpenAPI у них схема `session`.
   - Строки: `apps/api/src/pipedrive-sync/status-routes.ts:146-158`
2. Сделка не записалась из-за архивной причины проигрыша. Что закроет её проблему, и почему не закрытие той же функцией после ошибки?
   - Ответ: удачная запись этой или более новой версии — `resolveRejected` в транзакции записи; проблема заводится после отката, а закрывать её может только состоявшаяся запись.
   - Строки: `apps/api/src/pipedrive-sync/issues.ts:90-102`
3. Администратор ALPI открывает экран. Увидит ли он строку отчёта воронки без маршрута?
   - Ответ: нет: в отчёт проекта идут только строки, чей маршрут ведёт в этот проект; строки без маршрута — в части аккаунта, только администратору системы.
   - Строки: `apps/api/src/pipedrive-sync/status.ts:260-269`

## 14. Что нашёл review и что осталось

> NARROW: VERIFIED
>
> Узкий круг 2 на голове 8813b509. Проверяющий подтвердил все 10 находок круга 1:
> 1. Валюта на экране — проверка в pipedrive-sync-page.tsx:376, тест .test.tsx:113.
> 2. Курсор /issues — общий filters/page.ts (status.ts:339), PageQuerySchema (status-routes.ts:175), тест status-routes.test.ts:375.
> 3. PRODUCT_ARCHIVED закрывается при удалении и объединении (deals.ts:352), тест deal-products.test.ts:679.
> 4. DP001 под тестом deal-products.test.ts:642; мутант обёртки withRejectedIssue теперь красный.
> 5. {done,total} с лишними полями — тест status-routes.test.ts:446.
> 6. Проект вне зеркала не видит таблицы аккаунта (status.ts:183), тест :424.
> 7. Белый список строк перечислен явно (status-routes.test.ts:285).
> 8. Проба isAdmin только при праве users_roles:view (settings-page.tsx:55).
> 9. Упрощения: REJECTED_ISSUES as const, countIssues, Kysely<Database>.
> 10. Правило OpenAPI названо: .scratch/crm-api/spec.md:65.
>
> Снимки экрана (светлая и тёмная тема) со строками USDT и пустой валютой — экран рисуется целиком.
>
> Ran:
> - pnpm lint — 0; pnpm typecheck — 0;
> - тесты 10 файлов, 178 тестов — 0; соседние тесты веба, 80 тестов — 0;
> - 6 мутантов — все exit 1;
> - story-check --head 8813b509 — 0.
>
> CI 49212993399 — зелёный.

Code: `.scratch/crm-api/spec.md:65-65` · key lines: 65

```md
- Описание API (`/api/v1/openapi.json` и страница `/api/v1/docs`) открыто без входа и описывает только маршруты, доступные ключу; данных в нём нет.
```
