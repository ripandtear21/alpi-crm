# Code story — crm-pipedrive-sync 09: Организации и контакты: копия в каждом проекте со сделками

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 09 · PR: - · Language: ru

## 1. Что было не так

Персоны и организации Pipedrive в CRM не попадали: синхронизация умела переносить пользователей, справочники и поля, но не сами контакты. Владелец решил: копия контакта и организации — в каждом проекте, где у них есть сделки; контакт без сделок — в ALPI (В8); ответственный Pipedrive — владелец записи CRM (ответ D и решение «как в Pipedrive»).
- Требование: [Что сделать](../issues/09-organizations-contacts.md#что-сделать)

## 2. В какие проекты идёт запись и где владельцу можно завести участие

Code: `apps/api/src/pipedrive-sync/contacts.ts:372-410` · key lines: 375, 396, 402, 409
```ts
  const targets = new Map<string, boolean>()
  const put = (projectId: string, addOwnerMember: boolean) =>
    targets.set(projectId, (targets.get(projectId) ?? false) || addOwnerMember)
  for (const projectId of (await linkedCopies(db, entity, pipedriveId)).keys()) {
    put(projectId, false)
  }
  let fallback: string | undefined
  const defaultProject = async () => {
    fallback ??= await defaultProjectId(db)
    return fallback
  }
  if (index) {
    const routes = new Map((await listRoutes(db)).map((r) => [r.pipedrivePipelineId, r.projectId]))
    const viaDeals = (pipelines: ReadonlySet<number> | undefined) => {
      const found = new Set<string>()
      for (const pipeline of pipelines ?? []) {
        const project = routes.get(pipeline)
        if (project) found.add(project)
      }
      return found
    }
    const own = viaDeals(
      entity === 'contact' ? index.persons.get(pipedriveId) : index.organizations.get(pipedriveId),
    )
    for (const projectId of own) put(projectId, true)
    if (entity === 'organization') {
      for (const person of index.organizationPersons.get(pipedriveId) ?? []) {
        const viaPerson = viaDeals(index.persons.get(person))
        // Персона без сделок — в проекте по умолчанию, и её организация — там же.
        for (const projectId of viaPerson.size > 0 ? viaPerson : [await defaultProject()]) {
          put(projectId, false)
        }
      }
    }
  }
  // Проект по умолчанию даёт право на участие, только когда запись больше никуда не попала: если
  // он уже в списке через персону или старую копию, участие там не заводится.
  if (targets.size === 0) put(await defaultProject(), true)
  return [...targets]
```

- Что делает: собирает проекты записи и для каждого — можно ли завести участие владельцу. Проекты сделок записи (указатель `indexDeals` из архива) — да. Проекты, где копия уже есть, и проекты, куда организация попала только через своих персон, — нет. Проект по умолчанию даёт право на участие, только когда запись больше никуда не попала.
- Почему здесь: тикет, п. 2 — `projectsOf(pdRecord)` «по маршруту воронок сделок из архива или из CRM»; п. 3 — запись в проекты `projectTargets`. Признак участия — находка ревью безопасности: новое участие менеджера даёт ему общую очередь сделок проекта (`apps/api/src/deals/scope.ts`). Организация в проектах персон и существующие копии в списке — решение без владельца (записано в «Результате» тикета).
- Без него: контакт без сделок никуда бы не попал, копия контакта во «Франче» осталась бы без организации, а менеджер «Франча» получил бы участие в ALPI через организацию, у которой там только персона без сделок.
- Требование: [Что сделать, п. 2, 3](../issues/09-organizations-contacts.md#что-сделать)
- Риски и пробелы test-ов: сделки только в воронке без маршрута дают ALPI. При опросе (без указателя) все копии — без права участия: смена ответственного на того, кто ещё не участник, оставит копию без владельца. Проекты и ссылки читаются на каждую запись (`shortcut:`).

## 3. Владелец там, где участие заводить нельзя

Code: `apps/api/src/pipedrive-sync/contacts.ts:494-506` · key lines: 495, 499, 506
```ts
  if (!addMember) {
    if (!user) return { ownerId: undefined, blocked: false }
    // Ссылка пользователя в проекте ведёт на другую учётную запись — тот же конфликт, что
    // ensureMember называет UNKNOWN_USER: владельца не меняем.
    const linked = await findLinked(trx, 'user', ownerPipedriveId)
    if (linked !== null && linked !== user.userId) return { ownerId: undefined, blocked: false }
    const member = await trx
      .selectFrom('project_member')
      .select('user_id')
      .where('project_id', '=', projectId)
      .where('user_id', '=', user.userId)
      .executeTakeFirst()
    return { ownerId: member ? user.userId : null, blocked: false }
```

- Что делает: в проекте без права участия владельцем ставится только уже существующий участник этого пользователя; не участник — копия без владельца и без проблемы. Ответственного нельзя сопоставить (нет учётной записи, конфликт ссылки) — `ownerId` не задан, и прежний владелец копии не меняется. В остальных проектах работает `ensureMember` (тикет 06): отключённый в Pipedrive — отключённым участником, `UNKNOWN_USER` блокирует копию. Копия без владельца получает его и при той же версии Pipedrive, когда в проекте появилось право на участие (`fillMissingOwner`, строка 728), — `updated_at` не меняется.
- Почему здесь: тикет, п. 1 — владелец через `ensureMember`; ограничение участия и сохранение прежнего владельца — находки ревью безопасности (сообщения координатора, «как сделано» записано в «Результате» тикета).
- Без него: синхронизация заводила бы участие менеджера в проекте, где у него нет ни одной сделки; копия, записанная без владельца, оставалась бы без него до следующего изменения в Pipedrive.
- Требование: [Что сделать, п. 1](../issues/09-organizations-contacts.md#что-сделать)
- Риски и пробелы test-ов: копия, которую заблокировал `UNKNOWN_USER`, остаётся старой до следующего изменения в Pipedrive, даже когда пользователя уже исправили.

## 4. Удаление в Pipedrive: корзина или только ссылка

Code: `apps/api/src/pipedrive-sync/contacts.ts:711-720` · key lines: 713, 716, 717, 718
```ts
  resolvePending(issues, entity, pd.pipedriveId, projectId)
  if (!row) return { id: null, outcome: 'skipped' }
  if (await unlinkMerged(trx, entity, row.id, pd.pipedriveId)) {
    return { id: row.id, outcome: 'unlinked' }
  }
  if (!isNewer(pd.updatedAt, row.updated_at)) return { id: row.id, outcome: 'unchanged' }
  await trashRow(trx, entity, row.id)
  await unlinkAbsorbed(trx, entity, row.id, pd.pipedriveId)
  await applySourceTimes(trx, entity, row.id, { updated_at: pd.updatedAt })
  return { id: row.id, outcome: 'trashed' }
```

- Что делает: основной id копии — тот, чей номер показывает карточка (`pipedriveIds`, тикет 03: самая ранняя ссылка; `unlinkMerged`, строки 642-652). Удалён перенесённый id (проигравший при объединении) — снимается только его ссылка (`unlinked`), копия победителя живая. Удалён основной id — более новое удаление кладёт копию в корзину, снимает ссылки перенесённых в неё id (`unlinkAbsorbed`, строка 658) и пишет `update_time` удаления в `updated_at`. `trashLinked` идёт по тому же правилу.
- Почему здесь: тикет, п. 3 и 5; spec, «Идемпотентность» («только если `update_time` новее») и «Конфликты». Правило основного id — находки расширенного ревью: ночная сверка тикета 16 удаляет id проигравшей. Снятие перенесённых ссылок — находка проверки отчёта: победителя удалили, потом восстановили в Pipedrive, и сверка проигравшего не должна найти копию по старой ссылке.
- Без него: удаление проигравшего после объединения клало в корзину победителя; удаление победителя оставляло его копию живой навсегда; после восстановления победителя сверка проигравшего снова находила бы его копию.
- Требование: [Что сделать, п. 3, 5](../issues/09-organizations-contacts.md#что-сделать)
- Риски и пробелы test-ов: основной id определяется по `created_at` ссылок; ссылку, заведённую вручную позже, правило считает перенесённой.

## 5. Объединение в Pipedrive

Code: `apps/api/src/pipedrive-sync/contacts.ts:1025-1054` · key lines: 1026, 1028, 1033, 1037, 1042, 1048
```ts
      if (winner && loser && winner.id !== loser.id) {
        const absorbed = await otherPipedriveIds(trx, entity, loser.id, loserPipedriveId)
        for (const pdId of [String(loserPipedriveId), ...absorbed]) {
          await relink(trx, entity, winner.id, pdId)
        }
        if (entity === 'organization') {
          await trx
            .updateTable('contact')
            .set({ organization_id: winner.id })
            .where('organization_id', '=', loser.id)
            .execute()
        }
        await trashRow(trx, entity, loser.id)
      } else if (winner && !loser) {
        // Копию проигравшей уже стёрла очистка корзины: ссылка — победителю.
        await relink(trx, entity, winner.id, loserPipedriveId)
      } else if (loser && !winner) {
        await relink(trx, entity, loser.id, winnerPipedriveId)
        // Основным id копии становится победитель: его номер в карточке (pipedriveIds) и его
        // удаление кладёт копию в корзину. Ссылки проигравшей (и слитых в неё раньше) — позже
        // ссылки победителя: `clock_timestamp()` позже `now()` вставки, как в relink (links.ts).
        await trx
          .updateTable('external_link')
          .set({ created_at: sql`clock_timestamp()`, updated_at: sql`clock_timestamp()` })
          .where('entity_type', '=', entity)
          .where('source', '=', PIPEDRIVE_SOURCE)
          .where('entity_id', '=', loser.id)
          .where('external_id', '<>', String(winnerPipedriveId))
          .execute()
      }
```

- Что делает: переводит на копию победителя ссылку проигравшей и id, слитые в неё раньше; у организаций переводит на победителя контакты проигравшей; проигравшую кладёт в корзину. Если копии победителя в проекте нет, копия проигравшей становится его копией и остаётся живой: ссылка победителя становится основной (ссылки проигравшей сдвигаются позже по `created_at`), карточка показывает номер победителя. `PENDING_LINK` проигравшей персоны закрывается.
- Почему здесь: тикет, п. 5 — `mergeLinked` для тикета 16; spec, «Конфликты». Ветка без копии победителя и перевод контактов организации — решения без владельца: сделки, заметки и контакты копии в проекте не теряются.
- Без него: после объединения в Pipedrive в CRM остались бы две живые записи одного человека, а контакты указывали бы на организацию в корзине.
- Требование: [Что сделать, п. 5](../issues/09-organizations-contacts.md#что-сделать)
- Риски и пробелы test-ов: сделки, заметки и задачи с `organization_id` проигравшей остаются на её копии в корзине — их перенос Pipedrive присылает своими изменениями (spec, «Конфликты»); долг для тикета 16 записан в «Результате».

## 6. Что сознательно не меняли

- Миграции и новых таблиц нет: хватает `contact`, `organization`, `external_link`, `pipedrive_issue`, `pipedrive_unmapped`.
- `replaceContactKeys` из `apps/api/src/contacts/contacts.ts` не вызывается: она ставит запись в очередь поиска дублей, а тикет запрещает поиск дублей (п. 4).
- `created_by` копий не ставится: владелец контакта на видимость не влияет (решение эпика `crm-pipedrive-look`), контакт без сделок виден только охвату «все».
- `pipedrive_unmapped` при окончательном удалении из корзины не чистится — тикет 28.
- Чтение из Pipedrive и порядок проходов — тикет 15; удаления и объединения по событиям — тикет 16.

## 7. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` — exit 0, 43 теста (поддельный Pipedrive через `createPipedriveClient`).
- `gate fast` — exit 0 (lint и typecheck).
- Первый раунд: восемь мутантов, каждый роняет тест. Доработка: ещё одиннадцать. Третий круг: ещё пять — снятие ссылки при любом другом id, победитель не основной после объединения, владелец не досставляется при той же версии, проект по умолчанию всегда с участием, прежний владелец стирается. Проверка отчёта: ещё два — удаление основного id (через `is_deleted` и через `trashLinked`) не снимает ссылки перенесённых id. Круг 4: ещё четыре — досстановка владельца без права на участие, без досстановки у контакта, конфликт ссылки стирает владельца, копия в корзине получает владельца.

## Проверить себя

1. Почему менеджер «Франча» не получает участия в ALPI, когда у организации в ALPI только персона без сделок?
   - Ответ: проект по умолчанию даёт право на участие, только когда запись больше никуда не попала; у организации есть свой проект сделок, а ALPI попал в список через персону с признаком «нет».
   - Строки: `apps/api/src/pipedrive-sync/contacts.ts:401-409`
2. Что сделает ночная сверка, удаляя id проигравшей после объединения, и что — удаляя id победителя?
   - Ответ: id проигравшей не основной — снимется только его ссылка, копия живая; id победителя основной — копия уйдёт в корзину, ссылки слитых в неё id снимаются.
   - Строки: `apps/api/src/pipedrive-sync/contacts.ts:713-718`
3. Почему после объединения без копии победителя удаление победителя всё же кладёт копию в корзину?
   - Ответ: объединение сдвигает ссылки проигравшей позже по `created_at`, и основным id становится победитель.
   - Строки: `apps/api/src/pipedrive-sync/contacts.ts:1042-1053`

## 8. Что нашёл review и что осталось

> NARROW: VERIFIED
>
> Узкий круг 4 (24a58383..0d6b7d8f): все утверждения отчёта исполнителя подтвердились.
>
> Act on: ничего.
>
> Noted:
> - `apps/api/src/pipedrive-sync/contacts.ts:737`: `fillMissingOwner` выходит для копии в корзине; `:738` держит проверку права на участие; `:911` — вызов для контакта; `:499` — при конфликте ссылки прежний владелец остаётся.
> - `apps/api/src/pipedrive-sync/contacts.test.ts:954-1025`: тест досстановки владельца теперь для организации и контакта, плюс три новых теста (без права на участие, копия в корзине, конфликт ссылки). Всего 43.
> - Две заметки в «Результате» тикета (блокирующая `UNKNOWN_USER` при исходе `unchanged`; долг для тикета 16 о копии только в ALPI) совпадают с кодом (`contacts.ts:508-517`, `:375-376`, `:405-409`).
>
> Проверено: vitest `contacts.test.ts` exit 0 (43/43), `pnpm lint` exit 0, `pnpm typecheck` exit 0, story-check exit 0, четыре мутанта (`:737`, `:738`, `:911`, `:499`) красные — каждый роняет свой тест.
> Не удалось проверить: полные `pnpm verify` и e2e — только в CI по правилу владельца.
>
> Could not verify: настоящий Pipedrive (тесты на поддельном); вызовы upsert из тикетов 15/16 ещё не написаны.

Code: `apps/api/src/pipedrive-sync/contacts.ts:737-737` · key lines: 737

```ts
  if (row.deleted_at !== null || row.owner_id !== null) return
```
