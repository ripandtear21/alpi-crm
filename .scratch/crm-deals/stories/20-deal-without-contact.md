# Code story — crm-deals 20: Сделка без контакта: база и API

Kind: pr · Epic: crm-deals · Ticket: 20 · PR: - · Language: ru

## 1. Что было не так

У сделки обязательно был контакт. Сделку на компанию или только с названием создать было нельзя, а загрузка из Pipedrive придумывала ложных людей. Контакт удалялся только вместе со своими сделками. Теперь контакт необязателен, а при удалении контакта выбирают, что станет со сделками.
- Требование: [Что сделать](../issues/20-deal-without-contact.md#что-сделать)

## 2. База: пустой контакт и память о нём

Code: `packages/db/migrations/0077_deal_without_contact.ts:18-31` · key lines: 21, 22, 24
```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table deal
      alter column primary_contact_id drop not null,
      add column trashed_contact_id uuid,
      add constraint deal_trashed_contact_fkey foreign key (project_id, trashed_contact_id)
        references contact (project_id, id) on delete set null (trashed_contact_id)
  `.execute(db)
  await sql`
    create index deal_trashed_contact_idx on deal (project_id, trashed_contact_id)
      where trashed_contact_id is not null
  `.execute(db)
  await sql`grant update (trashed_contact_id) on deal to alpi_app`.execute(db)
}
```
- Что делает: снимает обязательность основного контакта и добавляет ссылку на контакт, который ушёл в корзину, а сделка осталась.
- Почему здесь: пункт 1 тикета: таблица не переписывается, у сделки запоминается удалённый контакт. Составной ключ вместе с проектом — как у основного контакта.
- Без него: восстановление контакта не знало бы, каким сделкам его вернуть.
- Требование: [Что сделать](../issues/20-deal-without-contact.md#что-сделать)
- Риски и пробелы test-ов: откат отказывает, если такие сделки есть; отказ и чистый откат проверены в `packages/db/src/deal-without-contact.test.ts`.

## 3. Что пользователь вправе сделать со сделками

Code: `apps/api/src/deals/dependents.ts:83-94` · key lines: 88, 91, 92
```ts
function dealsChoices(
  actor: DependentsActor,
  deals: readonly { owner_id: string | null }[],
): readonly DealsChoice[] {
  if (deals.length === 0) return DEALS_CHOICES
  const editable =
    can(actor.permissions, 'deals', 'edit') && deals.every((d) => writable(actor, d.owner_id))
  return [
    ...(editable ? ['keep' as const] : []),
    ...(deletable(actor, deals) ? ['trash' as const] : []),
  ]
}
```
- Что делает: даёт список доступных вариантов: оставить — с правом изменять сделки, удалить вместе — с правом удалять. Оба — только если все сделки контакта в охвате изменения.
- Почему здесь: пункт 4 тикета сохраняет прежнее правило о сделках вне доступа. Деление прав по вариантам — решение исполнителя, оно в «Результате».
- Без него: удаление контакта сняло бы его с чужой сделки.
- Требование: [Что сделать](../issues/20-deal-without-contact.md#что-сделать)
- Риски и пробелы test-ов: обе роли и сделка вне охвата — в `apps/api/src/deals/without-contact.test.ts`.

## 4. Удаление контакта: вопрос, отказ или действие

Code: `apps/api/src/contacts/contacts.ts:938-944` · key lines: 940, 942
```ts
  const { records, choices } = found.value
  if (records.length > 0) {
    if (decision && !choices.includes(decision.deals)) return refuse(403, 'PERMISSION_DENIED')
    if (!decision || (decision.deals === 'trash' && !confirmed(records, decision.ids))) {
      return refuse(409, 'CONTACT_HAS_DEALS', { deals: dealRefs(records), choices })
    }
  }
```
- Что делает: сюда доходит запрос, у которого есть хотя бы один вариант (иначе раньше 403 без названий сделок, `removable`). На выбранный вариант нет права — 403. Варианта в запросе нет или список сделок сменился — 409 со сделками и вариантами.
- Почему здесь: пункт 4 тикета: запрос без выбора по-прежнему получает отказ, и в нём названы оба варианта.
- Без него: сделки либо терялись бы, либо молча оставались без контакта.
- Требование: [Что сделать](../issues/20-deal-without-contact.md#что-сделать)
- Риски и пробелы test-ов: нынешнее окно удаления шлёт только `confirm`; что это значит «вместе», проверено тестом API, а само окно — прежними тестами.

## 5. Восстановление возвращает контакт сделкам

Code: `apps/api/src/deals/dependents.ts:113-143` · key lines: 118, 120, 139
```ts
async function giveContactBack(actor: DependentsActor, contactId: string): Promise<number> {
  const back = await actor.db
    .updateTable('deal')
    .set({ primary_contact_id: contactId, updated_at: sql`now()` })
    .where('trashed_contact_id', '=', contactId)
    .where('primary_contact_id', 'is', null)
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('deal_participant as p')
            .select('p.id')
            .whereRef('p.deal_id', '=', 'deal.id')
            .where('p.contact_id', '=', contactId),
        ),
      ),
    )
    .returning(['id', 'merged_into_id'])
    .execute()
  for (const { id } of back) {
    await recordChanges(actor, { type: 'deal', id }, [
      { field: 'primaryContactId', before: null, after: contactId },
    ])
  }
  await actor.db
    .updateTable('deal')
    .set({ trashed_contact_id: null })
    .where('trashed_contact_id', '=', contactId)
    .execute()
  return back.filter((deal) => deal.merged_into_id === null).length
}
```
- Что делает: ставит контакт обратно туда, где его помнят и где основного контакта нет, и стирает память у всех. Скрытая слиянием сделка тоже получает контакт, но в счёт не идёт.
- Почему здесь: пункт 4 тикета: вернуть, если за это время не поставили другой контакт. Условие про участника нужно потому, что один человек не бывает в сделке и основным, и участником.
- Без него: восстановление затёрло бы контакт, который выбрал человек.
- Требование: [Что сделать](../issues/20-deal-without-contact.md#что-сделать)
- Риски и пробелы test-ов: замена, снятие руками и «стал участником» проверены в `apps/api/src/deals/without-contact.test.ts`.

## 6. Кто видит контакт в корзине

Code: `apps/api/src/contacts/scope.ts:60-73` · key lines: 62, 70, 71
```ts
  const kept = sql<SqlBool>`exists (
    select 1 from deal d
    where d.trashed_contact_id = contact.id and d.primary_contact_id is null
      and d.merged_into_id is null and ${dealInScope(sql.ref('d.owner_id'), scope, viewer)}
  )`
  const live = sql<SqlBool>`d.deleted_at is null`
  const together = sql<SqlBool>`d.deleted_at = contact.deleted_at`
  return eb.or([
    primary(live),
    participant(live),
    sql<SqlBool>`(contact.deleted_at is not null
      and (${primary(together)} or ${participant(together)} or ${kept}))`,
  ])
}
```
- Что делает: сделка, оставшаяся без контакта, открывает его, только пока он в корзине.
- Почему здесь: пункт 9 тикета: сделка без контакта контактов не открывает. Исключение для корзины — решение исполнителя: иначе удаливший не смог бы вернуть контакт.
- Без него: менеджер удалил бы контакт и больше его не увидел.
- Требование: [Что сделать](../issues/20-deal-without-contact.md#что-сделать)
- Риски и пробелы test-ов: если сделку передали, контакт в корзине увидит новый ответственный.

## 7. Очистка корзины не ждёт сделок

Code: `apps/api/src/trash/purgers.ts:104-124` · key lines: 104, 119, 122
```ts
    const expired = locked.filter((row) => row.deleted_at !== null && row.deleted_at < cutoff)
    const ids = expired.map((row) => row.id)
    if (ids.length === 0) return 0
    // Сделки блокируются по id одним запросом, как в deals/dependents.ts (purge): и те, что
    // контакт помнят, — их обновит внешний ключ.
    const deals = await trx
      .selectFrom('deal')
      .select(['id', 'primary_contact_id'])
      .where((eb) =>
        eb.or([eb('primary_contact_id', 'in', ids), eb('trashed_contact_id', 'in', ids)]),
      )
      .orderBy('id')
      .forUpdate()
      .execute()
    for (const contact of expired) {
      await detachContact(
        { db: trx, projectId: contact.project_id, actorId: null },
        contact.id,
        deals.filter((deal) => deal.primary_contact_id === contact.id).map((deal) => deal.id),
      )
    }
```
- Что делает: берёт только контакты, которые после ожидания блокировки всё ещё в корзине и просрочены, и до стирания убирает их из сделок, где они основные, с записью в историю.
- Почему здесь: пункт 4 тикета: контакт, у которого остались сделки, корзину не держит.
- Без него: стирание упёрлось бы в ссылку сделки, и контакт лежал бы в корзине вечно. Без проверки отметки восстановленный за это время контакт сорвал бы очистку проекта.
- Требование: [Что сделать](../issues/20-deal-without-contact.md#что-сделать)
- Риски и пробелы test-ов: порядок блокировок «контакт, потом сделка» и восстановление во время ожидания проверены в `apps/api/src/merge/lock-order.test.ts`.

## 8. Фильтр «порожньо» по полю контакта

Code: `apps/api/src/filters/compile.ts:920-922` · key lines: 920, 921
```ts
    if (condition.op === 'empty' && entity === 'deals' && contactsVisible(viewer)) {
      return sql<SqlBool>`(deal.primary_contact_id is null or ${inScope('empty')})`
    }
```
- Что делает: находит и сделки без контакта, но только у того, кто вправе смотреть контакты.
- Почему здесь: пункт 5 тикета. Условие о праве — чтобы фильтр не отвечал на вопросы о контактах тому, кому они закрыты.
- Без него: сделка без контакта не нашлась бы ни по «пусто», ни по «не пусто».
- Требование: [Что сделать](../issues/20-deal-without-contact.md#что-сделать)
- Риски и пробелы test-ов: контакт вне охвата не отвечает ни одним условием, как и раньше.

## 9. Слияние: пустой контакт берётся из второй сделки

Code: `apps/api/src/merge/deal-registry.ts:336-354` · key lines: 341, 349
```ts
    if (survivor.primary_contact_id === null) {
      // Он станет основным оставшейся (FIELDS): участником той же сделки быть уже не может.
      const was = present.find((p) => p.contact_id === primary)
      if (was) {
        items.push(
          moved('survivor_participant', {
            itemId: was.id,
            value: { contactId: primary, role: was.role } satisfies DroppedParticipant,
          }),
        )
      }
    } else if (!taken.has(primary)) {
      items.push(
        moved('primary_participant', {
          itemId: randomUUID(),
          value: { contactId: primary } satisfies MovedPrimary,
        }),
      )
    }
```
- Что делает: если контакт второй сделки уже участник оставшейся, это участие запоминается и снимается; иначе, когда у оставшейся есть свой контакт, он становится участником.
- Почему здесь: пункт 6 тикета: пустой контакт берётся из второй, откат возвращает пусто.
- Без него: один человек оказался бы в сделке и основным, и участником.
- Требование: [Что сделать](../issues/20-deal-without-contact.md#что-сделать)
- Риски и пробелы test-ов: откат с ролью участника и случай, когда этот человек потом слит в другой контакт, проверены в `apps/api/src/merge/deal-merge.test.ts`.

## 10. Что сознательно не меняли

Загрузка из Pipedrive по-прежнему ставит контакт-заглушку: её убирает crm-pipedrive-sync/35. Заявка всегда создаёт контакт. Экраны выбора — в crm-deals/21, здесь только защита от пустого контакта. Событий о смене контакта нет.
- Требование: [Что не менять](../issues/20-deal-without-contact.md#что-не-менять)

## 11. Как проверено

- `pnpm vitest run packages/db` — код 0.
- `pnpm vitest run apps/api/src/deals apps/api/src/contacts apps/api/src/trash apps/api/src/merge apps/api/src/search apps/api/src/history` — код 0.
- Время и планы на 220 000 сделок — в «Результате» тикета.
- Полный набор тестов и e2e выполняет CI.

## Проверить себя

1. Контакт удалили, сделку оставили, потом ей поставили другой контакт и сняли его. Вернётся ли прежний при восстановлении?
   - Ответ: нет. Любой выбор контакта руками стирает память, и сделка остаётся без контакта — так решил человек.
   - Строки: `apps/api/src/deals/dependents.ts:113-143`
2. У контакта две сделки, одна — чужая и вне охвата. Что увидит менеджер, который удаляет контакт?
   - Ответ: 403 без названий и id сделок. Вариантов нет, если хотя бы одна сделка вне охвата изменения.
   - Строки: `apps/api/src/deals/dependents.ts:83-94`
3. Почему оставшаяся без контакта сделка открывает контакт в корзине, но не живой?
   - Ответ: условие требует отметки об удалении у контакта. Она нужна только для восстановления, живой контакт открывают прежние правила.
   - Строки: `apps/api/src/contacts/scope.ts:60-73`

## 12. Что нашёл review и что осталось

> VERIFIED
>
> PR #483, узкая перепроверка головы dde262b9: все семь пунктов первого круга закрыты, каждая правка держится тестом.
>
> Act on: none
> CI: прогон 51518780649 на 5530ea5b — зелёный.
>
> Could not verify: планы запросов на большой базе и время миграции
> Consider: `apps/api/src/deals/dependents.ts:150` — счёт возвращённых сделок включает сделку, удалённую отдельно (low); вынесено в тикет crm-deals/27
> Noted: ночная очистка может остановиться на цепочке слитых контактов — было до ветки, тикет crm-deals/27
> Dismissed: none
> Review depth: low — узкая перепроверка, scale 2026-12
> Review tokens: 97986

Code: `apps/api/src/deals/dependents.ts:150-150` · key lines: 150

```ts
    await actor.db
```
