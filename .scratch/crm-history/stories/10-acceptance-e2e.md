# Code story — crm-history 10: Приёмка: откат массового архива с ручной правкой и откат ключа за период

Kind: pr · Epic: crm-history · Ticket: 10 · PR: - · Language: ru

## 1. Что было не так

Эпик истории и отката был собран тикетами 01–09, но сценарий приёмки владельца из `spec.md` не проверялся целиком. Каждый тикет проверял свою часть: движок отката, маршруты, события, экраны. Никто не проверял цепочку массовый архив → ручная правка → откат → отчёт → журнал → события на вебхук, а потом откат ключа API за период на тех же данных `pnpm seed`. Тикет добавляет этот автотест на API и короткий прогон экранов в `pnpm e2e`. Поведение приложения не меняется.
- Требование: [Что сделать](../issues/10-acceptance-e2e.md#что-сделать), [Done when](../issues/10-acceptance-e2e.md#done-when)

## 2. Право «Масові операції» менеджеру даёт администратор

Code: `apps/api/src/acceptance/crm-history.acceptance.test.ts:359-372` · key lines: 361, 364, 368
```ts
    // Администратор даёт роли «Менеджер» право «масові дії» (у шаблона роли его нет).
    const roles = await json<RoleSummary[]>(await admin.api('GET', '/roles'))
    const managerRole = roles.find((r) => r.templateKey === 'manager')
    if (!managerRole) throw new Error('в seed нет роли «Менеджер»')
    await json(
      await admin.api('PUT', `/roles/${managerRole.id}`, {
        body: {
          permissions: {
            ...managerRole.permissions,
            standalone: [...managerRole.permissions.standalone, 'bulk_operations'],
          },
        },
      }),
    )
```
- Что делает: до сценария администратор добавляет роли «Менеджер» право `bulk_operations` через обычный маршрут ролей.
- Почему здесь: в сценарии `spec.md` (шаг 1) массовую операцию запускает менеджер. У шаблона роли `manager` (`packages/shared/src/permissions.ts:306-318`) этого права нет, а seed выдаёт менеджерам роль по шаблону. Оркестратор решил дать право в автотесте и не трогать seed. Решение записано в «Результат» тикета как «решено без владельца, подтвердить», с шагом для ручного прохода.
- Без него: `POST /v1/bulk-jobs` от менеджера отвечает отказом в праве, и сценарий не начинается. Право получает и второй менеджер, поэтому его `403` в шаге 7 означает «не инициатор», а не «нет права».
- Требование: [Что сделать](../issues/10-acceptance-e2e.md#что-сделать) — шаг 1, «Менеджер (сессия) массово архивирует 20 сделок по фильтру»
- Риски и пробелы test-ов: тест не проверяет, что менеджер seed без этого права получает отказ. Это проверяют тесты прав массовых операций.

## 3. Ровно 20 сделок по фильтру — по метке прогона

Code: `apps/api/src/acceptance/crm-history.acceptance.test.ts:418-427` · key lines: 421, 422
```ts
      const job = await json<BulkJobSummary>(
        await manager.api('POST', '/v1/bulk-jobs', {
          body: {
            action: 'deals.archive',
            selection: { filter: { and: [{ field: 'title', op: 'contains', value: TAG }] } },
            params: {},
          },
        }),
        202,
      )
```
- Что делает: массовый архив выбирает сделки фильтром «Назва містить <метка>». Перед этим менеджер создаёт 20 сделок с этой случайной меткой в названии.
- Почему здесь: тикет требует «по фильтру» ровно 20 сделок, а число сделок менеджера в seed и их состояние зависят от плана seed. Метка прогона делает выбор точным и не зависит от того, что seed сделал с другими сделками.
- Без него: число сделок в операции плавало бы вместе с seed, и проверка «повернеться 19, пропущено 1» стала бы хрупкой.
- Требование: [Что сделать](../issues/10-acceptance-e2e.md#что-сделать) — шаги 1 и 3
- Риски и пробелы test-ов: сделки массовой операции выдуманные, не из seed. Сделки seed участвуют только в шаге 8.

## 4. «Одно operation.undone» — после конца всех доставок

Code: `apps/api/src/acceptance/crm-history.acceptance.test.ts:225-248` · key lines: 236, 241, 242, 244
```ts
  async function deliveredAll(undo: string): Promise<number> {
    let count = 0
    await until(async () => {
      const rows = await h.owner
        .selectFrom('webhook_event as e')
        .leftJoin('webhook_delivery as d', (join) =>
          join.onRef('d.event_id', '=', 'e.id').on('d.endpoint_id', '=', endpointId),
        )
        .select(['e.id', 'd.state'])
        .where('e.project_id', '=', projectId)
        .where('e.type', 'in', [...SUBSCRIBED])
        .where((eb) =>
          eb.or([
            sql<boolean>`e.body->'data'->>'undo_id' = ${undo}`,
            sql<boolean>`e.body->'data'->'reason'->>'undo_id' = ${undo}`,
          ]),
        )
        .execute()
      expect(rows.length).toBeGreaterThan(0)
      expect(rows.filter((r) => r.state !== 'succeeded')).toEqual([])
      count = rows.length
    })
    return count
  }
```
- Что делает: ждёт, пока у каждого события отката в журнале событий (с `reason.undo_id` или `operation.undone` этого отката) появится доставка на тестовый вебхук в состоянии `succeeded`. Возвращает число таких событий. Тест сверяет с ним число полученных приёмником и только после этого проверяет, что `operation.undone` одно.
- Почему здесь: ранняя проверка тикета нашла, что «ровно одно» проверялось внутри ожидания и проходило уже на первом пришедшем событии. Второе событие пришло бы позже и осталось бы незамеченным.
- Без него: повторная отправка `operation.undone` (например, из второй транзакции отката) прошла бы тест.
- Требование: [Что сделать](../issues/10-acceptance-e2e.md#что-сделать) — шаги 5 и 9, «одно `operation.undone`»
- Риски и пробелы test-ов: событие, которое CRM вообще не записала в журнал, ожидание не ждёт. Его отсутствие ловят проверки состава событий выше по шагу.

## 5. Отступление шага 8: человек правит запись, созданную ключом

Code: `apps/api/src/acceptance/crm-history.acceptance.test.ts:691-701` · key lines: 694, 698, 699
```ts
      // Администратор руками переводит вторую сделку дальше и правит фамилию контакта созданной
      // ключом сделки.
      const moved = await json<KeyDeal>(
        await admin.api('POST', `/v1/deals/${keyDeals[1]}/stage`, { body: { stageId: stages[2] } }),
      )
      expect(moved.stageId).toBe(stages[2])
      await json(
        await admin.api('PATCH', `/v1/contacts/${createdDeal.primaryContactId}`, {
          body: { lastName: `Виправлений ${TAG}` },
        }),
      )
```
- Что делает: кроме правки этапа второй сделки (как в сценарии), администратор правит фамилию контакта, которого ключ создал вместе со сделкой. Откат ключа за период должен оставить этот контакт («змінено після створення»), а сделку и заметку убрать в корзину. Поэтому итог — 3/2.
- Почему здесь: пункт 3 «Done when» требует, чтобы шаг 9 краснел, если откат ключа удаляет запись, изменённую после создания. В исходном сценарии люди не правят ни одну созданную ключом запись, и такой мутант прошёл бы. Отступление описано в «Результат» тикета; оркестратор его принял.
- Без него: мутант `if (edit && false)` в `apps/api/src/history/undo/engine.ts:521` оставлял бы шаг 9 зелёным.
- Требование: [Done when](../issues/10-acceptance-e2e.md#done-when) — пункт 3
- Риски и пробелы test-ов: правило «человек правил — не трогаем» проверено на контакте. Для сделки (заметки и файлы человека) его проверяют тесты тикета 05.

## 6. Автоматизация — настоящий HTTP с одним ключом

Code: `apps/api/src/acceptance/history-automation.ts:79-100` · key lines: 82, 92, 98
```ts
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${secret}`,
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: JSON.parse(text) as T | KeyProblem }
  }
  return {
    createDeal: (input) => send('/v1/deals', input),
    addNote: (dealId, text) => send(`/v1/deals/${dealId}/notes`, { text }),
    moveStage: (dealId, stageId) =>
      send(
        `/v1/deals/${dealId}/stage`,
        { stageId },
        { 'idempotency-key': `n8n-stage-${dealId}-${++counter}` },
      ),
  }
```
- Что делает: запросы ключа идут по сети (`fetch`) на API, поднятый тестом на `127.0.0.1`, или на прокси стенда e2e. Заголовки — только `Authorization` и `Content-Type`, у смены этапа — ещё `Idempotency-Key`, как у повторяемого узла n8n. Код и тело ответа возвращаются как есть.
- Почему здесь: тикет требует «HTTP-клиент внутри теста, который ходит ключом API, как n8n». Модуль общий для автотеста и e2e, как `intake-source.ts` в приёмке crm-intake.
- Без него: запросы ключа шли бы через `app.request` с cookie или заголовками сессии, и операции ключа (`api_key_request`) могли бы записаться не так, как от внешней автоматизации.
- Требование: [Что сделать](../issues/10-acceptance-e2e.md#что-сделать)
- Риски и пробелы test-ов: повтор запроса с тем же `Idempotency-Key` сценарий не делает. Повторы проверяют тесты crm-api/02 и тикета 01.

## 7. e2e: «Скасувати» в окне операции после ручной правки

Code: `e2e/crm-history-acceptance.spec.ts:148-169` · key lines: 148, 151, 166, 168
```ts
      const undo = bulk.getByRole('button', { name: 'Скасувати', exact: true })
      await expect(undo).toBeVisible()

      // Шаг 2, пока окно открыто: менеджер руками снимает архив с одной сделки и архивирует
      // снова, другой сделке меняет этап.
      const [edited = '', staged = ''] = bulkDeals
      for (const step of ['unarchive', 'archive']) {
        await json(
          await manager.request.post(`/api/v1/deals/${edited}/${step}`, { headers: headers() }),
        )
      }
      await json(
        await manager.request.post(`/api/v1/deals/${staged}/stage`, {
          headers: headers(),
          data: { stageId: stages[1] },
        }),
      )

      await undo.click()
      const dialog = manager.getByRole('dialog', { name: 'Скасувати: Архівування угод' })
      await expect(
        dialog.getByText(`Повернеться записів: ${BULK_SIZE - 1}. Пропущено: 1.`),
```
- Что делает: после завершения массовой операции окно показывает «Скасувати». Ручные правки шага 2 делаются запросами API, пока окно открыто. Затем «Скасувати» в этом же окне открывает предпросмотр 19/1, а после подтверждения — прогресс и отчёт.
- Почему здесь: тикет просит на экранах «Скасувати» в окне массовой операции и отчёт (шаги 1–4). После закрытия окна кнопки в нём больше нет, поэтому правки идут, пока окно открыто.
- Без него: e2e проверил бы «Скасувати» только из «Історія операцій», а кнопку окна операции — нет.
- Требование: [Что сделать](../issues/10-acceptance-e2e.md#что-сделать) — «Короткий прогон экранов на Playwright»
- Риски и пробелы test-ов: ручные правки шага 2 в e2e сделаны запросами, а не через карточку сделки. Экраны карточки проверяют e2e эпика crm-deals.

## 8. Что сознательно не меняли

Код приложения, seed и задание CI не менялись. Сценарий прошёл на `main` без правок. Право «Масові операції» для роли «Менеджер» в seed не добавляли: так решил оркестратор, а для ручного прохода в «Результат» записан шаг на экране ролей. В e2e сделки для смены этапа ключом создаёт администратор: на стенде e2e сделки seed могли трогать операции seed.

## 9. Как проверено

`pnpm vitest run apps/api/src/acceptance/crm-history.acceptance.test.ts` — exit 0, 10 тестов. Два мутанта в `apps/api/src/history/undo/engine.ts`, по одному прогону:
- мутант «нет проверки правок после операции» — exit 1, красные шаги 3, 4, 5 и 9;
- мутант «удаляется запись, изменённая после создания» — exit 1, красный только шаг 9.

`pnpm exec playwright test --project crm-history` — exit 0, 4 теста. `pnpm e2e` — exit 0. `gate fast` — exit 0.

## Проверить себя

1. Почему второй менеджер в шаге 7 тоже получает право «Масові операції», хотя операцию не запускает?
   - Ответ: иначе его `403` означал бы «нет права», а не «не инициатор»; с правом отказ проверяет именно правило «откатывает инициатор или администратор».
   - Строки: `apps/api/src/acceptance/crm-history.acceptance.test.ts:359-372`
2. Зачем ждать, пока доставки станут `succeeded`, если приёмник уже получил одно `operation.undone`?
   - Ответ: «ровно одно» внутри ожидания проходит на первом событии; лишнее событие пришло бы позже. Проверка после конца всех доставок отката ловит и второе.
   - Строки: `apps/api/src/acceptance/crm-history.acceptance.test.ts:225-248`
3. Что сделало бы шаг 9 бесполезным против мутанта «удалять созданное и изменённое человеком»?
   - Ответ: сценарий без правки человеком записи, созданной ключом. Поэтому администратор правит фамилию созданного контакта, и отчёт ждёт его как «змінено після створення».
   - Строки: `apps/api/src/acceptance/crm-history.acceptance.test.ts:691-701`

## 10. Что нашёл review и что осталось

> VERIFIED
> Consider: none
> Noted: none
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 54208
> could not verify: `pnpm verify` целиком локально не запускал — его покрывают зелёный `gate fast` (lint и typecheck) и зелёное задание CI «verify и build» на head a6d8635; первый мутант (`engine.ts:548`) не повторял, второй (`engine.ts:521`) на копии — exit 1, красный только шаг 9.
