# Code story — crm-pipedrive-sync 08: Поля 1:1 как в Pipedrive, в том числе поля «Франча»

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 08 · PR: - · Language: ru

## 1. Что было не так

Пользовательских полей Pipedrive в CRM не было: синхронизации нечем было заводить поля сделок, контактов и организаций и некуда класть их значения. У пресета «Франча» полей нет вовсе. Владелец решил: на время перехода поля 1:1 как в Pipedrive, в проект — только поля с данными; поля брони и пакетов не заводятся (их строки товаров делает тикет 27); поля оплаты — обычные поля сделки.
- Требование: [Что сделать](../issues/08-fields-one-to-one.md#что-сделать)

## 2. Таблица типов Pipedrive → CRM

Code: `apps/api/src/pipedrive-sync/fields.ts:36-54` · key lines: 37, 39, 45, 46, 53
```ts
export const PD_FIELD_TYPES: Readonly<Record<string, FieldType>> = {
  varchar: 'text',
  varchar_auto: 'text',
  text: 'long_text',
  double: 'number',
  monetary: 'money',
  date: 'date',
  daterange: 'date_range',
  time: 'time',
  enum: 'single_option',
  set: 'multi_option',
  phone: 'phone',
  address: 'address',
  user: 'user',
}

export function crmFieldType(pdType: string): FieldType | null {
  return Object.hasOwn(PD_FIELD_TYPES, pdType) ? (PD_FIELD_TYPES[pdType] ?? null) : null
}
```

- Что делает: переводит `field_type` Pipedrive в один из 15 типов CRM. Чего нет в таблице (`timerange`, `org`, `people`, `autocomplete`, любой новый тип) — `null`, и такое поле не заводится.
- Почему здесь: тикет требует таблицу в коде с тестом на каждый тип и называет файл `apps/api/src/pipedrive-sync/fields.ts`. `Object.hasOwn` — чтобы `toString` и прочие ключи прототипа не считались типом.
- Без него: поле Pipedrive не получило бы тип CRM, и проход полей не мог бы его завести.
- Требование: [Что сделать, п. 2](../issues/08-fields-one-to-one.md#что-сделать)
- Риски и пробелы test-ов: соответствие взято из тикета. Настоящий список типов нашего аккаунта сверит пробный прогон (тикет 05).

## 3. Поля брони и пакетов — список по названию

Code: `apps/api/src/pipedrive-sync/fields.ts:61-65` · key lines: 61, 64
```ts
export const PURCHASE_FIELDS = ['Пакет', 'Пакет послуг', 'Дата брони', 'Після броні'] as const

export function isPurchaseField(entity: FieldEntity, name: string): boolean {
  return entity === 'deal' && PURCHASE_FIELDS.some((n) => n === name.trim())
}
```

- Что делает: узнаёт по названию четыре поля сделки, из которых тикет 27 сделает строки товаров. Такие поля не заводятся, их значения уходят в `pipedrive_unmapped` без проблемы `UNMAPPED_FIELD`.
- Почему здесь: тикет, п. 5 — «список по названию в коде (`PURCHASE_FIELDS`)». Почему по названию, а не по ключу: ключи-хэши свои в каждом аккаунте, их сверяет пробный прогон (тикет 05).
- Без него: бронь и пакеты стали бы обычными полями, хотя владелец решил, что это покупки (ответ B 2026-12-04).
- Требование: [Что сделать, п. 5](../issues/08-fields-one-to-one.md#что-сделать)
- Риски и пробелы test-ов: поле переименуют в Pipedrive — его перестанут узнавать, и оно заведётся обычным полем. Поля оплаты в списке нет, и тест это проверяет.

## 4. Какие поля заводятся в проекте

Code: `apps/api/src/pipedrive-sync/fields.ts:253-276` · key lines: 255, 262, 263, 264, 265, 268, 276
```ts
    for (const [index, pd] of fields.entries()) {
      seen.add(pd.key)
      if (isPurchaseField(entity, pd.name)) continue
      const pdType = crmFieldType(pd.type)
      const linkedId = fieldLinks.get(pd.key)
      const existing = linkedId === undefined ? undefined : crmById.get(linkedId)
      // Тип связанного поля — его тип в CRM: смена типа в Pipedrive не переносится (база не даёт
      // вариантов полю без списка, field_option_type), значения нового вида mapCustomValues кладёт
      // в pipedrive_unmapped.
      const type = existing ? (existing.type as FieldType) : pdType
      if (existing && pdType !== type) report.retyped.push(pd.key)
      if (type === null) {
        if (filled.has(pd.key)) report.unmapped.push(pd.key)
        continue
      }
      if (!existing && !filled.has(pd.key)) continue
      const name = fieldName(pd.name, pd.key)
      const position = index + 1
      // Воронки Pipedrive без маршрута в этот проект пропускаются; не осталось ни одной — поле
      // видно во всех воронках, а не скрыто: значения в проекте у него есть.
      const pipelines =
        pd.pipelines === 'all'
          ? []
          : pd.pipelines.flatMap((id) => pipelineLinks.get(String(id)) ?? [])
```

- Что делает: в цикле по полям в порядке Pipedrive пропускает поля брони и пакетов. У связанного поля тип — его тип в CRM: если в Pipedrive тип сменился, поле попадает в `retyped` (проблема `FIELD_TYPE_CHANGED`, не блокирующая), а варианты решаются по типу CRM. Новое поле без типа CRM с данными в проекте отмечается для `UNMAPPED_FIELD`. Новое поле заводится, только если в записях проекта у него есть значения (`filled`). Уже связанное поле обновляется всегда. Позиция — порядок Pipedrive. Видимость по воронкам переводится через ссылки воронок проекта.
- Почему здесь: spec, «Поля в проект» — «только поля, у которых есть значения в записях этого проекта». Заполненность считает вызывающий (`filledFieldKeys` по записям проекта, тикет 15). Так поле с данными только в воронке «Франч» попадает только в проект «Франч».
- Без него: каждый проект получил бы все 174 поля аккаунта, в том числе пустые и тестовые.
- Требование: [Что сделать, п. 3](../issues/08-fields-one-to-one.md#что-сделать)
- Риски и пробелы test-ов: поле, которое видно только в воронках без маршрута в этот проект, видно во всех воронках. Это решение без владельца. Группы полей Pipedrive в API нет (ни v1, ни v2), поэтому все поля ложатся в группу «Pipedrive». Смена типа поля в Pipedrive не переносится (комментарий `shortcut:` в коде). Если бы варианты решались по новому типу Pipedrive, поле `text`, ставшее `enum`, получило бы варианты, триггер `field_option_type` отказал бы, и откатывался бы весь проход сущности. Тест «смена типа поля в Pipedrive» проверяет varchar→enum и enum→varchar.

## 5. Значения записи в `custom`, остальное — в `pipedrive_unmapped`

Code: `apps/api/src/pipedrive-sync/fields.ts:548-574` · key lines: 553, 554, 560, 563, 566, 568, 569, 573
```ts
  const custom: Record<string, FieldValue> = {}
  const unmapped: Record<string, unknown> = {}
  const unmappedFields: string[] = []
  for (const [key, raw] of values) {
    const pd = fields.get(key)
    if (pd && isPurchaseField(entity, pd.name)) {
      unmapped[key] = raw
      continue
    }
    const linkedId = fieldLinks.get(key)
    const crm = linkedId === undefined ? undefined : crmFields.get(linkedId)
    // Тип в Pipedrive сменился (FIELD_TYPE_CHANGED) — значение нового вида в CRM не пишется.
    const sameType = !pd || crmFieldType(pd.type) === crm?.type
    const value =
      crm && sameType
        ? await convert(trx, key, crm.type as FieldType, raw, optionLinks, pd?.options ?? [])
        : null
    if (crm && value !== null) {
      custom[crm.code] = value
    } else {
      unmapped[key] = raw
      unmappedFields.push(key)
    }
  }

  await writeUnmapped(trx, entity, String(pdId), unmapped)
  return { custom, unmappedFields }
```

- Что делает: каждое непустое значение записи Pipedrive v2 переводит по ссылке поля в значение CRM (`convert`): вариант по id Pipedrive, несколько вариантов, сумма с валютой, интервал дат, время, адрес, пользователь по ссылке `user`. Остальные типы проверяет `normalizeFieldValue`. Если тип поля в Pipedrive не совпадает с типом в CRM, значение не переводится. Что не легло, уходит в `pipedrive_unmapped`: поле без ссылки, неизвестный вариант, валюта вне EUR/UAH/USD, пользователь без ссылки. Ключ этого поля возвращается для проблемы `UNMAPPED_FIELD`. Значения брони и пакетов тоже уходят в `pipedrive_unmapped`, но без проблемы.
- Почему здесь: тикет, п. 4 — функция `mapCustomValues`, которой пользуются тикеты 09 и 11. Четвёртый аргумент — описания полей: без них не отличить поле брони от нового поля. Проблемы поднимает вызывающий (`raiseUnmappedFields`) после своей транзакции: `raiseIssue` пишет своей транзакцией (тикет 02).
- Без него: значения полей Pipedrive не попали бы в карточку, а непереносимые потерялись бы.
- Требование: [Что сделать, п. 4, 6](../issues/08-fields-one-to-one.md#что-сделать)
- Риски и пробелы test-ов: форма составных значений v2 (`value`/`until`, `value`/`currency`, адрес с `value`) взята из руководства Pipedrive по переходу на v2. На настоящих данных её не проверяли: это сделает тикет 23 у владельца. Ссылки полей читаются на каждую запись (комментарий `shortcut:`).

## 6. Строка `pipedrive_unmapped` записи — ключ `custom_fields`

Code: `apps/api/src/pipedrive-sync/fields.ts:636-650` · key lines: 641, 642, 646
```ts
  await trx
    .insertInto('pipedrive_unmapped')
    .values({
      project_id: currentProject,
      entity_type: entity,
      entity_id: pdId,
      data: JSON.stringify({ custom_fields: unmapped }),
    })
    .onConflict((oc) =>
      oc.columns(['project_id', 'entity_type', 'entity_id']).doUpdateSet({
        data: sql`pipedrive_unmapped.data || excluded.data`,
        updated_at: sql`now()`,
      }),
    )
    .execute()
```

- Что делает: кладёт непереносимые значения в `data.custom_fields` строки записи. `entity_type` — сущность CRM, `entity_id` — id Pipedrive. Повтор заменяет только ключ `custom_fields`, а когда непереносимого не осталось, ключ убирается.
- Почему здесь: spec, «Модель данных» — `pipedrive_unmapped` хранит значения, которым нет места в CRM, «ничего не теряется». Почему `entity_id` — id Pipedrive: при создании записи её id в CRM ещё нет. Это решение без владельца. Почему ключ `custom_fields`, а не весь `data`: в ту же строку пишут и другие тикеты. Это тоже решение без владельца.
- Без него: значения брони и пакетов (тикет 27) и непереносимые значения пропали бы.
- Требование: [Что сделать, п. 4, 5](../issues/08-fields-one-to-one.md#что-сделать)
- Риски и пробелы test-ов: тикеты 09, 11 и 27 должны читать и писать эту строку по тем же правилам: `entity_id` — id Pipedrive, свой ключ в `data`.

## 7. Что сознательно не меняли

- Миграции нет: хватает таблиц `field_*`, `external_link`, `pipedrive_issue` и `pipedrive_unmapped`.
- Подкоманды CLI нет: CLI заводит тикет 05, этот тикет отдаёт функции `fetchPdFields`, `syncProjectFields`, `filledFieldKeys`, `mapCustomValues`.
- `apps/api/src/fields/**` не правили: код поля подбирается так же, как в конструкторе полей (`fieldCodeFromName`, суффикс `_2`).
- Вариант, удалённый в Pipedrive, в CRM не архивируется: значения его хранят.

## 8. Как проверено

- До реализации тест был красным: модуль `./fields.ts` не найден.
- `pnpm vitest run apps/api/src/pipedrive-sync/fields.test.ts apps/api/src/pipedrive-sync/links.test.ts apps/api/src/pipedrive-sync/context.test.ts apps/api/src/cli/project-preset.test.ts` — exit 0.
- Доработка после review: смена типа в Pipedrive. Три мутанта роняют тест: тип CRM у связанного поля, проверка типа в `mapCustomValues`, проблема `FIELD_TYPE_CHANGED`.
- `gate fast` — exit 0 (lint и typecheck).
- Восемь мутантов — каждый роняет тест: условие заполненности, список брони, тип `text`, переименование, новый вариант, поиск удалённых полей, значения брони в `pipedrive_unmapped`, видимость по воронкам.

## Проверить себя

1. Почему поле, у которого нет значений в проекте, на повторном проходе всё же обновляется?
   - Ответ: условие пропуска действует только для нового поля. Уже связанное поле (`existing`) обновляется всегда, чтобы переименование и новые варианты дошли и до него.
   - Строки: `apps/api/src/pipedrive-sync/fields.ts:257-268`
2. Чем значение поля «Пакет» отличается в `mapCustomValues` от значения нового, ещё не заведённого поля?
   - Ответ: оба попадают в `pipedrive_unmapped`, но ключ «Пакета» не возвращается в `unmappedFields`, поэтому проблемы `UNMAPPED_FIELD` для него нет.
   - Строки: `apps/api/src/pipedrive-sync/fields.ts:553-569`
3. Что будет в `pipedrive_unmapped` после повтора записи, у которой все значения легли в CRM?
   - Ответ: ключ `custom_fields` убирается из строки, а другие ключи, которые пишут другие тикеты, остаются.
   - Строки: `apps/api/src/pipedrive-sync/fields.ts:626-634`

## 9. Что нашёл review и что осталось

> VERIFIED
>
> Act on пункт прошлого вердикта (комментарий 7662672067) исправлен: при смене типа в Pipedrive тип поля в CRM остаётся прежним, проход не падает.
>
> Act on: ничего.
>
> Consider:
> - `apps/api/src/pipedrive-sync/fields.ts:338`, `:570-572` — проблема `FIELD_TYPE_CHANGED` открывается и не закрывается, если тип в Pipedrive вернут обратно (так же, как `FIELD_DELETED`). Значения нового вида дают ещё и `UNMAPPED_FIELD` по тому же ключу — на одно поле две проблемы. Закрытие проблем — тикет 16 (опрос изменений).
>
> Noted:
> - `apps/api/src/pipedrive-sync/fields.ts:262-263`, `:325-327` — тип связанного поля берётся из CRM, варианты заводятся только по нему; `:559-564` — при несовпадении типов значение уходит в `pipedrive_unmapped`.
> - Обратный случай (single_option → varchar в Pipedrive) проверен тестом `apps/api/src/pipedrive-sync/fields.test.ts:571-630`: варианты сохраняются, значение не пишется как id варианта.
> - Связанное поле с ставшим неподдержанным типом теперь даёт `FIELD_TYPE_CHANGED`, а не `UNMAPPED_FIELD`; название и позиция продолжают обновляться — согласуется с Code story.
> - В «Результате» тикета записаны решения: видимость по воронкам, единая группа «Pipedrive» (подтвердить владельцу), смена типа не переносится.
>
> Проверено: vitest по 2 файлам (39 тестов) exit 0, `pnpm lint` exit 0, `pnpm typecheck` exit 0, story-check exit 0, два мутанта на новой проверке типа — красные.
> Не удалось проверить: третий мутант исполнителя не повторялся.
>
> Review depth: low
> Review tokens: 51739
>
> Could not verify: третий мутант исполнителя не повторялся; вид составных значений v2 на живом Pipedrive (тикет 23)

Code: `apps/api/src/pipedrive-sync/fields.ts:338-338` · key lines: 338

```ts
  for (const key of report.retyped) await raiseIssue(db, issue(key, FIELD_TYPE_CHANGED))
```

Code: `apps/api/src/pipedrive-sync/fields.ts:262-263` · key lines: 262

```ts
      const type = existing ? (existing.type as FieldType) : pdType
      if (existing && pdType !== type) report.retyped.push(pd.key)
```
