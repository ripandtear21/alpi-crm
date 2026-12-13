# Code story — crm-pipedrive-sync 09: Организации и контакты: копия в каждом проекте со сделками

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 09 · PR: - · Language: ru

## 1. Что было не так

Персоны и организации Pipedrive в CRM не попадали: синхронизация умела переносить пользователей, справочники и поля, но не сами контакты. Владелец решил: копия контакта и организации — в каждом проекте, где у них есть сделки; контакт без сделок — в ALPI (В8); ответственный Pipedrive — владелец записи CRM (ответ D и решение «как в Pipedrive»).
- Требование: [Что сделать](../issues/09-organizations-contacts.md#что-сделать)

## 2. В какие проекты идёт запись и где владельцу можно завести участие

Code: `apps/api/src/pipedrive-sync/contacts.ts:371-410` · key lines: 375, 395, 401, 407, 410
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
    if (own.size === 0) {
      const projectId = await defaultProject()
      if (targets.size === 0 || targets.has(projectId)) put(projectId, true)
    }
  }
  if (targets.size === 0) put(await defaultProject(), true)
```

- Что делает: собирает проекты записи и для каждого — можно ли завести участие владельцу. Проекты сделок записи (указатель `indexDeals` из архива) — да. Проекты, где копия уже есть, и проекты, куда организация попала только через своих персон, — нет. Записи без своих сделок проект по умолчанию — да; ничего не нашлось — проект по умолчанию, да.
- Почему здесь: тикет, п. 2 — `projectsOf(pdRecord)` «по маршруту воронок сделок из архива или из CRM»; файл назван в разделе файлов тикета. Признак участия добавлен по находке ревью безопасности: новое участие менеджера даёт ему общую очередь сделок проекта (`apps/api/src/deals/scope.ts`). Организация в проектах персон и существующие копии в списке — решение без владельца (записано в «Результате» тикета).
- Без него: контакт без сделок никуда бы не попал, копия контакта во «Франче» осталась бы без организации, а менеджер «Франча» получил бы участие в ALPI через организацию своей персоны.
- Требование: [Что сделать, п. 2](../issues/09-organizations-contacts.md#что-сделать)
- Риски и пробелы test-ов: сделки только в воронке без маршрута дают ALPI. При опросе (без указателя) все копии — без права участия: смена ответственного на того, кто ещё не участник, оставит копию без владельца. Проекты и ссылки читаются на каждую запись (`shortcut:`).

## 3. Владелец там, где участие заводить нельзя

Code: `apps/api/src/pipedrive-sync/contacts.ts:493-505` · key lines: 493, 498, 505
```ts
  if (!addMember) {
    if (!user) return { ownerId: null, blocked: false }
    // Ссылка пользователя в проекте ведёт на другую учётную запись — тот же конфликт, что
    // ensureMember называет UNKNOWN_USER: владельца не ставим.
    const linked = await findLinked(trx, 'user', ownerPipedriveId)
    if (linked !== null && linked !== user.userId) return { ownerId: null, blocked: false }
    const member = await trx
      .selectFrom('project_member')
      .select('user_id')
      .where('project_id', '=', projectId)
      .where('user_id', '=', user.userId)
      .executeTakeFirst()
    return { ownerId: member ? user.userId : null, blocked: false }
```

- Что делает: в проекте без права участия владельцем ставится только уже существующий участник этого пользователя; иначе копия без владельца и без проблемы. Конфликт ссылки пользователя (та же проверка, что `UNKNOWN_USER` в `ensureMember`) тоже даёт копию без владельца. В остальных проектах работает `ensureMember` (тикет 06): отключённый в Pipedrive — отключённым участником, `UNKNOWN_USER` блокирует копию.
- Почему здесь: тикет, п. 1 — владелец через `ensureMember`; ограничение участия — находка ревью безопасности (сообщение координатора, «как сделано» записано в «Результате» тикета).
- Без него: синхронизация заводила бы участие менеджера в проекте, где у него нет ни одной сделки.
- Требование: [Что сделать, п. 1](../issues/09-organizations-contacts.md#что-сделать)
- Риски и пробелы test-ов: копия, которую заблокировал `UNKNOWN_USER`, остаётся старой до следующего изменения в Pipedrive, даже когда пользователя уже исправили.

## 4. Удаление в Pipedrive: корзина или только ссылка

Code: `apps/api/src/pipedrive-sync/contacts.ts:681-689` · key lines: 683, 686, 687, 688
```ts
  resolvePending(issues, entity, pd.pipedriveId, projectId)
  if (!row) return { id: null, outcome: 'skipped' }
  if (await unlinkShared(trx, entity, row.id, pd.pipedriveId)) {
    return { id: row.id, outcome: 'unlinked' }
  }
  if (!isNewer(pd.updatedAt, row.updated_at)) return { id: row.id, outcome: 'unchanged' }
  await trashRow(trx, entity, row.id)
  await applySourceTimes(trx, entity, row.id, { updated_at: pd.updatedAt })
  return { id: row.id, outcome: 'trashed' }
```

- Что делает: удалённый в Pipedrive id, чья копия держится и другими id (после объединения), теряет только свою ссылку (`unlinked`), копия победителя остаётся живой. Иначе более новое удаление кладёт копию в корзину и пишет `update_time` удаления в `updated_at`. `trashLinked` идёт по тому же правилу.
- Почему здесь: тикет, п. 3 и 5; spec, «Идемпотентность» («только если `update_time` новее») и «Конфликты». Правило «только ссылка» — находка расширенного ревью: ночная сверка тикета 16 удаляет id проигравшей, и без него в корзину уходил живой победитель.
- Без него: удаление проигравшего после объединения клало в корзину победителя, а более старая живая версия возвращала удалённую копию из корзины.
- Требование: [Что сделать, п. 3, 5](../issues/09-organizations-contacts.md#что-сделать)
- Риски и пробелы test-ов: удаление самого победителя, пока у копии есть id проигравшей, тоже снимет только ссылку; копия уйдёт в корзину, когда сверка удалит и id проигравшей (тест: удаление победителя после снятия ссылки проигравшей).

## 5. Объединение в Pipedrive

Code: `apps/api/src/pipedrive-sync/contacts.ts:955-978` · key lines: 957, 958, 960, 965, 969, 977
```ts
      const { row: loser } = await linkedRow(trx, entity, loserPipedriveId)
      const { row: winner } = await linkedRow(trx, entity, winnerPipedriveId)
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
        // shortcut: номер Pipedrive у копии показывается по самой ранней ссылке — останется номер
        // проигравшей, when владелец увидит в карточке «чужой» номер — сдвинуть ссылку победителя
        // первой (функция в links.ts).
        await relink(trx, entity, loser.id, winnerPipedriveId)
      }
```

- Что делает: переводит на копию победителя ссылку проигравшей и id, слитые в неё раньше; у организаций переводит на победителя контакты проигравшей; проигравшую кладёт в корзину. Если копии победителя в проекте нет, копия проигравшей становится его копией и остаётся живой. `PENDING_LINK` проигравшей персоны закрывается.
- Почему здесь: тикет, п. 5 — `mergeLinked` для тикета 16; spec, «Конфликты». Ветка без копии победителя и перевод контактов организации — решения без владельца: сделки, заметки и контакты копии в проекте не теряются.
- Без него: после объединения в Pipedrive в CRM остались бы две живые записи одного человека, а контакты указывали бы на организацию в корзине.
- Требование: [Что сделать, п. 5](../issues/09-organizations-contacts.md#что-сделать)
- Риски и пробелы test-ов: в ветке без победителя номер Pipedrive в карточке останется номером проигравшей (`shortcut:`). Сделки и заметки на проигравшую не переводятся — их приводят их собственные изменения (spec, «Конфликты»).

## 6. Что сознательно не меняли

- Миграции и новых таблиц нет: хватает `contact`, `organization`, `external_link`, `pipedrive_issue`, `pipedrive_unmapped`.
- `replaceContactKeys` из `apps/api/src/contacts/contacts.ts` не вызывается: она ставит запись в очередь поиска дублей, а тикет запрещает поиск дублей (п. 4).
- `created_by` копий не ставится: владелец контакта на видимость не влияет (решение эпика `crm-pipedrive-look`), контакт без сделок виден только охвату «все».
- `pipedrive_unmapped` при окончательном удалении из корзины не чистится — тикет 28.
- Чтение из Pipedrive и порядок проходов — тикет 15; удаления и объединения по событиям — тикет 16.

## 7. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` — exit 0, 32 теста (поддельный Pipedrive через `createPipedriveClient`).
- `gate fast` — exit 0 (lint и typecheck).
- Первый раунд: восемь мутантов, каждый роняет тест. Доработка: ещё одиннадцать — снятие только ссылки, `updated_at` при удалении, возврат из корзины, участие без признака, проекты персон, существующие копии, перевод контактов организации, `PENDING_LINK`, `MEMBER_NOT_DISABLED`, удалённые персоны в указателе, фамилия без имени.

## Проверить себя

1. Почему копия организации в ALPI, куда она попала только через персону, может остаться без владельца?
   - Ответ: в таком проекте `addOwnerMember` ложно, участие не заводится; владелец ставится, только если ответственный уже участник ALPI.
   - Строки: `apps/api/src/pipedrive-sync/contacts.ts:493-505`
2. Что сделает ночная сверка, удаляя id проигравшей после объединения?
   - Ответ: у копии есть ссылка победителя, поэтому снимется только ссылка проигравшей; копия победителя останется живой.
   - Строки: `apps/api/src/pipedrive-sync/contacts.ts:683-684`
3. Почему живая версия с `update_time` старше удаления не возвращает копию из корзины?
   - Ответ: удаление записало своё `update_time` в `updated_at` копии, и более старая версия уже не новее.
   - Строки: `apps/api/src/pipedrive-sync/contacts.ts:686-688`
