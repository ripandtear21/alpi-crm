# Code story — crm-pipedrive-look 18: Правка в ячейке: списки контактов и организаций

Kind: pr · Epic: crm-pipedrive-look · Ticket: 18 · PR: - · Language: ru

## 1. Что было не так

После тикета 17 значение правилось прямо в ячейке только в списке сделок. В списках контактов и организаций, чтобы поправить телефон или сайт, приходилось открывать карточку записи. В Pipedrive списки людей и организаций правятся так же, как список сделок (`docs/research/pipedrive-screens.md` §4.2, §4.4, строка сверки 5.8).
- Требование: [Что сделать](../issues/18-inline-edit-contacts-orgs.md#что-сделать)

## 2. Список выбирает правку по типу записей

Code: `apps/web/src/routes/deals/list/list-view.tsx:884-898` · key lines: 887, 888, 893
```tsx
                        )}
                        {shownColumns.map((key) => (
                          <td key={key} className={cx(allColumns[key]?.numeric && 'ui-table__num')}>
                            {entity === 'deals'
                              ? inline.cell(
                                  key,
                                  row as unknown as DealRow,
                                  allColumns[key]?.cell(row),
                                )
                              : recordInline.cell(
                                  key,
                                  row as ContactRow | OrganizationRow,
                                  allColumns[key]?.cell(row),
                                )}
                          </td>
```
- Что делает: ячейку списка сделок по-прежнему рисует правка тикета 17 (`useDealInlineEdit`). Ячейку списков контактов и организаций рисует новая `useRecordInlineEdit`. Обе отдают тот же `InlineCell`: рамка и карандаш при наведении и фокусе, Enter и уход фокуса сохраняют, Escape отменяет.
- Почему здесь: тикет называет `list-view.tsx` и `inline-cell.tsx` и просит «тот же механизм тикета 17». Колонки своих полей собирает `ListView`, поэтому правка подключена в нём, а не в страницах списков.
- Без него: в списках контактов и организаций не было бы карандашей.
- Требование: [Что сделать](../issues/18-inline-edit-contacts-orgs.md#что-сделать)
- Риски и пробелы test-ов: тесты списков контактов и организаций идут через настоящее дерево маршрутов. Тесты тикета 17 (`inline-cell.test.tsx`, 14) прошли без правок.

## 3. Права: «змінювати» и доступ к группе поля

Code: `apps/web/src/routes/deals/list/inline-cell.tsx:833-851` · key lines: 836, 840, 844
```tsx
  function editorFor(key: string, row: ContactRow | OrganizationRow, label: string) {
    if (!access || !entity) return null
    const { permissions } = access
    if (!can(permissions, entity, 'edit')) return null
    const own = fields.find((field) => customColumn(field) === key)
    if (own) {
      // Группа «только чтение» не правится; поля скрытых групп сервер в `fields` не отдаёт.
      if (fieldGroupAccess(permissions, { id: own.groupId, entity: record }) !== 'edit') {
        return null
      }
      return customEditor(own, label, row.custom?.[own.code], async (custom) => {
        await api.updateRelated(projectId, record, row.id, { custom })
        await refresh()
      })
    }
    return entity === 'contacts'
      ? contactEditor(key, row as ContactRow, label)
      : organizationEditor(key, row as OrganizationRow, label)
  }
```
- Что делает: пока права не загрузились или у роли нет права «змінювати» контакты (организации), редактора нет, и ячейка остаётся как была, без карандаша. Своё поле правится, только если группа поля у роли «змінювати». Сохраняется оно через `updateRelated`, как колонки полей контакта и организации в списке сделок. Поля скрытых групп в список не приходят, и колонки у них нет.
- Почему здесь: тикет требует «Права — «изменять» контакты и организации, скрытые поля не правятся». Путь `updateRelated` для своих полей принят на раннем ревью.
- Без него: роль без права видела бы карандаш, а сервер отвечал бы 403 на каждую правку.
- Требование: [Что сделать](../issues/18-inline-edit-contacts-orgs.md#что-сделать), [Done when](../issues/18-inline-edit-contacts-orgs.md#done-when), п. 1
- Риски и пробелы test-ов: тесты без права сначала ждут кнопку «+ Людина» («+ Організація»): она появляется только после загрузки прав. Мутанты «право не проверяется» и «группа не проверяется» красные. Охват записи (свои, команда) клиент не проверяет, как и карточка (`record-rights.ts`, `shortcut:`): лишнюю правку отклонит сервер, и текст отказа уйдёт в live-область.

## 4. Телефон и email: остальные значения не теряются

Code: `apps/web/src/routes/deals/list/inline-cell.tsx:750-762` · key lines: 758, 759
```tsx
    if (key === 'phone' || key === 'email') {
      const list = key === 'phone' ? 'phones' : 'emails'
      return {
        initial: row[key] ?? '',
        input: textInput(label, key === 'phone' ? 'tel' : 'email'),
        save: async (draft) => {
          // В строке только основной телефон или email, а PUT заменяет список целиком: остальные
          // берутся из записи прямо перед записью, чтобы правка ячейки их не потеряла.
          const contact = await contactsApi.contact(projectId, row.id)
          await save({ [list]: replaceFirst(contact[list], asText(draft)) })
        },
      }
    }
```
- Что делает: сохраняет основной телефон или email через запрос изменения контакта карточки (`ContactsApi.updateContact`, одно поле). Остальные телефоны контакта читаются из записи прямо перед записью, и заменяется только первый элемент. Остальные стандартные поля (имя и фамилия, организация, язык; у организации название, адрес и сайт) уходят тем же запросом карточки, по одному полю.
- Почему здесь: бриф просит переиспользовать API-путь страницы контакта (тикет 30): `updateContact` с одним полем. Чтение перед `PUT` и `replaceFirst` (`lists-api.ts`) взяты у правки колонки контакта в списке сделок (тикет 17).
- Без него: правка телефона в ячейке стёрла бы остальные телефоны контакта.
- Требование: [Done when](../issues/18-inline-edit-contacts-orgs.md#done-when), п. 1
- Риски и пробелы test-ов: тест «телефон: Enter сохраняет…» проверяет тело запроса `{ phones: [новый, второй] }`. Мутант «без replaceFirst» красный. Между чтением и записью другой пользователь может поменять телефоны контакта, и его правка потеряется: блокировки нет.

## 5. Отказ API — его текстом, значение возвращается

Code: `apps/web/src/routes/deals/list/inline-cell.tsx:687-701` · key lines: 689, 694, 697, 698
```tsx
  /** Текст отказа: проверка ввода, нет права, отказ API записи — его текстом, как в форме контакта. */
  const failText = (label: string, error: unknown) => {
    if (error instanceof CellInvalid) return error.message
    if (
      (error instanceof ListsApiError || error instanceof ContactsApiError) &&
      error.status === 403
    ) {
      return t('inline.denied', { field: label })
    }
    if (error instanceof ContactsApiError) {
      if (INVALID_INPUT.includes(error.code)) return t('inline.invalid', { field: label })
      return t('inline.failedWith', { field: label, problem: contactError(error).text })
    }
    return t('inline.failed', { field: label })
  }
```
- Что делает: собирает текст отказа для live-области списка. Отказ записи переводится тем же `useContactError`, что у формы контакта: дубль телефона даёт «Не вдалося зберегти «Телефон»: Контакт з цим телефоном уже є. Значення повернуто.». Неразбираемый ввод (`INVALID_PHONE`, `INVALID_EMAIL`, `INVALID_CONTACT`, `INVALID_ORGANIZATION`) даёт «неправильне значення». Ячейка закрывается, и в ней остаётся прежнее значение: строка не менялась.
- Почему здесь: тикет требует «дубль телефона показывает ошибку API и возвращает значение». Новый ключ перевода — `lists:inline.failedWith` (uk и ru).
- Без него: при дубле пользователь увидел бы только «Не вдалося зберегти», без причины.
- Требование: [Done when](../issues/18-inline-edit-contacts-orgs.md#done-when), п. 1 и 4
- Риски и пробелы test-ов: тест «дубль телефона…» и мутант «общий текст вместо текста API» (красный). Ссылку «Відкрити існуючий», которая есть в форме контакта, live-область не показывает: в ней только текст.

## 6. Что сознательно не меняли

- Страницы `contacts-list-page.tsx` и `organizations-list-page.tsx` не изменились: правка собирается в `ListView` по типу списка.
- Колонки «Власник», даты, число сделок и «Можливий дубль» не правятся: тикет их не называет.
- Правка имени открывает два поля, «Ім'я» и «Прізвище», одно под другим: на время правки строка становится выше.
- В `lists.test.tsx` поиск кнопки сортировки «Ім'я» сужен до `/^Ім'я/`: иначе он находил и карандаш «Змінити «Ім'я»».

## 7. Как проверено

- `pnpm vitest run apps/web/src/routes/contacts/contacts-list-page.test.tsx apps/web/src/routes/organizations/organizations-list-page.test.tsx` — exit 0, 27 тестов.
- `inline-cell.test.tsx`, `lists.test.tsx`, `filter-columns.test.tsx` — по одному файлу, exit 0. `i18n.test.ts` — exit 0. Тесты карточек контакта и организации и `app-layout.test.tsx` — exit 0.
- Шесть мутантов правил тикета (право, группа поля, `replaceFirst`, текст отказа API, пустое имя, пустой адрес) красные.
- `gate fast` — exit 0, `[gate] green (fast)`: lint и typecheck.
- Снимки 1440 px в светлой и тёмной теме сняты Playwright на своём стенде (тестовые данные `pnpm seed`).

## Проверить себя

1. Почему правка основного телефона в списке контактов сначала читает контакт?
   - Ответ: в строке списка есть только основной телефон, а `PUT` контакта заменяет весь список телефонов. Чтение записи сохраняет остальные номера.
   - Строки: `apps/web/src/routes/deals/list/inline-cell.tsx:750-762`
2. Роль может менять контакты, но группа своего поля у неё «только чтение». Какие карандаши она увидит?
   - Ответ: у стандартных полей контакта и у своих полей групп с доступом «змінювати». У поля группы «только чтение» карандаша нет, а поле скрытой группы не показывается вовсе.
   - Строки: `apps/web/src/routes/deals/list/inline-cell.tsx:833-851`
3. Что увидит пользователь, если введёт телефон другого контакта?
   - Ответ: ячейка закроется с прежним номером, а в live-области появится «Не вдалося зберегти «Телефон»: Контакт з цим телефоном уже є…».
   - Строки: `apps/web/src/routes/deals/list/inline-cell.tsx:687-701`

## 8. Что нашёл review и что осталось

> VERIFIED
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 69208
> Не смог проверить: охват записей «свои»/«команда» на клиенте (сервер отвечает 403); сенсорные экраны; остальные пять мутаций исполнителя; pnpm verify и e2e локально — их прогнал CI головы PR (ci-ok pass).
