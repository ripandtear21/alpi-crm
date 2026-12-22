# Code story — crm-pipedrive-look 78: Ответственный передаёт свою сделку любому активному участнику проекта

Kind: pr · Epic: crm-pipedrive-look · Ticket: 78 · PR: - · Language: ru

## 1. Что было не так

В Pipedrive ответственный всегда может передать свою сделку. Здесь любая смена ответственного требовала права «передача сделок», а новый ответственный должен был входить в охват изменения. У менеджера нет ни того, ни другого: свою сделку он передать не мог.
- Требование: [Что сделать](../issues/78-manager-transfers-own-deal.md#что-сделать)

## 2. Правило «своя сделка»

Code: `apps/api/src/deals/deals.ts:361-377` · key lines: 363, 364, 370
```ts
  const takesForSelf = requested === ctx.actorId && (current === undefined || current === null)
  // current !== null: у ключа и у сделки очереди null одинаковый, а своей она от этого не станет.
  const givesOwn = requested !== null && current !== null && current === ctx.actorId
  if (!takesForSelf && !givesOwn) {
    if (!hasStandalone(ctx.permissions, 'transfer_deals')) return refuse(403, 'PERMISSION_DENIED')
    if (!ownerAllowed(requested, ctx.scope.write, ctx.viewer)) {
      return refuse(403, 'PERMISSION_DENIED')
    }
  }
  if (requested === null) return ok(null)
  const member = await ctx.db
    .selectFrom('project_member')
    .select('user_id')
    .where('user_id', '=', requested)
    .where('disabled_at', 'is', null)
    .executeTakeFirst()
  return member ? ok(requested) : refuse(422, 'OWNER_NOT_MEMBER')
```
- Что делает: сделку, за которую отвечает сам пользователь, пропускает мимо права «передача сделок» и охвата. Новый ответственный всё равно должен быть действующим участником проекта.
- Почему здесь: тикет называет `resolveOwner`. Через неё идут создание, `PUT` и действие `owner`, а массовые операции и откат — нет.
- Без него: менеджер получает 403 на свою сделку. Без проверки `current !== null` ключ API без права раздавал бы сделки общей очереди: у ключа и у очереди одинаковый `null`.
- Требование: [Что сделать, п. 1 и 3](../issues/78-manager-transfers-own-deal.md#что-сделать)
- Риски и пробелы test-ов: менеджер может взять сделку очереди и сразу передать её. Это следствие двух правил, вынесено владельцу в «Результат».

## 3. Проверка и запись по одной строке

Code: `apps/api/src/deals/store.ts:392-398` · key lines: 393
```ts
  if (!UUID.test(id)) return refuse(404, 'DEAL_NOT_FOUND')
  const row = await findDeal(ctx, id, ctx.scope.read, true)
  if (!row || (row.deleted_at !== null && !inTrash)) return refuse(404, 'DEAL_NOT_FOUND')
  if (!ownerAllowed(row.owner_id, ctx.scope.write, ctx.viewer)) {
    return refuse(403, 'PERMISSION_DENIED')
  }
  return ok(row)
```
- Что делает: читает сделку с блокировкой до конца транзакции. Запрос, который ждал чужую передачу, после ожидания видит уже нового ответственного.
- Почему здесь: код прежний, показан как основание. Оба пути смены ответственного берут `current` отсюда.
- Без него: прежний ответственный успел бы проверить «сделка моя» по старой строке и перезаписать чужую передачу. Мутант без блокировки красный.
- Требование: [Что сделать, п. 4](../issues/78-manager-transfers-own-deal.md#что-сделать)
- Риски и пробелы test-ов: тест держит строку другой транзакцией и проверяет три роли: сделка ушла из охвата, видна, доступна для изменения.

## 4. Кого предложить

Code: `apps/api/src/deals/board.ts:1324-1333` · key lines: 1324, 1330
```ts
  if (mode === 'write' && !can(ctx.permissions, 'deals', 'edit')) return []
  let query = ctx.db
    .selectFrom('project_member as m')
    .innerJoin('user as u', 'u.id', 'm.user_id')
    .select(['u.id', 'u.name'])
    .where('m.disabled_at', 'is', null)
  if (mode === 'filter') {
    query = query.where(ownerInScope(sql.ref('m.user_id'), ctx.scope.read, ctx.viewer))
  }
  return query.orderBy('u.name').orderBy('u.id').execute()
```
- Что делает: `write` отдаёт всех действующих участников проекта, `filter` — прежний список по охвату чтения. В обоих только id и имя. Участники другого проекта не попадают: таблица под row-level security.
- Почему здесь: тикет называет `dealOwners` и образец — два списка `GET /v1/tasks/owners`.
- Без него: либо менеджер видит в меню только себя, либо фильтр «Власники» расширяется на весь проект.
- Требование: [Что сделать, п. 6](../issues/78-manager-transfers-own-deal.md#что-сделать)
- Риски и пробелы test-ов: имена всех участников видит каждая роль с правом «сделки: изменять». То же уже отдаёт список ответственных задач.

## 5. Кнопки совпадают с сервером

Code: `apps/web/src/routes/deals/$dealId/deal-rights.ts:41-47` · key lines: 41, 46
```ts
  const own = edit && deal.ownerId === userId
  const release = edit && hasStandalone(permissions, 'transfer_deals')
  return {
    edit,
    transfer: own || release,
    transferToAnyone: own,
    release,
```
- Что делает: разделяет три вещи: можно ли сменить ответственного, можно ли выбрать любого участника и можно ли вернуть сделку в очередь.
- Почему здесь: файл назван в тикете. Права отсюда берут карточка, боковая панель и ячейка списка.
- Без него: меню показывало бы менеджеру «Загальна черга», на которую сервер отвечает 403.
- Требование: [Что сделать, п. 6](../issues/78-manager-transfers-own-deal.md#что-сделать)
- Риски и пробелы test-ов: для охвата «команда» клиент не знает состава команд и показывает меню у любой видимой чужой сделки, как и раньше. Решает сервер.

## 6. Сделка ушла из охвата

Code: `apps/web/src/routes/deals/$dealId/deal-card-page.tsx:318-333` · key lines: 324, 327, 332
```tsx
  async function transfer(ownerId: string | null, name: string) {
    let gone = false
    const failure = await act(async () => {
      const changed = await api.update(projectId, dealId, { ownerId })
      // Видна ли ещё сделка, знает сервер: состава команд у клиента нет.
      try {
        await api.deal(projectId, dealId)
        setHanded(null)
      } catch (error) {
        gone = isMissing(error)
        setHanded({ to: name, gone })
      }
      return changed
    })
    if (gone) dropDealCache(queryClient, projectId, dealId, primaryContactId)
    return failure
```
- Что делает: после успешной передачи один раз читает сделку. Ответ 404 — вместо карточки сообщение, а ответы о сделке убираются из кэша. Нет ответа — карточка остаётся, сообщение покажет следующий ответ 404.
- Почему здесь: файл назван в тикете, экран общий для страницы и панели канбана. Видна ли сделка, знает только сервер.
- Без него: следующий запрос получил бы 404, и удачная передача выглядела бы как «немає доступу».
- Требование: [Что сделать, п. 5](../issues/78-manager-transfers-own-deal.md#что-сделать)
- Риски и пробелы test-ов: лишний запрос сделки уходит при каждой передаче, и когда сделка остаётся видимой.

## 7. Ячейка списка

Code: `apps/web/src/routes/deals/list/inline-cell.tsx:474-479` · key lines: 475
```tsx
          const ownerId = asText(draft) === '' ? null : asText(draft)
          await updateDeal(row, { ownerId })
          const name = choices.find((owner) => owner.id === ownerId)?.name
          if (rights.transferToAnyone && name !== undefined) {
            onTransferred(t('inline.transferred', { title: row.title, name }))
          }
```
- Что делает: сохраняет нового ответственного, перечитывает список и пишет над ним, кому передана своя сделка.
- Почему здесь: файл назван в тикете. Текст показывает `list-view.tsx`: его в списке файлов тикета нет, там добавлена одна строка.
- Без него: строка молча исчезла бы.
- Требование: [Что сделать, п. 5](../issues/78-manager-transfers-own-deal.md#что-сделать)
- Риски и пробелы test-ов: сообщение появляется и тогда, когда строка осталась в списке. После Enter фокус некуда вернуть, если строка исчезла.

## 8. Что сознательно не меняли

- Шаблоны ролей, право «передача сделок», миграции, массовую передачу, передачу всех сделок сотрудника и откат.
- Охват задач: задачи сделки остаются у прежнего ответственного, новый их не видит. Разрыв назван в «Результате».
- Окно новой сделки: создать сделку сразу на коллегу по-прежнему нельзя.

## 9. Как проверено

- Новый тест сервера до правки был красным на передаче своей сделки и на новом списке людей. После — пять прогонов подряд, exit 0. Тесты интерфейса — тоже по пять.
- Мутанты в копии дерева: 8 на сервере и 9 в интерфейсе. Один сначала выжил, тест усилен, теперь все красные.
- `gate fast` (линтер и типы): exit 0.
- Стенд e2e в Chromium, менеджер из сида: меню и передача из карточки, панели и ячейки. Из отказов — только ожидаемый 404 проверочного чтения.

## Проверить себя

1. Почему мало условия «нынешний ответственный равен вошедшему»?
   - Ответ: у ключа API вошедшего нет, а у сделки очереди нет ответственного. Оба значения — `null`, и ключ без права раздавал бы очередь.
   - Строки: `apps/api/src/deals/deals.ts:361-377`
2. Почему прежний ответственный не перезапишет передачу, которая идёт в ту же секунду?
   - Ответ: его запрос ждёт блокировку строки и после ожидания читает нового ответственного. Сделка либо вне охвата, либо уже не своя.
   - Строки: `apps/api/src/deals/store.ts:392-398`
3. Почему карточка после передачи читает сделку ещё раз, хотя ответ передачи уже содержит её?
   - Ответ: ответ передачи успешен и тогда, когда сделка ушла из охвата. Видна ли она дальше, показывает только новое чтение.
   - Строки: `apps/web/src/routes/deals/$dealId/deal-card-page.tsx:318-333`
