# Code story — crm-pipedrive-sync 34: Загрузка: разложить поля по группам, как в Pipedrive

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 34 · PR: - · Language: ru

## 1. Что было не так

После загрузки все поля лежали в одной группе «Pipedrive»: у сделки это около 140 полей подряд. В Pipedrive они разложены по группам, и менеджеры ищут поле по группе. API Pipedrive группу поля не отдаёт.
- Требование: [Что сделать](../issues/34-field-groups.md#что-сделать)

## 2. Группа поля — по записи, типу и названию

Code: `apps/api/src/pipedrive-sync/field-groups.ts:235-240` · key lines: 236, 237, 240
```ts
  const found = Object.entries(table[entity]).flatMap(([group, types]) =>
    Object.hasOwn(types, field.type)
      ? (types[field.type] ?? []).filter((n) => n === name).map(() => group)
      : [],
  )
  return found.length === 1 ? (found[0] ?? null) : null
```

- Что делает: ищет поле в таблице `FIELD_GROUPS` и отдаёт группу, только если строка ровно одна. Нет строки или их две — `null`, то есть «Pipedrive».
- Почему здесь: тикет просит ключ «запись, название и тип»: «Локация» есть в двух группах с разными типами. Ключей полей в таблице нет, потому что репозиторий публичный.
- Без него: поле с неоднозначным названием попало бы в случайную группу, и этого никто бы не заметил.
- Требование: [Что сделать, пп. 1 и 2](../issues/34-field-groups.md#что-сделать)
- Риски и пробелы test-ов: тесты проверяют одно название с разными типами, две строки и ни одной, лишние пробелы. Сама таблица — по осмотру 3–4 ноября; изменилось ли что-то в аккаунте с тех пор, тест не узнает, это покажет `probe`.

## 3. Группу получает только новое поле

Code: `apps/api/src/pipedrive-sync/fields.ts:287-302` · key lines: 288, 296, 302
```ts
    const isNew = (pd: PdField) =>
      !crmField(pd) &&
      filled.has(pd.key) &&
      !isPurchaseField(entity, pd.name) &&
      crmFieldType(pd.type) !== null
    const { groupOf, restricted } = await groupsForNewFields(
      trx,
      projectId,
      entity,
      fields.filter(isNew),
      fields.flatMap((pd) => {
        const groupId = crmField(pd)?.group_id
        return groupId ? [{ ...pd, groupId }] : []
      }),
    )
    report.groupRestricted = restricted
```

- Что делает: отбирает поля, которых в CRM ещё нет, а значения в проекте есть, и просит группы только для них. Уже связанные поля передаются отдельно, со своими нынешними группами.
- Почему здесь: через `syncProjectFields` поля ставят и загрузка, и опрос, и ночная сверка; тикет называет эту функцию.
- Без него: поле, которое администратор перенёс, при следующем опросе вернулось бы назад, или появились бы пустые группы.
- Требование: [Что сделать, пп. 3 и 4](../issues/34-field-groups.md#что-сделать)
- Риски и пробелы test-ов: тест переносит поле, переименовывает группу и запускает загрузку, опрос, сверку и ещё одну загрузку. Проект, загруженный до этого тикета, сам не раскладывается: так решено в тикете.

## 4. Переименованная группа не появляется второй раз

Code: `apps/api/src/pipedrive-sync/field-groups.ts:286-296` · key lines: 288, 292, 294
```ts
  const find = (name: string, except?: string): string | undefined => {
    const named = rows.find((row) => row.name_uk === name)
    if (named) return named.id
    const own = placed.filter((field) => nameOf(field) === name)
    let renamed: { id: string; fields: number } | undefined
    for (const { id, name_uk } of rows) {
      if (id === except || names.includes(name_uk)) continue
      const fields = own.filter((field) => field.groupId === id).length
      if (fields > (renamed?.fields ?? 0)) renamed = { id, fields }
    }
    return renamed?.id
```

- Что делает: берёт группу с нужным названием. Такой нет — берёт группу, где сейчас больше всего полей, которые по таблице должны быть вместе. Группы с названиями из таблицы и «Pipedrive» не подходят.
- Почему здесь: связи с группой Pipedrive у CRM нет, а миграции в тикете нет; о прежней группе говорят только её поля. Это решение исполнителя, оно записано в «Результате» тикета.
- Без него: новое поле создало бы вторую группу с прежним названием. Её увидела бы и та роль, которой переименованную закрыли.
- Требование: [Что сделать, п. 4](../issues/34-field-groups.md#что-сделать)
- Риски и пробелы test-ов: тесты проверяют переименование и вместе с ним перенос одного поля в другую группу таблицы. Если все поля группы перенесли в свою группу, а прежнюю удалили, новые поля пойдут за ними.

## 5. Поле не становится доступнее роли

Code: `apps/api/src/pipedrive-sync/field-groups.ts:311-324` · key lines: 316, 320, 323, 324
```ts
  const opens = (name: string) =>
    roles.some((permissions) => {
      const rank = (id: string) =>
        fieldGroupAccessRank(fieldGroupAccess(permissions, { id, entity }))
      // Группы ещё нет — доступ, с которым она появится: без записи в правах роли.
      return rank(existing.get(name) ?? '') > rank(common ?? '')
    })

  const wanted = new Map<string, string>()
  const closed = new Map(names.map((name) => [name, common !== undefined && opens(name)]))
  for (const field of fresh) {
    const name = nameOf(field)
    if (closed.get(name)) restricted.push(field.key)
    wanted.set(field.key, closed.get(name) ? PIPEDRIVE_FIELD_GROUP : name)
```

- Что делает: сравнивает доступ каждой роли к группе поля и к «Pipedrive». Хоть у одной роли к новой группе доступ больше — поле остаётся в «Pipedrive» и попадает в счёт `group_restricted`.
- Почему здесь: тикет требует, чтобы при ограниченной «Pipedrive» новое поле не стало видимым из-за другой группы. Права ролей загрузка менять не должна.
- Без него: администратор закрыл «Pipedrive», а новые поля открылись бы роли в «Метках» или другой группе.
- Требование: [Что сделать, п. 5](../issues/34-field-groups.md#что-сделать)
- Риски и пробелы test-ов: тесты проверяют «скрыто» и «только чтение», группу, которой ещё нет, и ответ API для роли. Если «Pipedrive» никому не ограничена, новую группу видит каждая роль, которая видит записи, как и раньше. Поэтому до открытия проекта администратор проходит все группы.

## 6. Итог загрузки называет поля без пары

Code: `apps/api/src/pipedrive-sync/load-check.ts:719-723` · key lines: 722, 723
```ts
      if (verdict === 'written' && has(FIELD_ISSUES, list)) {
        const [owner] = FIELD_ISSUES[list]
        const field = { name: String(raw.name), type: String(raw.type) }
        if (tableGroup(owner, field) === null) {
          ungrouped.set(owner, [...(ungrouped.get(owner) ?? []), id])
```

- Что делает: при сверке архива с базой собирает ключи полей, которые записаны в CRM, но группы в таблице не имеют. `ungroupedSummary` в `load.ts` делает из них строку итога и раздел отчёта.
- Почему здесь: сверка и так проходит по всем полям архива. Поэтому итог полный и после прерванной загрузки, и после повторной.
- Без него: поле молча осталось бы в «Pipedrive», и о нём никто бы не узнал.
- Требование: [Что сделать, п. 2](../issues/34-field-groups.md#что-сделать)
- Риски и пробелы test-ов: тест сверяет строку, раздел отчёта и то, что ошибок и записей «без следа» нет. Повторная загрузка назовёт и те поля, которые человек уже перенёс из «Pipedrive» сам.

## 7. Пробный прогон показывает раскладку заранее

Code: `apps/api/src/pipedrive-sync/probe.ts:1570-1578` · key lines: 1571, 1573, 1576, 1578
```ts
    const isField = (f: FieldStat) =>
      crmFieldType(f.type) !== null && !isPurchaseField(entity, f.name)
    const fields = all.filter(isField)
    const unpaired = fields.filter((f) => tableGroup(entity, f) === null)
    const groups = Object.keys(FIELD_GROUPS[entity]).map((name) => ({
      name,
      fields: fields.filter((f) => tableGroup(entity, f) === name),
    }))
    groups.push({ name: PIPEDRIVE_FIELD_GROUP, fields: unpaired })
```

- Что делает: раскладывает поля Pipedrive по тем же правилам, но без записи. В итоге видно, сколько полей ляжет в каждую группу и какие остались без пары.
- Почему здесь: тикет просит сверить группы с экраном Pipedrive до загрузки, а `probe` ничего не пишет.
- Без него: ошибку в таблице нашли бы уже в готовой базе, где поля сами не переставляются.
- Требование: [Что сделать, п. 6](../issues/34-field-groups.md#что-сделать)
- Риски и пробелы test-ов: `probe` не знает прав ролей и ручных переносов, поэтому показывает раскладку чистой базы.

## 8. Что сознательно не меняли

Типы, коды, варианты и порядок полей, права ролей, поля брони и пакетов. Поля пробной базы остаются в «Pipedrive»: разложить их — новая загрузка в чистую базу или руками. Миграции нет.
- Требование: [Что не менять](../issues/34-field-groups.md#что-не-менять)

## 9. Как проверено

- `gate fast` (lint и typecheck) — exit 0.
- `pnpm vitest run` по папке `pipedrive-sync` и `cli/pipedrive-sync`, без файлов `load-crash-*` и `load-memory`, — exit 0, 38 файлов, 780 тестов.
- Перебор обрывов: два файла из 20 (`load-crash-first-same-1` и `load-crash-resumed-other-1`) — exit 0. В подставных данных у сделки три группы. Все 20 проходит CI.
- 8 поломок по одной, каждую нашёл тест: две подходящие строки, права роли, переименованная группа, группы таблицы среди кандидатов, прежние поля, пустая группа, поле пакета, поле без значений. Поле пакета сначала не ловилось, проверка добавлена.
- Снимки карточки сделки после загрузки выдуманных данных: 390 и 1440 px, светлая и тёмная тема.
- Настоящий Pipedrive не запрашивался.
- Требование: [Done when](../issues/34-field-groups.md#done-when)

## Проверить себя

1. Администратор закрыл роли группу «Pipedrive» и не тронул остальные. В Pipedrive заполнили новое поле, которое по таблице лежит в «Метках». Куда оно ляжет и почему?
   - Ответ: В «Pipedrive»: в «Метках» роль увидела бы то, что ей закрыли. Итог посчитает его в `group_restricted`.
   - Строки: `apps/api/src/pipedrive-sync/field-groups.ts:311-324`
2. Группу «Метки» переименовали, и одно её поле перенесли в «Franch AI». Почему новое поле «Меток» идёт в переименованную группу, а не в «Franch AI», хотя полей поровну?
   - Ответ: «Franch AI» — группа из таблицы со своими полями, поэтому переименованными «Метками» она быть не может.
   - Строки: `apps/api/src/pipedrive-sync/field-groups.ts:286-296`
3. Почему число полей без пары считает сверка, а не шаг, который создаёт поля?
   - Ответ: Прерванная загрузка пропускает уже сделанные шаги, и часть полей выпала бы из счёта. Сверка всегда проходит по всему архиву.
   - Строки: `apps/api/src/pipedrive-sync/load-check.ts:719-723`
