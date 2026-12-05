# Code story — crm-pipedrive-look 30: Страница контакта: поля правятся на месте, как в сделке

Kind: pr · Epic: crm-pipedrive-look · Ticket: 30 · PR: - · Language: ru

## 1. Что было не так

На странице контакта стандартные поля (имя, фамилия, телефоны, email, язык, организация) менялись только окном «Змінити контакт». Сверка с Pipedrive (строка 11.9) отметила это как блокирующее расхождение. Решение владельца 2026-12-04: «работает как в Pipedrive» — каждое поле правится на месте: карандаш при наведении и фокусе, Enter сохраняет, Escape отменяет. Тот же компонент нужен блоку «Контакт» в сделке (тикет 31).
- Требование: [Что сделать](../issues/30-contact-fields-inline-edit.md#что-сделать)

## 2. Одно право на все поля и режим сделки

Code: `apps/web/src/components/record-fields/record-fields.tsx:82-97` · key lines: 82, 87, 93, 94
```tsx
  const canEdit = can(permissions, 'contacts', 'edit')
  const row: RowProps = {
    contact,
    canEdit,
    save: async (input) => {
      onSaved(await api.updateContact(projectId, contact.id, input))
    },
  }
  return (
    <div className="record-fields">
      <dl className="record-card__rows">
        {mode === 'contact' && <NameRow {...row} field="firstName" />}
        {mode === 'contact' && <NameRow {...row} field="lastName" />}
        <KeysRow {...row} field="phones" />
        <KeysRow {...row} field="emails" />
        <LanguageRow {...row} />
```
- Что делает: право «контакти: змінювати» считается один раз и передаётся всем строкам и своим полям. Правка строки уходит запросом изменения контакта только с одним полем, ответ — контакт целиком — отдаётся экрану через `onSaved`. В режиме `deal` строк имени и фамилии нет.
- Почему здесь: тикет называет `components/record-fields/record-fields.tsx` и «режим сделки» для тикета 31. Почему в сделке нет имени: тикет 31 показывает имя-ссылку в шапке блока.
- Без него: без права пользователь видел бы карандаш, а сервер отвечал бы 403 на каждую правку.
- Требование: [Что сделать](../issues/30-contact-fields-inline-edit.md#что-сделать), п. 1, 3
- Риски и пробелы test-ов: охват контакта клиент не знает (`record-rights.ts`, shortcut): карандаш виден при праве, а контакт вне охвата сервер отклонит, текст отказа покажет форма. Мутанты «canEdit всегда true» и «режим сделки с фамилией» красные.

## 3. Форма строки: Enter сохраняет, Escape отменяет

Code: `apps/web/src/components/record-fields/record-fields.tsx:206-222` · key lines: 212, 214, 218, 220
```tsx
  if (edit.editing) {
    body = (
      <form
        className="record-field__form"
        aria-label={label}
        noValidate
        onSubmit={(event: FormEvent) => {
          event.preventDefault()
          onSubmit()
        }}
        onKeyDown={(event) => {
          // Открытый список (ui/combobox.tsx) закрывается своим Escape и отмечает его.
          if (event.key !== 'Escape' || event.defaultPrevented) return
          event.preventDefault()
          edit.close()
        }}
      >
```
- Что делает: правка строки — настоящая форма, поэтому Enter в поле отправляет её. Escape внутри формы закрывает правку без запроса. Escape, который уже обработал открытый список организаций (`ui/combobox.tsx` вызывает `preventDefault`), только закрывает список.
- Почему здесь: одна обёртка для всех шести стандартных строк, поведение задаёт тикет, п. 1.
- Без него: Escape в списке организаций закрывал бы всю правку, а не только список.
- Требование: [Done when](../issues/30-contact-fields-inline-edit.md#done-when), п. 1
- Риски и пробелы test-ов: уход фокуса правку не сохраняет и не закрывает — тикет этого не просит. Мутанты «Escape не отменяет» и «Escape без проверки defaultPrevented» красные.

## 4. Отказ API оставляет правку открытой

Code: `apps/web/src/components/record-fields/record-fields.tsx:165-176` · key lines: 169, 170, 172
```tsx
    submit: async (input: ContactInput, onFailure?: (failure: unknown) => boolean) => {
      setError(null)
      setSending(true)
      try {
        await save(input)
        setEditing(false)
      } catch (failure) {
        if (!onFailure?.(failure)) setError(contactError(failure))
      } finally {
        setSending(false)
      }
    },
```
- Что делает: правка закрывается только после ответа API. Отказ разбирается у своего поля (`onFailure`: неразбираемый телефон или email с номером строки) или превращается в текст под формой через `useContactError` формы контакта: дубль телефона — «Контакт з цим телефоном уже є» со ссылкой «Відкрити існуючий», «чужий клієнт» — только имя менеджера.
- Почему здесь: тикет требует «существующие проверки формы контакта» (п. 1). `useContactError` экспортирован из `contact-form.tsx` с разрешения оркестратора, чтобы сопоставление кодов отказа не копировать.
- Без него: при дубле телефона введённое значение пропадало бы вместе с правкой.
- Требование: [Done when](../issues/30-contact-fields-inline-edit.md#done-when), п. 1
- Риски и пробелы test-ов: мутант «отказ закрывает правку» красный в двух тестах.

## 5. Escape у своих полей — обходным путём

Code: `apps/web/src/components/record-fields/record-fields.tsx:125-138` · key lines: 129, 130, 133, 137
```tsx
function CustomFieldsEscape({ children }: { children: ReactNode }) {
  const { t } = useTranslation('custom-fields')
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Открытый список (ui/combobox.tsx) закрывается своим Escape и отмечает его preventDefault.
    if (event.key !== 'Escape' || event.defaultPrevented) return
    const form = (event.target as Element).closest('form')
    if (!form) return
    const cancel = [...form.querySelectorAll('button')].find(
      (button) => button.textContent === t('cancel'),
    )
    if (!cancel) return
    event.preventDefault()
    cancel.click()
  }
```
- Что делает: Escape внутри формы своего поля нажимает её кнопку «Скасувати» (подпись берётся из перевода `custom-fields`).
- Почему здесь: у `custom-field-groups.tsx` своего Escape нет, а этот файл в той же волне правит тикет 28. Оркестратор на ранней проверке принял обработчик на обёртке с комментарием `shortcut:`.
- Без него: Escape у своего поля ничего бы не делал.
- Требование: [Что сделать](../issues/30-contact-fields-inline-edit.md#что-сделать), п. 1
- Риски и пробелы test-ов: обработчик знает разметку чужого компонента. Если `custom-field-groups` переименует кнопку или уберёт форму, Escape тихо перестанет работать, а тест «своё поле: Escape…» это поймает. Мутант «Escape у своих полей игнорируется» красный.

## 6. Страница контакта: компонент вместо полей и окна

Code: `apps/web/src/routes/contacts/$contactId/contact-card-page.tsx:242-253` · key lines: 242, 247, 249, 250
```tsx
            <RecordFields
              api={api}
              projectId={projectId}
              contact={record}
              user={{ userId: user.id, name: user.name, disabled: false }}
              permissions={access.data.permissions}
              onSaved={(saved) => {
                queryClient.setQueryData(contactKey, saved)
                void refreshTimeline()
              }}
            />
          </section>
```
- Что делает: левая колонка показывает поля компонентом `RecordFields`; ответ правки кладётся в кэш контакта, лента перечитывается (в ней появляется запись об изменении). Кнопка «Змінити», окно `ContactFormDialog` и прежний показ полей `ContactDetails` со страницы убраны.
- Почему здесь: тикет, п. 2. Окно можно было оставить для основного телефона и email; исполнитель решил делать и это на месте (кнопка «Зробити основним» в правке списка), решение записано в «Результате» тикета.
- Без него: страница по-прежнему правила бы поля окном.
- Требование: [Что сделать](../issues/30-contact-fields-inline-edit.md#что-сделать), п. 2
- Риски и пробелы test-ов: подставной клиент ленты не записывает чтения, поэтому перечитывание ленты после правки тестом не проверено.

## 7. Что сознательно не меняли

- `components/custom-fields/**` — правит тикет 28; карандаш у своих полей дан стилем `record-fields.css` поверх их классов.
- Форма контакта осталась для создания контакта в карточке организации; в `contact-form.tsx` добавлен только `export`.
- Скриншоты светлой и тёмной темы — не в этом прогоне: GUI-проверки не мои по брифу.

## 8. Как проверено

- `pnpm vitest run apps/web/src/components/record-fields/record-fields.test.tsx apps/web/src/routes/contacts/$contactId/contact-card-page.test.tsx apps/web/src/i18n/i18n.test.ts` — exit 0, 65 тестов.
- `gate fast` — exit 0, `[gate] green` (lint, typecheck).
- Восемь мутантов правил тикета красные в `record-fields.test.tsx`.

## Проверить себя

1. Почему Escape в поле поиска организации при открытом списке не закрывает правку?
   - Ответ: список обрабатывает Escape первым и вызывает `preventDefault`, а форма строки пропускает событие с `defaultPrevented`.
   - Строки: `apps/web/src/components/record-fields/record-fields.tsx:218-220`
2. Что увидит пользователь, если введёт телефон другого видимого контакта?
   - Ответ: правка останется открытой с введённым номером, под ней — «Контакт з цим телефоном уже є» со ссылкой на тот контакт: закрытие идёт только после успешного ответа.
   - Строки: `apps/web/src/components/record-fields/record-fields.tsx:169-172`
3. Почему в режиме сделки нет строк имени и фамилии?
   - Ответ: в блоке «Контакт» сделки имя показывает шапка блока ссылкой на контакт (тикет 31), поэтому компонент выводит имя только в режиме `contact`.
   - Строки: `apps/web/src/components/record-fields/record-fields.tsx:93-94`

## 9. Что нашёл review и что осталось

> VERIFIED (6b413e9)
>
> Линза «отчёт исполнителя». Все утверждения подтверждены: правка на месте имени, телефонов, email, языка, организации и своих полей; дубль телефона; Escape (обёртка с комментарием shortcut:, проверено мутантом); без права — без карандашей; страница контакта без «Змінити» и окна; axe; переводы uk/ru. Удалённое поведение не потеряно (ContactDetails → RecordFields с тем же ключом кэша; e2e не ищут «Змінити»). Риск с пустым «Хобі» после тикета 28 не подтвердился: 28 сам ставит FILLED_ONLY_KEY='false' в том же describe; git merge-tree без конфликтов.
> Скриншоты 1440/390, светлая/тёмная, с открытой правкой телефона — /tmp/claude-502/verify-30/screens/ (горизонтальной прокрутки нет).
> Мелкие замечания (low, не блокируют, в доработку отдельно):
> - record-fields.tsx:386-394 — несколько телефонов в одну строку, метка «основний» между номерами читается как относящаяся ко второму.
> - record-fields.css:81-88 — невидимый карандаш переносится на вторую строку (flex-wrap), подпись «Телефон» опускается ниже номеров.
> Gate fast EXIT=0; vitest 65/65 (повтор после тайм-аута под нагрузкой); build EXIT=0; story-check EXIT=0; CI зелёный.
> Не проверено: карандаш на сенсорном экране; полный test/e2e локально (правило проекта).
>
> Не проверено: карандаш на сенсорном экране (hover: none без эмуляции сенсора не срабатывает); ветка после слияния с тикетом 28 не тестировалась локально — проверит CI после rebase; полный test/e2e локально не запускался (правило проекта).
