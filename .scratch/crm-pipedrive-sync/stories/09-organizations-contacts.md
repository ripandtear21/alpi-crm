# Code story — crm-pipedrive-sync 09: Организации и контакты: копия в каждом проекте со сделками

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 09 · PR: - · Language: ru

## 1. Что было не так

Персоны и организации Pipedrive в CRM не попадали: синхронизация умела переносить пользователей, справочники и поля, но не сами контакты. Владелец решил: копия контакта и организации — в каждом проекте, где у них есть сделки; контакт без сделок — в ALPI (В8); ответственный Pipedrive — владелец записи CRM (ответ D и решение «как в Pipedrive»).
- Требование: [Что сделать](../issues/09-organizations-contacts.md#что-сделать)

## 2. В какие проекты идёт запись

Code: `apps/api/src/pipedrive-sync/contacts.ts:343-367` · key lines: 343, 356, 362, 366
```ts
  const projects = new Set((await linkedCopies(db, entity, pipedriveId)).keys())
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
    const fallback = await defaultProjectId(db)
    if (entity === 'contact') {
      for (const p of viaDeals(index.persons.get(pipedriveId))) projects.add(p)
    } else {
      for (const p of viaDeals(index.organizations.get(pipedriveId))) projects.add(p)
      // Персона без сделок — в проекте по умолчанию, и её организация — там же.
      for (const person of index.organizationPersons.get(pipedriveId) ?? []) {
        const own = viaDeals(index.persons.get(person))
        for (const p of own.size > 0 ? own : [fallback]) projects.add(p)
      }
    }
  }
  if (projects.size === 0) projects.add(await defaultProjectId(db))
  return [...projects].sort()
```

- Что делает: собирает проекты записи из маршрутов воронок её сделок (указатель `indexDeals` из архива) и из проектов, где копия уже есть. Организация получает ещё и проекты своих персон, а персона без сделок тянет организацию в ALPI. Ничего не нашлось — проект по умолчанию.
- Почему здесь: тикет, п. 2 — `projectsOf(pdRecord)` «по маршруту воронок сделок из архива или из CRM»; файл назван в разделе файлов тикета. Почему организация идёт и в проекты персон и почему существующие копии остаются в списке — решение без владельца (записано в «Результате» тикета).
- Без него: контакт без сделок никуда бы не попал, а копия контакта во «Франче» осталась бы без организации.
- Требование: [Что сделать, п. 2](../issues/09-organizations-contacts.md#что-сделать)
- Риски и пробелы test-ов: сделки только в воронке без маршрута дают ALPI. Проекты и ссылки читаются на каждую запись (`shortcut:`), скорость первичной загрузки не мерили.

## 3. Владелец — участник проекта по ответственному Pipedrive

Code: `apps/api/src/pipedrive-sync/contacts.ts:437-446` · key lines: 437, 439, 441, 443
```ts
  const member = await ensureMember(trx, projectId, user)
  if (member.issue) issues.raise.push(member.issue)
  if (member.userId === null) return { ownerId: null, blocked: true }
  const key = { entity: 'user', pipedriveId: ownerPipedriveId, projectId }
  issues.resolve.push({ ...key, code: 'UNKNOWN_USER' })
  // Участие отключено или пользователь снова активен — проблема больше не о чем.
  if (member.issue?.code !== 'MEMBER_NOT_DISABLED') {
    issues.resolve.push({ ...key, code: 'MEMBER_NOT_DISABLED' })
  }
  return { ownerId: member.userId, blocked: false }
```

- Что делает: находит участника проекта для ответственного Pipedrive через `ensureMember`; отключённый в Pipedrive становится отключённым участником. `UNKNOWN_USER` блокирует запись копии. Проблемы поднимаются и закрываются после транзакции записи.
- Почему здесь: тикет, п. 1 — владелец через `ensureMember` (тикет 06). `UNKNOWN_USER` «блокирующая для его записей» — тикет 06, п. 4. Почему `MEMBER_NEEDS_REVIEW` не закрывается: доступ решает администратор (тикет 06).
- Без него: `owner_id` копии во «Франче» указал бы на участника ALPI, а внешний ключ `(project_id, owner_id)` такую запись отверг бы.
- Требование: [Что сделать, п. 1](../issues/09-organizations-contacts.md#что-сделать)
- Риски и пробелы test-ов: копия, которую заблокировал `UNKNOWN_USER`, остаётся старой до следующего изменения в Pipedrive, даже когда пользователя уже исправили.

## 4. Запись копии: только более новая версия

Code: `apps/api/src/pipedrive-sync/contacts.ts:681-702` · key lines: 682, 684, 696, 702
```ts
      const { linkedId, row } = await linkedRow(trx, 'contact', pd.pipedriveId)
      if (row && !isNewer(pd.updatedAt, row.updated_at)) {
        // Та же версия, но организации в проекте раньше не было (PENDING_LINK) — досвязать.
        if (!pd.deleted && row.organization_id === null && pd.organizationPipedriveId !== null) {
          const organizationId = await contactOrganization(trx, projectId, pd, issues)
          if (organizationId !== null) {
            await trx
              .updateTable('contact')
              .set({ organization_id: organizationId })
              .where('id', '=', row.id)
              .execute()
          }
        }
        return { id: row.id, outcome: 'unchanged' as const }
      }
      if (pd.deleted) {
        if (!row) return { id: null, outcome: 'skipped' as const }
        await trashRow(trx, 'contact', row.id)
        return { id: row.id, outcome: 'trashed' as const }
      }
      const owner = await resolveOwner(trx, projectId, pd.ownerPipedriveId, ctx.users, issues)
      if (owner.blocked) return { id: row?.id ?? null, outcome: 'blocked' as const }
```

- Что делает: находит копию по ссылке; если `update_time` не новее `updated_at` копии, ничего не меняет и только досвязывает организацию, которой раньше не было в проекте. Удалённая в Pipedrive запись уходит в корзину. Блокирующая проблема владельца оставляет копию нетронутой.
- Почему здесь: тикет, п. 3 — «`update_time` не новее сохранённого — без изменений»; spec, «Идемпотентность». Досвязывание `PENDING_LINK` — spec, «Запись»: «следующий проход её досвязывает».
- Без него: повторный проход или старое событие перезаписали бы новую версию.
- Требование: [Что сделать, п. 3](../issues/09-organizations-contacts.md#что-сделать)
- Риски и пробелы test-ов: точность — до миллисекунды, Pipedrive отдаёт секунды. Слитый в CRM контакт (`merged_into_id`) не рассматривается: в зеркале слияние закрыто.

## 5. Объединение в Pipedrive

Code: `apps/api/src/pipedrive-sync/contacts.ts:777-790` · key lines: 779, 780, 781, 785, 789
```ts
      const { row: loser } = await linkedRow(trx, entity, loserPipedriveId)
      const { row: winner } = await linkedRow(trx, entity, winnerPipedriveId)
      if (winner && loser && winner.id !== loser.id) {
        await relink(trx, entity, winner.id, loserPipedriveId)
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

- Что делает: переводит ссылку проигравшей на копию победителя и кладёт проигравшую в корзину. Если копии победителя в проекте нет, копия проигравшей становится его копией и остаётся живой.
- Почему здесь: тикет, п. 5 — `mergeLinked` для тикета 16; spec, «Конфликты». Ветка без копии победителя — решение без владельца: сделки и заметки копии в проекте не теряются.
- Без него: после объединения в Pipedrive в CRM остались бы две живые записи одного человека.
- Требование: [Что сделать, п. 5](../issues/09-organizations-contacts.md#что-сделать)
- Риски и пробелы test-ов: в ветке без победителя номер Pipedrive в карточке останется номером проигравшей (`shortcut:`). Ссылки сделок и заметок на проигравшую не переводятся — их приводят их собственные изменения (spec, «Конфликты»).

## 6. Что сознательно не меняли

- Миграции и новых таблиц нет: хватает `contact`, `organization`, `external_link`, `pipedrive_issue`, `pipedrive_unmapped`.
- `replaceContactKeys` из `apps/api/src/contacts/contacts.ts` не вызывается: она ставит запись в очередь поиска дублей, а тикет запрещает поиск дублей (п. 4).
- `created_by` копий не ставится: автор записи Pipedrive не переносится, видимость контакта без сделок — вопрос владельцу.
- Чтение из Pipedrive и порядок проходов — тикет 15; удаления и объединения по событиям — тикет 16.

## 7. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` — exit 0, 19 тестов (поддельный Pipedrive через `createPipedriveClient`).
- `gate fast` — exit 0 (lint и typecheck).
- Восемь мутантов — каждый роняет тест: сравнение `update_time`, проект по умолчанию, удалённые сделки, блокировка по `UNKNOWN_USER`, корзина проигравшей, `PENDING_LINK`, проекты персон у организации, `trashLinked`.

## Проверить себя

1. Почему копия контакта во «Франче» получает владельцем участника «Франча», а не ALPI?
   - Ответ: `ensureMember` вызывается в транзакции каждого проекта со своим `projectId` и создаёт участие там; внешний ключ `(project_id, owner_id)` другого и не пустил бы.
   - Строки: `apps/api/src/pipedrive-sync/contacts.ts:437-446`
2. Что произойдёт с организацией без сделок, чья персона ведёт сделку во «Франче»?
   - Ответ: организация получит копию во «Франче» через проекты своих персон, и копия контакта там будет с организацией.
   - Строки: `apps/api/src/pipedrive-sync/contacts.ts:358-363`
3. Может ли повтор с тем же `update_time` что-то изменить в копии контакта?
   - Ответ: только проставить организацию, если её раньше не было в проекте (досвязывание `PENDING_LINK`); остальные поля не трогаются.
   - Строки: `apps/api/src/pipedrive-sync/contacts.ts:682-694`
