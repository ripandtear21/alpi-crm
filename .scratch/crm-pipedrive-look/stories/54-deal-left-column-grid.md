# Code story — crm-pipedrive-look 54: Карточка сделки, левая колонка: одна сетка «подпись — значение», строка товара, выравнивание действий

Kind: pr · Epic: crm-pipedrive-look · Ticket: 54 · PR: - · Language: ru

## 1. Что было не так

Проверка вёрстки 2026-12-06 (п. 9, 10 и часть п. 22 отчёта) нашла в левой колонке сделки и карточки контакта разнобой. Каждый блок держал свою сетку «подпись — значение»: «Підсумок» и «Деталі» — подпись 100 px по центру строки, «Заповніть» — две равные колонки, свои поля — 110 px по верху, поля контакта — 120 px. Значения начинались на разной вертикали. Строки «Заповніть» были разной высоты: карандаш 44 px растягивал строку. В строке нового товара подсказка под «Ціна» выталкивала поле на 40 px выше соседних. «Тільки заповнені» в «Деталях» стоял в заголовке, а в блоке «Контакт» — в теле блока. Пустые состояния были 12 px, «Не вказано» — 14 px. Владелец решил 2026-12-06: подпись — как в Pipedrive, около 110 px, по правому краю, с переносом; сетку отчёта `140px 1fr` без переноса не делать.
- Требование: [Что сделать](../issues/54-deal-left-column-grid.md#что-сделать), [Решение владельца](../issues/54-deal-left-column-grid.md#решение-владельца)

## 2. Одна сетка строки «подпись — значение»

Code: `apps/web/src/routes/deals/$dealId/deal-card.css:303-340` · key lines: 312, 315, 316, 317, 319, 320, 329
```css
/*
 * Строка «подпись — значение» (тикет crm-pipedrive-look/54) — одна сетка во всех блоках колонки
 * сделки и карточки контакта: здесь («Підсумок», «Деталі», «Заповніть»), у своих полей
 * (custom-fields.css) и у полей контакта (record-card.css) — одни и те же числа. Подпись — как в
 * Pipedrive: колонка 110 px, серый текст по правому краю, длинная переносится; значение — слева,
 * по baseline первой строки подписи. Строка не ниже 36 px. Правила — только внутри колонки
 * (`.deal-card__side`): класс `.deal-card__row` есть и у нижней строки карточки канбана
 * (components/deal-card), и без родителя отступы сетки ложились бы на неё.
 */
.deal-card__side .deal-card__row,
.deal-card__side .deal-card__fill-row {
  display: grid;
  grid-template-columns: 110px minmax(0, 1fr);
  column-gap: var(--s-3);
  align-items: baseline;
  align-content: center;
  min-height: 36px;
  padding: var(--s-1) var(--s-2);
  border-radius: var(--r-inner);
}

.deal-card__side .deal-card__row dt,
.deal-card__side .deal-card__fill-row dt {
  color: var(--ink-3);
  font-size: 12px;
  line-height: 18px;
  text-align: right;
  overflow-wrap: break-word;
}

.deal-card__side .deal-card__row dd,
.deal-card__side .deal-card__fill-row dd {
  min-width: 0;
  margin: 0;
  font-size: 14px;
  line-height: 21px;
  overflow-wrap: anywhere;
}
```
- Что делает: строки «Підсумку», «Деталей» и «Заповніть» получают одну сетку: подпись 110 px, отступ 12 px, значение по baseline первой строки подписи, строка не ниже 36 px, отступ 8 px слева. Те же числа стоят у своих полей (`.custom-field` в `custom-fields.css`) и у полей контакта (`.record-card__row` в `record-card.css`). Поэтому значения всех блоков начинаются на одной вертикали. В «Заповніть» точка встала перед подписью внутри той же колонки, «—» — на вертикали значений. Карандаш «Заповніть» остался целью касания 44 px, но отрицательные поля сводят его высоту в раскладке к строке текста: строки с карандашом и без него одной высоты. Группа «Основне» в «Деталях» потеряла рамку и боковой отступ, как группы своих полей: иначе её значения сдвигались на 13 px. Стопка «подпись над значением» у своих полей ниже 480 px и подпись 96 px у полей контакта убраны: на любой ширине сетка одна. Правила сетки сделки — только внутри `.deal-card__side`: класс `.deal-card__row` есть и у нижней строки карточки канбана, и без родителя отступ 8 px и высота 36 px ложились бы на неё (первый раунд PR это допускал, исправлено в раунде 1).
- Почему здесь: тикет, пункт 1, и решение владельца: «колонка около 110 px, серый текст выровнен по правому краю, длинная подпись переносится; значение — по baseline первой строки». Файлы названы в разделе «Where in code». Почему числа повторены в трёх файлах, а не вынесены в токен: `styles/tokens.css` нет в трассе тикета.
- Без него: значения блоков стоят на x≈188, 201 и 208, «—» в «Заповніть» — посреди колонки, длинная подпись уводит значение ниже своей первой строки.
- Требование: [Что сделать](../issues/54-deal-left-column-grid.md#что-сделать), пункт 1; [Done when](../issues/54-deal-left-column-grid.md#done-when), п. 2
- Риски и пробелы test-ов: happy-dom считает каскад, но не раскладку. Тест «все строки — одна сетка» собирает каждую строку колонки с `dt` и сверяет у всех четырёх видов строк колонки, отступ, baseline, высоту и выравнивание подписи; он же проверяет, что строка карточки канбана `.deal-card__row` вне колонки сетку не получает. Тест страницы контакта делает то же для её раздела «Контакт». Что значения действительно на одной вертикали, видно только на скриншотах. Регистрации — своя карточка со своей сеткой 100 px (`registrations.css`), её нет в трассе, тест её пропускает.

## 3. «Тільки заповнені» — в заголовке блока «Контакт» рядом с «⋯»

Code: `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx:852-891` · key lines: 857, 859, 867, 868, 888
```tsx
function ContactBlock({ card }: { card: DealCardModel }) {
  const { t } = useTranslation('deal-card')
  const [changing, setChanging] = useState(false)
  // «Тільки заповнені» своих полей контакта — в заголовке блока рядом с «⋯», как у «Деталей»
  // (тикет crm-pipedrive-look/54).
  const [filledOnly, setFilledOnly] = useFilledOnly()
  const { contact } = card
  const shown = contact !== null && !card.contactHidden
  const canChange = card.rights.edit && shown
  return (
    <Block
      title={t('contact.title')}
      actions={
        shown ? (
          <>
            <FilledOnlyToggle on={filledOnly} onChange={setFilledOnly} />
            {canChange && (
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
            )}
          </>
        ) : undefined
      }
    >
      <PrimaryContact
        card={card}
        contact={contact}
        hidden={card.contactHidden}
        filledOnly={filledOnly}
        changing={canChange && changing}
        onChangingEnd={() => setChanging(false)}
      />
```
- Что делает: блок «Контакт» держит режим «Тільки заповнені» сам и рисует переключатель в строке заголовка, перед меню «⋯». Режим уходит через `PrimaryContact` в `RecordFields` (новое необязательное свойство `filledOnly`), а оттуда — в `CustomFieldGroups`: со свойством блок своих полей не рисует свой переключатель в теле. У `Block` свойство `toggle` стало `actions`, а место действий — `.deal-card__block-actions` в `deal-card.css` вместо классов `custom-fields__with-toggle` и `custom-fields__head-toggle`, которые удалены из `custom-fields.css`. Пока контакт грузится или он вне доступа, действий нет.
- Почему здесь: тикет, пункт 4: «Переключатель „Тільки заповнені“ — всегда в заголовке раздела рядом с „⋯“». Почему у блока своё состояние, а не общее с «Деталями» — не записано; так было и раньше: оба читали один ключ `sessionStorage` своим `useFilledOnly`.
- Без него: в «Деталях» переключатель в заголовке, а в «Контакте» — между полями контакта и группами своих полей.
- Требование: [Что сделать](../issues/54-deal-left-column-grid.md#что-сделать), пункт 4; [Done when](../issues/54-deal-left-column-grid.md#done-when), п. 1
- Риски и пробелы test-ов: тест «„Тільки заповнені“ — в заголовке» проверяет у «Деталей» и «Контакту»: переключатель один, он в `.deal-card__block-actions` сразу за `<summary>`, меню «Дії з контактом» — там же, а нажатие показывает пустое своё поле контакта. Переключатель стоит и у контакта без своих полей, где он ничего не меняет: прежний свой переключатель в этом случае не рисовался.

## 4. Страница контакта: переключатель в заголовке раздела

Code: `apps/web/src/routes/contacts/$contactId/contact-card-page.tsx:245-258` · key lines: 246, 247, 250, 258
```tsx
          <section className="record-card__block" aria-labelledby="contact-details">
            <div className="record-card__block-head">
              <h2 id="contact-details" className="record-card__block-title">
                {t('side.details')}
              </h2>
              <FilledOnlyToggle on={filledOnly} onChange={setFilledOnly} />
            </div>
            <RecordFields
              api={api}
              projectId={projectId}
              contact={record}
              user={{ userId: user.id, name: user.name, disabled: false }}
              permissions={access.data.permissions}
              filledOnly={filledOnly}
```
- Что делает: строка заголовка раздела «Контакт» — `div.record-card__block-head` с `h2` и переключателем справа. Состояние — `useFilledOnly` страницы, режим уходит в `RecordFields`. В `record-card.css` заголовок раздела получил шрифт `600 16px / 24px` текстовой гарнитуры, как заголовки блоков сделки; `h2` внутри строки наследует его (`.record-card__block-title`).
- Почему здесь: тикет, пункты 4 и 6: «Переключатель — всегда в заголовке раздела», «Один заголовок раздела: 16 px semibold — и в сделке, и на странице контакта». Файлы названы в разделе «Where in code».
- Без него: переключатель стоит в теле раздела между стандартными полями и группами своих полей.
- Требование: [Что сделать](../issues/54-deal-left-column-grid.md#что-сделать), пункты 4 и 6; [Done when](../issues/54-deal-left-column-grid.md#done-when), п. 1
- Риски и пробелы test-ов: тест «„Тільки заповнені“ — в заголовке раздела „Контакт“» проверяет место переключателя и что он открывает пустое «Місто». Тест сетки проверяет шрифт всех `h2` колонки: 16 px, 600, Fixel Text. Страница организации свой переключатель держит по-старому, над группами: её файла нет в трассе.

## 5. Строка нового товара в одну линию, подсказка — под строкой

Code: `apps/web/src/components/deal-products/deal-products.tsx:256-308` · key lines: 260, 293, 303
```tsx
  return (
    // Поля и «Додати товар» — одной строкой по верху; подсказка цены — под всей строкой, чтобы
    // не выталкивать поле «Ціна» выше соседних (тикет crm-pipedrive-look/54).
    <form className="deal-products__new" aria-label={t('products.add')} onSubmit={submit}>
      <div className="deal-products__new-row">
        <Field label={t('products.product')}>
          <Select
            size="sm"
            value={productId}
            onChange={(event) => setProductId(event.target.value)}
            disabled={catalogue === undefined}
          >
            <option value="">{t('products.choose')}</option>
            {active.map((product) => (
              <option key={product.id} value={product.id}>
                {product.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t('products.quantity')}>
          <Input
            size="sm"
            type="number"
            min={1}
            max={MAX_QUANTITY}
            step={1}
            value={quantity}
            onChange={(event) => setQuantity(event.target.value)}
          />
        </Field>
        <Field label={t('products.unitPrice')}>
          <Input
            size="sm"
            type="number"
            min={0}
            step="0.01"
            aria-describedby={hintId}
            placeholder={catalogPrice === null ? '' : String(catalogPrice)}
            value={price}
            onChange={(event) => setPrice(event.target.value)}
          />
        </Field>
        <Button type="submit" size="sm" variant="primary" busy={busy} disabled={!chosen}>
          {t('products.addButton')}
        </Button>
      </div>
      <p id={hintId} className="deal-products__hint">
        {chosen && catalogPrice === null
          ? t('products.noCatalogPrice', { currency })
          : t('products.priceHint')}
      </p>
    </form>
```
- Что делает: «Товар», «Кількість», «Ціна» и «Додати товар» стоят в одной строке `.deal-products__new-row`. Подсказка цены вынесена из `Field` в абзац под строкой и связана с полем «Ціна» через `aria-describedby`: читалка экрана по-прежнему зачитывает её с полем. В `deal-products.css` строка — сетка `2fr 1fr 1fr auto` с `align-items: start`, поля и кнопка — 36 px, кнопка — по низу строки. До 480 px товар — своей строкой, количество и цена — по половине, кнопка — в конце.
- Почему здесь: тикет, пункт 2: «Строке формы — `align-items: start`, полям 36 px; подсказку — под всей строкой; „Додати товар“ — в конец строки».
- Без него: подсказка под «Ціна» выталкивает это поле на 40 px выше «Товар» и «Кількість», а кнопка стоит отдельной строкой под левым полем.
- Требование: [Что сделать](../issues/54-deal-left-column-grid.md#что-сделать), пункт 2; [Done when](../issues/54-deal-left-column-grid.md#done-when), п. 1
- Риски и пробелы test-ов: тест «строка нового товара» проверяет, что подсказка в форме, но вне строки полей, что в строке нет `.ui-field__hint`, что кнопка — последняя в строке, и правила 36 px и `start`/`end`. Ширина поля «Ціна» в колонке 480 px — около 78 px; видно на скриншоте, тестом не проверяется.

## 6. Группы своих полей в «Деталях» — h2

Code: `apps/web/src/components/custom-fields/custom-field-groups.tsx:170-175` · key lines: 175
```tsx
  /**
   * Уровень заголовков групп: 3 (по умолчанию) — под заголовком раздела h2 (страница контакта,
   * блок «Контакт» сделки под именем-h2); 2 — в «Деталях» сделки, где шапка блока не заголовок и
   * выше только h1 сделки (правило axe heading-order).
   */
  headingLevel?: 2 | 3
```
- Что делает: `CustomFieldGroups` рисует заголовки групп `h2` или `h3`; «Деталі» сделки передают `headingLevel={2}`. Остальные места не меняются: страница контакта и блок «Контакт» сделки по-прежнему `h3`.
- Почему здесь: проверка axe всей колонки (пункт 3 «Done when») нашла `heading-order`: группа «Анкета» в «Деталях» — `h3` сразу после `h1` сделки. Шапки блоков колонки — не заголовки (так решено в тикете crm-pipedrive-look/31, это записано в комментарии к имени контакта в `deal-sidebar.tsx`), поэтому уровень поднят у групп, а не шапки блоков сделаны заголовками.
- Без него: axe колонки сделки сообщает `heading-order` каждый раз, когда в «Заповніть» нет групп «Контакт» или «Організація» со своим `h2`.
- Требование: [Done when](../issues/54-deal-left-column-grid.md#done-when), п. 3
- Риски и пробелы test-ов: тест «axe: колонка …» проверяет всю колонку сделки; мутант без `headingLevel={2}` роняет его.

## 7. Сенсорный экран: кнопки значений не растягивают строку

Code: `apps/web/src/components/record-fields/record-fields.css:72-85` · key lines: 78, 81, 82, 83
```css
/*
 * Сенсорный экран: кнопки получают высоту касания 44 px (styles/base.css). Кнопки значения и
 * карандаш остаются целью 44 px, но отрицательные поля сводят их высоту в раскладке к строке
 * текста (21 px): строки с кнопкой и без неё одной высоты (тикет crm-pipedrive-look/54, тот же
 * приём, что у карандаша «Заповніть» в deal-card.css).
 */
@media (pointer: coarse) {
  .record-field__value,
  .record-field__edit {
    min-height: var(--touch-min);
    margin-top: calc((21px - var(--touch-min)) / 2);
    margin-bottom: calc((21px - var(--touch-min)) / 2);
  }
}
```
- Что делает: на сенсорном экране `styles/base.css` даёт каждой кнопке высоту 44 px. Кнопки значений в строках сетки — `.record-field__value` и `.record-field__edit` здесь, `.custom-field__value` и `.custom-field__edit` в `custom-fields.css`, `.deal-card__value` и «Додати мітки» в строке «Підсумку» в `deal-card.css` — остаются целью 44 px, а отрицательные поля сверху и снизу сводят их высоту в раскладке к строке текста 21 px. На экране с мышью правило не действует: там кнопки высотой в строку текста. Ссылка с карандашом (телефон, email, сайт) идёт одной строкой: длинная обрезается многоточием, у телефона и email полный текст — в `title`, и карандаш не уходит на вторую строку.
- Почему здесь: проверка PR #276 (REJECTED, раунд 1): на 390 px с сенсорным вводом строки с кнопкой правки были 52 px, строка Email — 98 px, остальные — 36 px; пункт 2 «Done when» требует строк одной высоты. Приём — тот же, что у карандаша «Заповніть». Поля заданы через `margin-top` и `margin-bottom`, а не `margin-block`: happy-dom логические свойства не раскладывает, и тест их не увидел бы.
- Без него: строки с кнопкой значения на телефоне выше остальных на 16 px, а строка с длинным email — вдвое выше.
- Требование: [Done when](../issues/54-deal-left-column-grid.md#done-when), п. 2
- Риски и пробелы test-ов: тест «сенсорный экран» включает `(pointer: coarse)` через `navigator.maxTouchPoints` и проверяет у всех семи видов кнопок колонки сделки цель 44 px и высоту в раскладке 21 px, а у ссылок — одну строку с многоточием и `title` у email. Высоты строк в браузере измерены Playwright (`hasTouch`, `isMobile`, 390 px) на странице сделки, в панели канбана и на странице контакта: все строки 36 px, кроме строки с подписью в две строки («Головний мотив в AI», 46 px — перенос подписи по решению владельца). У ссылки своего поля «сайт» `title` нет: её рисует `field-editor.tsx`, его нет в трассе. Открытая правка поля по-прежнему выше строки — форма с полем и кнопками.

## 8. Что сознательно не меняли

- Регистрации в колонке сделки: своя карточка с сеткой 100 px и пустым состоянием 12 px (`registrations/registrations.css`) — файла нет в трассе.
- «Не вказано» у меток без права правки (`deal-summary-labels.tsx`) — без серого цвета: файла нет в трассе.
- Страница организации держит свой переключатель «Тільки заповнені» над группами: `organization-card-page.tsx` нет в трассе. Сетка её полей поменялась вместе с `record-card.css`.
- Числа сетки не вынесены в токен: `styles/tokens.css` нет в трассе.

## 9. Как проверено

- Новые тесты на коде до правки: 7 из 9 красные. Зелёные — «заголовки блоков — 16 px semibold» в сделке (шрифт заголовков блоков сделки был таким и до правки) и axe раздела страницы контакта.
- `pnpm vitest run` по файлам `custom-fields.test.tsx`, `record-fields.test.tsx`, `contact-card-page.test.tsx`, `deal-card-page.test.tsx`, `organization-card-page.test.tsx` — 191 тест, exit 0.
- `pnpm vitest run` по `deal-panel.test.tsx`, `kanban-page.test.tsx`, `deal-card-css.test.ts` — exit 0 (первый общий прогон под нагрузкой машины упал по таймаутам, отдельные прогоны зелёные).
- `gate fast` (lint и typecheck) — exit 0.
- Мутанты (8): сетка сделки, сетка полей контакта, baseline своих полей, режим в блок «Контакт», режим на странице контакта, подсказка снова под полем, отступ «+ Учасник», уровень заголовков — все красные.
- Скриншоты 1440 и 390 px, светлая и тёмная тема (страница сделки, панель канбана, страница контакта) сняты Playwright на стенде `e2e/support/stack-process.ts`, 390 px — с `hasTouch` и `isMobile`, с замером высот строк в DOM; в PR не приложены — их пиксели ещё не проверил человек.
- Раунд 1 (после rebase на main): тест «сенсорный экран» и проверка строки канбана; мутанты (8) — все красные; `gate fast` — exit 0.

## Проверить себя

1. Почему строки «Заповніть» с карандашом раньше были выше строк без него, и как это исправлено, не уменьшив цель касания?
   - Ответ: у карандаша `min-height` 44 px растягивал строку; теперь отрицательные `margin-top` и `margin-bottom` сводят его высоту в раскладке к 21 px, а сама кнопка осталась 44 px.
   - Строки: `apps/web/src/routes/deals/$dealId/deal-card.css:427-433`
2. Как подсказка цены осталась связанной с полем «Ціна», когда ушла из `Field`?
   - Ответ: абзац подсказки получил `id` из `useId`, и поле передаёт его в `aria-describedby`; `Input` сливает его со связями `Field`.
   - Строки: `apps/web/src/components/deal-products/deal-products.tsx:290-303`
3. Почему у групп своих полей в «Деталях» уровень заголовка 2, а в блоке «Контакт» — 3?
   - Ответ: шапки блоков колонки — не заголовки; в «Контакте» над группами стоит имя контакта `h2`, а в «Деталях» над группами только `h1` сделки.
   - Строки: `apps/web/src/components/custom-fields/custom-field-groups.tsx:170-175`

## 10. Что нашёл review и что осталось

> VERIFIED
> Noted: [low] `.scratch/crm-pipedrive-look/issues/54-deal-left-column-grid.md:43-44,47-48` — строки evidence ссылаются на 4d544414 и c9ce44a0 до перебазирования (патч тот же по range-diff); land пишет evidence на слитый коммит. Долги первого раунда: подсказка отмены в окне слияния 14 px через `.deal-card__stub` (`merge-deal-dialog.tsx:172`); у ссылки своего поля нет `title` при обрезке (`field-editor.tsx:139`); на сенсорном экране зона касания кнопок значений заходит на ~4 px в соседние строки.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 74740
> Could not verify: обрезка очень длинного телефона и ссылки своего поля — в seed таких данных нет; канбан на сборке main отдельно не запускался — сравнено внедрением правила из main.

Code: `.scratch/crm-pipedrive-look/issues/54-deal-left-column-grid.md:43-44` · key lines: 43

```md
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx apps/web/src/routes/contacts/$contactId/contact-card-page.test.tsx` exit 0 (describe «левая колонка сделки: одна сетка» и «карточка контакта: левая колонка») · mac - · 4d54441484de38c9afb0caa70418a946b7226903
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx apps/web/src/routes/contacts/$contactId/contact-card-page.test.tsx` exit 0 (раунд 1: после rebase на main и правки для сенсорного экрана) · mac - · c9ce44a0f3d452407d815e251c1531b4af6d4c68
```
