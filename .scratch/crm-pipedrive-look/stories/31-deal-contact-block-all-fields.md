# Code story — crm-pipedrive-look 31: Блок «Контакт» в сделке: все поля контакта с правкой на месте

Kind: pr · Epic: crm-pipedrive-look · Ticket: 31 · PR: - · Language: ru

## 1. Что было не так

Блок «Контакт» левой колонки сделки показывал только имя, телефоны и email основного контакта и кнопку «Змінити основний контакт» под ними. В Pipedrive (`pipedrive-screens.md` §3.3, пункт 5) в этом блоке аватар и имя-ссылка, затем все поля контакта — стандартные и свои по группам — с правкой на месте, а действия блока — в меню «…». Компонент полей контакта с режимом сделки уже сделан тикетом 30.
- Требование: [Что сделать](../issues/31-deal-contact-block-all-fields.md#что-сделать)

## 2. Меню «⋯» в шапке блока

Code: `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx:845-877` · key lines: 849, 850, 858, 862, 872
```tsx
function ContactBlock({ card }: { card: DealCardModel }) {
  const { t } = useTranslation('deal-card')
  const [changing, setChanging] = useState(false)
  const { contact } = card
  const canChange = card.rights.edit && contact !== null && !card.contactHidden
  return (
    <Block
      title={t('contact.title')}
      toggle={
        canChange ? (
          <Menu
            label={t('contact.actions')}
            icon="⋯"
            variant="quiet"
            size="sm"
            align="end"
            items={[
              { id: 'change', label: t('contact.change'), onSelect: () => setChanging(true) },
            ]}
          />
        ) : undefined
      }
    >
      <PrimaryContact
        card={card}
        contact={contact}
        hidden={card.contactHidden}
        changing={canChange && changing}
        onChangingEnd={() => setChanging(false)}
      />
    </Block>
  )
}
```
- Что делает: блок «Контакт» стал своим компонентом: он держит состояние «идёт смена основного контакта» и кладёт меню «⋯» (`ui/menu.tsx`) в слот справа от заголовка блока. Пункт меню один — «Змінити основний контакт». Меню есть, только когда сделку можно менять, а контакт загружен и в охвате.
- Почему здесь: тикет требует «Змінити основний контакт» в меню «…» блока; слот `toggle` у `Block` уже стоит вне `<summary>`, поэтому нажатие на меню не сворачивает блок.
- Без него: кнопка смены контакта оставалась бы под полями, а с полями контакта она уходила бы далеко вниз.
- Требование: [Что сделать](../issues/31-deal-contact-block-all-fields.md#что-сделать)
- Риски и пробелы test-ов: мутант «меню без права менять сделку» красный. Контакт вне охвата сменить нельзя, как и раньше: меню нет.

## 3. Шапка: аватар, имя-ссылка, фокус в поиск

Code: `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx:919-941` · key lines: 921, 924, 933, 937
```tsx
  // Пункт меню возвращает фокус на кнопку «⋯» — переводим его в поиск контакта.
  useEffect(() => {
    if (changing) changeRef.current?.querySelector('input')?.focus()
  }, [changing])

  if (hidden) return <p className="deal-card__stub">{t('contact.hidden')}</p>
  if (!contact) return <p className="deal-card__stub">{t('loading')}</p>

  const { projectId } = card
  const name = contactName(contact)
  return (
    <div className="deal-card__contact">
      {/* Имя — заголовок второго уровня: шапки блоков колонки не заголовки, а группы своих полей
          ниже — h3 (custom-field-groups.tsx; правило axe heading-order). */}
      <h2 className="deal-card__contact-name">
        <span className="deal-card__avatar" aria-hidden="true">
          {contactInitials(contact)}
        </span>
        <Link to="/p/$code/contacts/$contactId" params={{ code, contactId: contact.id }}>
          {name}
        </Link>
        {contact.possibleDuplicate && <Badge tone="ask">{t('contact.duplicate')}</Badge>}
      </h2>
```
- Что делает: пункт меню возвращает фокус на кнопку «⋯», поэтому после открытия поиска фокус переводится в его поле. Контакт вне охвата — прежний текст, без полей и меню. Имя — заголовок h2 с инициалами и ссылкой на карточку контакта.
- Почему здесь: h2 нужен правилу axe `heading-order`: шапки блоков колонки не заголовки, а группы своих полей в `custom-field-groups.tsx` — h3. Без h2 axe находит переход h1 → h3.
- Без него: axe-проверка блока красная; без фокуса клавиатура остаётся на кнопке меню.
- Требование: [Что сделать](../issues/31-deal-contact-block-all-fields.md#что-сделать), [Done when](../issues/31-deal-contact-block-all-fields.md#done-when), п. 1, 2
- Риски и пробелы test-ов: мутанты «вне охвата раскрывается» и «без перевода фокуса» красные.

## 4. Поля контакта — компонент тикета 30 в режиме сделки

Code: `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx:983-999` · key lines: 987, 988, 990, 993, 997
```tsx
      {/* key: смена основного контакта сбрасывает открытые правки и черновики строк — иначе
          «Зберегти» отправил бы черновик прежнего контакта в новый (он уже в кэше, заглушки
          загрузки между ними нет). */}
      <RecordFields
        key={contact.id}
        api={contactsApi}
        projectId={projectId}
        contact={asContactRecord(contact)}
        user={{ userId: card.user.id, name: card.user.name, disabled: false }}
        permissions={card.permissions}
        mode="deal"
        onSaved={(saved) =>
          // Ключ — как у запроса основного контакта в deal-card-page.tsx: «Заповніть» и «Підсумок»
          // видят правку сразу.
          queryClient.setQueryData(projectQueryKey(projectId, 'contact', contact.id), saved)
        }
      />
```
- Что делает: под шапкой — `RecordFields` в режиме `deal`: телефоны, email, язык, организация и группы своих полей со счётчиками и своим «Тільки заповнені». Клиент контактов берётся из контекста `useContactsApi()` (по умолчанию настоящий). Ответ правки кладётся в кэш основного контакта сделки, его же читают «Заповніть» и «Підсумок».
- Почему здесь: тикет называет `PrimaryContact` в `deal-sidebar.tsx` и компонент `components/record-fields/`. Клиент — из контекста, потому что маршрут сделки получает только клиент сделки, а `router.tsx` в этой волне правит тикет 06.
- Без него: правка уходила бы в контакт, но блок и «Заповніть» показывали бы старые значения до перезагрузки.
- Требование: [Что сделать](../issues/31-deal-contact-block-all-fields.md#что-сделать), [Done when](../issues/31-deal-contact-block-all-fields.md#done-when), п. 1
- Риски и пробелы test-ов: мутанты «режим contact» и «ответ правки не в кэш» красные. `key={contact.id}` добавлен по находке проверки PR #224: без него открытая правка прежнего контакта переживала смену основного контакта (новый уже в кэше) и «Зберегти» отправлял черновик в новый контакт; мутант «без key» красный. «Тільки заповнені» блока «Контакт» хранится в том же ключе сессии, что и в «Деталях», но состояние у каждого блока своё: переключение в одном видно в другом только после перезагрузки.

## 5. Контакт сделки как запись карточки контакта

Code: `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx:879-886` · key lines: 884, 885
```tsx
/**
 * Основной контакт для полей контакта. Клиент сделки читает контакт тем же запросом и ключом кэша,
 * что и карточка контакта (ответ — ContactView целиком), а тип ContactCard называет только поля,
 * которые читала сделка. Недостающие в типе поля берутся из ответа; без них — пустые.
 */
function asContactRecord(contact: ContactCard): ContactRecord {
  return { language: null, createdBy: null, createdAt: '', updatedAt: '', ...contact }
}
```
- Что делает: `RecordFields` принимает `ContactRecord` (с языком), а тип контакта сделки `ContactCard` языка не называет. Ответ API у обоих клиентов один — `ContactView` целиком, поэтому разворот `...contact` берёт настоящие значения; пустые значения по умолчанию — только для записи без них.
- Почему здесь: `deal-card-api.ts` не в списке файлов тикета; приведение типа (`as`) вместо этого спрятало бы, каких полей не хватает.
- Без него: код не проходит typecheck.
- Требование: [Что сделать](../issues/31-deal-contact-block-all-fields.md#что-сделать)
- Риски и пробелы test-ов: правильнее расширить `ContactCard` в `deal-card-api.ts` до полей `ContactView`; тогда эта функция не нужна.

## 6. Стиль имени: h2 без крупного шрифта каркаса

Code: `apps/web/src/routes/deals/$dealId/deal-card.css:295-305` · key lines: 298, 302
```css
/* Имя основного контакта — h2 (тикет crm-pipedrive-look/31): селектор из двух классов
   специфичнее `.app-layout__main h2` (layout/app-layout.css), `font` целиком сбрасывает крупный
   шрифт подзаголовка экрана — как у заголовков групп «Заповніть». */
.deal-card__contact > .deal-card__contact-name {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  font: 600 14px / 21px var(--ff-text);
  letter-spacing: normal;
  margin: 0 0 var(--s-2);
}
```
- Что делает: правило `.app-layout__main h2` каркаса задаёт h2 шрифт подзаголовка экрана (20 px). Селектор из двух классов специфичнее и сбрасывает `font` целиком — имя остаётся 14 px, как было.
- Почему здесь: тот же приём, что у заголовков групп «Заповніть» (PR #211). Файл стилей не в списке файлов тикета; он нужен из-за h2 из шага 3.
- Без него: имя контакта выглядело бы крупнее заголовка блока.
- Требование: [Done when](../issues/31-deal-contact-block-all-fields.md#done-when), п. 2, 3
- Риски и пробелы test-ов: тест считает каскад в happy-dom со стилями из файлов (каркас последним) и проверяет 14px / 600 / 21px.

## 7. Что сознательно не меняли

- `components/record-fields/` и `components/custom-fields/` — без правок, по брифу.
- `deal-card-api.ts` — тип `ContactCard` не расширен (шаг 5).
- Поиск «Фільтрувати поля» на поля контакта не действует: тикет этого не просит.

## 8. Как проверено

- `pnpm vitest run src/routes/deals/$dealId/deal-card-page.test.tsx src/components/record-fields/record-fields.test.tsx src/i18n/i18n.test.ts` (из `apps/web`) — exit 0, 96 тестов.
- `pnpm exec playwright test --project fields` — exit 0, 7 passed (локатор «Тільки заповнені» сужен до блока «Деталі»).
- Новые тесты тикета на коде до правки: 7 из 8 красные (зелёный — «вне охвата», это прежнее поведение).
- Шесть мутантов правил тикета красные (с «без key» из доработки).
- `gate fast` — exit 0, `[gate] green` (lint, typecheck).
- Скриншоты светлой и тёмной темы 1440 px — Playwright на собранном клиенте со стендом e2e; пересняты на 5e835b91 (шапка с меню профиля), лежат в `.scratch/crm-pipedrive-look/evidence/31-*.png`.

## Проверить себя

1. Почему имя контакта — h2, а не абзац, как раньше?
   - Ответ: группы своих полей внутри блока — h3, а шапки блоков колонки не заголовки; без h2 axe находит переход h1 → h3 (heading-order).
   - Строки: `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx:931-933`
2. Почему после правки поля в блоке «Контакт» «Заповніть» сразу видит новое значение?
   - Ответ: ответ правки кладётся в кэш по ключу основного контакта сделки, а этот ключ читают и «Заповніть», и «Підсумок».
   - Строки: `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx:994-997`
3. Что будет с открытой правкой поля, если сменить основной контакт на контакт, который уже в кэше?
   - Ответ: правка закрывается, черновик пропадает: `key={contact.id}` пересоздаёт поля при смене контакта, поэтому черновик прежнего контакта не уйдёт в новый.
   - Строки: `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx:986-987`
4. Когда меню «⋯» блока не показывается?
   - Ответ: без права менять сделку, пока контакт грузится и когда контакт вне охвата.
   - Строки: `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx:849-850`

## 9. Что нашёл review и что осталось

> NARROW: VERIFIED
> Голова 403899d2 после rebase на 63b9ac51 (защита main требует актуальную ветку): range-diff — все 8 коммитов «=», изменения кода совпадают с проверенной головой 8a06c813, отличаются только номера строк в заголовках @@.
> Noted: после тикета 09 блок «Контакт» с правкой на месте виден и в боковой панели канбана (apps/web/src/routes/deals/deal-panel.tsx:108); работает тем же компонентом и кэшем, скриншотами этот вид не покрыт [low]
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 38159
>
> could not verify: блок «Контакт» внутри боковой панели канбана (deal-panel.tsx:108, после тикета 09) скриншотами не снимался

Code: `apps/web/src/routes/deals/deal-panel.tsx:108-108` · key lines: 108

```tsx
        <DealCardScreen
```
