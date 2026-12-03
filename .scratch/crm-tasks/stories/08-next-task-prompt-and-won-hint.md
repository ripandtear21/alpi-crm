# Code story — crm-tasks 08: Окно «Запланувати наступну задачу» и подсказка после выигрыша

Kind: pr · Epic: crm-tasks · Ticket: 08 · PR: - · Language: ru

## 1. Что было не так

После отметки «виконано» CRM ничего не предлагала: менеджер сам открывал форму, чтобы поставить следующий шаг по сделке. После выигрыша сделки не было напоминания о повторной продаже через 3 месяца. В Pipedrive оба шага есть, а автозадач по правилам у нас нет (ADR 0003), поэтому нужны подсказки: CRM предлагает, человек решает.
- Требование: [Что сделать](../issues/08-next-task-prompt-and-won-hint.md#что-сделать), [Решено без владельца — подтвердить](../spec.md#решено-без-владельца--подтвердить)

## 2. Хук «виконано» предлагает следующую задачу

Code: `apps/web/src/components/task-form/use-complete-task.ts:30-45` · key lines: 33, 37, 38
```ts
): UseMutationResult<Task, unknown, CompleteTaskVariables> {
  const api = useTasksApi()
  const queryClient = useQueryClient()
  const offerNextTask = useOfferNextTask()
  return useMutation({
    mutationFn: ({ taskId, result }: CompleteTaskVariables) =>
      api.complete(projectId, taskId, result),
    onSuccess: (task, { offerNext = true }) => {
      if (offerNext) offerNextTask(projectId, task)
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: tasksQueryKey(projectId) }),
        queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId, 'timeline') }),
      ])
    },
  })
}
```
- Что делает: после ответа API хук передаёт выполненную задачу в окно через контекст (`next-task-offer.ts`). Переменная `offerNext: false` отключает предложение: так сделает массовое «виконано» экрана «Задачі», и так делает форма при смене «Результату» у уже выполненной задачи.
- Почему здесь: спецификация (раздел «Волны», файлы волны 4) записывает, что «виконано» во всех местах идёт через один хук `useCompleteTask` и тикет 08 подключает окно только в нём. Тогда окно работает из формы, «Фокуса», окна метки и будущего списка задач без правок в них.
- Без него: окно пришлось бы подключать в каждом месте отдельно. «Фокус» и окно метки вне файлов тикета.
- Требование: [Что сделать](../issues/08-next-task-prompt-and-won-hint.md#что-сделать), пункт 1
- Риски и пробелы test-ов: колбэк `onSuccess` задан в `useMutation`, а не в `mutate`, поэтому он срабатывает и после того, как строка «Фокуса» исчезла. Мутант «без условия `offerNext`» красный.

## 3. Окно живёт в провайдере над страницей

Code: `apps/web/src/components/task-form/next-task-prompt.tsx:29-42` · key lines: 32, 35, 39
```tsx
export function NextTaskPromptProvider({ children }: { children: ReactNode }) {
  const [offer, setOffer] = useState<Offer | null>(null)
  const offerNext = useCallback((projectId: string, task: Task) => {
    if (hasLinks(task)) setOffer({ projectId, task })
  }, [])
  // Закрывается только своё предложение: «виконано» в самом окне уже открыло следующее.
  const close = (closing: Offer) => setOffer((current) => (current === closing ? null : current))
  return (
    <NextTaskOfferContext value={offerNext}>
      {children}
      {offer && <NextTaskPrompt key={offer.task.id} offer={offer} onClose={() => close(offer)} />}
    </NextTaskOfferContext>
  )
}
```
- Что делает: хранит одно предложение и рисует окно. Окно открывается только у задачи со сделкой, человеком или организацией. Закрытие убирает только своё предложение: если новую задачу сохранили сразу выполненной, её окно остаётся открытым.
- Почему здесь: тикет называет `components/task-form/**` местом окна. Почему провайдер, а не состояние в месте нажатия: строка «Фокуса» и окно метки снимаются со страницы сразу после «виконано» (см. `apps/web/src/components/timeline/focus.tsx` и `apps/web/src/components/next-task/next-task-badge.tsx`), окно ушло бы вместе с ними.
- Без него: окно мелькнуло бы и исчезло вместе со строкой «Фокуса».
- Требование: [Done when](../issues/08-next-task-prompt-and-won-hint.md#done-when), пункты 1 и 2
- Риски и пробелы test-ов: вне провайдера контекст по умолчанию — пустая функция, окна нет. Так ведут себя старые тесты компонентов без каркаса. Мутанты «без `hasLinks`» и «закрыть любое предложение» красные.

## 4. Форма окна: та же привязка, тип, ответственный, следующий рабочий день

Code: `apps/web/src/components/task-form/next-task-prompt.tsx:44-73` · key lines: 53, 55, 56, 57, 59, 64
```tsx
function NextTaskPrompt({ offer, onClose }: { offer: Offer; onClose: () => void }) {
  const { t } = useTranslation('tasks')
  const queryClient = useQueryClient()
  const { projectId, task } = offer
  return (
    <Dialog open onClose={onClose} title={t('next.title')} className="task-dialog">
      <TaskForm
        projectId={projectId}
        currentUserId={task.ownerId}
        linksOf={task}
        defaults={{
          typeId: task.typeId,
          ownerId: task.ownerId,
          startDate: nextWorkingDay(todayIso()),
        }}
        cancelLabel={t('next.skip')}
        onCancel={onClose}
        onSaved={() => {
          // Метка следующей задачи на канбане и в списке сделок (тикет crm-tasks/07) —
          // те же ключи, что у invalidateDealLabels метки.
          void queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId, 'deals') })
          void queryClient.invalidateQueries({
            queryKey: projectQueryKey(projectId, 'lists', 'deals'),
          })
          onClose()
        }}
      />
    </Dialog>
  )
}
```
- Что делает: та же форма `TaskForm`. Новый проп `linksOf` подставляет сделку, людей и организацию выполненной задачи, а не основной контакт сделки. Дата — следующий рабочий день после сегодняшнего (суббота и воскресенье пропускаются), без времени. «Пропустити» закрывает окно без запроса. После «Зберегти» сбрасывается кэш канбана и списка сделок.
- Почему здесь: состав формы — пункт 1 «Что сделать». Сброс кэша меток — шаг 3 сценария приёмки спецификации («поставить на послезавтра; метка стала серой»).
- Без него: после новой задачи из окна метка на канбане оставалась бы жёлтой или красной до следующего запроса.
- Требование: [Done when](../issues/08-next-task-prompt-and-won-hint.md#done-when), пункт 1
- Риски и пробелы test-ов: «сегодня» — по часам браузера, как у всей формы (`todayIso`), а не по поясу проекта. Праздники не учитываются. Тип в архиве — берётся первый тип списка. Мутант «без пропуска выходных» красный.

## 5. Провайдер в каркасе приложения

Code: `apps/web/src/router.tsx:199-212` · key lines: 204, 208
```tsx
  return (
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <CurrentProjectProvider projects={projects} code={code} queryClient={queryClient}>
          {/* Окно «Запланувати наступну задачу» после «виконано» (тикет crm-tasks/08). */}
          <NextTaskPromptProvider>
            <AppLayout search={search} webhookAlerts={webhookAlerts} duplicates={duplicatesCounter}>
              <Outlet />
            </AppLayout>
          </NextTaskPromptProvider>
        </CurrentProjectProvider>
      </ToastProvider>
    </QueryClientProvider>
  )
```
- Что делает: ставит провайдер окна над всеми экранами проекта.
- Почему здесь: в файлах тикета нет компонента, который смонтирован постоянно. `router.tsx` в «Where in code» не назван — это отступление от списка, записано в «Результат» тикета.
- Без него: хук звал бы пустую функцию контекста, окна в приложении не было бы.
- Требование: [Результат](../issues/08-next-task-prompt-and-won-hint.md#результат)
- Риски и пробелы test-ов: тест «Фокуса» в карточке сделки идёт через настоящий `createAppRouter`, то есть через эту строку.

## 6. Подсказка после выигрыша не создаёт задачу сама

Code: `apps/web/src/components/task-form/won-deal-hint.tsx:26-45` · key lines: 27, 28, 37, 39, 40
```tsx
  const { t } = useTranslation('tasks')
  const [planning, setPlanning] = useState(false)
  if (planning) {
    return (
      <TaskDialog
        open
        onClose={onClose}
        projectId={projectId}
        currentUserId={ownerId}
        anchor={{ entity: 'deals', id: dealId }}
        defaults={{
          typeIcon: 'task',
          ownerId,
          startDate: addMonths(wonOn, MONTHS_AFTER_WIN),
          startTime: null,
        }}
      />
    )
  }
  return (
```
- Что делает: до «Запланувати» — только строка с вопросом и кнопками «Запланувати» и «Ні». «Запланувати» открывает обычное окно задачи сделки: тип со значком `task` (стартовый «Задача»; нет его — первый тип), ответственный сделки, дата выигрыша + 3 месяца (31-е и 29 февраля сдвигаются на последний день месяца), без времени. Запрос создания уходит только из «Зберегти» формы.
- Почему здесь: ADR 0003 — CRM не создаёт записи сама; спецификация: «Подсказка после выигрыша — тип «Задача», ответственный — ответственный сделки, дата — +3 месяца от выигрыша, без времени; если типа «Задача» в проекте нет — первый тип списка». Почему тип ищется по значку, а не по названию, не записано: название тип может переименовать.
- Без него: либо подсказки нет, либо задача появлялась бы без решения человека — против ADR 0003.
- Требование: [Done when](../issues/08-next-task-prompt-and-won-hint.md#done-when), пункты 3 и 4
- Риски и пробелы test-ов: мутант «подсказка сама зовёт `api.create`» красный, тест ««Ні» закрывает подсказку — запроса создания задачи нет». День выигрыша — по часам браузера из `wonAt` ответа.

## 7. Подсказка в шапке карточки — только после выигрыша здесь

Code: `apps/web/src/routes/deals/$dealId/deal-header.tsx:149-152` · key lines: 151, 152
```tsx
                onClick={() =>
                  place(t('fill.win'), async (custom) => {
                    const won = await api.win(projectId, id, custom)
                    setWonOn(todayIso(won.wonAt ? new Date(won.wonAt) : new Date()))
```
- Что делает: день выигрыша запоминается, только когда `api.win` ответил успехом, в том числе после формы обязательных полей. Подсказка рисуется, пока сделка выиграна и у пользователя есть право `tasks.create`.
- Почему здесь: место выигрыша названо в тикете (`deal-header.tsx:142-146`).
- Без него: подсказка появлялась бы и при отказе выигрыша или у уже выигранной сделки при каждом открытии.
- Требование: [Что сделать](../issues/08-next-task-prompt-and-won-hint.md#что-сделать), пункт 2
- Риски и пробелы test-ов: после перезагрузки карточки подсказки нет (решено без владельца, записано в «Результат»). Подсказка без права `tasks.create` тестом не проверена.

## 8. Что сознательно не меняли

- `apps/web/src/components/timeline/focus.tsx` и `apps/web/src/components/next-task/**` — окно доходит до них через хук.
- Экран «Задачі» (тикет 09) ещё не сделан: для массового «виконано» у хука есть `offerNext: false`.

## 9. Как проверено

- `pnpm vitest run apps/web/src/components/task-form/next-task-prompt.test.tsx` — exit 0 (7 тестов: даты, форма, «Пропустити», «Зберегти», окно метки, случаи без окна, окно для задачи, выполненной в окне).
- `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx` — exit 0 (подсказка после выигрыша, первый тип, «Ні», «Фокус»).
- `pnpm verify` — exit 0 (145 файлов, 1853 теста); `gate fast` — exit 0, `[gate] green`.
- Мутанты (семь) — все красные, список в «Результат» тикета.

## Проверить себя

1. Менеджер сохраняет задачу в окне «Запланувати наступну задачу» сразу с галочкой «Позначити як виконане». Что увидит и почему окно не закрывается целиком?
   - Ответ: откроется новое окно для только что выполненной задачи: «виконано» уже положило новое предложение, а закрытие убирает только своё.
   - Строки: `apps/web/src/components/task-form/next-task-prompt.tsx:35`, `apps/web/src/components/task-form/next-task-prompt.tsx:39`
2. Почему окно не рисуется в строке «Фокуса», где нажали галочку?
   - Ответ: строка исчезает сразу после «виконано»; окно рисует провайдер в каркасе, а хук только передаёт ему задачу.
   - Строки: `apps/web/src/components/task-form/use-complete-task.ts:38`, `apps/web/src/router.tsx:204`
3. Сделку выиграли 30 ноября. На какую дату форма предложит задачу и откуда возьмётся тип, если «Задачу» удалили в архив?
   - Ответ: на 28 февраля (29-го в високосный год); тип — первый из списка: архивный тип не предлагается, поиск по значку `task` ничего не находит.
   - Строки: `apps/web/src/components/task-form/won-deal-hint.tsx:37`, `apps/web/src/components/task-form/won-deal-hint.tsx:39`

## 10. Что нашёл review и что осталось

> VERIFIED
> Consider: next-task-prompt.tsx:62-67 [low] — ключи кэша меток повторены вручную вместо invalidateDealLabels (next-task-badge.tsx:57-63): при новом ключе метки окно перестанет их обновлять; task-form.tsx:147 [low] — тип «Задача» ищется по значку task, другой тип с тем же значком выше по списку подставится вместо него.
> Noted: «Результат» тикета 08, п. 3 [low] — «передаёт offerNext: false» в настоящем времени, хотя массового «виконано» (тикет 09) ещё нет.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 108648
> Could not verify: подсказка после выигрыша у пользователя без права tasks.create (deal-header.tsx:192) — тестов нет, на стенде не смотрел.
> Could not verify: мутант ADR 0003 (подсказка сама создаёт задачу) не повторён; повторён мутант offerNext.
