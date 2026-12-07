# Code story — crm-pipedrive-look 32: Закреплённые заметки в «Фокусі» и «Закріпити» в «Історії»

Kind: pr · Epic: crm-pipedrive-look · Ticket: 32 · PR: - · Language: ru

## 1. Что было не так

API закрепления заметок уже есть (тикет 02: `?pinned=true`, `PUT` и `DELETE …/notes/:noteId/pin`, предел 100), а интерфейса нет. В «Фокусі» карточки — только задачи, у заметки в «Історії» нечем закрепить. В Pipedrive закреплённые заметки стоят в «Фокусі» над задачами, а у поля заметки виден счётчик «2/100 notes».
- Требование: [Что сделать](../issues/32-pinned-notes-focus.md#что-сделать)

## 2. Один список закреплённых на «Фокус», булавки и счётчик

Code: `apps/web/src/components/timeline/timeline.tsx:77-110` · key lines: 81, 90, 102, 107
```tsx
/**
 * Право менять запись для блока из пропа `focus` («Фокус», focus.tsx): экраны считают его для
 * ленты (`canWrite`), «Фокус» читает его отсюда — один расчёт на экран. Вне ленты — false.
 */
const CanWriteContext = createContext(false)

export function useTimelineCanWrite(): boolean {
  return useContext(CanWriteContext)
}

/** Закреплённые заметки записи: один запрос на «Фокус», булавки «Історії» и счётчик. */
export function usePinnedNotes({ api, projectId, entity, id }: TimelineRecord) {
  return useQuery({
    queryKey: [...timelineQueryKey(projectId, entity, id), 'pinned'],
    queryFn: () => api.pinnedNotes(projectId, entity, id),
  })
}

/**
 * Закрепить (`true`) или открепить (`false`) заметку. После ответа — и после 404 (заметку уже
 * убрали) — лента записи перечитывается вся: «Фокус», булавки, счётчик и «Історія».
 */
export function usePinNote({ api, projectId, entity, id }: TimelineRecord, noteId: string) {
  const queryClient = useQueryClient()
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: timelineQueryKey(projectId, entity, id) })
  return useMutation({
    mutationFn: (pinned: boolean) => api.pinNote(projectId, entity, id, noteId, pinned),
    onSuccess: refresh,
    onError: (error) => {
      if (error instanceof TimelineApiError && error.status === 404) refresh()
    },
  })
}
```

- Что делает: `usePinnedNotes` читает закреплённые заметки записи одним запросом под корнем ключей ленты. Им пользуются «Фокус», булавки «Історії» и счётчик у поля заметки. `usePinNote` закрепляет или открепляет и после ответа сбрасывает весь корень ленты. После 404 (заметку уже убрали) тоже сбрасывает, и лента перечитывается. `CanWriteContext` отдаёт «Фокусу» право менять запись, которое экран уже посчитал для ленты.
- Почему здесь: тикет называет `timeline.tsx` среди файлов. Пункт 4 тикета: «`404 NOTE_NOT_FOUND` — заметку убрали, лента обновляется». Строки ленты API (`TimelineItem.note`) не несут `pinnedAt`, поэтому булавка берётся из списка закреплённых, а не из строки (видно в diff `timeline-api.ts`). Контекст вместо нового пропа `Focus`: экраны карточек (`deal-card-page.tsx` и др.) не входят в файлы тикета.
- Без него: «Фокус» и «Історія» читали бы закреплённые разными запросами и расходились бы после закрепления. «Фокусу» понадобился бы новый проп от трёх экранов вне файлов тикета.
- Требование: [Что сделать](../issues/32-pinned-notes-focus.md#что-сделать), пункты 2 и 4
- Риски и пробелы test-ов: тест «NOTE_NOT_FOUND — сообщение, лента обновляется» ловит только ветку 404. Вне ленты `useTimelineCanWrite` вернёт false: «Фокус», отрисованный не через проп `focus`, покажет закреплённые без кнопок правки. Сейчас так его никто не рисует.

## 3. «Фокус» есть и без права на задачи, если есть закреплённые

Code: `apps/web/src/components/timeline/focus.tsx:103-122` · key lines: 106, 108, 114
```tsx
export function Focus(props: FocusProps) {
  const { t } = useTranslation('timeline')
  const headingId = useId()
  const pinned = usePinnedNotes(props).data ?? []
  const canViewTasks = can(props.permissions, 'tasks', 'view')
  if (!canViewTasks && pinned.length === 0) return null
  return (
    <section className="focus" aria-labelledby={headingId}>
      <h2 id={headingId} className="timeline__title">
        {t('focus.title')}
      </h2>
      {pinned.length > 0 && (
        <PinnedNotes
          api={props.api}
          projectId={props.projectId}
          entity={props.entity}
          id={props.id}
          currentUserId={props.currentUserId}
          notes={pinned}
        />
```

- Что делает: блок прячется, только когда нет права смотреть задачи и нет закреплённых заметок. Закреплённые идут первыми, задачи (прежний код, теперь `FocusTasks`) — после них.
- Почему здесь: тикет, пункт 1: «затем карточки закреплённых заметок… Затем задачи, как сейчас». Почему заметки видны без права на задачи, в тикете не записано: так решено здесь, потому что право на задачи заметок не касается.
- Без него: менеджер без права на задачи не увидел бы закреплённых заметок вовсе — прежде блок возвращал `null` по одному этому праву.
- Требование: [Что сделать](../issues/32-pinned-notes-focus.md#что-сделать), пункт 1
- Риски и пробелы test-ов: тест «без права «задачі: переглядати» — «Фокус» с закреплёнными заметками, без задач»; старый тест «без права «задачі: переглядати» блока нет» по-прежнему зелёный.

## 4. «Сховати всі» и «Згорнути» одной карточки

Code: `apps/web/src/components/timeline/focus.tsx:155-182` · key lines: 155, 158, 168, 182
```tsx
  const [hidden, setHidden] = usePinnedHidden()
  // «Згорнути» / «Розгорнути» одной карточки поверх «Сховати всі»; его нажатие их сбрасывает.
  const [toggled, setToggled] = useState<Record<string, boolean>>({})
  const collapsed = (noteId: string) => toggled[noteId] ?? hidden
  return (
    <div className="focus__pinned">
      <div className="focus__pinned-head">
        <span>{t('focus.pinnedCount', { count: notes.length })}</span>
        <Button
          size="sm"
          variant="quiet"
          onClick={() => {
            setHidden(!hidden)
            setToggled({})
          }}
        >
          {hidden ? t('focus.showAll') : t('focus.hideAll')}
        </Button>
      </div>
      <ul className="focus__notes" aria-label={t('focus.pinnedList')}>
        {notes.map((note) => (
          <PinnedNote
            key={note.id}
            {...record}
            note={note}
            own={note.authorId !== null && note.authorId === currentUserId}
            collapsed={collapsed(note.id)}
            onToggle={() => setToggled((value) => ({ ...value, [note.id]: !collapsed(note.id) }))}
```

- Что делает: «Сховати всі» сворачивает все карточки до строки с датой, автором и кнопками; выбор лежит в `sessionStorage` (`usePinnedHidden`, ключ `PINNED_HIDDEN_KEY`). «Згорнути» / «Розгорнути» одной карточки — поправка поверх общего выбора; новое нажатие «Сховати всі» / «Показати всі» поправки сбрасывает.
- Почему здесь: тикет, пункт 1: «Сховати всі» сворачивает до заголовков, выбор помнится до конца сессии вкладки». Один ключ на все записи, а не на запись, — в тикете не записано, решено здесь; так же устроен «Тільки заповнені» (`custom-field-groups.tsx`).
- Без него: после перехода на другую карточку закреплённые снова развёрнуты.
- Требование: [Done when](../issues/32-pinned-notes-focus.md#done-when), п. 1
- Риски и пробелы test-ов: тест размонтирует экран и рисует заново — сохранение в `sessionStorage` проверено, новая вкладка нет (happy-dom).

## 5. Права в карточке закреплённой заметки

Code: `apps/web/src/components/timeline/focus.tsx:216-234` · key lines: 220, 225
```tsx
          <div className="timeline__actions">
            <Button size="sm" variant="quiet" aria-expanded={!collapsed} onClick={onToggle}>
              {collapsed ? t('focus.expand') : t('focus.collapse')}
            </Button>
            {own && canWrite && !editing && (
              <Button size="sm" variant="quiet" onClick={() => setEditing(true)}>
                {t('note.edit')}
              </Button>
            )}
            {canWrite && (
              <Button
                size="sm"
                variant="quiet"
                busy={unpin.isPending}
                onClick={() => unpin.mutate(false)}
              >
                {t('note.unpin')}
              </Button>
            )}
```

- Что делает: «Згорнути» есть всегда. «Змінити» — только у своей заметки при праве менять запись. «Відкріпити» — у любой заметки при этом праве.
- Почему здесь: тикет, пункт 1: «`own && canWrite`, как в «Історії»; API меняет текст только автору, `apps/api/src/notes/notes.ts:214`», «Відкріпити» (любая заметка записи при праве изменять запись)».
- Без него: «Змінити» на чужой заметке кончался бы отказом API; без права менять запись «Відкріпити» давал бы 403.
- Требование: [Done when](../issues/32-pinned-notes-focus.md#done-when), п. 2
- Риски и пробелы test-ов: тесты «без права менять запись…» и «чужая закреплённая заметка…». Охват записи (`own`/`team`) клиент не знает — его, как и раньше, считает экран в `canWrite`.

## 6. «Закріпити» / «Відкріпити» в меню заметки «Історії»

Code: `apps/web/src/components/timeline/timeline.tsx:742-757` · key lines: 742, 751, 753
```tsx
          {canWrite && (
            <Menu
              label={t('note.actions')}
              icon="⋯"
              variant="quiet"
              size="sm"
              items={[
                {
                  id: 'pin',
                  label: pinned ? t('note.unpin') : t('note.pin'),
                  disabled: pin.isPending,
                  onSelect: () => pin.mutate(!pinned),
                },
              ]}
            />
          )}
```

- Что делает: у заметки «Історії» появляется меню «⋯» («Дії з нотаткою») с одним пунктом: «Закріпити» или «Відкріпити» по списку закреплённых. Меню есть при праве менять запись, у своей и у чужой заметки. Ошибка (`PIN_LIMIT_REACHED` — «Можна закріпити не більше 100 нотаток») показывается под заметкой.
- Почему здесь: тикет, пункт 2: «у заметки в меню — «Закріпити» / «Відкріпити»», пункт 4: «Закрепить можно любую заметку записи (право — изменять запись), не только свою».
- Без него: закрепить заметку из интерфейса нельзя.
- Требование: [Что сделать](../issues/32-pinned-notes-focus.md#что-сделать), пункты 2 и 4
- Риски и пробелы test-ов: мутант «меню всегда» сначала выжил: у пользователя без права менять запись блок кнопок заметки не рисовался вовсе. Тест дополнен чужой заметкой при праве «видаляти» чужие — теперь мутант красный.

## 7. Что сознательно не меняли

- «Змінити» и «Видалити нотатку» в «Історії» остались кнопками рядом с меню, а не пунктами меню: подтверждение удаления на месте и тесты тикета 45 завязаны на кнопки.
- При создании заметки флажка «закрепить» нет: тикет его не просит.
- Скриншоты светлой и тёмной темы — не в этом PR, их снимает оркестратор.

## 8. Как проверено

- `pnpm vitest run apps/web/src/components/timeline/focus-pinned.test.tsx` — 13 тестов, exit 0; до реализации — красный (`timeline.pinNote is not a function`).
- `pnpm vitest run` по одному файлу: `timeline-api.test.ts`, `focus.test.tsx`, `timeline-notes.test.tsx`, `timeline.test.tsx`, `timeline-chips.test.tsx`, `timeline-task-tab.test.tsx`, `timeline-css.test.ts`, `apps/web/src/i18n/i18n.test.ts`, карточки сделки, контакта, организации и `deal-panel.test.tsx` — exit 0.
- `gate fast` (lint и typecheck) — exit 0.
- Мутанты (8): все красные.

## Проверить себя

1. Почему булавка в «Історії» берётся не из строки ленты?
   - Ответ: строка ленты API не несёт `pinnedAt`; «Історія» сверяет id заметки со списком закреплённых из `usePinnedNotes`, тем же запросом, что у «Фокуса».
   - Строки: `apps/web/src/components/timeline/timeline.tsx:369-370`
2. Что увидит менеджер без права на задачи, если у сделки есть закреплённая заметка?
   - Ответ: блок «Фокус» только с закреплёнными, без задач и без «+ Заплануй задачу»; без закреплённых блока нет.
   - Строки: `apps/web/src/components/timeline/focus.tsx:106-108`
3. Что происходит, если заметку удалили, пока карточка открыта, и её пытаются закрепить?
   - Ответ: API отвечает 404, `usePinNote` сбрасывает ключи ленты, и заметка исчезает из «Історії» при перечитывании.
   - Строки: `apps/web/src/components/timeline/timeline.tsx:106-108`

## 9. Что нашёл review и что осталось

> VERIFIED
> Noted: «Фокус» показывает закреплённые заметки и без права на задачи, а «Сховати всі» хранится одним ключом sessionStorage на все записи — решения исполнителя, в тикете не записаны, со спецификацией не спорят; скриншоты светлой и тёмной темы (пункт 4) не сняты — нет браузерного профиля
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 80262
