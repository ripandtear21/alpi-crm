# Code story — crm-pipedrive-look 22: Окно «Нова угода»: организация, ожидаемая дата закрытия, метки

Kind: pr · Epic: crm-pipedrive-look · Ticket: 22 · PR: - · Language: ru

## 1. Что было не так

В окне «Нова угода» (`routes/deals/new-deal-dialog.tsx`) были контакт, воронка, этап, название и сумма. Организации, ожидаемой даты закрытия и меток не было, хотя `POST /v1/deals` их уже принимает: `organizationId` и `expectedCloseDate` — давно, `labelIds` — с тикета 42. Сервер организацию от контакта сам не подставляет (`apps/api/src/deals/deals.ts`: `organizationId ?? null`), поэтому сделка из окна всегда получалась без организации.
- Требование: [Что сделать](../issues/22-new-deal-dialog-org-date-labels.md#что-сделать)

## 2. Организация — от контакта, пока пользователь сам её не выбрал или не убрал

Code: `apps/web/src/routes/deals/new-deal-dialog.tsx:180-192` · key lines: 180, 184, 188, 189, 192
```tsx
  const contactOrganizationId = (!isNewContact && chosen?.organizationId) || null
  const contactOrganization = useQuery({
    queryKey: projectQueryKey(projectId, 'organization', contactOrganizationId),
    queryFn: () => api.organization(projectId, contactOrganizationId ?? ''),
    enabled: contactOrganizationId !== null && pickedOrganization === undefined,
    retry: false,
  })
  const organization: OrganizationOption | null =
    pickedOrganization !== undefined
      ? pickedOrganization
      : contactOrganizationId === null
        ? null
        : { id: contactOrganizationId, name: contactOrganization.data?.name ?? '…' }
```
- Что делает: `pickedOrganization` хранит три состояния. `undefined` — пользователь организацию не трогал, и она следует за выбранным контактом. Объект — выбрал сам. `null` — сам убрал. Название организации контакта приходит отдельным запросом `GET /v1/organizations/:id`: выдача поиска контактов несёт только `organizationId`.
- Почему здесь: тикет, пункт 1: «по умолчанию — организация выбранного контакта». Три состояния повторяют форму контакта (`components/contact-form/contact-form.tsx`, `organizationTouched`).
- Без него: смена контакта стирала бы организацию, которую пользователь выбрал руками, а после «Прибрати організацію» организация контакта возвращалась бы сама.
- Требование: [Done when](../issues/22-new-deal-dialog-org-date-labels.md#done-when), п. 1
- Риски и пробелы test-ов: окно «+ Угода» из карточки контакта (`contact-card-page.tsx`) передаёт контакт без `organizationId`. Там организация не подставится, пока тот файл не передаст поле. Он вне файлов тикета.

## 3. Новая организация — из поиска, с правом «організації: створювати»

Code: `apps/web/src/routes/deals/new-deal-dialog.tsx:212-226` · key lines: 214, 220, 221, 224
```tsx
  async function chooseOrganization(option: ComboboxOption) {
    setError(null)
    if (option.id !== NEW_ORGANIZATION) {
      setPickedOrganization({ id: option.id, name: option.label })
      setOrganizationSearch('')
      return
    }
    try {
      const created = await api.createOrganization(projectId, organizationText)
      setPickedOrganization({ id: created.id, name: created.name })
      setOrganizationSearch('')
    } catch (failure) {
      setError({ ...errorFor(failure), field: 'organization' })
    }
  }
```
- Что делает: последняя строка подсказок — «Створити організацію «<текст>»». Она есть, только когда у роли есть право `organizations: create`. Выбор этой строки сразу создаёт организацию `POST /v1/organizations` с одним названием, и она становится организацией сделки. Отказ создания показывается у поля «Організація».
- Почему здесь: тикет, пункт 1: «поиск с созданием новой, как в форме контакта». Форма контакта делает так же (`contact-form.tsx`, `chooseOrganization`).
- Без него: новую организацию пришлось бы заводить в другом окне и возвращаться к сделке.
- Требование: [Done when](../issues/22-new-deal-dialog-org-date-labels.md#done-when), п. 1
- Риски и пробелы test-ов: организация создаётся до сделки. Если пользователь закроет окно, она останется без сделки, как и в форме контакта. Отказ создания организации тестом не проверен.

## 4. В POST — только заполненное; метки — только из справочника

Code: `apps/web/src/routes/deals/new-deal-dialog.tsx:323-350` · key lines: 325, 326, 348, 349, 350
```tsx
    // Только метки, что есть в справочнике: удалённая (после отказа LABEL_NOT_FOUND справочник
    // перечитан) больше не уходит.
    const chosenLabelIds = dealLabels.data
      ? labelsOf(labelIds, dealLabels.data).map((label) => label.id)
      : labelIds
    const input: NewDealInput = {
      title: titleValue.trim(),
      pipelineId: pipeline.id,
      stageId,
      amount: Number(sum.replace(',', '.')),
      currency,
      ownerId,
      ...(isNewContact
        ? {
            contact: {
              firstName: firstName.trim(),
              lastName: lastName.trim() || null,
              phones: phone.trim() === '' ? [] : [phone.trim()],
              ...(Object.keys(contactCollected.custom).length > 0
                ? { custom: contactCollected.custom }
                : {}),
            },
          }
        : { contactId: chosen?.id ?? '' }),
      ...(Object.keys(collected.custom).length > 0 ? { custom: collected.custom } : {}),
      ...(organization ? { organizationId: organization.id } : {}),
      ...(expectedCloseDate !== '' ? { expectedCloseDate } : {}),
      ...(chosenLabelIds.length > 0 ? { labelIds: chosenLabelIds } : {}),
```
- Что делает: организация, дата (`ГГГГ-ММ-ДД` из `<input type="date">`) и метки уходят в тело, только когда заданы. Метки идут в порядке справочника: `labelsOf` из тикета 01 оставляет только метки, которые в справочнике есть. Выбор меток — `LabelPicker` тикета 01 с `dealId={null}`: без запросов и с тем же пределом 20.
- Почему здесь: тикет, пункт 2: «API не меняется… меняется только веб-клиент: `createDeal` и фейк передают эти поля». Пустые поля не шлются, чтобы тело запроса без новых полей осталось прежним, как в старых тестах канбана.
- Без него: после отказа `LABEL_NOT_FOUND` (метку удалили, пока окно было открыто) повторное «Створити угоду» снова отправило бы удалённую метку и снова получило бы отказ.
- Требование: [Done when](../issues/22-new-deal-dialog-org-date-labels.md#done-when), п. 1 и 2
- Риски и пробелы test-ов: повторную отправку после `LABEL_NOT_FOUND` тест не проверяет. Убранная пользователем организация не отправляется вовсе, а не как `null`; для новой сделки сервер понимает это одинаково.

## 5. Отказ API — у своего поля

Code: `apps/web/src/routes/deals/new-deal-dialog.tsx:275-289` · key lines: 276, 279, 283, 287
```tsx
      case 'ORGANIZATION_NOT_FOUND':
        return { text: t('errors.ORGANIZATION_NOT_FOUND'), field: 'organization' }
      case 'DEAL_LABEL_LIMIT_REACHED':
      case 'LABEL_NOT_FOUND':
        return { text: t(`errors.${failure.code}`), field: 'labels' }
      case 'INVALID_DEAL':
      case 'INVALID_CONTACT': {
        const path = typeof failure.details.path === 'string' ? failure.details.path : ''
        const field = failure.code === 'INVALID_DEAL' ? fieldOfPath(path) : undefined
        // `labelIds.N` — ошибка одной метки: в тексте поле «мітки» целиком.
        const key = field === 'labels' ? 'labelIds' : path
        return {
          text: t('newDeal.invalidField', { field: t(`fields.${key}`, key) }),
          ...(field ? { field } : {}),
        }
```
- Что делает: у ошибки появилось поле `field`. Отказ про организацию (404 `ORGANIZATION_NOT_FOUND`, `INVALID_DEAL` с путём `organizationId`) встаёт под «Організація». Отказ про метки (422 `DEAL_LABEL_LIMIT_REACHED`, 404 `LABEL_NOT_FOUND`, путь `labelIds.N`) встаёт под «Мітки». Путь `expectedCloseDate` — у поля даты, через `error` у `Field`: полю ставится `aria-invalid`, текст связан с ним через `aria-describedby`. Прочие отказы, как раньше, — общим сообщением внизу формы.
- Почему здесь: тикет, «Done when», п. 2: «ошибка API (`422`) показывается у поля». Коды и пути — из `apps/api/src/deals/deals.ts` и `apps/api/src/deals/labels.ts`.
- Без него: отказ про метки появлялся бы внизу длинной формы, под «Відповідальний», вдали от флажков, которые надо поправить.
- Требование: [Done when](../issues/22-new-deal-dialog-org-date-labels.md#done-when), п. 2
- Риски и пробелы test-ов: тест проверяет предел меток, дату и пропавшую организацию. Путь `labelIds.N` и `INVALID_DEAL` по `organizationId` тест не проверяет.

## 6. Что сознательно не меняли

- API и `contact-card-page.tsx` не тронуты. Окно «+ Угода» из карточки контакта не подставит организацию, пока та страница не передаст `organizationId` контакта.
- Список меток не обёрнут в отдельную группу с именем «Мітки»: такую группу уже даёт `fieldset` внутри `LabelPicker`. Видимая подпись над ним скрыта от чтения с экрана (`aria-hidden`), чтобы имя не звучало дважды.
- Стили не менялись: блок организации берёт `.record-form__organization` из `components/contact-form/record-card.css`, рамку `fieldset` снимает `.kanban-form__required`.

## 7. Как проверено

- `pnpm vitest run apps/web/src/routes/deals/new-deal-dialog.test.tsx apps/web/src/routes/deals/deals-api.test.ts apps/web/src/i18n/i18n.test.ts` — 3 файла, 30 тестов, exit 0.
- `pnpm vitest run` тестов канбана и карточки контакта и ещё 12 файлов, которые берут подставной `fakeDealsApi`, — exit 0. Под нагрузкой машины параллельный прогон падал по таймаутам, а с `--maxWorkers=1` прошёл. Эти 12 файлов прогнаны до последней правки окна (блок организации — `fieldset`, текст ошибки пути `labelIds.N`); окно они не открывают.
- `gate fast` (lint и typecheck) — exit 0.
- Мутанты (8): без организации от контакта, без каждого из трёх полей в теле, предел меток не у поля, путь даты не у поля, `null` как «не трогал», фейк без меток созданной сделки. Каждый роняет хотя бы один тест окна.
- Скриншоты 1440 px, светлая и тёмная тема: разметка открытого окна из happy-dom (подставные API) с CSS из `vite build` ветки, Playwright `page.screenshot()`.

## Проверить себя

1. Почему после «Прибрати організацію» выбор другого контакта не возвращает его организацию?
   - Ответ: Убранная организация хранится как `null`, а не `undefined`. Организация контакта подставляется только при `undefined`, то есть пока пользователь поле не трогал.
   - Строки: `apps/web/src/routes/deals/new-deal-dialog.tsx:187-192`
2. Что уйдёт в `labelIds`, если сервер ответил `LABEL_NOT_FOUND` и пользователь снова нажал «Створити угоду»?
   - Ответ: Только метки, которые остались в перечитанном справочнике. `labelsOf` отбрасывает id, которых в справочнике больше нет.
   - Строки: `apps/web/src/routes/deals/new-deal-dialog.tsx:323-327`

## 8. Что нашёл review и что осталось

> VERIFIED
> Noted: apps/web/src/routes/deals/new-deal-dialog.tsx:456 [low] — подпись «Організація» в fieldset сдвинута на ~2 px вправо относительно «Назва» и «Мітки»; apps/web/src/routes/contacts/$contactId/contact-card-page.tsx:339-352 [low] — «+ Угода» в карточке контакта не передаёт organizationId (вне файлов тикета, долг); нет тестов на отказ createOrganization, повтор после LABEL_NOT_FOUND и путь INVALID_DEAL labelIds.N [low]
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 221149 + 59925 = 281074
>
> could not verify: 5 из 8 мутантов исполнителя не повторены; вид окна в запущенном приложении (скриншоты — разметка happy-dom в Chromium)

Code: `apps/web/src/routes/deals/new-deal-dialog.tsx:456-456` · key lines: 456

```tsx
        <fieldset className="kanban-form__required">
```
