# Code story — crm-pipedrive-look 24: Окно «Програно» как в Pipedrive: одно поле с поиском, свободная причина, комментарий

Kind: pr · Epic: crm-pipedrive-look · Ticket: 24 · PR: - · Language: ru

## 1. Что было не так

Проиграть сделку можно было в двух разных окнах: `routes/deals/lost-dialog.tsx` на канбане и `LoseDialog` в `routes/deals/$dealId/deal-dialogs.tsx` в карточке. Оба предлагали два списка — «Група» и «Причина» — без поиска, без свободной причины и без комментария. API свободной причины (`lostReasonText`) и комментария (`lostComment`) уже есть в `main` (тикет 23), но клиент их не отправлял, а шапка карточки показывала только причину из справочника.
- Требование: [Что сделать](../issues/24-lost-dialog-pipedrive.md#что-сделать)

## 2. Плоский список «Група | Причина» только из действующих

Code: `apps/web/src/routes/deals/lost-dialog.tsx:28-38` · key lines: 30, 31, 34, 35, 36
```tsx
export function reasonOptions(groups: LostReasonGroupSummary[]): ComboboxOption[] {
  return [...groups]
    .filter((group) => group.archivedAt === null)
    .sort((a, b) => a.position - b.position)
    .flatMap((group) =>
      [...group.reasons]
        .filter((reason) => reason.archivedAt === null)
        .sort((a, b) => a.position - b.position)
        .map((reason) => ({ id: reason.id, label: `${group.name} | ${reason.name}` })),
    )
}
```
- Что делает: превращает справочник в один плоский список подсказок поля с поиском. Архивные группы и архивные причины отбрасывает. Группы и причины ставит по `position`.
- Почему здесь: тикет, п. 2, требует плоский список «Група | Причина», только действующие, в порядке справочника; файл окна назван в тикете. Почему сортировка по `position`, а не по порядку ответа API, — не записано: окно не полагается на порядок ответа.
- Без него: в поиске появились бы архивные причины, которые API отклонит, или порядок разошёлся бы со страницей настроек.
- Требование: [Что сделать](../issues/24-lost-dialog-pipedrive.md#что-сделать), п. 2
- Риски и пробелы test-ов: `lost-dialog.test.tsx` подаёт справочник не по порядку и с архивной группой и причиной; мутанты «убрать фильтр архивных» красные.

## 3. Поиск, «Інша причина» и тело запроса

Code: `apps/web/src/routes/deals/lost-dialog.tsx:65-99` · key lines: 66, 69, 72, 77, 80, 85, 96, 98
```tsx
  const text = query.trim()
  const words = normalize(query).split(/\s+/).filter(Boolean)
  const found = all.filter((option) => {
    const label = normalize(option.label)
    return words.every((word) => label.includes(word))
  })
  // «Нет в списке» — ни пункт целиком, ни название причины не совпадают с введённым.
  const listed = all.some(
    (option) =>
      normalize(option.label) === normalize(text) ||
      normalize(option.label.split(' | ').at(-1) ?? '') === normalize(text),
  )
  const offerFree = text !== '' && !listed && text.length <= MAX_REASON_TEXT_LENGTH
  const options = offerFree
    ? [...found, { id: FREE_OPTION_ID, label: t('lost.other', { text }) }]
    : found

  function select(option: ComboboxOption) {
    if (option.id === FREE_OPTION_ID) {
      setQuery(text)
      setChoice({ kind: 'text', text })
      return
    }
    setQuery(option.label)
    setChoice({ kind: 'reason', id: option.id })
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    if (choice === null) return
    const reason =
      choice.kind === 'reason' ? { lostReasonId: choice.id } : { lostReasonText: choice.text }
    const note = comment.trim()
    onSubmit(note === '' ? reason : { ...reason, lostComment: note })
  }
```
- Что делает: ищет по каждому слову введённого текста в строке «Група | Причина», поэтому находит причину и по части группы, и по части причины. Если текста в списке нет, последним пунктом добавляет «Інша причина: <текст>». Выбор хранится отдельно от текста поля: правка текста снимает его (обработчик `onValueChange`), и кнопка снова недоступна. Отправка собирает ровно одну причину — `lostReasonId` или `lostReasonText` — и `lostComment` только когда комментарий не пуст.
- Почему здесь: тикет, п. 2, и решение владельца 2026-12-04 по вопросу 3 (вариант А) разрешают свободную причину; тело запроса задаёт API тикета 23 («ровно одна причина», комментарий необязателен). Предел 200 символов свободной причины — из API (`MAX_LOST_REASON_TEXT_LENGTH`); длиннее окно пункт не предлагает и пишет об этом.
- Без него: свободная причина ушла бы как `lostReasonId` (API ответит 400), а пустой комментарий — пустой строкой.
- Требование: [Что сделать](../issues/24-lost-dialog-pipedrive.md#что-сделать), п. 2; [spec.md «Окно „Програно“»](../spec.md#окно-програно-тикеты-23-24-опись-35)
- Риски и пробелы test-ов: поле `ui/combobox.tsx` показывает список только после ввода текста; в Pipedrive список открывается щелчком по пустому полю. `ui/combobox.tsx` по брифу только используется. Мутант «убрать `if (choice === null) return`» тесты не ловят: без проверки обработчик падает на `choice.kind`, и запрос всё равно не уходит; проверку держит и TypeScript.

## 4. Карточка открывает то же окно

Code: `apps/web/src/routes/deals/$dealId/deal-dialogs.tsx:35-54` · key lines: 40, 46, 48
```tsx
export function LoseDialog({ card, onClose }: { card: DealCardModel; onClose: () => void }) {
  const [error, setError] = useState<unknown>(null)

  const submit = async (input: LoseInput) => {
    setError(null)
    const failure = await card.act(() => card.api.lose(card.projectId, card.deal.id, input))
    if (failure) setError(failure)
    else onClose()
  }

  return (
    <LostDialog
      groups={card.reasons}
      busy={card.busy}
      error={<ActionError error={error} />}
      onClose={onClose}
      onSubmit={(input) => void submit(input)}
    />
  )
}
```
- Что делает: прежний `LoseDialog` с двумя списками заменён обёрткой над общим окном. Обёртка отправляет тело окна в API карточки, показывает отказ API внутри окна и закрывает окно после успеха. Канбан вызывает то же окно напрямую (`kanban-page.tsx`, `loseDeal`).
- Почему здесь: тикет, п. 1: «`LoseDialog` … заменяется им». Ошибка передаётся в окно готовым узлом, потому что `ActionError` лежит в `$dealId/deal-errors.tsx`, а окно — уровнем выше, в `routes/deals/`.
- Без него: в карточке осталось бы старое окно без поиска, свободной причины и комментария.
- Требование: [Что сделать](../issues/24-lost-dialog-pipedrive.md#что-сделать), п. 1
- Риски и пробелы test-ов: `lost-dialog.test.tsx` открывает окно на канбане и в карточке в настоящем дереве маршрутов и сравнивает их заголовок, поля, кнопки и класс `lost-dialog`.

## 5. Шапка: свободная причина и комментарий

Code: `apps/web/src/routes/deals/$dealId/deal-header.tsx:251-256` · key lines: 253, 254, 255
```tsx
  if (deal.status === 'won') return <Badge tone="win">{t('status.won')}</Badge>
  // Причина из справочника или свободным вводом (тикет crm-pipedrive-look/24).
  const reason =
    card.reasons.flatMap((group) => group.reasons).find((item) => item.id === deal.lostReasonId)
      ?.name ?? deal.lostReasonText
  return <Badge tone="danger">{reason ? t('status.lostWith', { reason }) : t('status.lost')}</Badge>
```
- Что делает: плашка «Програно: …» берёт название причины из справочника, а если его нет — свободную причину. Комментарий проигранной сделки выводится отдельной строкой под «Воронка → Етап» (`deal-header.tsx:207-211`, класс строки `deal-card__row3`).
- Почему здесь: тикет, п. 3, и `deal-header.tsx` в его списке файлов («только показ причины»).
- Без него: у сделки со свободной причиной шапка показывала бы просто «Програно», а комментарий не был бы виден нигде в карточке.
- Требование: [Что сделать](../issues/24-lost-dialog-pipedrive.md#что-сделать), п. 3
- Риски и пробелы test-ов: длинная свободная причина (до 200 символов) растягивает плашку; на скриншоте 1440 px с причиной в 22 символа шапка в одну строку.

## 6. Что сознательно не меняли

- `ui/combobox.tsx`: по брифу только используется, поэтому список не открывается щелчком по пустому полю.
- Своего CSS у окна нет: окно берёт класс `kanban-form` и подключает `kanban.css`, чтобы раскладка была той же и в карточке, открытой без канбана.
- Массовый «проиграть» списка сделок не трогали: он по-прежнему только со справочником (тикет 23, п. 3).

## 7. Как проверено

- `pnpm vitest run apps/web/src/routes/deals/lost-dialog.test.tsx apps/web/src/routes/deals/kanban-page.test.tsx apps/web/src/routes/deals/deal-panel.test.tsx apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx apps/web/src/i18n/i18n.test.ts apps/web/src/routes/deals/deals-api.test.ts` — exit 0, 182 теста.
- `gate fast` (lint и typecheck) — exit 0.
- Мутанты окна и шапки: 9 из 10 красные; выживший описан в шаге 3.
- Скриншоты 1440 px, светлая и тёмная тема: пустое окно, поиск, заполненное окно, шапка проигранной сделки (Playwright на Vite-сборке ветки, API — фейки тестов).

## Проверить себя

1. Почему после выбора причины и правки текста в поле кнопка «Позначити як програну» снова недоступна?
   - Ответ: выбор хранится отдельно от текста; любая правка текста вызывает `onValueChange`, который сбрасывает выбор в null, а кнопка недоступна при пустом выборе.
   - Строки: `apps/web/src/routes/deals/lost-dialog.tsx:65-99`
2. Когда пункт «Інша причина» не предлагается, хотя текст введён?
   - Ответ: когда текст совпадает с пунктом «Група | Причина» или с названием действующей причины (без учёта регистра), и когда текст длиннее 200 символов.
   - Строки: `apps/web/src/routes/deals/lost-dialog.tsx:65-99`
3. Что покажет плашка шапки у сделки, проигранной со свободной причиной?
   - Ответ: «Програно: <свободная причина>»: причины с таким `lostReasonId` в справочнике нет, и берётся `lostReasonText`.
   - Строки: `apps/web/src/routes/deals/$dealId/deal-header.tsx:251-256`

## 8. Что нашёл review и что осталось

> VERIFIED
> Noted: вне диффа — lost-dialog.tsx:124: при ошибке загрузки причин окно навсегда остаётся на «Завантаження причин…» (было и до PR); combobox открывает список только после ввода текста (ui/combobox.tsx:43), в Pipedrive — по щелчку; .ui-dialog overflow: auto обрезает длинный список подсказок (ui/ui.css:470-483); длинная свободная причина растягивает плашку «Програно» в шапке (deal-header.tsx:256)
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 102454
> Не проверил: pnpm e2e и полный pnpm test (правило владельца — только CI); окно с настоящим API (стенд на фейковых API).
