# Code story — crm-history 09: «Скасувати зміни за період…» на экране ключей API

Kind: pr · Epic: crm-history · Ticket: 09 · PR: - · Language: ru

## 1. Что было не так

Тикет 05 дал маршруты предпросмотра и запуска отката ключа API за период, тикет 07 — общее окно отката. Но на экране ключей API кнопки не было: администратор не мог выбрать период и откатить изменения автоматизации. Раздел слияний ключа общее окно показало бы строкой «merge … — Об'єднано» в списке пропущенных, без «Скасувати об'єднання».
- Требование: [Что сделать](../issues/09-api-key-undo-screen.md#что-сделать)

## 2. Кто администратор: роль из списков участников и ролей

Code: `apps/web/src/routes/settings/api-keys-api.ts:84-95` · key lines: 90, 91, 93
```ts
      try {
        const [access, members, roles] = await Promise.all([
          send<ProjectAccess>(projectId, 'GET', '/project/access'),
          send<MemberSummary[]>(projectId, 'GET', '/members'),
          send<RoleSummary[]>(projectId, 'GET', '/roles'),
        ])
        const roleId = members.find((member) => member.userId === access.userId)?.roleId
        return roles.some((role) => role.id === roleId && role.isAdmin)
      } catch (error) {
        if (error instanceof RolesApiError && error.status === 403) return false
        throw error
      }
```
- Что делает: находит свою строку в списке участников по своему id и смотрит признак `isAdmin` у её роли. Отказ 403 одного из списков значит «не администратор»: оба списка требуют права «пользователи и роли», а у администратора оно есть всегда.
- Почему здесь: тикет требует кнопку только у администратора (пункт 4). `GET /project/access` отдаёт права, но не признак «администратор»; роль со всеми правами ещё не администратор. Правка API вне trail тикета — решение записано в «Результат» тикета.
- Без него: экрану не по чему отличить администратора, и кнопку видел бы любой с правом «Інтеграції».
- Требование: [Что сделать](../issues/09-api-key-undo-screen.md#что-сделать), [Результат](../issues/09-api-key-undo-screen.md#результат)
- Риски и пробелы test-ов: сам `isAdmin` с настоящими ответами не проверен: тесты экрана подставляют клиент с готовым ответом. Это граница интерфейса, а не защита: сервер отвечает 403 `UNDO_FORBIDDEN` не-администратору (тест тикета 05).

## 3. Кнопка — только при ответе «администратор»

Code: `apps/web/src/routes/settings/api-keys-page.tsx:148-152` · key lines: 151
```tsx
          pending={change.isPending}
          onReissue={() => setConfirm({ action: 'reissue', key: item })}
          onRevoke={() => setConfirm({ action: 'revoke', key: item })}
          {...(admin.data === true ? { onUndo: () => setUndoing(item) } : {})}
        />
```
- Что делает: карточка получает `onUndo` только когда проверка ответила `true`. Пока ответа нет, при ошибке и при `false` кнопки нет. Карточка показывает кнопку и у отозванного ключа: ряд кнопок рисуется, если ключ не отозван или есть `onUndo`.
- Почему здесь: тикет требует кнопку у каждого ключа, и у отозванного, но только администратору.
- Без него: кнопка появлялась бы и у не-администратора; отозванный ключ кнопки не получил бы.
- Требование: [Что сделать](../issues/09-api-key-undo-screen.md#что-сделать)
- Риски и пробелы test-ов: мутант `admin.data !== undefined` и мутант «ряд кнопок только у действующего ключа» — тесты красные.

## 4. Период: начало не раньше 30 дней на момент нажатия

Code: `apps/web/src/routes/settings/api-keys-page.tsx:525-535` · key lines: 530, 534
```tsx
  function period(): KeyUndoPeriod | PeriodError {
    const start = from === '' ? Number.NaN : new Date(from).getTime()
    const end = to === '' ? Number.NaN : new Date(to).getTime()
    if (Number.isNaN(start)) return { field: 'from', text: t('apiKeys.undo.required') }
    if (Number.isNaN(end)) return { field: 'to', text: t('apiKeys.undo.required') }
    if (start < earliestStart(Date.now())) {
      return { field: 'from', text: t('apiKeys.undo.tooEarly', { days: UNDO_WINDOW_DAYS }) }
    }
    if (!(start < end)) return { field: 'to', text: t('apiKeys.undo.reversed') }
    return { from: new Date(start).toISOString(), to: new Date(end).toISOString() }
  }
```
- Что делает: переводит местное время полей `datetime-local` во время ISO с `Z`. Не пускает начало раньше `UNDO_WINDOW_DAYS` дней назад (вверх до минуты) и конец не позже начала; ошибка — у поля, запроса нет. Поле «з» ещё получает `min` того же срока. По умолчанию — последний час.
- Почему здесь: тикет: «начало — не раньше 30 дней назад; по умолчанию — последний час». Время с часовым поясом требует маршрут тикета 05 (без пояса — 400 `INVALID_PERIOD`).
- Без него: начало раньше срока ушло бы на сервер и вернулось бы отказом `UNDO_EXPIRED`.
- Требование: [Что сделать](../issues/09-api-key-undo-screen.md#что-сделать)
- Риски и пробелы test-ов: мутант «срок на два дня шире» — тест красный. Граница точнее минуты не проверяется: между проверкой и запросом проходят миллисекунды, сервер всё равно ответит `UNDO_EXPIRED`, и окно покажет текст.

## 5. Общее окно отката с готовым предпросмотром и разделом слияний

Code: `apps/web/src/routes/settings/api-keys-page.tsx:486-496` · key lines: 487, 490, 494
```tsx
      actions={{
        preview: async () => ready.counts,
        start: () => api.undoStart(projectId, apiKey.id, ready.period),
      }}
      reportSection={(items) => (
        <KeyMerges
          api={api}
          projectId={projectId}
          items={items.filter((item) => item.entityType === MERGE_SECTION_ENTITY)}
        />
      )}
```
- Что делает: окно периода само делает предпросмотр. Удачный ответ открывает общее окно тикета 07 с этими числами; запуск — `POST /v1/api-keys/:id/undo` с тем же периодом. Строки слияний отчёта идут в раздел «Об'єднання, зроблені ключем»: у каждой «Скасувати об'єднання» с подтверждением в строке, общий `POST /v1/merges/:id/undo`.
- Почему здесь: тикет требует общий компонент тикета 07 и раздел слияний со ссылкой на «Скасувати об'єднання» (пункт 12). Отказ предпросмотра показывается в окне периода текстами экрана ключей, и период можно поправить: тексты общего окна написаны для массовой операции и лежат вне trail. Решение записано в «Результат» тикета.
- Без него: отказ «за период нечего откатывать» показывался бы текстом «Операція не змінила нічого…», а слияния ключа нельзя было бы откатить из отчёта.
- Требование: [Что сделать](../issues/09-api-key-undo-screen.md#что-сделать), [Результат](../issues/09-api-key-undo-screen.md#результат)
- Риски и пробелы test-ов: вид слитых записей строка отчёта не передаёт, поэтому ссылки на карточку в разделе нет. Отказы отката слияния показываются своими текстами; тест проверяет только удачный откат.

## 6. Общее окно: строки слияний — не в списках отчёта

Code: `apps/web/src/routes/settings/history/undo-dialog.tsx:332-334` · key lines: 332
```tsx
  const records = items.filter((item) => item.entityType !== MERGE_SECTION_ENTITY)
  const reverted = records.filter((item) => item.outcome === 'reverted')
  const skipped = records.filter((item) => item.outcome === 'skipped')
```
- Что делает: списки «Повернули» и «Пропустили» не показывают строки вида `merge`. Их показывает `reportSection` того, кто открыл окно (`undo-dialog.tsx:231`). `MERGE_SECTION_ENTITY` в `history-api.tsx` повторяет константу API `apps/api/src/history/undo/report.ts`.
- Почему здесь: тикет 05 записал, что строки раздела слияний — не записи отката и в числа не входят. Без правки общего окна они попадали бы в «Пропустили». Бриф разрешает править общее окно, только если без этого нельзя: здесь без правки нельзя.
- Без него: в списке пропущенных появилась бы строка «merge d4000000 — Об'єднано з іншим записом» без ссылки.
- Требование: [Что сделать](../issues/09-api-key-undo-screen.md#что-сделать)
- Риски и пробелы test-ов: мутант «строки слияний не отсеиваются» — тест экрана ключей красный. Подставной клиент истории теперь тоже не считает строки `merge`, как `countItems` в API.

## 7. Как проверено

`pnpm vitest run apps/web/src/routes/settings/api-keys-page.test.tsx apps/web/src/routes/settings/history` — exit 0, 20 тестов. `pnpm vitest run apps/web` — exit 0, 456 тестов в 37 файлах. `gate fast` — exit 0 (lint и typecheck). Четыре мутанта красные: кнопка при любом ответе проверки, нет ряда кнопок у отозванного ключа, срок на два дня шире, строки слияний в списках отчёта. Вид на 375 px в браузере не проверялся: окно и поля периода на сетке `auto-fit` с `min(100%, 200px)`.

## Проверить себя

1. Почему 403 при проверке «администратор ли» значит «нет», а не ошибку?
   - Ответ: оба списка требуют права «пользователи и роли», а у администратора оно есть всегда. Отказ получает только тот, кто точно не администратор.
   - Строки: `apps/web/src/routes/settings/api-keys-api.ts:84-95`
2. Почему предпросмотр делает окно периода, а не общее окно отката?
   - Ответ: отказ предпросмотра (`NOTHING_TO_UNDO`, `UNDO_TOO_LARGE`) должен показаться текстом про ключ и период и оставить период для правки. Общее окно показывает тексты массовой операции и не умеет вернуться к выбору периода.
   - Строки: `apps/web/src/routes/settings/api-keys-page.tsx:486-496`
3. Почему строки слияний отсеиваются в общем окне, а не на экране ключей?
   - Ответ: списки «вернули / пропустили» рисует общее окно; экран ключей получает только свой раздел после них. Без отсева в окне слияние попало бы и в «Пропустили», и в раздел.
   - Строки: `apps/web/src/routes/settings/history/undo-dialog.tsx:332-334`

## 8. Что нашёл review и что осталось

> VERIFIED; debt: [low] .scratch/crm-history/issues/09-api-key-undo-screen.md:36 — доказательство 375 px ссылается на скрипт Playwright во временной папке сессии (impl-09/shots/run.mjs), его нет в репозитории; скрипт подставляет выдуманную строку слияния — перенести проверку в e2e/ отдельным тикетом или дописать оговорку
> Consider: [low] apps/web/src/routes/settings/history/undo-dialog.tsx:332 — отчёт отката ключа, открытый из «Історія операцій» (без reportSection), не показывает слияния; сегодня ключ сливать не может, раздел пуст
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 38305
>
> could not verify: скрипт 375 px не запускался повторно (прочитаны run.mjs, shoot.mjs, логи и два скриншота из восьми)

Code: `.scratch/crm-history/issues/09-api-key-undo-screen.md:36-36` · key lines: 36

```md
  - evidence: test-run pass · `node impl-09/shots/run.mjs` (Playwright, сборка ветки, стенд e2e/support/stack-process.ts, 375x812: окно периода, предпросмотр, отчёт с разделом слияний — страница и окно не шире экрана) exit 0 · mac dev · c0290d1b4745c149950b585b966d8e8dbbd3ef0f
```

Code: `apps/web/src/routes/settings/history/undo-dialog.tsx:332-332` · key lines: 332

```tsx
  const records = items.filter((item) => item.entityType !== MERGE_SECTION_ENTITY)
```
