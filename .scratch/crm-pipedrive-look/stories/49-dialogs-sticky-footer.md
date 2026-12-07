# Code story — crm-pipedrive-look 49: Окна и боковые панели: кнопки сохранения всегда видны, подвал прилипает к низу

Kind: pr · Epic: crm-pipedrive-look · Ticket: 49 · PR: - · Language: ru

## 1. Что было не так

Окно `.ui-dialog` прокручивалось целиком (`overflow: auto`, `max-height: 84vh`), и подвал с кнопками уезжал вместе с телом. В окнах «Нова угода» и «Додати задачу» кнопок сохранения не было видно, признака прокрутки тоже. У формы задачи кнопки вообще стояли в теле, а не в подвале. В панели фильтра «Попередній перегляд» был третьей кнопкой в теле. Крестик был фиолетовым, шапка выровнена по верху. Главная кнопка окна «Програно» была красной обводкой, а не заливкой, как в Pipedrive.
- Требование: [Что сделать](../issues/49-dialogs-sticky-footer.md#что-сделать)

## 2. Окно — колонка, прокручивается только тело

Code: `apps/web/src/ui/ui.css:484-503` · key lines: 486, 487, 497, 500, 501
```css
.ui-dialog {
  width: min(var(--dialog-w), calc(100vw - 2 * var(--gutter)));
  max-height: calc(100dvh - 48px);
  margin: auto;
  padding: 0;
  border: 0;
  border-radius: var(--r-panel);
  background: var(--surface);
  color: var(--ink);
  box-shadow:
    0 0 0 1px var(--line-2),
    0 40px 80px -30px rgb(0 0 0 / 0.55);
  overflow: hidden;
}
/* Только у открытого: display у закрытого <dialog> перебил бы его display: none. */
.ui-dialog[open] {
  display: flex;
  flex-direction: column;
  animation: palette-in 160ms var(--ease) both;
}
```
- Что делает: окно не выше видимой части экрана без 48 px и само не прокручивается. Открытое окно — flex-колонка: шапка, тело, подвал. `display` задан только с `[open]`, потому что у закрытого `<dialog>` он перебил бы `display: none` браузера. Окно стоит по центру (`margin: auto`): с прежним отступом 10vh сверху высокое окно вышло бы за нижний край.
- Почему здесь: тикет называет `ui.css` (`.ui-dialog`) и задаёт `max-height: calc(100vh - 48px)` и колонку. Единица `dvh` вместо `vh` — решение этого PR (записано в «Результат»): на телефоне `100vh` выше видимой части экрана.
- Без него: подвал прокручивается вместе с телом, и кнопки сохранения уходят за край окна.
- Требование: [Что сделать](../issues/49-dialogs-sticky-footer.md#что-сделать), п. 1
- Риски и пробелы test-ов: happy-dom не считает раскладку. Тест `apps/web/src/ui/dialog.test.tsx` читает правила `ui.css` и проверяет их текст, а не то, что кнопки видны на экране. Это видно только на скриншотах (п. 2 «Done when»), а их этот PR не снимал.

## 3. Тело забирает остаток высоты и прокручивается, пустой подвал скрыт

Code: `apps/web/src/ui/ui.css:542-563` · key lines: 543, 544, 545, 552, 561, 562
```css
.ui-dialog__body {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  display: grid;
  align-content: start;
  gap: var(--s-4);
  padding: 18px var(--s-5);
}
.ui-dialog__foot {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: var(--s-2);
  padding: 14px var(--s-5) 18px;
  border-top: 1px solid var(--line);
}
.ui-dialog__foot:empty {
  display: none;
}
```
- Что делает: тело растягивается на оставшуюся высоту (`flex: 1 1 auto`), может сжаться ниже своего содержимого (`min-height: 0`) и прокручивается. Подвал не сжимается и отделён линией сверху. Пустой подвал скрыт: подвал теперь всегда есть в разметке (шаг 4).
- Почему здесь: тикет называет `__body` и `__foot` в `ui.css`.
- Без него: без `min-height: 0` flex-элемент не сжимается ниже содержимого, и тело выталкивает подвал за край окна.
- Требование: [Что сделать](../issues/49-dialogs-sticky-footer.md#что-сделать), п. 1 и 3
- Риски и пробелы test-ов: `align-content: start` нужен потому, что тело боковой панели теперь растянуто на всю высоту и сетка иначе растянула бы строки. Тестом это не проверено.

## 4. DialogActions переносит кнопки формы в подвал

Code: `apps/web/src/ui/dialog.tsx:46-63` · key lines: 60, 61, 62
```tsx

/**
 * Кнопки формы, которая живёт в теле окна (тикет crm-pipedrive-look/49): внутри Dialog или
 * SidePanel они переезжают в подвал — он всегда виден, тело прокручивается под ним; вне окна
 * (та же форма во вкладке ленты) остаются на месте в обёртке className. Подвал лежит вне <form>:
 * кнопке отправки нужен атрибут form={id формы}. Аргумент inFooter — где кнопки окажутся.
 */
export function DialogActions({
  className,
  children,
}: {
  className?: string
  children: (inFooter: boolean) => ReactNode
}) {
  const foot = useContext(FooterSlot)
  if (foot === undefined) return <div className={className}>{children(false)}</div>
  return foot ? createPortal(children(true), foot) : null
}
```
- Что делает: компонент читает из контекста узел подвала окна. Вне окна кнопки рисуются на месте в обёртке `className`. Внутри окна они переносятся порталом в подвал. Пока подвал ещё не на странице (первая отрисовка), не рисуется ничего. Функция-ребёнок получает `inFooter`, чтобы форма выбрала вид кнопок.
- Почему здесь: тикет, п. 2: кнопки формы задачи переносятся в `footer` окна. Форма задачи одна для окна и для вкладки ленты (комментарий в `task-form.tsx`), поэтому кнопки нельзя просто передать в `footer`: состояние сохранения живёт внутри формы.
- Без него: форма задачи не может положить свои кнопки в подвал окна, не поднимая своё состояние в каждое окно.
- Требование: [Что сделать](../issues/49-dialogs-sticky-footer.md#что-сделать), п. 2
- Риски и пробелы test-ов: портал переносит DOM, а не дерево React. Кнопка отправки оказывается вне `<form>` и отправляет форму только атрибутом `form`. Тест окна задачи в `task-form.test.tsx` проверяет этот атрибут, и мутант без него красный.

## 5. Подвал всегда в разметке, тело даёт ему узел

Code: `apps/web/src/ui/dialog.tsx:211-217` · key lines: 212, 215
```tsx
      <div className="ui-dialog__body">
        <FooterSlot value={foot}>{children}</FooterSlot>
      </div>
      {/* Подвал всегда на странице: в него переносят кнопки DialogActions. Пустой скрыт (:empty). */}
      <div ref={setFoot} className="ui-dialog__foot">
        {footer}
      </div>
```
- Что делает: тело окна передаёт узел подвала в контекст `FooterSlot`. Подвал рисуется всегда: свои кнопки окна (`footer`) стоят первыми, кнопки из `DialogActions` добавляются за ними.
- Почему здесь: тикет называет `apps/web/src/ui/dialog.tsx`.
- Без него: в окне без `footer` порталу некуда переносить кнопки.
- Требование: [Done when](../issues/49-dialogs-sticky-footer.md#done-when), п. 1
- Риски и пробелы test-ов: в окнах без кнопок теперь есть пустой `div.ui-dialog__foot`, скрытый правилом `:empty`. Если внутрь попадёт пробельный текст, `:empty` перестанет срабатывать. Тест «без кнопок подвал пуст» проверяет, что подвал без кнопок пуст.

## 6. Форма задачи: «Скасувати» и «Зберегти» в подвале окна

Code: `apps/web/src/components/task-form/task-form.tsx:435-458` · key lines: 440, 441, 449, 451
```tsx
        <DialogActions className="task-form__actions">
          {(inFooter) => (
            <>
              {onCancel && (
                <Button
                  size={inFooter ? 'md' : 'sm'}
                  variant={inFooter ? 'secondary' : 'quiet'}
                  onClick={onCancel}
                >
                  {cancelLabel ?? t('form.cancel')}
                </Button>
              )}
              <Button
                type="submit"
                form={formId}
                variant="primary"
                size={inFooter ? 'md' : 'sm'}
                busy={save.isPending}
              >
                {t('form.save')}
              </Button>
            </>
          )}
        </DialogActions>
```
- Что делает: в окне «Скасувати» вторичная, «Зберегти» основная, обе обычной высоты (36 px, `--control-h`). Во вкладке ленты кнопки остаются маленькими и в самой форме, как было.
- Почему здесь: тикет называет `task-form.tsx` и требует, чтобы в подвале «Скасувати» была вторичной, а основное действие — с заливкой, высотой 36 px.
- Без него: в окне задачи кнопки остаются в прокручиваемом теле под календарём дня.
- Требование: [Что сделать](../issues/49-dialogs-sticky-footer.md#что-сделать), п. 2 и 3
- Риски и пробелы test-ов: «Скасувати» теперь стоит перед «Зберегти» и во вкладке ленты тоже, но там `onCancel` не передают, и кнопки отмены нет.

## 7. «Попередній перегляд» — ссылка слева в подвале панели фильтра

Code: `apps/web/src/routes/deals/list/filter-editor.tsx:336-347` · key lines: 340, 341
```tsx
  // «Попередній перегляд» — ссылка слева в подвале, а не ещё одна кнопка ряда (тикет
  // crm-pipedrive-look/49); результат — в теле панели.
  const previewLink = preview && (
    <Button
      variant="quiet"
      className="ui-dialog__foot-start"
      disabled={shown.kind === 'loading'}
      onClick={() => void showPreview()}
    >
      {t('editor.preview')}
    </Button>
  )
```
- Что делает: кнопка-ссылка (`quiet`) стоит первой в подвале обоих вариантов панели (с сохранением фильтра и без него). Класс `ui-dialog__foot-start` (`margin-right: auto`) отодвигает остальные кнопки вправо. Результат предпросмотра остаётся в теле панели.
- Почему здесь: тикет называет `filter-editor.tsx` (кнопки и «Попередній перегляд»).
- Без него: предпросмотр остаётся третьей кнопкой ряда в теле панели.
- Требование: [Что сделать](../issues/49-dialogs-sticky-footer.md#что-сделать), п. 3
- Риски и пробелы test-ов: логику предпросмотра правит тикет 48. Этот PR перенёс только кнопку, при конфликте нужно брать логику тикета 48.

## 8. Красная кнопка с заливкой — отдельный вариант

Code: `apps/web/src/ui/ui.css:91-97` · key lines: 94, 95
```css
/* Красная с заливкой — главное действие окна, которое закрывает сделку проигрышем («Позначити
 * як програну», как в Pipedrive). Удаления остаются обводкой (--danger). */
.ui-button--danger-solid {
  background: var(--danger);
  color: var(--danger-ink);
  font-weight: 600;
}
```
- Что делает: вариант `danger-solid` — заливка `--danger`, текст `--danger-ink`. Его получает только «Позначити як програну» (`lost-dialog.tsx`).
- Почему здесь: тикет, п. 5, оставил выбор между отдельным вариантом и заменой у всех и попросил решить по дизайн-системе. Решение и причина записаны в «Результат»: дизайн-система отводит красный ошибкам, заливка — исключение по Pipedrive только для этого окна.
- Без него: главная кнопка окна «Програно» — красная обводка, как у кнопок удаления.
- Требование: [Что сделать](../issues/49-dialogs-sticky-footer.md#что-сделать), п. 5
- Риски и пробелы test-ов: контраст `--danger-ink` на `--danger` тестом не проверен. В happy-dom правило контраста axe выключено.

## 9. Что сознательно не меняли

- `new-deal-dialog.tsx`: кнопки «Нова угода» уже стояли в `footer`. Их скрывала прокрутка всего окна, и её убрала раскладка.
- Кнопки удаления в других окнах остаются вариантом `danger` (обводка).
- «Налаштування стовпців»: по тикету, п. 6, это окно здесь не правится.

## 10. Как проверено

- `pnpm vitest run apps/web/src/ui/dialog.test.tsx` — exit 0, 40 тестов. До правки 14 новых тестов были красными.
- `pnpm vitest run apps/web/src/ui/dialog.test.tsx apps/web/src/components/task-form apps/web/src/routes/deals/list/filter-editor.test.tsx apps/web/src/routes/deals/lost-dialog.test.tsx apps/web/src/routes/deals/new-deal-dialog.test.tsx apps/web/src/components/next-task/next-task-badge.test.tsx` — exit 0, 148 тестов.
- Тесты экранов, которые открывают эти окна (`deal-card-page`, `deal-panel`, `kanban-page`, `lists`, `tasks-page`, календарь задач): под нагрузкой машины часть падала по лимиту ожидания, и каждый раз разные тесты. С `--maxWorkers=2` и отдельным прогоном `deal-card-page` — exit 0.
- Мутанты (файл восстановлен из копии): кнопки DialogActions на месте, а не в подвале; `footer` в теле; без атрибута `form`; `danger` вместо `danger-solid`; без ссылки предпросмотра в панели без сохранения; тело без `overflow: auto`. Каждый ломает свой тест.
- `gate fast` (lint, typecheck) — exit 0.

## Проверить себя

1. Почему кнопке «Зберегти» формы задачи нужен атрибут `form`, хотя в коде она лежит внутри `<form>`?
   - Ответ: в окне `DialogActions` переносит её порталом в подвал. В DOM она оказывается вне `<form>`, и без атрибута `form` нажатие форму не отправит.
   - Строки: `apps/web/src/components/task-form/task-form.tsx:447-449`
2. Почему `display: flex` задан правилу `.ui-dialog[open]`, а не `.ui-dialog`?
   - Ответ: `display` у закрытого `<dialog>` перебил бы `display: none` из стилей браузера, и закрытое окно было бы видно на странице.
   - Строки: `apps/web/src/ui/ui.css:498-501`
3. Что увидит пользователь вкладки «Задача» в ленте карточки сделки после этого PR?
   - Ответ: то же, что раньше: маленькую «Зберегти» в самой форме. Вне окна контекста подвала нет, и `DialogActions` рисует кнопки на месте.
   - Строки: `apps/web/src/ui/dialog.tsx:60-61`

## 11. Что нашёл review и что осталось

> VERIFIED
> Noted: правки тестов вне файлов тикета (`deal-card-page.test.tsx:1911-1913`, `next-task-badge.test.tsx`) — одна причина: «Зберегти» вне `<form>`, поиск расширен до окна, тесты не ослаблены; прилипание подвала и `100dvh` на телефоне проверяются только в браузере — скриншоты (пункт 2) не сняты, нет браузерного профиля
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 59585
