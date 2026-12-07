# Code story — crm-pipedrive-look 56: Шапки страниц контакта и организации: одна ось, одна главная кнопка, «Власник» в шапке

Kind: pr · Epic: crm-pipedrive-look · Ticket: 56 · PR: - · Language: ru

## 1. Что было не так

Проверка вёрстки 2026-12-06 (п. 7 отчёта) нашла в шапках страниц контакта и организации четыре беды. Кнопки стояли на 8–10 px ниже центра заголовка, под строкой — пустая полоса около 35 px. Подпись «Об'єднати з…» обрезалась. В одном ряду были кнопки трёх стилей: обводка, лиловая главная и красная обводка «Видалити». «Власник —» на странице организации висел отдельной строкой под кнопкой «Зберегти» формы. В Pipedrive в шапке справа владелец, одна главная кнопка и «…» с «Объединить» и «Удалить» (`docs/research/pipedrive-screens.md` §4.3, §4.5).
- Требование: [Что сделать](../issues/56-contact-org-page-headers.md#что-сделать)

## 2. Заголовок без поля снизу: строка шапки на одной оси

Code: `apps/web/src/components/contact-form/record-card.css:34-61` · key lines: 37, 38, 40, 41, 50, 56, 60
```css
/* Заголовок — как у сделки (deal-card.css): 26/32 px semibold. Родитель в селекторе нужен:
   правило каркаса `.app-layout__main h1` (40 px, поле 20 px снизу) иначе сильнее, и поле
   сдвигало кнопки на 10 px ниже центра заголовка и давало пустую полосу под строкой. */
.record-card__head .record-card__title {
  margin: 0;
  font-family: inherit;
  font-size: 26px;
  line-height: 32px;
  font-weight: 600;
  letter-spacing: normal;
  overflow-wrap: anywhere;
}

.record-card__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s-2);
}

/* Кнопки шапки одной высоты; меню — флекс, чтобы обёртка не добавляла строке высоты. */
.record-card__actions .ui-button {
  min-height: 32px;
}

.record-card__actions .ui-menu {
  display: flex;
}
```
- Что делает: заголовок страницы получает 26/32 px semibold, как у сделки, и `margin: 0`. Селектор с родителем `.record-card__head` сильнее правила каркаса `.app-layout__main h1`. Группа действий — флекс с `align-items: center`, кнопки шапки — не ниже 32 px, обёртка меню `.ui-menu` — флекс.
- Почему здесь: тикет, пункт 1: «Строке шапки — `align-items: center`, нижний отступ равен верхнему». Сама строка `.record-card__head` уже была `align-items: center` с отступами `var(--s-4)` сверху и снизу. Причину сдвига показал диф: прежнее правило `.record-card__title` (25 px, `margin: 0`) проигрывало правилу каркаса `.app-layout__main h1` (40 px, поле 20 px снизу). Поле 20 px входило в высоту блока заголовка, и центр строки уходил ниже центра текста. Файл назван в разделе «Where in code». Почему размер 26/32 — так у заголовка сделки (`deal-card.css`), отдельно не записано.
- Без него: заголовок 40 px с полем 20 px снизу, кнопки на 10 px ниже центра текста, под строкой пустая полоса.
- Требование: [Что сделать](../issues/56-contact-org-page-headers.md#что-сделать), пункт 1; [Done when](../issues/56-contact-org-page-headers.md#done-when), п. 2
- Риски и пробелы test-ов: happy-dom считает каскад, но не раскладку. Тест «строка шапки по центру» подключает настоящие CSS-файлы и проверяет: строка — флекс по центру, отступы 16/16 px, у `h1` поле снизу 0, размер 26/32 px, у группы действий `align-items: center`, у каждой кнопки высота от 32 px. Что кнопки действительно на оси заголовка, видно только в браузере. Замер в Chromium по разметке теста и настоящему CSS на 1440 px: центр заголовка 72 px, центры всех четырёх кнопок 72 px.

## 3. «Власник: имя ▾» — меню вместо строки полей

Code: `apps/web/src/components/record-fields/record-fields.tsx:702-756` · key lines: 715, 721, 734, 736, 751, 753
```tsx
  const choose = async (next: string | null) => {
    setError(null)
    try {
      await save(next)
    } catch (failure) {
      setError(contactError(failure))
    }
  }
  // Нынешний владелец в меню есть, но не выбирается, как в меню ответственного сделки.
  const items: MenuItem[] = [
    ...choices.map((choice) => ({
      id: choice.id,
      label: choice.name,
      disabled: choice.id === ownerId,
      onSelect: () => void choose(choice.id),
    })),
    {
      id: NO_OWNER,
      label: t('form.noOwner'),
      disabled: ownerId === null,
      onSelect: () => void choose(null),
    },
  ]
  const face = (
    <span className="record-card__owner-face">
      <span className="record-card__owner-label">{t('side.ownerHead')}</span>{' '}
      <span className="record-card__owner-name">{name}</span>
    </span>
  )

  return (
    <div className="record-card__owner">
      {canEdit ? (
        <Menu
          label={t('side.ownerChange', { name })}
          icon={
            <>
              {face}
              <span className="record-card__owner-caret" aria-hidden="true">
                ▾
              </span>
            </>
          }
          items={items}
          variant="quiet"
          size="sm"
          align="end"
        />
      ) : (
        face
      )}
      <FormErrorNotice error={error} />
    </div>
  )
}
```
- Что делает: `OwnerField` больше не строка `<dl>` с карандашом и формой выбора. Теперь это надпись для шапки: «Власник: имя ▾». С правом изменять запись это кнопка меню: в меню действующие участники проекта и «Без власника». Выбор сохраняется сразу, без окна и без «Зберегти». Нынешний владелец в меню есть, но недоступен, как в меню ответственного сделки. Без права — та же надпись без «▾» и без кнопки. Отказ API — текстом под надписью тем же `useContactError`, что и раньше. Список участников, «Інший менеджер» и правило «нынешний владелец остаётся вариантом» — прежние. Строка «Власник» ушла из `RecordFields` (левая колонка контакта), прежний `OwnerRow` удалён.
- Почему здесь: тикет, пункт 3: «„Власник“ (поле тикета 46, `OwnerField`) — в шапке справа: „Власник: имя ▾“, на обеих страницах; правка на месте как сейчас». Файл назван в разделе «Where in code» («`OwnerField`, если нужен вид для шапки»). Почему меню, а не прежняя форма с выбором: «▾» в тексте тикета и решение шапки сделки (тикет 53, меню у имени). Отдельно не записано.
- Без него: владелец остаётся строкой левой колонки, а у организации — сиротой под кнопкой «Зберегти» формы.
- Требование: [Что сделать](../issues/56-contact-org-page-headers.md#что-сделать), пункт 3; [Done when](../issues/56-contact-org-page-headers.md#done-when), п. 1
- Риски и пробелы test-ов: тесты страниц проверяют состав меню и недоступные пункты. Проверены смена владельца одним запросом, «Без власника», Escape без запроса, случай без списка участников, отказ `OWNER_NOT_MEMBER` текстом в шапке и режим только чтения. Пока запрос идёт, второй выбор не блокируется; двойной выбор подряд отправит два запроса, последний ответ победит.

## 4. Страница контакта: одна главная кнопка и «⋯»

Code: `apps/web/src/routes/contacts/$contactId/contact-card-page.tsx:211-266` · key lines: 213, 216, 222, 239, 243, 251, 257
```tsx
  // «Об'єднати» и «Видалити» — в меню «⋯», как в Pipedrive (тикет crm-pipedrive-look/56).
  const more: MenuItem[] = []
  if (rights.contactEdit) {
    more.push({ id: 'merge', label: t('actions.merge'), onSelect: () => setDialog('merge') })
  }
  if (rights.contactDelete) {
    // Окно удаления показывает сделки, где контакт основной: до их загрузки пункт недоступен.
    more.push({
      id: 'remove',
      label: t('actions.remove'),
      danger: true,
      disabled: contactDeals.isPending,
      onSelect: () => setDialog('remove'),
    })
  }

  return (
    <article className="record-card" aria-label={name}>
      <header className="record-card__head">
        <div className="record-card__title-wrap">
          <h1 className="record-card__title">{name}</h1>
          {record.possibleDuplicate && (
            <span title={t('duplicateHint')}>
              <Badge tone="ask">{t('duplicate')}</Badge>
            </span>
          )}
        </div>
        <div className="record-card__actions">
          <OwnerField
            projectId={projectId}
            ownerId={record.ownerId ?? null}
            user={{ userId: user.id, name: user.name, disabled: false }}
            canEdit={rights.contactEdit}
            save={async (ownerId) => {
              const saved = await api.updateContact(projectId, record.id, { ownerId })
              queryClient.setQueryData(contactKey, saved)
              void refreshTimeline()
            }}
          />
          {rights.dealCreate && activePipelines.length > 0 && (
            <Button variant="primary" size="sm" onClick={() => setDialog('deal')}>
              {t('actions.newDeal')}
            </Button>
          )}
          <CopyLinkButton />
          {more.length > 0 && (
            <Menu
              label={t('actions.more')}
              icon={<span aria-hidden="true">⋯</span>}
              items={more}
              size="sm"
              align="end"
            />
          )}
        </div>
      </header>
```
- Что делает: «Об'єднати з…» (право «контакти: змінювати») и «Видалити» (право «видаляти», красный пункт) собираются в меню «⋯» — «Інші дії з контактом». Пункт удаления недоступен, пока не загружены сделки контакта: так же раньше была недоступна кнопка. Порядок справа как в Pipedrive: «Власник», «+ Угода» — единственная главная кнопка, «Скопіювати посилання», «⋯». Нет ни одного пункта — нет и меню.
- Почему здесь: тикет, пункт 2: «Одна главная кнопка, остальные — вторичные. „Об'єднати“ и „Видалити“ — в меню „⋯“, как в Pipedrive». Файл назван в разделе «Where in code».
- Без него: в ряду три стиля кнопок, «Об'єднати з…» обрезан.
- Требование: [Что сделать](../issues/56-contact-org-page-headers.md#что-сделать), пункт 2; [Done when](../issues/56-contact-org-page-headers.md#done-when), п. 1
- Риски и пробелы test-ов: прежние тесты удаления и слияния идут теперь через меню: работа пунктов не изменилась. Тест «порядок справа» проверяет порядок, одну `ui-button--primary`, отсутствие `ui-button--danger` в строке и пункты меню. Без права «видаляти» в меню только «Об'єднати з…». Без права «змінювати» и «видаляти» меню нет. Сценарий e2e `crm-intake-acceptance.spec.ts` (шаг 8–9) открывает слияние через «⋯». Локально e2e не запускался — по правилам проекта его гоняет CI.

## 5. Страница организации: «Видалити» в «⋯», владелец из-под формы — в шапку

Code: `apps/web/src/routes/organizations/$organizationId/organization-card-page.tsx:163-206` · key lines: 165, 171, 184, 188, 197
```tsx
  // «Видалити» — в меню «⋯», как в Pipedrive (тикет crm-pipedrive-look/56). Предупреждение окна
  // считает контакты и сделки организации: до их загрузки пункт недоступен.
  const more: MenuItem[] = rights.organizationDelete
    ? [
        {
          id: 'remove',
          label: t('actions.remove'),
          danger: true,
          disabled: contacts.isPending || deals.isPending,
          onSelect: () => setDialog('remove'),
        },
      ]
    : []

  return (
    <article className="record-card" aria-label={record.name}>
      <header className="record-card__head">
        <div className="record-card__title-wrap">
          <h1 className="record-card__title">{record.name}</h1>
        </div>
        <div className="record-card__actions">
          <OwnerField
            projectId={projectId}
            ownerId={record.ownerId ?? null}
            user={{ userId: user.id, name: user.name, disabled: false }}
            canEdit={rights.organizationEdit}
            save={async (ownerId) => {
              const saved = await api.updateOrganization(projectId, record.id, { ownerId })
              queryClient.setQueryData(organizationKey, saved)
              void refreshTimeline()
            }}
          />
          <CopyLinkButton />
          {more.length > 0 && (
            <Menu
              label={t('actions.more')}
              icon={<span aria-hidden="true">⋯</span>}
              items={more}
              size="sm"
              align="end"
            />
          )}
        </div>
      </header>
```
- Что делает: «Видалити» — пункт меню «⋯» («Інші дії з організацією»), недоступен, пока не загружены контакты и сделки для предупреждения. `OwnerField` перенесён из раздела «Організація» (под формой с «Зберегти») в шапку. Главной кнопки в шапке организации нет: создать сделку со страницы организации нельзя, а «Зберегти» относится к форме слева.
- Почему здесь: тикет, пункты 2 и 3, и «„Власник —“ на странице организации стоит сиротой под кнопкой „Зберегти“». Файл назван в разделе «Where in code».
- Без него: красная «Видалити» в строке шапки и владелец под формой.
- Требование: [Что сделать](../issues/56-contact-org-page-headers.md#что-сделать), пункты 2 и 3; [Done when](../issues/56-contact-org-page-headers.md#done-when), п. 1
- Риски и пробелы test-ов: тесты проверяют удаление через меню, предупреждение о числе контактов и сделок, отсутствие меню без права «видаляти», порядок справа без главной и красной кнопок, владельца в шапке и режим только чтения. Нужна ли организации своя главная кнопка («+ Угода», как в Pipedrive §4.5), не записано: тикет её не просит.

## 6. Что сознательно не меняли

- Ключ перевода `side.owner` («Власник» подписью строки) удалён: после переноса его ничто не читает. Новые ключи — `side.ownerHead`, `side.ownerChange`, `actions.more` (uk и ru).
- Шапку сделки (`deal-header.tsx`) и общий `Menu` не трогали: меню владельца сделки собрано так же, но со своим аватаром.
- На узком экране (до 900 px) строка шапки переносится обычным `flex-wrap`, отдельного правила для «Власник» нет. На странице контакта при 390 px «Власник» и «+ Угода» стоят в одной строке, «Скопіювати посилання» и «⋯» — на следующей; на странице организации (без «+ Угода») «Власник» стоит своей строкой, кнопки — следующей. Отступы шапки там `var(--s-3)` сверху и снизу, как и раньше.

## 7. Как проверено

- `pnpm vitest run apps/web/src/routes/contacts/$contactId/contact-card-page.test.tsx apps/web/src/routes/organizations/$organizationId/organization-card-page.test.tsx apps/web/src/components/record-fields/record-fields.test.tsx apps/web/src/i18n/i18n.test.ts` — exit 0, 93 теста.
- `gate fast` (lint и typecheck) — exit 0.
- Мутанты: условие права на «Об'єднати» и «Видалити», недоступность пункта удаления до загрузки сделок, меню владельца без права, недоступность нынешнего владельца, показ отказа API, селектор заголовка и `align-items` группы действий — все девять валят тесты.
- Скриншоты 1440 и 390 px, светлая и тёмная тема: разметка из тестового рендера страниц с настоящим CSS клиента в Chromium. Это не окно живого приложения; живые скриншоты — у проверяющего.

## Проверить себя

1. Почему кнопки стояли ниже центра заголовка, хотя у строки шапки уже было `align-items: center`?
   - Ответ: правило каркаса `.app-layout__main h1` сильнее одиночного класса и давало заголовку поле 20 px снизу. Блок заголовка был выше текста, и центр строки уходил вниз. Селектор с родителем возвращает `margin: 0`.
   - Строки: `apps/web/src/components/contact-form/record-card.css:34-38`
2. Что видит пользователь без права изменять контакт, но с правом удалять?
   - Ответ: «Власник: имя» без «▾» и без кнопки, а в «⋯» — только «Видалити»: «Об'єднати з…» требует права «змінювати».
   - Строки: `apps/web/src/routes/contacts/$contactId/contact-card-page.tsx:213-225`
3. Почему нынешний владелец остаётся в меню, если его нельзя выбрать?
   - Ответ: так видно, кто владелец, даже если он отключён или списка участников нет («Інший менеджер»). Смена на него же ничего не меняет, поэтому пункт недоступен.
   - Строки: `apps/web/src/components/record-fields/record-fields.tsx:695-717`

## 8. Что нашёл review и что осталось

> VERIFIED
> Noted: [low] .scratch/crm-pipedrive-look/stories/56-contact-org-page-headers.md, раздел 6 — фраза о переносе шапки на 390 px неверна для страницы контакта («Власник» и «+ Угода» в одной строке, «Скопіювати посилання» и «⋯» — на следующей; перенос даёт flex-wrap, record-card.css:274-277); поправить в коммите документов при закрытии тикета — agreed by the verifier
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 90087
>
> Could not verify: e2e локально не запускался (его гоняет CI, там зелёный); двойной быстрый выбор владельца не проверен; вид без прав на изменение подтверждён только тестами страниц, не снимком.
