# Code story — crm-pipedrive-look 34: Полоса этапов: «N дн.» на каждом пройденном этапе

Kind: pr · Epic: crm-pipedrive-look · Ticket: 34 · PR: - · Language: ru

## 1. Что было не так

В полосе этапов карточки сделки дни были только у текущего этапа. Их считал клиент от `deal.stageChangedAt`. Пройденные этапы показывали только название, а будущие были серыми сегментами с фоном. В Pipedrive у пройденных и у текущего этапа написано «Nд. · Этап», а будущие этапы — серый текст без фона. История входов на этапы уже лежит в `deal_stage_entry` (тикет crm-filters/15), но API её не отдавал.
- Требование: [Что сделать](../issues/34-stage-path-days-all-stages.md#что-сделать)

## 2. Отрезки по входам: возврат на этап суммируется

Code: `apps/api/src/deals/stage-entries.ts:46-55` · key lines: 50, 51, 52
```ts
export function timeByStage(entries: readonly StageEntry[], end: Date): Map<string, number> {
  const sorted = [...entries].sort((a, b) => a.enteredAt.getTime() - b.enteredAt.getTime())
  const time = new Map<string, number>()
  sorted.forEach((entry, index) => {
    const until = sorted[index + 1]?.enteredAt ?? end
    const length = Math.max(0, until.getTime() - entry.enteredAt.getTime())
    time.set(entry.stageId, (time.get(entry.stageId) ?? 0) + length)
  })
  return time
}
```
- Что делает: сортирует входы по времени. Каждый вход длится до следующего входа сделки на любой этап, последний — до `end`. Время повторных входов на тот же этап складывается. Отрицательный отрезок считается нулём.
- Почему здесь: тикет, п. 1, называет новый файл `apps/api/src/deals/stage-entries.ts` и требует «сумма отрезков, если сделка возвращалась на этап». Чистая функция проверяется без базы.
- Без него: у этапа, на который сделка возвращалась, остался бы только последний отрезок.
- Требование: [Что сделать](../issues/34-stage-path-days-all-stages.md#что-сделать), п. 1
- Риски и пробелы test-ов: два входа с одним временем (A → B → A в одной транзакции) упорядочены как попало. Отрезок между ними нулевой, поэтому сумма не меняется.

## 3. Маршрут: охват сделки, текущая воронка, конец у закрытой сделки

Code: `apps/api/src/deals/stage-entries.ts:62-98` · key lines: 63, 64, 79, 86, 87, 95
```ts
async function stageDays(c: Ctx, id: string): Promise<Result<StageDays[]>> {
  const entity = await entityFor(c, 'deal', id, 'read')
  if (!entity.ok) return entity
  const db = c.get('db')
  const deal = await db
    .selectFrom('deal')
    .select(['pipeline_id', 'status', 'won_at', 'lost_at'])
    .where('id', '=', entity.value.id)
    .executeTakeFirstOrThrow()
  const entries = await db
    .selectFrom('deal_stage_entry')
    .select(['stage_id', 'entered_at'])
    .where('deal_id', '=', entity.value.id)
    .execute()
  const stages = await db
    .selectFrom('stage')
    .select('id')
    .where('pipeline_id', '=', deal.pipeline_id)
    .where('deleted_at', 'is', null)
    .orderBy('position')
    .orderBy('id')
    .execute()
  // Конец последнего отрезка: у закрытой сделки — выигрыш или проигрыш, у открытой — сейчас.
  const closedAt =
    deal.status === 'won' ? deal.won_at : deal.status === 'lost' ? deal.lost_at : null
  const end = closedAt === null ? new Date() : new Date(closedAt)
  const time = timeByStage(
    entries.map((row) => ({ stageId: row.stage_id, enteredAt: new Date(row.entered_at) })),
    end,
  )
  return ok(
    stages.flatMap((stage) => {
      const ms = time.get(stage.id)
      return ms === undefined ? [] : [{ stageId: stage.id, days: Math.floor(ms / DAY_MS) }]
    }),
  )
}
```
- Что делает: сначала проверяет сделку тем же `entityFor`, что заметки, файлы и регистрации. Сделка вне охвата чтения, в корзине, слитая или из чужого проекта — 404 `DEAL_NOT_FOUND`. Потом читает входы сделки и этапы её текущей воронки и считает целые сутки с округлением вниз. В ответ попадают только этапы текущей воронки, у которых есть история, в порядке этапов. У выигранной или проигранной сделки последний отрезок кончается на `won_at` или `lost_at`.
- Почему здесь: тикет, п. 1: «право и охват — как у сделки», «дни на каждом этапе текущей воронки». Конец на выигрыше или проигрыше — решение исполнителя без владельца, оно записано в комментарии файла и в описании OpenAPI: иначе давно выигранная сделка показывала бы сотни дней на последнем этапе.
- Без него: этап другой воронки (после переноса) попал бы в ответ, а чужая сделка отдала бы свою историю.
- Требование: [Что сделать](../issues/34-stage-path-days-all-stages.md#что-сделать), п. 1 и 3; [Done when](../issues/34-stage-path-days-all-stages.md#done-when), п. 1
- Риски и пробелы test-ов: маршрут — `keyRoute`, он открыт ключу API и попадает в `/api/v1/openapi.json`. Тест проверяет путь и схему `StageDays`. Часовой пояс проекта не учитывается: «сутки» — это 24 часа, а не календарные дни.

## 4. Карточка: запрос дней и перечитывание после смены этапа

Code: `apps/web/src/routes/deals/$dealId/deal-header.tsx:70-84` · key lines: 77, 78, 79, 81, 82
```tsx
  // Дни на этапах (тикет crm-pipedrive-look/34): ключ — этап, его время и статус сделки, чтобы
  // смена этапа, перенос, выигрыш, проигрыш и «Відкрити знову» перечитывали дни.
  const stageDays = useQuery({
    queryKey: [
      'deal-stage-days',
      card.projectId,
      deal.id,
      deal.stageId,
      deal.stageChangedAt,
      deal.status,
    ],
    queryFn: () => card.api.stageDays(card.projectId, deal.id),
    select: (items) => new Map(items.map((item) => [item.stageId, item.days])),
    retry: false,
  })
```
- Что делает: запрашивает `stage-entries` для открытой карточки и превращает ответ в словарь «этап → дни». В ключе запроса этап, время смены этапа и статус сделки, поэтому смена этапа, перенос, выигрыш, проигрыш и «Відкрити знову» перечитывают дни.
- Почему здесь: тикет, п. 2, называет `deal-header.tsx`; почему запрос здесь, а не в загрузке карточки, не записано.
- Без него: после смены этапа полоса показывала бы прежние дни.
- Требование: [Что сделать](../issues/34-stage-path-days-all-stages.md#что-сделать), п. 2
- Риски и пробелы test-ов: пока ответа нет или запрос отказал, дней нет ни у одного этапа, и текущий этап на миг показывает только название.

## 5. Подпись этапа: дни только на пройденных и текущем

Code: `apps/web/src/routes/deals/$dealId/deal-header.tsx:393-403` · key lines: 401, 402
```tsx
function StagePath({ card, place, days }: StagePathProps) {
  const { t } = useTranslation('deal-card')
  const { deal, api, projectId } = card
  const pipeline = card.pipelines.find((item) => item.id === deal.pipelineId)
  const stages = pipeline?.stages ?? []
  const current = stages.findIndex((stage) => stage.id === deal.stageId)
  /** «N дн. · Етап» — на пройденных и текущем, если у этапа есть история; иначе название. */
  const label = (name: string, stageId: string, index: number) => {
    const count = index <= current ? days?.get(stageId) : undefined
    return count === undefined ? name : `${t('stages.days', { count })} · ${name}`
  }
```
- Что делает: этап до текущего или сам текущий, у которого есть дни в ответе, получает «N дн. · Этап». Будущий этап — только название, даже если сделка на нём когда-то была. Этап без истории — тоже только название.
- Почему здесь: тикет, п. 2 и 3.
- Без него: этап, с которого сделку вернули назад, показывал бы дни, хотя он теперь впереди.
- Требование: [Что сделать](../issues/34-stage-path-days-all-stages.md#что-сделать), п. 2 и 3; [Done when](../issues/34-stage-path-days-all-stages.md#done-when), п. 2
- Риски и пробелы test-ов: перевод `stages.days` стал одной формой «{{count}} дн.» вместо форм множественного числа: так написано в тикете.

## 6. Будущие этапы — серый текст без фона

Code: `apps/web/src/routes/deals/$dealId/deal-card.css:124-135` · key lines: 130, 131
```css
.deal-card__stage {
  display: block;
  width: 100%;
  height: 24px;
  border: 0;
  padding: 0 var(--s-3);
  background: transparent;
  color: var(--ink-3);
  font: inherit;
  font-size: 12px;
  clip-path: polygon(0 0, calc(100% - 6px) 0, 100% 50%, calc(100% - 6px) 100%, 0 100%, 6px 50%);
  cursor: pointer;
```
- Что делает: базовый сегмент этапа теперь прозрачный, а текст у него цвета `--ink-3`. Пройденные и текущий этапы по-прежнему перекрашивает правило `--done` и `--current` в зелёный.
- Почему здесь: тикет, п. 2, называет `deal-card.css`.
- Без него: будущие этапы оставались бы серыми сегментами с фоном `--raised`.
- Требование: [Что сделать](../issues/34-stage-path-days-all-stages.md#что-сделать), п. 2
- Риски и пробелы test-ов: тест в happy-dom читает `tokens.css` и `deal-card.css` и сверяет фон и цвет. Контраст в happy-dom не считается: `--ink-3` на `--surface` проверен только по значениям токенов.

## 7. Что сознательно не меняли

- Канбан и боковая панель сделки: дни там не показываются, тикет их не называет.
- Сид (`apps/api/src/seed/history-store.ts`) сдвигает `stage_changed_at` без новых входов, поэтому у сид-сделок история есть только у текущего этапа. Это известно с тикета crm-filters/15.

## 8. Как проверено

- `pnpm vitest run apps/api/src/deals/stage-entries.test.ts` — exit 0, 10 тестов.
- `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx apps/web/src/i18n/i18n.test.ts` — exit 0, 77 тестов.
- Девять мутантов (конец отрезка, сумма, ноль вместо минуса, выигрыш, проигрыш, текущая воронка, охват, будущие без дней, перечитывание) — каждый роняет хотя бы один тест.
- `gate fast` — exit 0, `[gate] green`.
- Снимки 1440 px, светлая и тёмная темы, на локальном стенде e2e.

## Проверить себя

1. Сделка была на «Новий» 2 дня, на «Зустріч» 1 день, снова на «Новий» 3 дня и сейчас стоит на «Зустріч». Почему у «Новий» в ответе 5 дней, а не 3?
   - Ответ: `timeByStage` прибавляет каждый отрезок к уже накопленному времени этапа, а не заменяет его.
   - Строки: `apps/api/src/deals/stage-entries.ts:50-52`
2. Почему после выигрыша дни на последнем этапе перестают расти?
   - Ответ: у выигранной сделки конец последнего отрезка — `won_at`, а не текущий момент.
   - Строки: `apps/api/src/deals/stage-entries.ts:85-87`
3. Сделку вернули с «Рішення» на «Контакт». Почему у «Рішення» нет дней, хотя в истории он есть?
   - Ответ: дни берутся только для этапов с индексом не больше текущего, а «Рішення» теперь впереди.
   - Строки: `apps/web/src/routes/deals/$dealId/deal-header.tsx:400-403`

## 9. Что нашёл review и что осталось

> VERIFIED
> Noted: evidence тикета ссылается на 2635bd68 (до серверного rebase; патч = 366683c) — заменить коммитом только в .scratch/, agreed by the verifier; тесты «карточка сделки: статусы» (deal-card-page.test.tsx:175,258) падают по таймауту под нагрузкой вместе с embedded PostgreSQL — вне диффа
> Consider: none
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 66935 + 67467 = 134402
> Не смог проверить (could not verify): контраст --ink-3 в браузере не мерился; флакость двух старых тестов «карточка сделки: статусы» на origin/main не проверялась.
