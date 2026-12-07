# Code story — crm-pipedrive-look 21: Быстрое добавление «+» в шапке с клавишами D, A, P, O, N

Kind: pr · Epic: crm-pipedrive-look · Ticket: 21 · PR: - · Language: ru

## 1. Что было не так

В шапке не было меню «+» Pipedrive. Сделку, задачу, контакт, организацию или заметку можно было создать только со своего экрана: из списка, канбана или карточки. Горячих клавиш создания не было совсем. Владелец решил 2026-12-04 (пункт 2): «+» с клавишами, как в Pipedrive, без «Лід» и «Товар». Текст заметки пишется редактором тикета 45.
- Требование: [Что сделать](../issues/21-quick-add-hotkeys.md#что-сделать)

## 2. Какое нажатие что делает — одна чистая функция

Code: `apps/web/src/layout/quick-add.tsx:99-110` · key lines: 103, 104, 105, 107, 109
```tsx
export function quickAddShortcut(
  event: QuickAddKeyEvent,
  document: Document,
): QuickAddKind | 'menu' | null {
  if (event.ctrlKey || event.metaKey || event.altKey) return null
  if (isTypingTarget(event.target)) return null
  if (document.querySelector('dialog[open]')) return null
  // «+» на основной клавиатуре — с Shift, на цифровой — без.
  if (event.key === '+') return 'menu'
  if (event.shiftKey) return null
  return KIND_OF_CODE[event.code] ?? null
}
```
- Что делает: решает по одному нажатию, что произойдёт. «+» открывает меню. D, A, P, O, N открывают окно пункта. Всё остальное ничего не делает. С Ctrl, ⌘ или Alt нажатие не срабатывает. Фокус в `input`, `textarea`, `select` или редакторе (`contenteditable`) тоже отменяет его. Открытый `dialog[open]` тоже: сюда входят окна и боковая панель сделки. Букву функция ищет по физической клавише (`event.code`), а не по символу (`event.key`).
- Почему здесь: файл `layout/quick-add.tsx` назван в «Where in code». Условия взяты из пункта 3 тикета. Поиск по `event.code` — решение этого PR. В украинской и русской раскладке клавиша D печатает «в», а окно сделки должно открываться и там.
- Без него: «d» в строке поиска открыло бы окно сделки, а Ctrl+D — тоже. Пользователь с кириллической раскладкой не смог бы открыть окна клавишами.
- Требование: [Что сделать, п. 3](../issues/21-quick-add-hotkeys.md#что-сделать); [Done when, п. 2](../issues/21-quick-add-hotkeys.md#done-when)
- Риски и пробелы test-ов: модульные тесты `quickAddShortcut` перебирают модификаторы, поля, редактор и диалог. Тесты на дереве маршрутов нажимают D в поле поиска, с Ctrl, ⌘ и Alt и при открытом окне. Три мутанта (убрать модификаторы, поля ввода, диалог) роняют тесты. Нажатие с Shift и буквой ничего не делает: так решено в этом PR, в тикете об этом не сказано.

## 3. Права пунктов — те же, что проверяет сервер

Code: `apps/web/src/layout/quick-add.tsx:62-77` · key lines: 64, 65, 66, 67, 68, 76
```tsx
export function quickAddRights(permissions: RolePermissions): QuickAddRights {
  return {
    deal: can(permissions, 'deals', 'create'),
    task: can(permissions, 'tasks', 'create'),
    contact: can(permissions, 'contacts', 'create'),
    organization: can(permissions, 'organizations', 'create'),
    note: noteEntities(permissions).length > 0,
  }
}

const NOTE_ENTITIES = ['deals', 'contacts', 'organizations'] as const

/** Записи, к которым роль может добавить заметку (POST …/notes требует права «изменять»). */
export function noteEntities(permissions: RolePermissions): TimelineEntity[] {
  return NOTE_ENTITIES.filter((entity) => can(permissions, entity, 'edit'))
}
```
- Что делает: пункты сделки, задачи, контакта и организации видны с правом «создавать» на свой вид записи. Пункт заметки виден, если роль может «изменять» хотя бы один вид записи. Окно заметки ищет только по таким видам.
- Почему здесь: пункт 4 тикета: «Пункт без права … не показывается, его клавиша ничего не делает». Права заметки взяты из API: `POST /:id/notes` требует права «изменять» на сделки, контакты или организации. Отдельного права на заметки в каталоге прав (`packages/shared/src/permissions.ts`) нет.
- Без него: пункт показывался бы роли без права, а сервер отвечал бы 403 уже после заполнения окна.
- Требование: [Что сделать, п. 4](../issues/21-quick-add-hotkeys.md#что-сделать); [Done when, п. 1](../issues/21-quick-add-hotkeys.md#done-when)
- Риски и пробелы test-ов: пять тестов «без права пункт скрыт, клавиша ничего не делает» — по одному на пункт. Мутанты «контакт всегда разрешён» и «заметка ко всем видам» роняют тесты. Права запрашиваются тем же ключом кэша `access`, что у экранов. Если запрос прав упал, кнопки нет, и клавиши не работают. Отдельного сообщения об этом нет.

## 4. Клавиши — слушатель на document, пока у роли есть права

Code: `apps/web/src/layout/quick-add.tsx:157-178` · key lines: 160, 164, 167, 170, 176, 178
```tsx
  useEffect(() => {
    if (!rights) return
    const onKeyDown = (event: KeyboardEvent) => {
      const action = quickAddShortcut(event, document)
      if (action === null) return
      if (action === 'menu') {
        event.preventDefault()
        setMenuOpen(true)
        return
      }
      if (!rights[action]) return
      event.preventDefault()
      setMenuOpen(false)
      setDialog(action)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [rights])

  if (!rights || !permissions) return null
  const kinds = QUICK_ADD_KINDS.filter((kind) => rights[kind])
  if (kinds.length === 0) return null
```
- Что делает: пока права проекта не пришли, слушателя нет. Потом каждое нажатие на странице проходит через `quickAddShortcut`. «+» открывает меню через управляемый `open`. Буква без права на пункт ничего не делает. С правом меню закрывается и открывается окно пункта. Если пунктов нет совсем, нет и кнопки.
- Почему здесь: в шапке компонент `QuickAdd` есть на каждом экране проекта, поэтому клавиши работают везде (пункт 3: «Клавиши работают на любом экране проекта»). Клиенты API `QuickAdd` берёт из контекста маршрута каркаса, как меню аватара в `app-header.tsx`. Поэтому `router.tsx` не менялся.
- Без него: клавиша без права открывала бы окно, которое сервер не даст сохранить.
- Требование: [Что сделать, п. 3–4](../issues/21-quick-add-hotkeys.md#что-сделать)
- Риски и пробелы test-ов: мутант «без проверки права в слушателе» роняет тест «клавиша ничего не делает». Вне проекта (адрес без `/p/<код>`) кнопки и клавиш нет. Отдельного теста на это нет.

## 5. ui/menu: меню может открыть родитель

Code: `apps/web/src/ui/menu.tsx:83-96` · key lines: 85, 88, 94, 95
```tsx
  // Меню только что открылось — пункт под фокусом (сброс во время рендера — приём из
  // документации React вместо useEffect).
  if (shownOpen !== open) {
    setShownOpen(open)
    if (open) {
      setActive(openedAt ?? enabled[0] ?? 0)
      setOpenedAt(null)
    }
  }

  function setOpen(next: boolean) {
    if (openProp === undefined) setOwnOpen(next)
    onOpenChange?.(next)
  }
```
- Что делает: у `Menu` есть необязательные `open` и `onOpenChange`. Меню, открытое родителем, ставит фокус на первый доступный пункт. Когда меню открывают его собственные клавиши (например, стрелка вверх), фокус встаёт на пункт, выбранный ими. Ещё два необязательных props: `title` (подсказка кнопки) и `keyshortcuts` (`aria-keyshortcuts` у кнопки и у пункта). Существующие вызовы `Menu` не менялись.
- Почему здесь: пункт 3 тикета: «„+“ открывает меню». Раньше меню открывалось только своей кнопкой. Правку `ui/menu.tsx` разрешил оркестратор в раннем обзоре вместо программного щелчка по кнопке. Подсказка «Швидке додавання (клавіша +)» взята из пункта 1 тикета.
- Без него: клавиша «+» могла бы открыть меню только щелчком по DOM-кнопке. Тогда пришлось бы зависеть от разметки `Menu`.
- Требование: [Что сделать, п. 1 и 3](../issues/21-quick-add-hotkeys.md#что-сделать)
- Риски и пробелы test-ов: новый тест в `ui/menu.test.tsx` открывает меню снаружи. Фокус встаёт на первый доступный пункт, пропуская недоступный. Esc и щелчок мимо идут в `onOpenChange`. Стрелка вверх открывает меню на последнем пункте. Отдельные тесты проверяют `title` и `aria-keyshortcuts` и прежнюю подсказку кнопки-значка. Старые тесты меню и тесты двух его потребителей (`deal-card`, `focus`) зелёные.

## 6. Окно «Нова нотатка»: запись и текст

Code: `apps/web/src/components/note-form/quick-note-dialog.tsx:130-134` · key lines: 130, 133
```tsx
  const canSave = record !== null && !isNoteEmpty(text)
  const submit = (event?: FormEvent) => {
    event?.preventDefault()
    if (record && canSave && !save.isPending) save.mutate(record)
  }
```
- Что делает: «Зберегти нотатку» доступна, только когда выбрана запись и текст не пустой. Запись ищется поиском шапки (`/v1/search`), под названием подписан её вид: «Угода», «Контакт» или «Організація». Выбранная запись показывается плашкой с кнопкой «Прибрати». Текст пишется редактором `NoteEditor` тикета 45. Картинка загружается файлом выбранной записи. Сохранение — `addNote` этой записи, после него лента записи перечитывается.
- Почему здесь: пункт 2 тикета называет файл `components/note-form/quick-note-dialog.tsx`, поиск через `components/search-bar/search-api.ts` и редактор `components/note-editor/`.
- Без него: заметка без записи ушла бы запросом без цели.
- Требование: [Что сделать, п. 2](../issues/21-quick-add-hotkeys.md#что-сделать); [Done when, п. 3](../issues/21-quick-add-hotkeys.md#done-when)
- Риски и пробелы test-ов: тест выбирает сделку поиском и сохраняет. Проверяются аргументы `addNote` и лента сделки. Подставной клиент ленты не делит заметки по записям, поэтому нужную запись проверяют аргументы `addNote`. Мутант «сохранить без записи» роняет тест. Мутант «сделки предлагаются без права» роняет тест фильтра видов.

## 7. Что сознательно не меняли

- Кнопка «+» — главная (`variant="primary"`, лавандовая), а не зелёная: токены кнопки создания приходят с тикетом 50 (PR #266, в `main` его ещё нет). В коде стоит `shortcut:` с этим условием.
- Окна сделки, задачи, контакта и организации — существующие компоненты без правок. «Нова угода» открывается в первой действующей воронке, воронку и этап можно сменить в окне.
- `router.tsx` и `app-layout.css` не менялись: клиенты API — из контекста маршрута, стили — в новых `quick-add.css` и `quick-note-dialog.css`.

## 8. Как проверено

- `pnpm vitest run apps/web/src/layout/quick-add.test.tsx` — 27 тестов, exit 0.
- `pnpm vitest run apps/web/src/components/note-form/quick-note-dialog.test.tsx` — 6 тестов, exit 0.
- `pnpm vitest run apps/web/src/ui/menu.test.tsx` — 7 тестов, exit 0.
- `pnpm vitest run` для `app-header.test.tsx`, `app-layout.test.tsx`, `i18n.test.ts`, `deal-card.test.tsx`, `focus.test.tsx` — exit 0.
- До реализации (ранний обзор) новые тесты были красными: 27 из 27 и 5 из 5.
- `gate fast` (lint и typecheck) — exit 0.
- Мутанты (8): все красные. Мутант «сохранить без записи» сначала выжил — добавлен тест «текст без записи не сохраняется».
- Сценарий Playwright `e2e/quick-add.spec.ts` (P — контакт, N — заметка к нему, снимки меню в двух темах) запускается в CI; локально e2e не запускается по правилам проекта.

## Проверить себя

1. Почему пункт ищется по `event.code`, а не по `event.key`?
   - Ответ: в украинской и русской раскладке клавиша D даёт `key` «в». По `code` (`KeyD`) окно открывается в любой раскладке.
   - Строки: `apps/web/src/layout/quick-add.tsx:99-110`
2. Почему пункт «Нотатка» зависит от права «изменять», а не «создавать»?
   - Ответ: API добавляет заметку к записи с правом «изменять» на её вид. Своего права на заметки в каталоге нет.
   - Строки: `apps/web/src/layout/quick-add.tsx:62-77`
3. Как меню, открытое клавишей «+», ставит фокус на первый пункт, а не на тот, что был выбран в прошлый раз?
   - Ответ: при переходе `open` в true без своей клавиши `openedAt` пуст, и `active` сбрасывается на первый доступный пункт.
   - Строки: `apps/web/src/ui/menu.tsx:83-96`
