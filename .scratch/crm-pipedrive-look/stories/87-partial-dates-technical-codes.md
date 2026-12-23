# Code story — crm-pipedrive-look 87: Недописанная дата не стирает прежнюю, год «26» не превращается в 0026, в журнале нет технических кодов

Kind: pr · Epic: crm-pipedrive-look · Ticket: 87 · PR: - · Language: ru

## 1. Что было не так

Стёртая часть даты и Enter сохраняли пустое значение без сообщения. Год «26» записывался как 0026, а на экране был 1926. «Журнал дій» показывал `deals.trash` и id записей, отчёт отмены — `title` и `amount`.
- Требование: [Что сделать](../issues/87-partial-dates-technical-codes.md#что-сделать)

## 2. Поле отличает недописанное от пустого

Code: `apps/web/src/components/date-input/date-input.tsx:31-38` · key lines: 32, 37
```tsx
  const read = (input: HTMLInputElement) =>
    onValue(input.validity.badInput ? UNFINISHED : input.value)
  // Пока значение поля не меняется ('' → ''), браузер событий ввода не шлёт: часть даты,
  // набранная в пустом поле, видна только по клавишам и уходу фокуса. Значение, которое поле
  // показать не может, так не стирается: смотрим лишь на переход «дописано — недописано».
  const sync = ({ currentTarget }: SyntheticEvent<HTMLInputElement>) => {
    if (currentTarget.validity.badInput !== (value === UNFINISHED)) read(currentTarget)
  }
```
- Что делает: спрашивает у браузера `validity.badInput`. Недописанное поле отдаёт наружу слово `UNFINISHED`, пустое — пустую строку. `sync` ловит случай, когда в пустом поле набрали часть даты: значение не менялось, и события ввода нет.
- Почему здесь: одно поле для карточек, форм, задач и фильтров; комментарий в файле объясняет, почему пустой строки мало.
- Без него: «15.__.2026» и очищенное поле неотличимы, и сохраняется пустое.
- Требование: [Что сделать, п. 1](../issues/87-partial-dates-technical-codes.md#что-сделать)
- Риски и пробелы test-ов: happy-dom не умеет вводить дату по частям, поэтому тесты подменяют `badInput`. Настоящее поведение проверено в Chromium; Safari и Firefox не проверялись.

## 3. Границы года в одном месте

Code: `packages/shared/src/fields/values.ts:108-124` · key lines: 108, 109, 118, 123
```ts
export const DATE_YEAR_MIN = 1800
export const DATE_YEAR_MAX = 2999

/**
 * Что не так с днём `ГГГГ-ММ-ДД`; null — годится. `format` — не день календаря: 30 февраля, год
 * 0000 (его нет у PostgreSQL, тикет crm-integrations-api/28). `year` — день есть, но год вне
 * DATE_YEAR_MIN–DATE_YEAR_MAX; пять цифр года отдаёт поле даты браузера.
 */
export function calendarDayProblem(value: unknown): 'format' | 'year' | null {
  if (typeof value !== 'string') return 'format'
  if (LONG_YEAR.test(value)) return 'year'
  if (!DATE.test(value) || value.startsWith('0000')) return 'format'
  const date = new Date(`${value}T00:00:00Z`)
  if (Number.isNaN(date.getTime()) || !date.toISOString().startsWith(value)) return 'format'
  const year = Number(value.slice(0, 4))
  return year < DATE_YEAR_MIN || year > DATE_YEAR_MAX ? 'year' : null
}
```
- Что делает: различает «нет такого дня» и «год вне границ». Пять цифр года — тоже «год»: такое значение отдаёт поле даты браузера.
- Почему здесь: тикет требует одни границы в `packages/shared` и называет этот файл.
- Без него: форма и API разошлись бы, и 0026 снова записывался бы.
- Требование: [Что сделать, п. 2](../issues/87-partial-dates-technical-codes.md#что-сделать)
- Риски и пробелы test-ов: сами числа 1800 и 2999 выбраны без владельца. 9999, которым иногда пишут «безстроково», теперь отклоняется.

## 4. Прежняя дата не мешает правке

Code: `packages/shared/src/fields/values.ts:162-166` · key lines: 165
```ts
/** `previous` — прежний день записи: с годом вне границ он допустим, пока его не меняют. */
function dateProblem(raw: unknown, previous: unknown): 'format' | 'year' | null {
  const problem = calendarDayProblem(raw)
  return problem === 'year' && raw === previous ? null : problem
}
```
- Что делает: дату с годом вне границ принимает, если она уже лежит в записи и её прислали без изменений.
- Почему здесь: это правило «неизменённое значение не проверяется заново» из crm-integrations-api/28; у значения уже был `previous`.
- Без него: запись с 0026 нельзя было бы сохранить, не исправив дату.
- Требование: [Что сделать, п. 2](../issues/87-partial-dates-technical-codes.md#что-сделать)
- Риски и пробелы test-ов: дата закрытия и даты задачи хранятся не в своих полях, там то же правило повторено в `deals.ts` и `tasks.ts`; на каждое есть тест через API.

## 5. Ячейка списка остаётся открытой

Code: `apps/web/src/routes/deals/list/inline-cell.tsx:151-154` · key lines: 152, 154
```tsx
    // Недописанная дата: прежнее значение цело, ячейка открыта с введённым — можно дописать.
    const problem = unfinishedText(formRef.current)
    if (problem)
      return onFailed(new CellInvalid(t('inline.invalidWith', { field: label, problem })))
```
- Что делает: перед сохранением ищет в ячейке недописанное поле. Если есть, показывает ошибку и не закрывает ячейку.
- Почему здесь: в файле работают соседние тикеты, поэтому правка — несколько строк, а сам поиск лежит в `date-input.tsx`.
- Без него: ячейка закрывалась бы, а введённое терялось.
- Требование: [Что сделать, п. 1](../issues/87-partial-dates-technical-codes.md#что-сделать)
- Риски и пробелы test-ов: уход фокуса с ячейки повторяет сообщение; закрыть без сохранения — Escape.

## 6. Быстрое условие не пропадает

Code: `apps/web/src/components/filter-menu/quick-conditions.tsx:103-115` · key lines: 104, 109
```tsx
  // Недописанная дата условие не снимает: список не должен вдруг показать все записи.
  const isBad = (draft: Draft) => hasBadDate(draft.value) && !complete(draft)

  function update(edited: Draft[]) {
    const next = edited.map((draft) => ({
      ...draft,
      applied: isBad(draft) ? draft.applied : complete(draft),
    }))
    setDrafts(next)
    setSavedName(null)
    const quick = next.flatMap(({ applied }) => applied ?? [])
    if (JSON.stringify(quick) !== JSON.stringify(value.quick)) onChange(quick)
  }
```
- Что делает: пока дата в условии недописана, действует последнее годное условие этой строки.
- Почему здесь: быстрые условия применяются сразу, кнопки «Застосувати» у них нет.
- Без него: на время правки даты список показал бы все записи.
- Требование: [Что сделать, п. 1](../issues/87-partial-dates-technical-codes.md#что-сделать)
- Риски и пробелы test-ов: решено без владельца и записано в «Результат».

## 7. Показ не подменяет век

Code: `apps/web/src/format/format.ts:142-148` · key lines: 145
```ts
      const day = DAY.exec(value)
      if (day) {
        // Не Date.UTC: он читает год 26 как 1926.
        const ms = new Date(0).setUTCFullYear(Number(day[1]), Number(day[2]) - 1, Number(day[3]))
        return { ms, timeZone: 'UTC' }
      }
    }
```
- Что делает: собирает день через `setUTCFullYear`, а не `Date.UTC`: последний читает год 26 как 1926.
- Почему здесь: место названо в тикете.
- Без него: в записи 0026, а на экране 1926.
- Требование: [Что сделать, п. 3](../issues/87-partial-dates-technical-codes.md#что-сделать)
- Риски и пробелы test-ов: такое же чтение дня было в форме задачи (`task-draft.ts`), исправлено и покрыто тестом.

## 8. Имена в журнале — по правам читающего

Code: `apps/api/src/audit/routes.ts:158-175` · key lines: 164, 169
```ts
async function withTitles<A extends AuditEntry['action']>(
  c: Ctx,
  rows: Row[],
  page: AuditPage<A>,
): Promise<AuditPage<A>> {
  const refs = new Map(rows.map((row) => [row.id, namedRecords(row)]))
  const titles = await recordTitles(c, [...refs.values()].flat(), { includeMerged: true })
  return {
    ...page,
    items: page.items.map((item) => {
      const named = (refs.get(item.id) ?? []).flatMap(({ entityType, entityId }) => {
        const title = titles.get(titleKey(entityType, entityId))
        return title === undefined ? [] : [[entityId, title] as const]
      })
      return named.length === 0 ? item : { ...item, titles: Object.fromEntries(named) }
    }),
  }
}
```
- Что делает: собирает записи, которые журнал называл по id, и добавляет имена тех, что вернул `recordTitles`. Он уже отбирает записи по праву и охвату запроса.
- Почему здесь: клиент имён не знает, а право на журнал само по себе карточек не открывает.
- Без него: клиенту пришлось бы показывать id или спрашивать каждую запись отдельно.
- Требование: [Что сделать, п. 4](../issues/87-partial-dates-technical-codes.md#что-сделать)
- Риски и пробелы test-ов: слитую запись `recordTitles` раньше не называл; параметр `includeMerged` включает её только для журнала. Записи вне охвата, без права и удалённые окончательно остаются с id, на это есть тесты.

## 9. Поле отчёта отмены — словами

Code: `apps/web/src/routes/settings/history/undo-dialog.tsx:395-413` · key lines: 395, 407, 411
```tsx
  const unknown = t('dialog.unknownField')
  if (field.startsWith(CUSTOM)) {
    return (
      <CustomName
        projectId={projectId}
        entity={entityType as FieldEntity}
        code={field.slice(CUSTOM.length)}
        unknown={unknown}
      />
    )
  }
  if (entityType === 'contact' || entityType === 'organization') {
    return t(`timeline:fields.${field}` as 'timeline:fields.name', { defaultValue: unknown })
  }
  return t(
    [`dialog.fields.${field}`, `deal-card:fields.${field}`] as unknown as 'dialog.fields.stageId',
    { defaultValue: unknown },
  )
}
```
- Что делает: берёт подпись из карточки сделки или ленты контакта, у своего поля — название из настроек. Если подписи нет — «інше поле».
- Почему здесь: тикет называет экран отчёта отмены; подписи взяты готовые, чтобы совпадали с карточкой.
- Без него: в отчёте остались бы `title` и `amount`.
- Требование: [Что сделать, п. 5](../issues/87-partial-dates-technical-codes.md#что-сделать)
- Риски и пробелы test-ов: тест берёт список полей истории у API, поэтому новое поле без подписи его уронит.

## 10. Что сознательно не меняли

- Уже записанные даты и миграции: тикет запрещает их переписывать.
- Код переноса из Pipedrive: он зовёт общую проверку, и даты вне границ сами идут в `unmapped`.
- Даты периода на странице задач и в `tasks/list.ts`: файлы заняты другим тикетом.
- Ячейка списка при годе вне границ закрывается с прежним значением и сообщением, как при других неверных значениях.

## 11. Как проверено

- `pnpm vitest run <файл> --maxWorkers 1 --testTimeout 60000` по 19 изменённым файлам тестов, пять прогонов подряд каждого: exit 0.
- Мутанты в копии дерева: 17, все красные.
- Chromium на стенде e2e, 5 % данных сида, 1440 px: часть даты в карточке, ячейке, новой сделке, задаче и фильтре; годы «26» и 20265; полная очистка; отказ по ключу API; журнал uk и ru; отчёт отмены.
- Прежние ожидания о крайних допустимых годах изменены намеренно в четырёх файлах тестов: были 0001 и 9999, стали 1800 и 2999.

## Проверить себя

1. Почему нельзя отличить недописанную дату по значению поля?
   - Ответ: браузер отдаёт пустую строку и у недописанной, и у очищенной даты; разница только в `validity.badInput`.
   - Строки: `apps/web/src/components/date-input/date-input.tsx:31-38`
2. В сделке уже лежит дата 0026. Что будет, если поменять у неё другое поле, а дату прислать прежнюю?
   - Ответ: правка пройдёт. Год вне границ допустим, пока значение совпадает с прежним; новая дата с таким годом получит отказ.
   - Строки: `packages/shared/src/fields/values.ts:162-166`
3. Менеджер видит журнал, но не видит одну из слитых сделок. Что он прочтёт?
   - Ответ: id вместо имени: сервер добавляет только имена записей, которые вернул отбор по правам и охвату.
   - Строки: `apps/api/src/audit/routes.ts:158-175`
