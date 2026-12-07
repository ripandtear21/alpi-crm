# Code story — crm-pipedrive-look 17: Правка в ячейке: список сделок

Kind: pr · Epic: crm-pipedrive-look · Ticket: 17 · PR: - · Language: ru

## 1. Что было не так

В списке сделок значение нельзя было поменять на месте: чтобы поправить сумму или ответственного, приходилось открывать карточку сделки. В Pipedrive при наведении на ячейку появляются синяя рамка и карандаш, и значение правится прямо в таблице (`docs/research/pipedrive-screens.md` §2.4, строка сверки 5.8).
- Требование: [Что сделать](../issues/17-inline-edit-deals-list.md#что-сделать)

## 2. Ячейка: Enter и уход фокуса сохраняют, Escape отменяет

Code: `apps/web/src/routes/deals/list/inline-cell.tsx:134-149` · key lines: 135, 136, 142, 144, 147
```tsx
  const commit = async (focusPencil: boolean) => {
    if (!openRef.current || draft === null || saving) return
    if (sameDraft(draft, editor.initial)) {
      close(focusPencil)
      return
    }
    setSaving(true)
    try {
      await editor.save(draft)
    } catch (error) {
      onFailed(error)
    } finally {
      setSaving(false)
      close(focusPencil)
    }
  }
```
- Что делает: сохраняет черновик ячейки. Без правки запроса нет. Отказ уходит в `onFailed` (текст в live-области списка), и ячейка закрывается в любом случае. Строка не менялась, поэтому в ней остаётся прежнее значение. `openRef` не даёт сохранить дважды, когда Enter сохраняет и затем уходит фокус.
- Почему здесь: тикет называет новый файл `inline-cell.tsx`. Пункты 1 и 3: «Enter или уход фокуса сохраняет, Escape отменяет», «Ошибка сохранения — значение возвращается, сообщение в live-области».
- Без него: правка не сохранялась бы. Либо отказ оставлял бы в ячейке несохранённое значение, будто оно записано.
- Требование: [Что сделать](../issues/17-inline-edit-deals-list.md#что-сделать), пункты 1 и 3
- Риски и пробелы test-ов: тесты «Escape отменяет» и «отказ сохранения» в `inline-cell.test.tsx`. Мутанты «onFailed убран» и «Escape сохраняет» ловятся. Уход фокуса проверен событием blur в happy-dom, в настоящем браузере не проверялся.

## 3. Клавиши и уход фокуса

Code: `apps/web/src/routes/deals/list/inline-cell.tsx:178-201` · key lines: 179, 182, 187, 193, 197, 199, 200
```tsx
  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close(true)
      return
    }
    const target = event.target as HTMLElement
    if (
      event.key === 'Enter' &&
      !event.nativeEvent.isComposing &&
      target.tagName !== 'TEXTAREA' &&
      target.tagName !== 'BUTTON'
    ) {
      event.preventDefault()
      void commit(true)
    }
  }
  // Фокус ушёл из ячейки (не на другое поле того же редактора) — сохранить.
  const onBlur = (event: FocusEvent<HTMLFormElement>) => {
    const next = event.relatedTarget as Node | null
    if (next && event.currentTarget.contains(next)) return
    void commit(false)
  }
```
- Что делает: Escape закрывает без запроса и возвращает фокус на карандаш. Enter сохраняет, кроме многострочного поля и кнопок. Уход фокуса за пределы редактора сохраняет. Переход между двумя полями одного редактора, например «сумма» и «валюта» своего поля-денег, не сохраняет.
- Почему здесь: пункт 1 тикета. Почему Enter в многострочном поле не сохраняет, не записано: так в нём остаётся перевод строки.
- Без него: с клавиатуры правку нельзя было бы ни сохранить, ни отменить.
- Требование: [Done when](../issues/17-inline-edit-deals-list.md#done-when), п. 3
- Риски и пробелы test-ов: тест «с клавиатуры: Tab до ячейки суммы, Enter, ввод, Enter» идёт через `user-event`. Выпадающие списки (`Select`) по Enter в настоящем браузере могут сначала раскрыться, это не проверялось.

## 4. Редакторы карточки — наружу, сохранение — параметром

Code: `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx:740-755` · key lines: 748, 750, 754
```tsx
/**
 * Редакторы стандартных полей сделки — одни и те же в «Деталях» и «Заповніть». Отказ API —
 * `error`: у каждого блока свой экземпляр и своя ошибка.
 */
function useDealEditors(card: DealCardModel) {
  const { t } = useTranslation('deal-card')
  const { deal } = card
  const [error, setError] = useState<unknown>(null)
  const save = async (change: DealChange) => {
    setError(null)
    const failure = await card.act(() => card.api.update(card.projectId, deal.id, change))
    setError(failure)
    return failure === null
  }
  return { ...dealValueEditors(deal, (field) => t(`fields.${field}`), save), error }
}
```
- Что делает: поля ввода и проверка ввода суммы, валюты, даты закрытия и названия теперь живут в экспортируемой `dealValueEditors`. Карточка передаёт ей своё сохранение через `card.act`, список — своё. Поведение карточки не изменилось.
- Почему здесь: тикет требует «те же редакторы, что в карточке… без копирования логики проверки». Вынос из `deal-sidebar.tsx` разрешил оркестратор на раннем ревью, файл добавлен в «Where in code».
- Без него: в списке была бы вторая копия разбора суммы (`Number(value.replace(',', '.'))`, неотрицательная, до копеек), и две копии со временем разошлись бы.
- Требование: [Что сделать](../issues/17-inline-edit-deals-list.md#что-сделать), пункт 1
- Риски и пробелы test-ов: тесты карточки `deal-card-page.test.tsx` (88) прошли без правок. Название в карточке по-прежнему правит своя форма шапки (`deal-header.tsx`): редактор `title` из `dealValueEditors` пока берёт только список.

## 5. Редактор карточки в ячейке: «неправильне значення»

Code: `apps/web/src/routes/deals/list/inline-cell.tsx:344-352` · key lines: 348, 349
```tsx
  const fromValueEditor = (editor: ValueEditor): CellEditor => ({
    initial: editor.initial,
    input: (draft, set) => editor.input(asText(draft), set),
    save: async (draft) => {
      if (!(await editor.onSave(asText(draft)))) {
        throw new CellInvalid(t('inline.invalid', { field: editor.label }))
      }
    },
  })
```
- Что делает: превращает редактор карточки в редактор ячейки. `false` от `onSave` значит «ввод не годится»: ячейка закрывается, а в live-области появляется «неправильне значення». Отказ API сохранение списка бросает исключением, а не возвращает `false`.
- Почему здесь: не записано.
- Без него: неверная сумма молча закрывала бы ячейку.
- Требование: [Что сделать](../issues/17-inline-edit-deals-list.md#что-сделать), пункты 1 и 3
- Риски и пробелы test-ов: отдельного теста на неверную сумму нет. Поле `type="number"` не даёт ввести буквы, отрицательная сумма сюда доходит.

## 6. Права: без права — нет карандаша

Code: `apps/web/src/routes/deals/list/inline-cell.tsx:515-542` · key lines: 518, 519, 520, 531
```tsx
    const own = fields.find((field) => customColumn(field) === key)
    if (own) {
      const editable =
        rights.edit &&
        fieldGroupAccess(permissions, { id: own.groupId, entity: 'deal' }) === 'edit' &&
        visibleInPipeline(own, row.pipelineId)
      if (!editable) return null
      return customEditor(own, fieldName(own, locale), row.custom?.[own.code], (custom) =>
        updateDeal(row, { custom }),
      )
    }

    const relatedInput = RELATED_INPUTS[key]
    if (relatedInput) {
      const id = relatedId(row, relatedInput.record)
      const resource = relatedInput.record === 'contact' ? 'contacts' : 'organizations'
      if (id === null || !can(permissions, resource, 'edit')) return null
      return {
        initial: RELATED_VALUE[key]?.(row) ?? '',
        input: textInput(label, relatedInput.type),
        save: async (draft) => {
          await api.updateRelated(projectId, relatedInput.record, id, {
            [relatedInput.change]: asText(draft),
          })
          await refresh()
        },
      }
    }
```
- Что делает: своё поле сделки правится, только если роль может менять сделку (`dealRights` карточки), группа поля у роли «изменять» и поле видно в воронке строки. Поле контакта или организации правится по праву «змінювати» контакт или организацию. Контакт вне охвата (имени нет) и сделка без организации не правятся. Без редактора ячейка остаётся как была, без карандаша.
- Почему здесь: пункты 2 и 3 тикета. `dealRights` принимает строку списка (`Pick<DealCard, 'ownerId' | 'status'>`, правка `deal-rights.ts`), так что права карточки и списка считает одна функция.
- Без него: карандаш был бы у полей, которые сервер всё равно отклонит.
- Требование: [Что сделать](../issues/17-inline-edit-deals-list.md#что-сделать), пункты 2 и 3
- Риски и пробелы test-ов: три теста: без права на сделку, без права на контакт, группа «только чтение». Мутанты всех трёх условий ловятся. Охват «команда» клиент не проверяет, как и карточка (`deal-rights.ts`, `shortcut:`): лишнюю правку отклонит сервер, и сообщение уйдёт в live-область.

## 7. Этап с обязательными полями — окно «Заповніть поля…»

Code: `apps/web/src/routes/deals/list/inline-cell.tsx:328-341` · key lines: 334, 335, 336, 339
```tsx
  const changeStage = async (row: DealRow, stageId: string, custom?: Record<string, unknown>) => {
    try {
      await api.changeDealStage(projectId, row.id, stageId, custom)
      await refresh()
      return null
    } catch (error) {
      const missing =
        error instanceof ListsApiError ? readRequiredFieldsMissing(error.code, error.details) : null
      if (!missing) throw error
      const stageName =
        pipelines.flatMap((p) => p.stages).find((stage) => stage.id === stageId)?.name ?? ''
      return { row, stageId, stageName, missing }
    }
  }
```
- Что делает: отказ 422 с перечнем незаполненных полей превращается в состояние окна. Окно — тот же `RequiredFieldsDialog`, что в шапке карточки. Его «Зберегти» повторяет смену этапа вместе со значениями. Другой отказ уходит в live-область.
- Почему здесь: пункт 2 тикета: «Обязательные поля этапа (окно «Заповніть поля…») — как при правке в карточке».
- Без него: смена этапа с обязательными полями давала бы только сообщение об ошибке, и этап нельзя было бы сменить из списка.
- Требование: [Done when](../issues/17-inline-edit-deals-list.md#done-when), п. 2
- Риски и пробелы test-ов: тест «смена этапа с обязательными полями…» и мутант «окно не открывается». Этап выбирается только в пределах воронки строки, перенос в другую воронку — в карточке.

## 8. Телефон контакта: остальные телефоны не теряются

Code: `apps/web/src/routes/deals/list/lists-api.ts:514-529` · key lines: 523, 524, 525
```ts
    updateRelated: async (projectId, record, id, change) => {
      const path = `/${record === 'contact' ? 'contacts' : 'organizations'}/${encodeURIComponent(id)}`
      const body: Record<string, unknown> = {}
      if (change.custom) body.custom = change.custom
      if (record === 'organization') {
        if (change.address !== undefined) body.address = orNull(change.address)
        if (change.website !== undefined) body.website = orNull(change.website)
      } else if (change.phone !== undefined || change.email !== undefined) {
        // Телефоны и email контакта — списки, а в строке сделки только основной: остальные
        // берутся из записи, чтобы правка ячейки их не потеряла.
        const contact = await json<{ phones: string[]; emails: string[] }>(projectId, 'GET', path)
        if (change.phone !== undefined) body.phones = replaceFirst(contact.phones, change.phone)
        if (change.email !== undefined) body.emails = replaceFirst(contact.emails, change.email)
      }
      await request(projectId, 'PUT', path, body)
    },
```
- Что делает: у контакта телефоны и email — списки, а `PUT` заменяет список целиком. Поэтому клиент читает запись и заменяет только первый (основной) элемент. Адрес, сайт и свои поля пишутся напрямую.
- Почему здесь: тикет называет `lists-api.ts`. Пункт 2: «Колонки контакта и организации правятся как поля контакта и организации».
- Без него: правка телефона в ячейке стёрла бы остальные телефоны контакта.
- Требование: [Что сделать](../issues/17-inline-edit-deals-list.md#что-сделать), пункт 2
- Риски и пробелы test-ов: `lists-api.test.ts` проверяет тела запросов. Между чтением и записью другой пользователь может поменять телефоны контакта, и его правка потеряется: блокировки нет.

## 9. Что сознательно не меняли

- Колонки «ожидаемая дата закрытия» в списке нет (`LIST_COLUMNS.deals`), и тикет её не добавляет (решение оркестратора). Дату проверяет своё поле-дата сделки.
- Запрос правки — `PUT /v1/deals/:id`, как у карточки, а не `PATCH` из текста тикета (решение оркестратора).
- Метки правит `LabelPicker` карточки: каждая галочка сохраняется сразу, поэтому Escape уже поставленные метки не откатывает.
- Список контактов и организаций правку в ячейке не получил: это тикет 18.

## 10. Как проверено

- `pnpm vitest run apps/web/src/routes/deals/list/inline-cell.test.tsx` — exit 0, 14 тестов.
- `pnpm vitest run apps/web/src/routes/deals/list/lists-api.test.ts` — exit 0, 4 теста.
- Остальные тестовые файлы `routes/deals/list`, `deal-card-page.test.tsx`, `deal-changes.test.tsx`, `deal-panel.test.tsx`, `router.test.tsx`, `i18n.test.ts` и тесты списков контактов и организаций — по одному файлу, все exit 0.
- `gate fast` — exit 0, `[gate] green (fast): lint, typecheck`.

## Проверить себя

1. Пользователь правит сумму и нажимает Enter, сервер отвечает 500. Что увидит пользователь в ячейке и где он прочитает об отказе?
   - Ответ: в ячейке останется прежняя сумма: строка не менялась, ячейка закрывается в `finally`. Текст отказа уйдёт через `onFailed` в live-область списка.
   - Строки: `apps/web/src/routes/deals/list/inline-cell.tsx:134-149`
2. Почему правка основного телефона из ячейки сначала читает контакт?
   - Ответ: в строке сделки есть только основной телефон, а `PUT` контакта заменяет весь список. Без чтения записи остальные телефоны потерялись бы.
   - Строки: `apps/web/src/routes/deals/list/lists-api.ts:514-529`
3. Роль может менять контакты, но не сделки. Какие карандаши она увидит в строке?
   - Ответ: только у колонок контакта: поля сделки проверяют `rights.edit`, поля контакта — право «контакти: змінювати».
   - Строки: `apps/web/src/routes/deals/list/inline-cell.tsx:515-542`

## 11. Что нашёл review и что осталось

> VERIFIED
> Consider: [low] apps/web/src/routes/deals/list/inline-cell.css:51-58 — открытый редактор суммы шире ячейки: колонки сдвигаются на 30–50 px, имя ответственного переносится (скриншоты проверяющего list-hover-light.png и amount-editor-light.png); долг — задать полю ширину ячейки или наложить редактор поверх.
> Noted: окно «Заповніть поля для етапу …» в браузере не открыто — в тестовых данных нет этапа с обязательными полями; покрыто тестом inline-cell.test.tsx:284.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 103168
> Could not verify: окно «Заповніть поля для етапу …» в браузере — в тестовых данных нет обязательных полей этапа, покрыто тестом;
> Could not verify: фокус в тёмной теме не снимался;
> Could not verify: правка меток, организации и полей контакта в браузере не проверялась.

Code: `apps/web/src/routes/deals/list/inline-cell.css:51-58` · key lines: 51

```css
  cursor: auto;
  flex-wrap: wrap;
  padding-block: var(--s-1);
}

.list-cell--editing > * {
  min-width: 0;
}
```
