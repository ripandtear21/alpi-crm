# Code story — crm-pipedrive-look 29: «Заповніть»: пустые важные поля сделки, контакта и организации с правкой на месте

Kind: pr · Epic: crm-pipedrive-look · Ticket: 29 · PR: - · Language: ru

## 1. Что было не так

Блок «Заповніть» в левой колонке сделки проверял только три стандартных поля сделки (сумма, дата закрытия, организация) и показывал их простым списком подписей без правки. Пользовательские поля с флагом «важное» (`field_definition.is_important`) в блок не попадали — ни у сделки, ни у основного контакта, ни у организации. В Pipedrive блок «Заполните» группирует пустые важные поля по объектам «КОНТАКТ» и «ОРГАНИЗАЦИЯ», у строки — оранжевая точка, «-» и карандаш при наведении.
- Требование: [Что сделать](../issues/29-to-fill-contact-org-important.md#что-сделать), [Карточка сделки](../spec.md#карточка-сделки-тикеты-26-28-29-31-32-33-34-опись-3234)

## 2. Какие поля попадают в блок

Code: `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx:253-273` · key lines: 259, 263, 267, 268, 271
```tsx
  if (record === null || !groups.data || !fields.data) return []
  const found: (EmptyField & { group: FieldGroupSummary })[] = []
  for (const field of fields.data) {
    const group = groups.data.find((item) => item.id === field.groupId)
    if (
      !group ||
      !field.isImportant ||
      field.archivedAt !== null ||
      field.purgeRequestedAt !== null ||
      !visibleInPipeline(field, pipelineId) ||
      !isEmptyFieldValue(record.custom[field.code])
    ) {
      continue
    }
    const access = fieldGroupAccess(permissions, group)
    if (access !== 'hidden') found.push({ field, group, readOnly: access !== 'edit' })
  }
  return found
    .sort((a, b) => a.group.position - b.group.position || a.field.position - b.field.position)
    .map(({ field, readOnly }) => ({ field, readOnly }))
}
```
- Что делает: `useEmptyImportant` берёт описания полей и групп сущности теми же запросами и ключами кэша, что «Деталі» и карточки контакта и организации. Оставляет поля с флагом «важное», не архивные, видимые в воронке сделки и пустые в `custom` записи. Поле группы, скрытой от роли, отбрасывается; группа «только чтение» помечает поле `readOnly`. Порядок — по группам, внутри — по полям.
- Почему здесь: тикет называет `deal-sidebar.tsx` (`ToFill`) и требует «поле, скрытое от роли, не показывается» (пункт 3). Сервер такие группы и так не отдаёт; почему блок проверяет доступ ещё раз — так же сделано в `CustomFieldGroups` (`custom-field-groups.tsx:228`), отдельной причины не записано.
- Без него: в блок попали бы все пустые поля, заполненные важные или поля скрытой группы, если сервер её отдаст.
- Требование: [Что сделать](../issues/29-to-fill-contact-org-important.md#что-сделать), пункты 1 и 3
- Риски и пробелы test-ов: мутанты «без флага важное», «без проверки пустоты» и «скрытая группа видна» дают по красному тесту. Отказ запроса описаний полей контакта или организации молча убирает их группу из блока — теста на это нет.

## 3. Группы «Контакт» и «Організація» и право менять запись

Code: `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx:332-367` · key lines: 337, 339, 342, 344, 346, 350, 356, 360
```tsx
  return (
    <Block title={t('toFill.title')} count={total}>
      {standard.length + dealFields.length > 0 && (
        <dl className="deal-card__fill">
          {standard.map(({ label, editor }) => (
            <StandardFillRow key={label} label={label} editor={rights.edit ? editor : undefined} />
          ))}
          {rows('deal', deal, dealFields, rights.edit, (saved) => card.replace(saved as DealCard))}
        </dl>
      )}
      {contact && contactFields.length > 0 && (
        <FillGroup title={t('toFill.contact')} icon={<ContactsIcon />}>
          {rows('contact', contact, contactFields, can(permissions, 'contacts', 'edit'), (saved) =>
            // Ключ — как у запроса основного контакта в deal-card-page.tsx.
            queryClient.setQueryData(projectQueryKey(projectId, 'contact', contact.id), saved),
          )}
        </FillGroup>
      )}
      {organization && organizationFields.length > 0 && (
        <FillGroup title={t('toFill.organization')} icon={<OrganizationsIcon />}>
          {rows(
            'organization',
            organization,
            organizationFields,
            can(permissions, 'organizations', 'edit'),
            (saved) =>
              // Ключ — как у запроса организации в DealSidebar.
              queryClient.setQueryData(
                projectQueryKey(projectId, 'organization', organization.id),
                saved,
              ),
          )}
        </FillGroup>
      )}
      <ActionError error={editors.error} />
    </Block>
```
- Что делает: сначала поля сделки — стандартные и важные пользовательские, затем группа «Контакт» (основной контакт) и группа «Організація» (организация сделки) со значками из левой панели. Карандаш у поля контакта есть только с правом «змінювати» контакты, у поля организации — с правом на организации, у поля сделки — с правом менять сделку. Ответ правки — запись целиком — встаёт в кэш под тем же ключом, под которым карточка читает контакт или организацию. Поле становится заполненным и уходит из блока без перезагрузки.
- Почему здесь: тикет требует порядок «сначала поля сделки, затем группы» (пункт 1), «без права «изменять» контакт или организацию — без карандаша» и «нет организации — группы «ОРГАНІЗАЦІЯ» нет» (пункт 3). Нет организации — `organization` равен null, и группы нет.
- Без него: поле контакта можно было бы открыть без права (сервер ответил бы 403), а заполненное поле оставалось бы в блоке до перезагрузки.
- Требование: [Что сделать](../issues/29-to-fill-contact-org-important.md#что-сделать), пункты 1–3; [Done when](../issues/29-to-fill-contact-org-important.md#done-when), пункт 1
- Риски и пробелы test-ов: мутант «право на контакты всегда есть» и мутант «группа «только чтение» не мешает правке» дают по красному тесту. Ключи кэша контакта и организации повторены здесь, а не вынесены: разойдутся с `deal-card-page.tsx` или `DealSidebar` — поле не уйдёт из блока, это поймает тест правки поля контакта. Охват «свои контакты» клиент не проверяет (как в `record-rights.ts`): лишнюю правку отклонит сервер.

## 4. Правка пользовательского поля на месте

Code: `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx:488-514` · key lines: 492, 498, 505, 506, 510
```tsx
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (draft === null || saving) return
    const users = new Map(members.map((member) => [member.userId, { disabled: member.disabled }]))
    const checked = checkDraft(field, draft, { previous: value, users })
    if (!checked.ok) {
      setError(t(`problems.${problemKey(field.type, checked.problem)}`))
      return
    }
    // Пустое значение ничего не меняет: поле и так пустое.
    if (isEmptyFieldValue(checked.value)) {
      close()
      return
    }
    setSaving(true)
    setError(null)
    try {
      onSaved(
        await api.save<FieldRecord>(projectId, entity, record.id, { [field.code]: checked.value }),
      )
      close()
    } catch (failure) {
      setError(saveErrorText(failure, field.type))
    } finally {
      setSaving(false)
    }
  }
```
- Что делает: форма строки — тот же `FieldEditor`, что в «Деталях». Значение проверяется `checkDraft`, уходит запросом записи (`PUT /v1/contacts/:id` или `/v1/organizations/:id`, `/v1/deals/:id`) с одним кодом в `custom`. Пока запрос идёт, форма открыта и «Зберегти» неактивна. Отказ — текст ошибки у поля, поле остаётся.
- Почему здесь: тикет требует «правка на месте тем же редактором, что в «Деталях»» (пункт 2). Строка `CustomFieldRow` из `custom-field-groups.tsx` не экспортирована и рисует значение кнопкой с пометкой «Важливе», а не «—» с карандашом; файл вне списка тикета, поэтому строка блока собрана из тех же экспортированных частей (`FieldEditor`, `checkDraft`, `useSaveErrorText`).
- Без него: заполнить поле контакта можно было бы только в карточке контакта.
- Требование: [Что сделать](../issues/29-to-fill-contact-org-important.md#что-сделать), пункт 2
- Риски и пробелы test-ов: логика проверки и отказа повторяет `CustomFieldRow` — при изменении одной стоит смотреть и другую. Тест отказа API проверяет поле организации; проверка значения до отправки (`checkDraft`) в блоке отдельным тестом не покрыта, её покрывают тесты `custom-fields.test.tsx`.

## 5. Стандартные поля сделки — тот же редактор, что в «Деталях»

Code: `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx:441-450` · key lines: 446, 447
```tsx
function StandardFillRow({ label, editor }: { label: string; editor: ValueEditor | undefined }) {
  const [open, setOpen] = useState(false)
  return (
    <FillRow
      label={label}
      onEdit={editor ? () => setOpen(true) : undefined}
      form={open && editor ? <ValueForm editor={editor} onClose={() => setOpen(false)} /> : null}
    />
  )
}
```
- Что делает: сумма и дата закрытия правятся формой `ValueForm` с теми же полями ввода и сохранением, что в «Деталях»: редакторы вынесены в `useDealEditors`, его вызывают и «Деталі», и «Заповніть», у каждого блока своя ошибка. У поля «Організація» редактора нет — карандаша нет.
- Почему здесь: тикет требует для строки «правка на месте тем же редактором, что в «Деталях»» (пункт 2). Почему «Організація» сделки не правится в «Деталях» — не записано.
- Без него: стандартные поля в блоке остались бы подписями без правки, а редакторы суммы и даты — в двух копиях.
- Требование: [Что сделать](../issues/29-to-fill-contact-org-important.md#что-сделать), пункт 2
- Риски и пробелы test-ов: правку суммы из блока тест не проверяет, только дату закрытия; сумму — тесты «Деталей» тем же `useDealEditors`.

## 6. Карандаш при наведении и фокусе

Code: `apps/web/src/routes/deals/$dealId/deal-card.css:362-372` · key lines: 362, 363, 368
```css
.deal-card__fill-row:hover .deal-card__fill-edit,
.deal-card__fill-edit:focus-visible {
  opacity: 1;
}

/* Без наведения (сенсорный экран) карандаш виден всегда. */
@media (hover: none) {
  .deal-card__fill-edit {
    opacity: 1;
  }
}
```
- Что делает: карандаш — обычная кнопка в разметке, прозрачная, пока строку не навели или кнопка не получила фокус с клавиатуры. На экране без наведения карандаш виден всегда.
- Почему здесь: тикет требует «при наведении и фокусе — карандаш» (пункт 2). `deal-card.css` не назван в списке файлов тикета, но без стилей точку и карандаш при наведении не нарисовать; об этом сказано в отчёте.
- Без него: карандаш был бы виден всегда или не был бы доступен с клавиатуры.
- Требование: [Что сделать](../issues/29-to-fill-contact-org-important.md#что-сделать), пункт 2
- Риски и пробелы test-ов: тесты карточки стилей не подключают (кроме теста заголовков групп, шаг 7) — видимость карандаша при наведении проверяет только глаз (скриншоты — пункт 3 Done when).

## 7. Заголовки групп — мелкая подпись, а не крупный h2 каркаса

Code: `apps/web/src/routes/deals/$dealId/deal-card.css:378-390` · key lines: 381, 387
```css
/* Заголовок группы — h2, а `.app-layout__main h2` (layout/app-layout.css) задаёт крупный шрифт
   экранных подзаголовков: селектор из двух классов специфичнее, а `font` целиком сбрасывает и
   гарнитуру, и межстрочный интервал того правила. */
.deal-card__fill-group > .deal-card__fill-head {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  margin: 0 0 var(--s-1);
  color: var(--ink-3);
  font: 600 12px / 18px var(--ff-text);
  letter-spacing: 0.04em;
  text-transform: uppercase;
}
```
- Что делает: заголовок группы «КОНТАКТ» или «ОРГАНІЗАЦІЯ» остаётся элементом h2, но рисуется мелкой подписью прописными: 12 px, жирность 600, гарнитура текста. Селектор из двух классов (специфичность 0,2,0) сильнее общего `.app-layout__main h2` (0,1,1) при любом порядке файлов. Свойство `font` целиком задаёт и гарнитуру, и межстрочный интервал, поэтому от общего правила ничего не просачивается.
- Почему здесь: первая проверка PR #211 нашла, что заголовки групп выходят крупнее заголовка блока «Заповніть». Причина — `.app-layout__main h2` в `layout/app-layout.css`: прежний селектор из одного класса был слабее его. В Pipedrive это подписи прописными «КОНТАКТ» и «ОРГАНИЗАЦИЯ» (`docs/research/pipedrive-screens.md`, §3.3); размер 12 px там не записан — он взят из прежнего правила блока. Общий файл каркаса правке не подлежит, h2 оставлен ради порядка заголовков для axe (комментарий у `FillGroup`).
- Без него: шрифт заголовков групп — 20 px гарнитуры заголовков, они крупнее заголовка блока (16 px).
- Требование: [Что сделать](../issues/29-to-fill-contact-org-important.md#что-сделать), пункт 1
- Риски и пробелы test-ов: тест подключает в happy-dom файлы `tokens.css`, `base.css`, `deal-card.css` и последним `app-layout.css`, затем сверяет вычисленные `font-size`, `font-weight`, `line-height`, `text-transform` и гарнитуру. Два мутанта — селектор из одного класса и `font-size`/`font-weight` вместо `font` — дают по красному тесту. Цвет и отступы тест не сверяет; их видно только на скриншотах.

## 8. Что сознательно не меняли

- Подсказки ⓘ с описанием поля нет: у описания поля (`FieldDefinitionSummary`, `packages/shared/src/fields/index.ts`) нет поля «описание», в модели его негде взять. Тикет пишет «если есть» — его нет ни у одного поля.
- Поле «Організація» сделки остаётся без карандаша: в «Деталях» его тоже нельзя править, а `DealChange` не принимает `organizationId`.
- Ответ API контакта и организации уже содержит `custom`; клиент карточки (`deal-card-api.ts`) только описывает его в `ContactCard` и `OrganizationCard`, новых запросов нет.

## 9. Как проверено

- `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx -t crm-pipedrive-look/29` — exit 0, 7 тестов: группы и порядок, правка поля контакта, скрытая группа и права, отказ API, сделка без организации, стандартное поле, axe и тексты ru, шрифт заголовков групп.
- `pnpm vitest run apps/web/src/i18n/i18n.test.ts` — exit 0.
- Пять мутантов (флаг «важное», проверка пустоты, скрытая группа, право на контакты, группа «только чтение») — каждый даёт exit 1. Два мутанта правила заголовков групп (селектор из одного класса; `font-size`/`font-weight` вместо `font`) — exit 1.
- `gate fast` — exit 0 (lint, typecheck).

## Проверить себя

1. Роль может менять группу полей контакта (запись `edit`), но права «змінювати» контакты у неё нет. Будет ли карандаш у поля этой группы в «Заповніть» и почему?
   - Ответ: нет. `canEdit` строки — это право на контакты и при этом группа не «только чтение»; права на контакты нет — карандаша нет, что бы ни стояло у группы.
   - Строки: `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx:326`, `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx:344`
2. Пользователь заполнил поле контакта в блоке. Как поле уходит из блока, если перечитывания контакта нет?
   - Ответ: ответ `PUT` — контакт целиком — кладётся в кэш под ключом основного контакта карточки; `card.contact` получает новый `custom`, и `useEmptyImportant` больше не считает поле пустым.
   - Строки: `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx:344-346`, `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx:263`
3. Почему у сделки без организации нет группы «Організація», хотя важные поля организаций в проекте есть?
   - Ответ: записи организации нет — `organization` равен null; запросы описаний не идут, список пуст, и группа не рисуется. Пустое поле «Організація» самой сделки стоит в стандартных полях.
   - Строки: `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx:253`, `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx:350`

## 10. Что нашёл review и что осталось

> VERIFIED
> Noted: [low] apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx — под нагрузкой машины (≈16 на 8 ядрах) два старых теста файла падают по лимитам ожидания (renderCard 1 с, axe 5000 ms); с увеличенными лимитами 7/7, CI зелёный. [low, вне тикета] apps/web/src/layout/app-layout.css:242 — глобальное правило `.app-layout__main h2` действует на все h2 экранов.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 59984 (раунд 2)
>
> Скриншоты 1440 px, светлая и тёмная темы: /tmp/cpl-wave/verify-29-r2/screens/to-fill-light.png, to-fill-dark.png.
> Не проверено: цвет и отступы заголовков групп тестом (только по скриншотам); штатный локальный прогон на ненагруженной машине.

Code: `apps/web/src/layout/app-layout.css:242-242` · key lines: 242

```css
.app-layout__main h2 {
```
