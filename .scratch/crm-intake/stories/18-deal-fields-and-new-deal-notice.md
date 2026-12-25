# Code story — crm-intake 18: Заявка: поля сделки из анкеты и уведомление о новой сделке клиента

Kind: pr · Epic: crm-intake · Ticket: 18 · PR: - · Language: ru

## 1. Что было не так

Значение из анкеты можно было направить только в своё поле сделки: сумму, дату закрытия, метки и организацию менеджер переносил руками. И если заявка клиента создавала новую сделку, ответственный его прежней открытой сделки об этом не узнавал.
- Требование: [Что сделать](../issues/18-deal-fields-and-new-deal-notice.md#что-сделать)

## 2. Кто может направить поле

Code: `apps/api/src/intake/sources.ts:401-403` · key lines: 401, 402
```ts
  if (input.some((item) => 'target' in item && !mapsIntakeTarget(permissions, item.target))) {
    return refuse(403, 'PERMISSION_DENIED')
  }
```
- Что делает: новое соответствие с полем самой сделки принимает только от роли, которая пишет туда и руками. Организации нужно ещё право создавать организации.
- Почему здесь: тикет оставляет настройку тому, кто настраивает источник. Второе условие — то же правило, что у своих полей (crm-intake/16), его подтвердила управляющая сессия.
- Без него: человек без права менять сделки записал бы в них через источник.
- Требование: [Что не менять](../issues/18-deal-fields-and-new-deal-notice.md#что-не-менять)
- Риски и пробелы test-ов: прежние соответствия сохраняются по id и права не требуют. Роль, у которой право забрали, оставить их может, а изменить — нет.

## 3. Сумма

Code: `apps/api/src/intake/deal-targets.ts:147-152` · key lines: 147, 148, 149, 151
```ts
        if (amountTaken || fill.amount !== undefined) break
        const currency = mapping.currency ?? ''
        const input = fieldInput('money', moneyInput(value, currency), { timezone, currency })
        const money = checked('money', input)
        if (money.ok) fill.amount = money.value as FieldMoney
        else refuse(mapping, money.reason)
```
- Что делает: разбирает значение той же функцией, что поле «деньги». Валюта в значении не названа — берёт выбранную в настройке. Не разобрал — записывает причину для журнала.
- Почему здесь: пункты 2, 4 и 5 тикета. `amountTaken` — сумма уже указана или в сделке есть товары.
- Без него: повторная заявка меняла бы сумму, о которой менеджер уже договорился, или расходилась бы с товарами.
- Требование: [Что сделать](../issues/18-deal-fields-and-new-deal-notice.md#что-сделать)
- Риски и пробелы test-ов: у заполненного поля предупреждения нет: заявку видно и так. Это решение исполнителя.

## 4. Метки только из справочника

Code: `apps/api/src/intake/deal-targets.ts:164-172` · key lines: 164, 169, 170, 171
```ts
        const found = optionsOf(directory, value)
        if (!Array.isArray(found)) {
          refuse(mapping, 'type')
          break
        }
        if (found.some((id) => !labelIds.has(id))) refuse(mapping, 'unknown_label')
        for (const id of found) {
          if (labelIds.has(id) && !chosen.has(id)) chosen.set(id, mapping)
        }
```
- Что делает: ищет метки проекта по названию без учёта регистра. Незнакомая — причина в журнал, остальные ставятся.
- Почему здесь: пункт 3 тикета: новая метка сама не заводится.
- Без него: опечатка в анкете заводила бы метки-двойники или молча терялась.
- Требование: [Что сделать](../issues/18-deal-fields-and-new-deal-notice.md#что-сделать)
- Риски и пробелы test-ов: у своего поля-списка один неподошедший вариант отменяет все. У меток иначе: ставятся те, что нашлись.

## 5. Организация по точному названию

Code: `apps/api/src/organizations/organizations.ts:422-436` · key lines: 423, 435, 436
```ts
  const key = `organization_name:${projectId}:${name}`
  await sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(db)
  const found = await db
    .selectFrom('organization')
    .select('id')
    .where('project_id', '=', projectId)
    .where('name', '=', name)
    .where('deleted_at', 'is', null)
    .orderBy('id')
    .limit(2)
    .forKeyShare()
    .execute()
  if (found.length > 1) return null
  return found[0]?.id ?? (await insertOrganization(author, { name })).id
}
```
- Что делает: на время записи закрывает название от других заявок, ищет организацию. Одна — берёт её, ни одной — создаёт, несколько — не выбирает.
- Почему здесь: пункт 3 тикета и условие «две одинаковые заявки сразу не создают двух организаций». Код лежит рядом с созданием организации через API, вставка у них общая.
- Без него: две заявки в одну секунду создали бы две организации, и все следующие с этим названием не выбирали бы ни одной.
- Требование: [Готово, когда](../issues/18-deal-fields-and-new-deal-notice.md#done-when)
- Риски и пробелы test-ов: защищает заявки друг от друга. Человек, создающий ту же организацию на экране в ту же секунду, под это не попадает: одинаковые названия на экране разрешены.

## 6. Открытая сделка дополняется

Code: `apps/api/src/intake/deal-targets.ts:228-242` · key lines: 228, 239, 240, 242
```ts
  if (changesCustom(custom) || Object.keys(columns).length > 0) {
    await author.db
      .updateTable('deal')
      .set({
        ...columns,
        ...(changesCustom(custom) ? { custom: customUpdate(custom) } : {}),
        updated_at: sql`now()`,
      })
      .where('id', '=', deal.id)
      .execute()
    const changes = rowChanges(deal, await reloadDeal(author, deal.id))
    await recordChanges(author, { type: 'deal', id: deal.id }, changes)
    await finishCustom(author, { type: 'deal', id: deal.id }, custom, { history: true })
  }
  if (labels.added.length > 0) await writeDealLabels(author, deal.id, labels)
```
- Что делает: пишет пустые поля одной правкой, затем историю. Метки добавляет отдельно, со своей записью истории.
- Почему здесь: пункт 5 тикета. Что заполнять, решено раньше, под блокировкой сделки.
- Без него: в ленте не было бы видно, что сумму или организацию поставила заявка, а не человек.
- Требование: [Что сделать](../issues/18-deal-fields-and-new-deal-notice.md#что-сделать)
- Риски и пробелы test-ов: не записаны.

## 7. Кому сказать о новой сделке

Code: `apps/api/src/intake/process.ts:356-367` · key lines: 358, 359, 361, 362
```ts
  const rows = await openDeals(trx, contactId)
    .select(['id', 'owner_id'])
    .distinctOn('owner_id')
    .where('owner_id', 'is not', null)
    .orderBy('owner_id')
    .orderBy('updated_at', 'desc')
    .orderBy('id', 'desc')
    .execute()
  return rows.flatMap(({ id, owner_id }) =>
    owner_id === null ? [] : [{ ownerId: owner_id, openDealId: id }],
  )
}
```
- Что делает: берёт ответственных всех открытых сделок клиента, в любой воронке, каждого один раз.
- Почему здесь: пункты 7 и 8 тикета. Вызывается до вставки новой сделки: иначе она сама попала бы в список.
- Без него: два менеджера вели бы одного клиента и не знали друг о друге.
- Требование: [Что сделать](../issues/18-deal-fields-and-new-deal-notice.md#что-сделать)
- Риски и пробелы test-ов: отключённому ответственному уведомление не пишется — это прежняя проверка в `notifications.ts`.

## 8. Чужую сделку уведомление не называет

Code: `apps/api/src/notifications/routes.ts:274-276` · key lines: 274, 275, 276
```ts
    left join deal o on n.open_deal_id is not null and d.id is null
      and o.project_id = n.project_id and o.id = ${openDealNow('n')} and o.deleted_at is null
      and ${visible({ owner: sql.ref('o.owner_id'), pipeline: sql.ref('o.pipeline_id') })}
```
- Что делает: если новую сделку получатель видеть не может, подставляет его собственную открытую. Её слили — ту, в которую слили.
- Почему здесь: пункт 7 тикета. Право читается, когда человек открывает колокольчик, а не когда пришла заявка.
- Без него: менеджер увидел бы название чужой сделки или уведомление, которое никуда не ведёт.
- Требование: [Что сделать](../issues/18-deal-fields-and-new-deal-notice.md#что-сделать)
- Риски и пробелы test-ов: сам факт повторной заявки получатель узнаёт — этого и просит тикет.

## 9. Откат при уже поставленных метках

Code: `packages/db/migrations/0093_intake_deal_targets.ts:77-80` · key lines: 77, 78, 79
```ts
    update deal_label_link l set created_by = s.created_by
    from intake_source s
    where s.id = l.created_by_intake_source_id
  `.execute(db)
```
- Что делает: при откате метки от заявок остаются на сделках, а их автором становится тот, кто завёл источник.
- Почему здесь: у метки на сделке должен быть ровно один автор, это проверяет база. Источник как автор появился в этой миграции, после отката его записать некуда.
- Без него: откат либо остановился бы на первой такой метке, либо стёр бы их.
- Требование: [Готово, когда](../issues/18-deal-fields-and-new-deal-notice.md#done-when)
- Риски и пробелы test-ов: соответствия с полями самой сделки откат удаляет, после повторного наката их настраивают заново.

## 10. Что сознательно не меняли

- Источники без новых соответствий работают как раньше. Изменилось одно: заявка, создавшая новую сделку, теперь извещает ответственного открытой.
- Заявка, как и раньше, не проверяет обязательные поля сделки и организации.
- Товары из заявки не пишутся: причина — в «Результате» тикета.

## 11. Как проверено

- Локально ничего не запускалось: по поручению проверки идут на GitHub.
- Тесты: `deal-targets.test.ts`, `repeat-registration.test.ts`, `intake-deal-targets.test.ts`, `intake-sources-page.test.tsx`, `seed.test.ts`. Номер прогона, намеренные поломки и снимки — в «Результате» тикета.

## Проверить себя

1. В анкете написали «Ромашка», а в проекте две организации с таким названием. Что будет со сделкой?
   - Ответ: сделка создаётся без организации, в журнале источника — причина. Третья «Ромашка» не создаётся.
   - Строки: `apps/api/src/organizations/organizations.ts:422-436`
2. Клиент оставил заявку, и создалась новая сделка в воронке, которой прежний менеджер не видит. Что он увидит?
   - Ответ: «Повторна реєстрація клієнта» со ссылкой на его собственную открытую сделку. Ни названия новой, ни формы заявки в уведомлении нет.
   - Строки: `apps/api/src/notifications/routes.ts:274-276`
3. Почему ответственных ищут до того, как сделка создана?
   - Ответ: новая сделка тоже открыта и принадлежит тому же клиенту. После вставки её ответственный получил бы уведомление о собственной сделке.
   - Строки: `apps/api/src/intake/process.ts:356-367`
