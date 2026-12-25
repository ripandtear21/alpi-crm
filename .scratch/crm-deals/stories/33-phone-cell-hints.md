# Code story — crm-deals 33: Телефон в ячейке списка: подсказка о неполном и об общем номере

Kind: pr · Epic: crm-deals · Ticket: 33 · PR: #535 · Language: ru

## 1. Что было не так

В форме и карточке контакта человек видит, что номер похож на неполный или уже есть у другого клиента. При правке в ячейке списка не видел ни того ни другого: ответ сервера экран отбрасывал.
- Требование: [Что сделать](../issues/33-phone-cell-hints.md#что-сделать)

## 2. Под полем ячейки — та же подсказка, что в форме

Code: `apps/web/src/routes/deals/list/inline-cell.tsx:301-320` · key lines: 301, 309, 313
```tsx
  const hint = useIncompleteText(value)
  const hintId = useId()
  return (
    <span className="list-cell__phone">
      <Input
        size="sm"
        type="tel"
        aria-label={label}
        aria-describedby={hint === null ? undefined : hintId}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      {hint !== null && (
        <span id={hintId} role="status" className="ui-field__hint">
          {hint}
        </span>
      )}
    </span>
  )
}
```
- Что делает: под полем телефона показывает «Схоже, номер неповний» после паузы в наборе. Поле и подсказка связаны, программа чтения с экрана читает их вместе. Сохранение подсказку не спрашивает.
- Почему здесь: файл назван в тикете. Правило и текст берёт `useIncompleteText`, как форма. Поле одно на оба списка.
- Без него: короткий номер из ячейки сохранялся бы молча.
- Требование: [Что сделать](../issues/33-phone-cell-hints.md#что-сделать)
- Риски и пробелы test-ов: Enter раньше паузы 300 мс эту подсказку не покажет. Её покажет шаг 4, уже под записанным номером.

## 3. Ответ сервера больше не теряется

Code: `apps/web/src/routes/deals/list/lists-api.ts:588-590` · key lines: 588, 589
```ts
      const res = await request(projectId, 'PUT', path, body)
      return body.phones === undefined ? null : savedPrimaryPhone(await res.json())
    },
```
- Что делает: возвращает записанный основной телефон и у кого он ещё есть, — то, что ответил сервер. Правили не телефон — `null`.
- Почему здесь: `updateRelated` назван в тикете. Нового запроса нет: сервер и раньше присылал `phoneMatches` в ответе на запись.
- Без него: в списке сделок показать было бы нечего.
- Требование: [Что сделать](../issues/33-phone-cell-hints.md#что-сделать)
- Риски и пробелы test-ов: сообщение — только об основном номере, он и виден в ячейке. Остальные номера контакта показывает карточка.

## 4. Подсказки живут, пока в строке тот же контакт и тот же номер

Code: `apps/web/src/routes/deals/list/inline-cell.tsx:357-370` · key lines: 359, 360, 364, 365
```tsx
    note: (rowId: string, contactId: string | null, phone: string | null | undefined) => {
      const last = notes[rowId]
      if (!last || last.contactId !== contactId || last.phone !== phone) return null
      if (!last.match && !isPhoneIncomplete(last.phone)) return null
      return (
        <div className="list-cell__note">
          {/* Enter раньше паузы в наборе подсказку в поле не покажет: здесь её видно всегда. */}
          <PhoneIncompleteHint value={last.phone} />
          {last.match && <PhoneMatchText match={last.match} />}
        </div>
      )
    },
  }
}
```
- Что делает: под записанным номером говорит, что он похож на неполный и что он уже есть у другого клиента, — одно из двух или оба. Сменились контакт сделки или номер — подсказок нет.
- Почему здесь: пункты 1 и 2 тикета. Текст, ссылки и слова о клиенте вне доступа — `PhoneMatchText` из карточки, поэтому лишнего он не назовёт.
- Без него: человек, который быстро нажал Enter, не узнал бы, что номер короткий. У сделки, где контакт заменили на самого владельца номера, осталось бы «такой номер уже есть у» него же.
- Требование: [Что сделать](../issues/33-phone-cell-hints.md#что-сделать)
- Риски и пробелы test-ов: строка после правки ушла из списка по фильтру — подсказок не видно.

## 5. У другого клиента этого номера больше нет — его имя уходит из сообщений

Code: `apps/web/src/routes/deals/list/inline-cell.tsx:330-336` · key lines: 332, 333
```tsx
function withoutHolder(note: PhoneNote, contactId: string, phones: string[]): PhoneNote {
  const key = phoneKey(note.phone)
  if (!note.match || phones.some((phone) => phoneKey(phone) === key)) return note
  const contacts = note.match.contacts.filter((contact) => contact.id !== contactId)
  const nobody = contacts.length === 0 && note.match.outOfScope === null
  return { ...note, match: nobody ? null : { ...note.match, contacts } }
}
```
- Что делает: контакту записали телефон в соседней строке. Если среди всех его номеров из ответа сервера нет номера сообщения, его имя из сообщения уходит. Никого не осталось — уходит и сообщение.
- Почему здесь: замечание проверки PR.
- Без него: у Ірини стояло бы «номер уже є у Павло», хотя номер Павла только что исправили на том же экране.
- Требование: [Что сделать](../issues/33-phone-cell-hints.md#что-сделать)
- Риски и пробелы test-ов: номер исправили не в этом списке — сообщение остаётся до новой правки или до ухода со списка. Второй номер клиента и тот же номер в другом виде имя не убирают: сравнение — по ключу номера, как на сервере. Оба случая держат тесты.

## 6. Что сознательно не меняли

- Сервер, правило сравнения номеров и права: ответ `PUT /v1/contacts/{id}` прежний.
- Остальные ячейки и `list-view.tsx`.
- Пока номер вводят, о чужом клиенте ячейка не говорит: по тикету это сообщение — после сохранения.

## 7. Как проверено

- Локально ничего не запускалось: по поручению проверки идут на GitHub.
- Тесты: `inline-cell.test.tsx`, `contacts-list-page.test.tsx`, `lists-api.test.ts`. Номера прогонов — в «Результате» тикета.

## Проверить себя

1. Менеджер записал в сделке номер, который есть у клиента вне его доступа. Что он увидит и кто это решает?
   - Ответ: только имя менеджера или «поза вашим доступом», без имени клиента и ссылки. Решает сервер: экран показывает его ответ как есть.
   - Строки: `apps/web/src/routes/deals/list/lists-api.ts:588-590`
2. Зачем вместе с ответом хранится id контакта, если номер и так сравнивается?
   - Ответ: у сделки могут сменить контакт на того, у кого тот же номер. Номер в строке совпал бы, а сообщение было бы уже о самом контакте.
   - Строки: `apps/web/src/routes/deals/list/inline-cell.tsx:357-370`
