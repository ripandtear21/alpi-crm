# Code story — crm-pipedrive-look 71: Карточка сделки: выбрать и сменить организацию

Kind: pr · Epic: crm-pipedrive-look · Ticket: 71 · PR: - · Language: ru

## 1. Что было не так

«Заповніть» просил указать организацию сделки, но карандаша у строки не было, и в «Підсумку» стояло только название без правки. Организацию можно было задать лишь в списке сделок. Так было решено в `crm-deals/13`: «Организацию сделки карточка показывает, но не меняет».
- Требование: [Что сделать](../issues/71-deal-organization-in-card.md#что-сделать)

## 2. Кто может править и куда возвращается фокус

Code: `apps/web/src/routes/deals/$dealId/deal-organization.tsx:37-57` · key lines: 38, 43, 45, 49
```tsx
export function useOrganizationEdit(card: DealCardModel) {
  const canEdit = card.rights.edit && can(card.permissions, 'organizations', 'view')
  const [open, setOpen] = useState(false)
  const pencilRef = useRef<HTMLButtonElement>(null)
  const refocus = useRef(false)
  useEffect(() => {
    if (open || !refocus.current) return
    refocus.current = false
    pencilRef.current?.focus()
  }, [open])
  return {
    canEdit,
    open: open && canEdit,
    pencilRef,
    start: () => setOpen(true),
    close: () => {
      refocus.current = true
      setOpen(false)
    },
  }
}
```
- Что делает: одна правка на строку. Она доступна, когда роль меняет эту сделку и видит организации. После закрытия фокус возвращается на карандаш, если строка ещё на месте.
- Почему здесь: тикет требует тех же прав, что у ячейки списка (`rights.edit`). Право видеть организации добавлено по поручению к тикету: без него искать нечего, поиск ответит отказом. «Підсумок» и «Заповніть» берут одно правило.
- Без него: менеджер без права видел бы карандаш, а сервер отклонял бы сохранение или поиск.
- Требование: [Что сделать, п. 1](../issues/71-deal-organization-in-card.md#что-сделать)
- Риски и пробелы test-ов: охват «команда» клиент не проверяет, как и у остальных полей карточки (`deal-rights.ts`): лишнюю правку отклонит сервер. После заполнения строки в «Заповніть» фокус возвращать некуда, она исчезла.

## 3. Поиск — тот же выбор записи, что в списке

Code: `apps/web/src/routes/deals/$dealId/deal-organization.tsx:71-82` · key lines: 73, 74, 79
```tsx
  const lookup = useMemo(
    () => ({
      searchRecords: async (project: string, _kind: string, text: string) =>
        (await contactsApi.searchOrganizations(project, text)).map(({ id, name }) => ({
          id,
          label: name,
        })),
      recordLabel: async (project: string, _kind: string, id: string) =>
        (await api.organization(project, id)).name,
    }),
    [api, contactsApi],
  )
```
- Что делает: даёт `RecordPicker` две функции: поиск организаций по тексту и название по id. Паузу между буквами, минимум два символа и отбрасывание старых ответов делает сам `RecordPicker`.
- Почему здесь: тикет просит тот же способ, что в ячейке списка, а там `RecordPicker`. На странице сделки нет клиента меню «Фільтр», который даёт ему списки, поэтому функции собраны из клиентов, которые у карточки уже есть.
- Без него: `RecordPicker` без источника ничего не находит.
- Требование: [Что сделать, п. 1](../issues/71-deal-organization-in-card.md#что-сделать)
- Риски и пробелы test-ов: список ищет через `/v1/search`, карточка — через `/v1/organizations?q=`, как поле организации в блоке «Контакт». Ошибка поиска показывается как «Нічого не знайдено» — так устроен `RecordPicker`.

## 4. Сохранение: одно поле, без чужих правок

Code: `apps/web/src/routes/deals/$dealId/deal-organization.tsx:89-121` · key lines: 94, 98, 104, 107, 115, 120
```tsx
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (saving) return
    // Текст набран, а организация не выбрана: сохранять нечего, текст остаётся в поле.
    const input = searchInput()
    if (input && input.value.trim() !== '') {
      input.focus()
      return
    }
    if (chosen === opened) {
      onClose()
      return
    }
    // Кнопка «Зберегти» на время запроса недоступна и теряет фокус — он остаётся в форме, иначе
    // Escape закрыл бы панель сделки на канбане.
    input?.focus()
    setSaving(true)
    setError(null)
    const failure = await card.act(() => api.update(projectId, deal.id, { organizationId: chosen }))
    setSaving(false)
    if (failure === null) {
      onClose()
      return
    }
    setError(failure)
    // Сделку успели удалить или слить с другой: карточка перечитывается и показывает это сама.
    if (failure instanceof DealCardApiError && failure.code === 'DEAL_NOT_FOUND') card.refresh()
  }

  // Запрос уже ушёл: отмена не остановила бы его, а отказ никто не увидел бы.
  const cancel = () => {
    if (!saving) onClose()
  }
```
- Что делает: если текст набран, а организация не выбрана, форма остаётся открытой. Если выбор не менялся с момента открытия, запроса нет. Иначе уходит только `organizationId`, `null` снимает организацию. Отказ показан в форме; если сделки больше нет, карточка перечитывается. Пока запрос идёт, отмена (`cancel`: «Скасувати» и Escape) не действует, а фокус переходит в поиск.
- Почему здесь: `card.act` — общий путь правок карточки: ответ сервера встаёт в кэш, лента перечитывается. Поэтому «Заповніть», счётчик и «Підсумок» меняются сами.
- Без него: сравнение с нынешней организацией вместо организации на момент открытия вернуло бы прежнюю поверх правки коллеги. Набранный текст после снятия выбора молча снял бы организацию. Отмена во время запроса спрятала бы отказ, а конец старого запроса закрыл бы заново открытую форму с новым выбором.
- Требование: [Что сделать, п. 1](../issues/71-deal-organization-in-card.md#что-сделать)
- Риски и пробелы test-ов: версий записи у сервера нет. Если двое выбрали разные организации, останется последняя, обе записи видны в ленте. Так же работает список.

## 5. Строка «Підсумку»: ссылка, только если организация видна

Code: `apps/web/src/routes/deals/$dealId/deal-organization.tsx:203-212` · key lines: 204, 205, 208
```tsx
  let shown: ReactNode = '…'
  if (organization.isError) {
    shown = <span className="deal-card__empty">{t('organization.hidden')}</span>
  } else if (organization.data) {
    shown = (
      <Link to="/p/$code/organizations/$organizationId" params={{ code, organizationId }}>
        {organization.data.name}
      </Link>
    )
  }
```
- Что делает: пока организация загружается — «…», при отказе — «Організація поза вашим доступом.», иначе ссылка на карточку организации.
- Почему здесь: название приходит только из ответа сервера об организации, поэтому закрытое сервером имя сюда не попадает. Отказ проверяется раньше названия: после отказа прежний ответ остаётся в кэше запроса. Текст отказа — тот же, что в блоке «Організація» ниже. Такая же проверка добавлена в поле организации блока «Контакт» (`record-fields.tsx`).
- Без него: строка показывала бы «Не вказано» у сделки, где организация есть, но закрыта или удалена.
- Требование: [Что сделать, п. 1](../issues/71-deal-organization-in-card.md#что-сделать)
- Риски и пробелы test-ов: любая ошибка запроса, и сбой сети тоже, даёт тот же текст — как в блоке «Організація».

## 6. «Заповніть»: своя строка организации и счётчик

Code: `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx:326-330` · key lines: 326, 328, 329
```tsx
  const noOrganization = deal.organizationId === null

  const dealTotal = standard.length + (noOrganization ? 1 : 0) + dealFields.length
  const total = dealTotal + contactFields.length + organizationFields.length
  if (total === 0) return null
```
- Что делает: пустая организация считается вместе с полями сделки; строка `OrganizationFillRow` стоит после суммы и даты закрытия.
- Почему здесь: остальные стандартные поля правит `ValueEditor` с простым вводом, поиску записи он не подходит. Файл назван в тикете («Заповніть»).
- Без него: строка была бы видна, но счётчик и сам блок её не учитывали бы.
- Требование: [Что сделать, п. 1](../issues/71-deal-organization-in-card.md#что-сделать)
- Риски и пробелы test-ов: порядок строк прежний, отдельной проверки порядка нет.

## 7. Что сознательно не меняли

- Предупреждения о том, что организацию сменил коллега, нет; форма в «Заповніть» исчезает вместе со строкой, если организацию задал коллега. Это записано в тикете как известные ограничения.
- Сервер: тот же `PUT /v1/deals/:id`, что у ячейки списка.
- Организация контакта: она независима от организации сделки, правка одной не трогает другую.
- `ui/combobox.tsx` и `RecordPicker`: вид внутри формы задаёт `deal-organization.css`.
- Escape у суммы и даты закрытия: эти формы его по-прежнему не обрабатывают.

## 8. Как проверено

- `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-organization.test.tsx --maxWorkers 1 --testTimeout 60000` — 19 тестов, пять прогонов подряд, exit 0.
- `pnpm vitest run apps/web/src/components/record-fields/record-fields.test.tsx --maxWorkers 1 --testTimeout 60000` — 18 тестов, пять прогонов подряд, exit 0.
- Прежние тесты соседних экранов по одному файлу, без изменений: `deal-card-page.test.tsx` (102), `deal-panel.test.tsx` (17), `inline-cell.test.tsx` (14) — exit 0.
- Восемь мутантов первого раунда и пять второго в копии дерева, все красные.
- `gate fast` (линтер и типы) — exit 0.
- Стенд e2e, Chromium, настоящий сервер (первый раунд): выбор, снятие, лента, счётчик, удалённая организация, Escape в панели канбана, независимость организации контакта в обе стороны.

## Проверить себя

1. Коллега сменил организацию, пока у вас открыта форма, и вы нажали «Зберегти», ничего не выбрав. Что останется у сделки?
   - Ответ: организация коллеги. Выбор сравнивается с организацией на момент открытия формы, он не менялся, поэтому запроса нет.
   - Строки: `apps/web/src/routes/deals/$dealId/deal-organization.tsx:98-101`
2. Почему у сделки с закрытой организацией строка не показывает «Не вказано»?
   - Ответ: организация у сделки есть, но сервер её не отдал. «Не вказано» означало бы, что её нет, и звало бы заполнить.
   - Строки: `apps/web/src/routes/deals/$dealId/deal-organization.tsx:203-206`
3. Что нужно сделать, чтобы строка ушла из «Заповніть» и счётчик уменьшился?
   - Ответ: ничего отдельного: ответ сервера встаёт в кэш сделки, а строка и счётчик считаются из неё.
   - Строки: `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx:326-329`
