# Code story — crm-pipedrive-sync 35: Загрузка: телефоны как есть, сделки и лиды без контакта, задачи без даты

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 35 · PR: - · Language: ru

## 1. Что было не так

CRM уже хранит любой номер, сделку без контакта и задачу без даты, а загрузка подгоняла данные под старые правила. Непривычный номер она прятала в служебную таблицу, сделке без человека заводила ложный контакт, лид без человека пропускала, задаче без даты ставила день создания.
- Требование: [Что сделать](../issues/35-load-main-records.md#что-сделать)

## 2. Телефон — тот же текст и его подпись

Code: `apps/api/src/pipedrive-sync/contacts.ts:222-240` · key lines: 227, 233, 235
```ts
function toPhones(list: z.infer<typeof valueList>): { values: PdPhone[]; rejected: unknown[] } {
  const values: PdPhone[] = []
  const rejected: unknown[] = []
  for (const { value, label } of listed(list)) {
    const reject = () => rejected.push(label === null ? value : { value, label })
    const phone = phoneText(value)
    const fits = label !== null && label.length <= PHONE_LABEL_MAX ? label : null
    const known = values.find((item) => item.phone === phone)
    if (known) {
      known.label ??= fits
      if (label !== null && known.label !== label) reject()
    } else if (phone === null || values.length === MAX_KEYS) reject()
    else {
      values.push({ phone, label: fits })
      if (fits !== label) reject()
    }
  }
  return { values, rejected }
}
```

- Что делает: собирает номера человека как в Pipedrive. В служебную часть уходит то, чего CRM не хранит: нет цифр, длиннее 100 знаков, номер сверх предела, лишняя подпись.
- Почему здесь: файл назван в тикете; что считать номером, решает общая `phoneText`, та же, что у ручного ввода.
- Без него: номер «067…» получал бы код Украины, а короткий и иностранный не попадали бы в карточку.
- Требование: [Что сделать, п. 1](../issues/35-load-main-records.md#что-сделать)
- Риски и пробелы test-ов: тесты проверяют иностранный, короткий, «067…», с подписью, общий у трёх контактов, без цифр и сверх предела. Настоящих номеров Pipedrive не видели.

## 3. Нет человека, нет контакта и «контакт ещё не записан» — разные случаи

Code: `apps/api/src/pipedrive-sync/deals.ts:493-504` · key lines: 493, 496, 499, 503
```ts
  if (personPipedriveId === null) {
    const current = row?.primary_contact_id ?? null
    const kept = (await stubState(trx, current)) === 'edited'
    return { contactId: kept ? current : null, trashedContactId: null }
  }
  const removed = row?.trashed_contact_id ?? null
  if (removed !== null && removed === (await findLinked(trx, 'contact', personPipedriveId))) {
    return { contactId: null, trashedContactId: removed }
  }
  const contactId = await linkedParty(trx, 'contact', personPipedriveId)
  return contactId === null ? null : { contactId, trashedContactId: null }
}
```

- Что делает: человека в Pipedrive нет — сделка без контакта. Человека удалил из CRM пользователь — сделка остаётся без него. Копии человека нет — ответ `null`, и сделка ждёт с проблемой `PENDING_LINK`.
- Почему здесь: правило одно на сделки и лиды: `leads.ts` зовёт ту же функцию.
- Без него: сделка, чей контакт ещё не записан, молча осталась бы без него, а удалённый пользователем контакт вернулся бы.
- Требование: [Что сделать, п. 2–4](../issues/35-load-main-records.md#что-сделать)
- Риски и пробелы test-ов: тесты проходят все случаи у сделок и у лидов. Удалённый контакт сделка помнит, пока он в корзине: через 30 дней или после «удалить окончательно» он вернётся со следующим изменением сделки.

## 4. Прежняя загрузка придумала — новая снимает

Code: `apps/api/src/pipedrive-sync/deals.ts:530-547` · key lines: 534, 544, 545
```ts
  const contactId = row.primary_contact_id
  if (
    contactId !== null &&
    pd.personPipedriveId === null &&
    (await stubState(trx, contactId)) === 'untouched'
  ) {
    await trx
      .updateTable('deal')
      .set({ primary_contact_id: null })
      .where('id', '=', row.id)
      .execute()
    await trashRow(trx, 'contact', contactId)
  }
  if (row.lost_reason_id === null || pd.lostReason !== null) return
  if (row.lost_reason_id !== (await noLostReasonId(trx))) return
  if ((await lostByHuman(trx, row.id)).has('lostReasonId')) return
  await trx.updateTable('deal').set({ lost_reason_id: null }).where('id', '=', row.id).execute()
}
```

- Что делает: убирает у сделки нетронутую заглушку контакта и кладёт её в корзину; снимает «Без причини», если её не ставил человек.
- Почему здесь: версия сделки в Pipedrive не менялась, поэтому обычная запись её пропускает; снять придуманное надо и у той же версии.
- Без него: пробная база навсегда осталась бы с ложными контактами и причинами.
- Требование: [Что сделать, п. 7 и 10](../issues/35-load-main-records.md#что-сделать)
- Риски и пробелы test-ов: тест обрывает загрузку после таких сделок и продолжает её: итог тот же. Ночная сверка заглушки не убирает.

## 5. Какую заглушку правил человек

Code: `apps/api/src/pipedrive-sync/stub-contacts.ts:27-39` · key lines: 28, 34
```ts
const edited = sql<boolean>`exists (
  select 1 from change_log where entity_type = 'contact' and entity_id = c.id
  union all select 1 from note where contact_id = c.id
  union all select 1 from file where contact_id = c.id
  union all select 1 from task_contact where contact_id = c.id
  union all select 1 from deal_participant where contact_id = c.id
  union all select 1 from registration where contact_id = c.id
  union all select 1 from deal d where d.primary_contact_id = c.id and d.deleted_at is null and not exists (
    select 1 from external_link o
    where o.entity_type = 'deal' and o.source = ${PIPEDRIVE_SOURCE} and o.entity_id = d.id::text
      and o.external_id = ${stubDeal}
  )
)`
```

- Что делает: ищет следы человека: строку журнала, заметку, файл, задачу, участие в сделке, регистрацию или другую живую сделку с этим контактом.
- Почему здесь: загрузка в журнал контактов не пишет, поэтому любая строка там — правка человека.
- Без него: загрузка выбросила бы в корзину контакт, в который менеджер вписал имя и телефон.
- Требование: [Что сделать, п. 7](../issues/35-load-main-records.md#что-сделать)
- Риски и пробелы test-ов: каждый признак проверяет свой тест.

## 6. Задача без даты — без срока

Code: `apps/api/src/pipedrive-sync/tasks.ts:295-310` · key lines: 299
```ts
export function scheduleOf(
  pd: Pick<PdTask, 'dueDate' | 'dueTime' | 'durationMinutes'>,
  timeZone: string,
): Schedule {
  if (pd.dueDate === null) return NO_SCHEDULE
  if (pd.dueTime === null) {
    return { start_date: pd.dueDate, start_time: null, end_date: pd.dueDate, end_time: null }
  }
  const start = new Date(`${pd.dueDate}T${pd.dueTime}Z`)
  const from = zoned(start, timeZone)
  if (!pd.durationMinutes) {
    return { start_date: from.date, start_time: from.time, end_date: from.date, end_time: null }
  }
  const to = zoned(new Date(start.getTime() + pd.durationMinutes * 60_000), timeZone)
  return { start_date: from.date, start_time: from.time, end_date: to.date, end_time: to.time }
}
```

- Что делает: нет даты — нет и времени; остальное считается как раньше, в часовом поясе проекта.
- Почему здесь: через эту функцию проходят и загрузка, и опрос, и сверка. Неверная дата приходит сюда уже пустой, а её проблема поднимается отдельно.
- Без него: задача получала бы день создания и сразу становилась просроченной.
- Требование: [Что сделать, п. 5](../issues/35-load-main-records.md#что-сделать)
- Риски и пробелы test-ов: тесты: без даты, дата исчезла, время без даты, 30 февраля, повтор снимает придуманную дату и не трогает поставленную в CRM.

## 7. Отказ справочника не останавливает опрос

Code: `apps/api/src/pipedrive-sync/poll.ts:372-382` · key lines: 378, 379, 380
```ts
    cache.lists = await fetchFieldLists(opts.client, async (client) => {
      try {
        return await fetchTaskFields(client)
      } catch (error) {
        // Справочник нужен только важности задач: без него опрос и сверка идут дальше (тикет 35), а
        // стоящую важность не трогают (task-priority.ts).
        if (pipedriveEndsPass(error) || !refused(error)) throw error
        opts.log(`Справочник полей задач не прочитан: ${(error as Error).message}`)
        return known
      }
    })
```

- Что делает: Pipedrive отказал в справочнике полей задач — берётся прежний, причина идёт в журнал сервиса. Неверный токен, лимит и сбой по-прежнему прерывают проход.
- Почему здесь: тикет называет это место; справочник нужен только важности задач.
- Без него: из-за одного закрытого справочника CRM перестала бы получать все изменения.
- Требование: [Что сделать, п. 12](../issues/35-load-main-records.md#что-сделать)
- Риски и пробелы test-ов: тесты проверяют 402 и 403 (идёт дальше), 401, 429 и 500 (прерывается).

## 8. Справочник неизвестен — стоящая важность остаётся

Code: `apps/api/src/pipedrive-sync/task-priority.ts:150-159` · key lines: 155, 157, 158, 159
```ts
export function settledPriority(
  rule: TaskPriorities,
  left: unknown,
  current: string | null,
): TaskPriority | null | undefined {
  if (left === null) return undefined
  const priority = rule.find(left)?.priority ?? null
  if (priority !== null) return priority
  return current === null || dictionaryUnknown(rule) ? undefined : null
}
```

- Что делает: решает по номеру, который ждал справочника. Вариант понятен — ставит его важность. Вариант чужой — очищает. Справочника нет — ничего не меняет.
- Почему здесь: прежний, уже понятый номер CRM не хранит, поэтому без справочника не узнать, сменилась ли важность. Запись задачи оставляет стоящую, а номер откладывает; когда справочник вернулся, верную ставит это правило.
- Без него: опрос без справочника стирал бы верную важность у каждой изменённой задачи.
- Требование: [Что сделать, п. 12](../issues/35-load-main-records.md#что-сделать)
- Риски и пробелы test-ов: тесты: отказ 402 и 403 у опроса и у сверки, номер прежний, сменившийся и чужой, перенос сделки в другой проект, правка менеджера.

## 9. Метка лида остаётся последней

Code: `apps/api/src/pipedrive-sync/labels.ts:423-428` · key lines: 423, 427
```ts
  if (firstWrite && leadLabel) {
    const { name, color } = leadLabel
    const others = [...byId.values()].filter((row) => row !== leadLabel).map((row) => row.position)
    const last = Math.max(0, ...others)
    if (leadLabel.position <= last) await update(leadLabel, { name, color, position: last + 1 })
  }
```

- Что делает: при первой записи справочника меток ставит «Лід з Pipedrive» после меток из Pipedrive.
- Почему здесь: лид без контакта теперь пишется и до справочника, если загружают только сделки и лиды. Файла нет в списке тикета: место нашёл перебор обрывов.
- Без него: порядок меток зависел бы от того, где загрузка оборвалась.
- Требование: [Done when](../issues/35-load-main-records.md#done-when)
- Риски и пробелы test-ов: случай проверяет перебор обрывов; отдельного теста нет. После первой записи справочника порядок не трогается.

## 10. Что сознательно не меняли

- Миграций нет, API и экраны прежние, событий и строк журнала загрузка не создаёт.
- Предел перебора обрывов — 360 точек, как был; точек 300.
- Товары, метки, заметки и новые поля контакта ждут тикета crm-pipedrive-sync/36.

## 11. Как проверено

- `pnpm vitest run` по файлам модуля `pipedrive-sync` — код 0.
- Перебор обрывов: девять файлов из двадцати на своём компьютере — код 0, остальные запускает CI.
- `gate fast` — код 0.

## Проверить себя

1. В Pipedrive у сделки есть человек, а в CRM его контакта ещё нет. Почему загрузка не пишет сделку без контакта?
   - Ответ: Пустой контакт значит «в Pipedrive человека нет». Сделка ждёт с проблемой `PENDING_LINK` и видна в сверке, иначе потерю связи никто бы не заметил.
   - Строки: `apps/api/src/pipedrive-sync/deals.ts:493-504`
2. Менеджер на пробной базе дописал заметку контакту-заглушке. Что с ним сделает новая загрузка?
   - Ответ: Оставит у сделки и назовёт в итоге: заметка — след человека, такой контакт правленый.
   - Строки: `apps/api/src/pipedrive-sync/stub-contacts.ts:27-39`
3. Почему придуманное снимается и тогда, когда сделка в Pipedrive не менялась?
   - Ответ: Pipedrive новой версии не пришлёт, и ждать её можно вечно. Заглушку и «Без причини» придумала загрузка, поэтому версия тут не важна.
   - Строки: `apps/api/src/pipedrive-sync/deals.ts:530-547`

## 12. Что нашёл review и что осталось

> VERIFIED
>
> Узкая перепроверка головы 0f63cfb4 после доработки: все находки прошлого круга исправлены, перебазирование на #490 код не исказило.
>
> Act on: none
> CI: прогон 51538913848 на c9c5fc86 — зелёный.
>
> Could not verify: полный объём и настоящий Pipedrive; перебор обрывов локально — проверяет CI
> Consider: none
> Noted: прежние строки evidence в тикете ссылаются на коммит до перебазирования
> Dismissed: none
> Review depth: low — узкая перепроверка, scale 2026-12
> Review tokens: 61739
