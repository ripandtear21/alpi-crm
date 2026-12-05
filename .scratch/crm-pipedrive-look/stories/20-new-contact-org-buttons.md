# Code story — crm-pipedrive-look 20: Кнопки «+ Людина» и «+ Організація» в списках и окно новой организации

Kind: pr · Epic: crm-pipedrive-look · Ticket: 20 · PR: - · Language: ru

## 1. Что было не так

В списках контактов и организаций не было кнопок создания: контакт создавался только из карточек, а окна новой организации не было вовсе (организация создавалась лишь по названию из поиска в форме контакта). В Pipedrive у этих списков есть зелёные «+ Человек» и «+ Организация». Владелец решил 2026-12-04 их добавить; окно организации нужно ещё и «+» в шапке (тикет 21).
- Требование: [Что сделать](../issues/20-new-contact-org-buttons.md#что-сделать)

## 2. Клиент контактов — из контекста, а не из маршрутизатора

Code: `apps/web/src/components/organization-form/contacts-api-context.tsx:9-17` · key lines: 9, 12, 16
```tsx
const ContactsApiContext = createContext<ContactsApi>(createContactsApi())

export function ContactsApiProvider({ api, children }: { api: ContactsApi; children: ReactNode }) {
  return <ContactsApiContext value={api}>{children}</ContactsApiContext>
}

export function useContactsApi(): ContactsApi {
  return use(ContactsApiContext)
}
```
- Что делает: даёт спискам клиент создания контактов и организаций. По умолчанию — настоящий клиент; тесты подставляют `fakeContactsApi` провайдером.
- Почему здесь: маршруты передают спискам только клиент списков, а `router.tsx` в этой волне правит тикет 07, и в списке файлов тикета его нет. Так же устроены `CustomFieldsApiProvider` и `TasksApiProvider` (комментарий в `tasks-api-context.tsx`).
- Без него: спискам пришлось бы получать клиент из маршрутизатора, то есть править чужой файл волны.
- Требование: [Where in code](../issues/20-new-contact-org-buttons.md#where-in-code)
- Риски и пробелы test-ов: тесты маршрутов, которые передают `contacts` в `createAppRouter`, на списки не влияют: списки берут клиент только из контекста.

## 3. Кнопка есть только при праве «створювати»

Code: `apps/web/src/routes/organizations/organizations-list-page.tsx:86-96` · key lines: 87, 88, 92
```tsx
  // Права — тот же запрос, что у ListView: кэш общий, второго запроса нет.
  const access = useQuery({
    queryKey: projectQueryKey(projectId, 'access'),
    queryFn: () => api.access(projectId),
    retry: false,
  })
  const rights = access.data ? recordRights(access.data) : null
  const contactsApi = useContactsApi()
  const queryClient = useQueryClient()
  const [creating, setCreating] = useState(false)
  const [created, setCreated] = useState<OrganizationRecord | null>(null)
```
- Что делает: права роли читаются тем же ключом кэша, что у `ListView`, и переводятся в `recordRights`. Пока права не пришли, кнопки нет. Список контактов устроен так же (`contactCreate`).
- Почему здесь: тикет, п. 4 — «без права „создавать“ кнопок нет». Решает всё равно сервер.
- Без него: роль без права видела бы кнопку и получала отказ 403 только после заполнения формы.
- Требование: [Что сделать](../issues/20-new-contact-org-buttons.md#что-сделать), п. 4
- Риски и пробелы test-ов: тесты «без права … кнопки нет» в обоих списках; мутант «кнопка всегда» в обоих списках красный.

## 4. После сохранения — запись в списке и сообщение со ссылкой

Code: `apps/web/src/routes/organizations/organizations-list-page.tsx:148-162` · key lines: 152, 156, 157, 158
```tsx
      {creating && (
        <OrganizationDialog
          api={contactsApi}
          projectId={projectId}
          permissions={access.data?.permissions ?? null}
          onClose={() => setCreating(false)}
          onSaved={(organization) => {
            setCreating(false)
            setCreated(organization)
            void queryClient.invalidateQueries({
              queryKey: projectQueryKey(projectId, 'lists', 'organizations'),
            })
          }}
        />
      )}
```
- Что делает: окно закрывается, выдача списка перечитывается (ключ `lists/organizations` — корень ключей `ListView`), а в шапке появляется «Організацію додано: <ссылка>». Для контакта — то же с формой `ContactFormDialog`.
- Почему здесь: тикет, п. 1 — «поведение Pipedrive — запись в списке и сообщение со ссылкой».
- Без него: новая запись не появлялась бы в списке до перезагрузки страницы.
- Требование: [Что сделать](../issues/20-new-contact-org-buttons.md#что-сделать), п. 1, 3
- Риски и пробелы test-ов: сообщение — область `role="status"`, она стоит всегда, чтобы читалка объявила добавленный текст; само объявление в happy-dom не проверить.

## 5. Окно организации: без названия «Зберегти» недоступна

Code: `apps/web/src/components/organization-form/organization-dialog.tsx:171-179` · key lines: 176
```tsx
          <Button
            variant="primary"
            type="submit"
            form={formId}
            busy={sending}
            disabled={name.trim() === ''}
          >
            {t('organizationForm.save')}
          </Button>
```
- Что делает: пока название пустое или из одних пробелов, кнопка сохранения недоступна.
- Почему здесь: пункт «Done when» тикета — «без названия кнопка „Зберегти“ недоступна».
- Без него: пустое название ушло бы на сервер и вернулось бы отказом `INVALID_ORGANIZATION`.
- Требование: [Done when](../issues/20-new-contact-org-buttons.md#done-when)
- Риски и пробелы test-ов: тест «без названия „Зберегти“ недоступна», в том числе для названия из пробелов.

## 6. Свои поля: «всегда» обязательны, важные — по желанию

Code: `apps/web/src/components/organization-form/organization-dialog.tsx:108-139` · key lines: 117, 127, 131, 138
```tsx
  /** Значения важных полей: пустые не уходят, неверные — ошибка у поля. */
  function collectImportant() {
    const custom: CustomValues = {}
    const found: Record<string, RequiredFieldProblem> = {}
    for (const field of important) {
      const draft = drafts[field.code]
      if (draft === undefined) continue
      const checked = checkDraft(field, draft)
      if (!checked.ok) found[field.code] = checked.problem
      else if (!isEmptyFieldValue(checked.value)) custom[field.code] = checked.value
    }
    return { custom, problems: found }
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    setError(null)
    const title = name.trim()
    if (title === '') return
    const collected = collectRequired(required, drafts)
    const optional = collectImportant()
    const found = { ...(collected.ok ? {} : collected.problems), ...optional.problems }
    setProblems(found)
    if (!collected.ok || Object.keys(found).length > 0) return

    const custom = { ...collected.custom, ...optional.custom }
    const input: OrganizationCreateInput = {
      name: title,
      address: address.trim() || null,
      website: website.trim() || null,
      ...(Object.keys(custom).length > 0 ? { custom } : {}),
    }
```
- Что делает: поля «всегда» проверяются как в форме контакта (`collectRequired`) — пустое не пускает запрос. Важные поля можно оставить пустыми: пустые не уходят, неверные по типу подсвечиваются. Все значения уходят в `custom` запроса `POST /v1/organizations`.
- Почему здесь: тикет, п. 2 — «свои поля организации, отмеченные важными». Поля «всегда» без значения сервер всё равно отклонит (422), поэтому окно показывает их сразу, как форма контакта (тикет crm-fields/04).
- Без него: важное поле стало бы обязательным, а поле «всегда» вернулось бы отказом только после запроса.
- Требование: [Что сделать](../issues/20-new-contact-org-buttons.md#что-сделать), п. 2
- Риски и пробелы test-ов: в типе `OrganizationInput` клиента нет `custom` (файл `contacts-api.ts` вне списка тикета), поэтому окно расширяет его своим типом `OrganizationCreateInput`; клиент отправляет тело как есть. Важные поля групп, которые роль не может менять, окно не показывает (`splitByAccess`); отдельного теста на это нет.

## 7. Что сознательно не меняли

- `router.tsx` (файл тикета 07 этой волны): клиент берётся из контекста, см. шаг 2.
- `list-view.tsx`: кнопка стоит в существующем слоте `toolbar` рядом с заголовком, а не слева на панели фильтра. Своё место на панели списка вводит тикет 12 для «+ Угода».
- `contacts-api.ts`: тип `OrganizationInput` без `custom` оставлен как есть.

## 8. Как проверено

- `pnpm vitest run apps/web/src/routes/contacts/contacts-list-page.test.tsx apps/web/src/routes/organizations/organizations-list-page.test.tsx` — exit 0, 9 тестов (включая axe).
- `pnpm vitest run apps/web/src/i18n/i18n.test.ts apps/web/src/routes/deals/list/lists.test.tsx` — exit 0.
- `gate fast` — exit 0, `[gate] green` (lint, typecheck).
- Шесть мутантов правил тикета красные: доступная «Зберегти» без названия, кнопка без права (контакты и организации), фильтр важных полей, проверка полей «всегда», отправка пустых важных полей.

## Проверить себя

1. Почему важное поле можно оставить пустым, а поле «всегда» — нет?
   - Ответ: поле «всегда» сервер требует при создании (иначе 422), поэтому окно проверяет его через `collectRequired`. Важное поле только отмечено для внимания: пустое значение просто не уходит в `custom`.
   - Строки: `apps/web/src/components/organization-form/organization-dialog.tsx:117-131`
2. Почему клиент контактов берётся из контекста, а не передаётся маршрутом?
   - Ответ: маршрут передал бы его только через `router.tsx`, а этот файл в волне правит другой тикет и не входит в список файлов тикета 20. Контекст повторяет уже принятый в проекте способ (`CustomFieldsApiProvider`, `TasksApiProvider`).
   - Строки: `apps/web/src/components/organization-form/contacts-api-context.tsx:9-17`
3. Как новая организация попадает в список без перезагрузки?
   - Ответ: после сохранения сбрасывается кэш с корнем `lists/organizations`, под которым `ListView` хранит страницы и счётчик, и выдача перечитывается с сервера.
   - Строки: `apps/web/src/routes/organizations/organizations-list-page.tsx:157-159`

## 9. Что нашёл review и что осталось

> VERIFIED
> Noted: [low] у пункта «pnpm verify зелёный» нет evidence ci-check — строку ci-check pass на запуск 47527161405 добавит документный PR при закрытии тикета.
> Dismissed: none
> Скриншоты светлой и тёмной темы 1440 px сняты проверяющим на стенде e2e: списки контактов и организаций с кнопками, оба окна, сообщения о созданной записи.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 93047
>
> Не проверил: окно организации со своими полями на живом стенде (в seed нет своих полей организации, только тест vitest); предупреждение о дубле телефона на стенде — только тест; скриншоты после создания записи — только светлая тема.
