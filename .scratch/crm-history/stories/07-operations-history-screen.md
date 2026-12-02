# Code story — crm-history 07: Экран «Історія операцій» и «Скасувати» после массовой операции

Kind: pr · Epic: crm-history · Ticket: 07 · PR: - · Language: ru

## 1. Что было не так

Тикеты 03 и 04 дали движок отката и маршруты `/api/v1/history/...`, но в интерфейсе откатить массовую операцию было нельзя. Нет экрана со списком операций, окна с предпросмотром и отчётом, кнопки «Скасувати» после массовой операции и передачи сделок. Лента записи не отличала изменения отката от правок человека.
- Требование: [Что сделать](../issues/07-operations-history-screen.md#что-сделать)

## 2. Откат массовой операции по id операции или по id фоновой задачи

Code: `apps/web/src/routes/settings/history/undo-dialog.tsx:66-84` · key lines: 71, 75, 76
```tsx
export function operationUndo(
  api: HistoryApi,
  projectId: string,
  target: { operationId: string } | { bulkJobId: string },
): UndoActions {
  let resolved = 'operationId' in target ? target.operationId : null
  async function operationId(): Promise<string> {
    if (resolved !== null) return resolved
    const found =
      'bulkJobId' in target ? await api.operationOfJob(projectId, target.bulkJobId) : null
    if (!found?.id) throw new HistoryApiError(409, found?.reason ?? 'NOTHING_TO_UNDO')
    resolved = found.id
    return resolved
  }
  return {
    preview: async () => api.preview(projectId, await operationId()),
    start: async () => api.start(projectId, await operationId()),
  }
}
```
- Что делает: возвращает пару «предпросмотр, запуск» для окна отката. Окно массовой операции и окно передачи знают только id фоновой задачи: операция истории ищется по нему в списке `GET /history/operations`. Задача без операции истории даёт отказ `NOTHING_TO_UNDO` (у идущей — `OPERATION_IN_PROGRESS`), тот же код, что ответил бы API.
- Почему здесь: тикет требует, чтобы окно отката было общим для этого экрана и тикета 09; окно получает только `actions`, а прогресс и отчёт — общий `GET /history/undos/:id`. Маршрута «операция по id задачи» в API тикета 04 нет, а менять его тикет не разрешает.
- Без него: окна после массовой операции не знали бы, какую операцию откатывать.
- Требование: [Что сделать](../issues/07-operations-history-screen.md#что-сделать)
- Риски и пробелы test-ов: поиск смотрит не дальше 5 страниц списка (`JOB_LOOKUP_PAGES` в `history-api.tsx`). Только что завершённая операция в начале списка, но у администратора с очень большим числом операций за минуты это не проверено.

## 3. Подтверждение только когда есть что вернуть

Code: `apps/web/src/routes/settings/history/undo-dialog.tsx:183-184` · key lines: 184
```tsx
  const canConfirm =
    undoId === null && preview.data !== undefined && preview.data.records.reverted > 0 && !pending
```
- Что делает: кнопка «Скасувати операцію» активна, только когда предпросмотр готов и хотя бы одна запись вернётся. Иначе окно объясняет, что возвращать нечего.
- Почему здесь: тикет требует предпросмотр перед подтверждением; запрет пустого отката — not recorded, решение реализации.
- Без него: можно было бы запустить откат, который ничего не вернёт, и он занял бы операцию: второй откат той же операции API отклоняет (`OPERATION_ALREADY_UNDONE`).
- Требование: [Что сделать](../issues/07-operations-history-screen.md#что-сделать)
- Риски и пробелы test-ов: нет.

## 4. Кнопка или причина в строке списка

Code: `apps/web/src/routes/settings/history/history-page.tsx:110-124` · key lines: 110, 120, 122
```tsx
                  {operation.undoable && operation.id !== null ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      aria-label={undoLabel(operation)}
                      onClick={() => setOpen({ operation })}
                    >
                      {t('undo')}
                    </Button>
                  ) : (
                    operation.kind === 'bulk' &&
                    operation.reason !== null && (
                      <p className="history__reason">{t(`reasons.${operation.reason}`)}</p>
                    )
                  )}
```
- Что делает: у операции, которую можно откатить, — «Скасувати» с полным именем «Скасувати: <действие> від <дата>». У нельзя — причина из ответа API («Минуло 30 днів…», «Уже скасовано»). У отката нет ни кнопки, ни причины: строка показывает, что он откатывает, и кнопку «Звіт».
- Почему здесь: тикет требует: «У нельзя — причина… Откат в списке — с пометкой, что он откатывает, и без кнопки (пункт 7)». Можно ли откатить, решает API (`undoable`, `reason`); экран не считает срок сам.
- Без него: менеджер видел бы кнопку, на которую API ответит 409.
- Требование: [Что сделать](../issues/07-operations-history-screen.md#что-сделать), [Экраны](../spec.md#экраны-тикеты-07-09)
- Риски и пробелы test-ов: кого показывать (менеджеру свои, администратору все), решает API и проверяет `apps/api/src/history/routes.test.ts:402`; экран это не фильтрует.

## 5. «Скасувати» после массовой операции открывает то же окно

Code: `apps/web/src/routes/deals/list/bulk-dialog.tsx:129-144` · key lines: 130, 139
```tsx
  // Откатывать есть что, только если хоть одна запись изменена.
  const undoable = finished && current !== undefined && current.processed > current.failed

  if (undoing && jobId !== null) {
    return (
      <UndoDialog
        projectId={projectId}
        title={tHistory('dialog.titleOf', {
          action: tHistory(`actions.${action}`),
        })}
        actions={operationUndo(history, projectId, { bulkJobId: jobId })}
        onClose={onClose}
        onFinished={onFinished}
      />
    )
  }
```
- Что делает: после завершения операции, если хоть одна запись изменена, окно показывает «Скасувати». По нажатию вместо окна массовой операции открывается окно отката. Окно передачи сделок (`transfer-deals-dialog.tsx`) делает то же с действием `deals.transfer`.
- Почему здесь: тикет называет `bulk-dialog.tsx` и `transfer-deals-dialog.tsx`. Клиент истории берётся из `HistoryApiProvider` (без провайдера — настоящий), как клиенты слияния: страницы, которые открывают эти окна, вне trail тикета.
- Без него: откатить операцию сразу после неё можно было бы только через экран истории.
- Требование: [Что сделать](../issues/07-operations-history-screen.md#что-сделать)
- Риски и пробелы test-ов: окно отката заменяет окно массовой операции, а не открывается поверх: закрытие закрывает оба. Это выбор реализации, not recorded.

## 6. Лента API отдаёт операцию строки истории

Code: `apps/api/src/timeline/timeline.ts:243-254` · key lines: 244, 252, 253, 254
```ts
    select t.*, coalesce(u.name, k.name) as actor_name,
      o.kind as operation_kind, o.undo_of_id, uj.action as undo_of_action,
      to_char(t.occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at
    from (${sql.join(
      kinds.map((kind) => branch(kind, type, entity.value.id, customFields, mergedIds)),
      sql` union all `,
    )}) t
    left join "user" u on u.id = t.actor_id
    left join api_key k on k.id = t.actor_api_key_id
    left join history_operation o on o.id = t.operation_id
    left join history_operation uo on uo.id = o.undo_of_id
    left join bulk_job uj on uj.id = uo.bulk_job_id
```
- Что делает: у строки изменения есть `operation_id` (тикет 01). Запрос ленты присоединяет её операцию, у отката — откатываемую операцию и действие её массовой операции. В ответе — `change.operation: { id, kind, undoOf }`; у ручной правки поля нет.
- Почему здесь: тикет требует: «`apps/api/src/timeline/timeline.ts` отдаёт `operation_id` и вид операции». Соединения — в общем запросе: заметки и файлы дают `null` в `operation_id`, и соединения для них ничего не находят.
- Без него: экран не отличил бы изменение отката от правки человека.
- Требование: [Что сделать](../issues/07-operations-history-screen.md#что-сделать)
- Риски и пробелы test-ов: `history_operation` и `bulk_job` под RLS проекта, запрос идёт в транзакции проекта; отдельного теста изоляции для этих соединений нет.

## 7. Пометка отката в ленте

Code: `apps/web/src/components/timeline/timeline.tsx:307-327` · key lines: 311, 314, 316
```tsx
function UndoMark({ operation }: { operation: TimelineOperation }) {
  const { t } = useTranslation('timeline')
  const { t: tHistory } = useTranslation('history')
  const code = useProjectCode()
  const action = operation.undoOf?.action
  return (
    <p className="timeline__undo">
      <Link to="/p/$code/settings/history" params={{ code }}>
        {action
          ? t('undo.mark', {
              action: tHistory(`actions.${action}` as 'actions.deals.archive', {
                defaultValue: action,
              }),
            })
          : operation.undoOf
            ? t('undo.generic')
            : t('undo.key')}
      </Link>
    </p>
  )
}
```
- Что делает: под изменением отката — ссылка «скасування операції «Архівування угод»» на экран истории. Автор строки — тот, кто откатил: его пишет движок отката, лента показывает обычное имя автора.
- Почему здесь: тикет называет `apps/web/src/components/timeline/**`; та же лента у сделки, контакта и организации.
- Без него: в ленте нельзя понять, что поле вернул откат.
- Требование: [Что сделать](../issues/07-operations-history-screen.md#что-сделать)
- Риски и пробелы test-ов: ссылка ведёт на экран истории без выделения нужной операции.

## 8. Что сознательно не меняли

Маршруты API отката (тикет 04) не менялись. Имена авторов берутся из `GET /deals/owners`: менеджеру с видимостью «свои» и для отключённых участников имени нет, экран пишет «інший користувач» (записано в «Результат» тикета и комментарием `shortcut:` в `undo-dialog.tsx`). Страницы `deals-list-page.tsx` и `members-page.tsx` не трогали: клиент истории приходит в окна из контекста.

## 9. Как проверено

`pnpm verify` — exit 0, 1517 тестов. `gate fast` — exit 0. Тесты экрана, окон и ленты: `history-page.test.tsx`, `lists.test.tsx`, `members-page.test.tsx`, `deal-card-page.test.tsx`, `apps/api/src/timeline/records.test.ts` (на настоящем PostgreSQL). Восемь мутантов красные: кнопка без `undoable`, задача без операции не отказывает, подтверждение при нуле возвращаемых, нет «Скасувати» в окне массовой операции и в окне передачи, пометка у любой операции, лента без `operation`, нет причины в строке. Ширина 375 px и тёмная тема — на скриншотах при проверке.

## Проверить себя

1. Почему окно массовой операции ищет операцию истории в списке, а не спрашивает API напрямую?
   - Ответ: окно знает только id фоновой задачи, а маршрута «операция по задаче» в API тикета 04 нет; список операций отдаёт `bulkJobId` у каждой строки.
   - Строки: `apps/web/src/routes/settings/history/undo-dialog.tsx:66-84`
2. Что увидит пользователь, если массовая операция ничего не записала в историю?
   - Ответ: строка списка без `id`, и окно отката сразу показывает отказ NOTHING_TO_UNDO без кнопки подтверждения; предпросмотр в API не запрашивается.
   - Строки: `apps/web/src/routes/settings/history/undo-dialog.tsx:66-84`
3. Откуда в ленте берётся название откаченной операции?
   - Ответ: из действия `bulk_job` откатываемой операции: запрос ленты соединяет операцию строки, её `undo_of_id` и задачу той операции.
   - Строки: `apps/api/src/timeline/timeline.ts:243-254`

## 10. Что нашёл review и что осталось

> VERIFIED
> Consider: подпись записи в отчёте отката — вид и 8 знаков id вместо названия сделки (apps/web/src/routes/settings/history/undo-dialog.tsx:371-373); двойной заголовок окна отчёта для строки отката «Звіт скасування: Скасовує: …» (apps/web/src/routes/settings/history/history-page.tsx:132-134)
> Noted: после «Скасувати» в окне передачи сделок кнопки «Вимкнути» нет — сценарий не ломается, кнопка отключения остаётся в строке участника (members-page.tsx:309)
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 120990
> could not verify: полный pnpm verify локально (CI verify и build на ae18327 — SUCCESS); окно передачи сделок не снято скриншотом (покрыто тестом); имя другого автора на реальных данных не показано.

Code: `apps/web/src/routes/settings/history/undo-dialog.tsx:371-373` · key lines: 371

```tsx
  const label = `${t(`dialog.entity.${item.entityType}` as 'dialog.entity.deal', {
    defaultValue: item.entityType,
  })} ${item.entityId.slice(0, 8)}`
```

Code: `apps/web/src/routes/settings/history/history-page.tsx:132-134` · key lines: 132

```tsx
                          title: `${t('dialog.reportTitle')}: ${
                            operation.kind === 'undo' ? undoes(operation) : action(operation.action)
                          }`,
```
