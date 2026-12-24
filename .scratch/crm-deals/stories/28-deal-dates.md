# Code story — crm-deals 28: Даты создания, выигрыша и проигрыша сделки

Kind: pr · Epic: crm-deals · Ticket: 28 · PR: - · Language: ru

## 1. Что было не так

Сделку, выигранную вчера, нельзя было записать вчерашним днём: «выиграть» и «проиграть» всегда ставили текущее время. Создать сделку задним числом или сразу закрытой тоже было нельзя, а ошибочную дату — поправить.
- Требование: [Что сделать](../issues/28-deal-dates.md#что-сделать)

## 2. Границы даты — одни для всех запросов

Code: `apps/api/src/deals/dates.ts:24-30` · key lines: 25, 26, 28, 29
```ts
export function readMoment(value: unknown, path: string, now = Date.now()): DateResult<string> {
  const day = typeof value === 'string' ? MOMENT.exec(value)?.[1] : undefined
  if (!isCalendarDay(day)) return refuse(400, 'INVALID_DEAL', { path })
  const at = new Date(value as string)
  if (at.getTime() > now + FUTURE_TOLERANCE_MS) return refuse(422, 'DEAL_DATE_IN_FUTURE', { path })
  return ok(at.toISOString())
}
```
- Что делает: принимает момент с часовым поясом и настоящий день календаря. Дата в будущем больше чем на 5 минут — отказ.
- Почему здесь: пункт 4 тикета просит отказ для будущего с допуском на расхождение часов и отказ для неразумного года. Число 5 минут и обязательный пояс — решения исполнителя, они в «Результате».
- Без него: опечатка в годе ушла бы в базу, и сделка выпала бы из итогов за период.
- Требование: [Что сделать](../issues/28-deal-dates.md#что-сделать)
- Риски и пробелы test-ов: часы сервера, которые сильно отстают, дадут отказ для настоящей даты. Test-а на это нет.

## 3. «Выиграть» с датой

Code: `apps/api/src/deals/deals.ts:1058-1072` · key lines: 1065, 1066, 1069, 1071
```ts
async function winSet(
  ctx: DealContext,
  row: DealRow,
  custom: CustomValues,
  requirements: StageRequirements,
  wonAt: string | undefined,
): Promise<Result<DealSet | null>> {
  if (row.status === 'won') {
    return ok(wonAt === undefined || sameMoment(row.won_at, wonAt) ? null : { won_at: wonAt })
  }
  const target = { pipelineId: row.pipeline_id, won: true } as const
  const required = await checkRequirements(ctx, requirements, target, custom)
  if (!required.ok) return required
  return ok({ status: 'won', won_at: wonAt ?? sql`now()`, lost_at: null, ...LOST_CLEARED })
}
```
- Что делает: ставит присланную дату, без неё — текущее время. У уже выигранной сделки меняет только дату. Обязательные поля проверяются, как раньше.
- Почему здесь: пункт 1 тикета. Правка даты повторным «выиграть» — решение исполнителя: присланная дата не пропадает молча.
- Без него: выигрыш остался бы только текущим временем.
- Требование: [Что сделать](../issues/28-deal-dates.md#что-сделать)
- Риски и пробелы test-ов: правка даты у выигранной сделки не проверяет обязательные поля заново. Для проигрыша правило то же, код рядом — `loseSet`.

## 4. Создание сразу закрытой

Code: `apps/api/src/deals/deals.ts:639-660` · key lines: 648, 650, 653, 656, 659
```ts
function readClosing(
  ctx: DealContext,
  body: Record<string, unknown>,
  dates: DealFields,
  requirements: StageRequirements,
): Result<CloseNewDeal | undefined> {
  const sent = body.status === undefined ? 'open' : body.status
  const status = DEAL_STATUSES.find((known) => known === sent)
  if (status === undefined) return invalid('status')
  const problem = dateStatusProblem(status, dates)
  if (problem) return problem
  const extra = status === 'lost' ? undefined : LOSS_KEYS.find((key) => body[key] !== undefined)
  if (extra !== undefined) return invalid(extra)
  const edits = status !== 'open' || dates.createdAt !== undefined
  if (edits && !can(ctx.permissions, 'deals', 'edit')) return refuse(403, 'PERMISSION_DENIED')
  if (status === 'open') return ok(undefined)
  if (status === 'won') {
    return ok((row, custom) => winSet(ctx, row, custom, requirements, dates.wonAt))
  }
  const loss = readLoss(body)
  return loss.ok ? ok((row) => loseSet(ctx, row, loss.value, dates.lostAt)) : loss
}
```
- Что делает: до записи проверяет статус, даты и причину, затем отдаёт действие, которое закроет новую сделку. Это те же `winSet` и `loseSet`.
- Почему здесь: пункт 3 тикета требует тех же правил и событий по порядку: сначала создание, затем итог. Право менять сделки для закрытой и для даты создания — решение исполнителя.
- Без него: роль, которая может только создавать, записывала бы выигрыши.
- Требование: [Что сделать](../issues/28-deal-dates.md#что-сделать)
- Риски и пробелы test-ов: порядок событий test читает по времени события; при одинаковой миллисекунде test мог бы упасть случайно.

## 5. Право базы менять дату создания

Code: `packages/db/migrations/0080_deal_created_at_editable.ts:15-17` · key lines: 16
```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`grant update (created_at) on deal to alpi_app`.execute(db)
}
```
- Что делает: разрешает роли приложения менять один столбец — `created_at` сделки. Вставлять его по-прежнему нельзя: сделка задним числом вставляется с текущим временем и правится в той же транзакции.
- Почему здесь: пункт 10 тикета: дать право, если без него нельзя, и не открывать прочие служебные столбцы.
- Без него: база отклоняла бы каждую правку даты создания.
- Требование: [Что сделать](../issues/28-deal-dates.md#что-сделать)
- Риски и пробелы test-ов: миграция 0079 ещё не в main, сливать надо по порядку номеров. Откат забирает право и оставляет записанные даты.

## 6. Дни на этапах не меняются

Code: `apps/api/src/deals/stage-entries.ts:72-94` · key lines: 80, 85, 90, 91
```ts
async function closedAt(
  db: Transaction<Database>,
  dealId: string,
  field: 'wonAt' | 'lostAt',
  current: Date,
): Promise<Date> {
  const edits = await db
    .selectFrom('change_log')
    .select(['before', 'after'])
    .where('entity_type', '=', 'deal')
    .where('entity_id', '=', dealId)
    .where('field', '=', field)
    .where('source', 'is', null)
    .orderBy(sql`coalesce(recorded_at, occurred_at)`, 'desc')
    .orderBy('id', 'desc')
    .execute()
  let end = current
  for (const { before, after } of edits) {
    if (typeof before !== 'string' || typeof after !== 'string' || !sameMoment(end, after)) break
    end = new Date(before)
  }
  return end
}
```
- Что делает: находит в истории дату, с которой сделку закрыли, до всех её правок. На ней кончается последний отрезок на этапе. По истории идёт, только пока правка кончалась той же датой: другую дату записал Pipedrive, мимо этой истории.
- Почему здесь: пункт 6 тикета: дни на этапах задним числом не пересчитываются. Раньше отрезок кончался датой из самой сделки.
- Без него: после правки даты выигрыша поменялось бы число дней на последнем этапе.
- Требование: [Что сделать](../issues/28-deal-dates.md#что-сделать)
- Риски и пробелы test-ов: сделку сразу закрыли прошедшей датой, раньше входа на этап. Такого отдельного test-а на дни нет.

## 7. Отмена изменений ключа возвращает дату, но не статус

Code: `apps/api/src/history/key-undo/fields.ts:139-155` · key lines: 141, 142
```ts
            values.flatMap(({ field, value }): [string, UndoFieldState][] => {
              const now = current.get(id)?.get(field)
              if (fields[field]?.withStatus && (value === null) !== (now === null)) return []
              const refusal = fields[field]?.valid(value)
                ? refused?.get(id)?.get(field)
                : 'INVALID_VALUE'
              return [
                [
                  field,
                  {
                    current: now,
                    ...(refusal === undefined ? {} : { refusal }),
                    ...(unseen.includes(field) ? { hidden: true } : {}),
                  },
                ],
              ]
            }),
```
- Что делает: возвращает прежнюю дату выигрыша или проигрыша, если ключ менял саму дату. Если дата появилась или исчезла вместе со статусом, поле остаётся «не скасовується».
- Почему здесь: пункт 7 тикета. Статус отмена не возвращала и раньше, а база не хранит открытую сделку с датой выигрыша.
- Без него: отмена попыталась бы снять дату у закрытой сделки, и база отклонила бы запись.
- Требование: [Что сделать](../issues/28-deal-dates.md#что-сделать)
- Риски и пробелы test-ов: сделку, которую ключ закрыл, по-прежнему открывает человек.

## 8. Экран: время проекта и «сейчас» по умолчанию

Code: `apps/web/src/routes/deals/moment-field.tsx:25-51` · key lines: 28, 41, 43, 46, 47
```tsx
export function useMomentField(): MomentField {
  const format = useFormat()
  const dateProblem = useDateProblem()
  const [initial] = useState(() => format.toLocalInput(new Date()))
  const [value, setValue] = useState(initial)
  const [error, setError] = useState<string>()
  const input = useRef<HTMLInputElement>(null)
  return {
    input,
    value,
    error,
    onValue: (next) => {
      setValue(next)
      setError(undefined)
    },
    read: () => {
      if (value === '' || value === initial) return ''
      const problem = dateProblem('datetime-local', value)
      if (problem === null) return format.fromLocalInput(value)
      setError(problem)
      const section = input.current?.closest('details')
      if (section) section.open = true
      input.current?.focus()
      return null
    },
  }
}
```
- Что делает: показывает текущее время в часовом поясе проекта. Нетронутое поле не отправляется, и время ставит сервер. Введённое переводится в момент времени. При ошибке раскрывает свёрнутый раздел и ставит фокус в поле.
- Почему здесь: пункт 5 тикета просит «сейчас» по умолчанию. Поле одно для окон выигрыша, проигрыша и новой сделки.
- Без него: открытое на полчаса окно записало бы время открытия, а не нажатия.
- Требование: [Что сделать](../issues/28-deal-dates.md#что-сделать)
- Риски и пробелы test-ов: час, который при переводе часов повторяется, однозначно ввести нельзя.

## 9. Что сознательно не меняли

- Курс: сумма в гривне на дату выигрыша нигде не хранится, пересчитывать нечего.
- «Виграно» по-прежнему срабатывает одним нажатием. Окна у него не было; дата — в новом пункте меню «Виграно з датою…».
- Загрузка из Pipedrive: правило «новее по времени обновления» уже подходит, добавлен только test.
- Правка даты не даёт событий для вебхуков.

## 10. Как проверено

- `pnpm vitest run apps/api/src/deals apps/api/src/history/key-undo/record-fields.test.ts packages/db/src/deal-created-at.test.ts packages/db/src/project-isolation.test.ts` — exit 0.
- Экран: файлы сделок, настроек, ленты и форматов — `pnpm vitest run`, exit 0.
- `gate fast` (lint и typecheck) — exit 0.
- Восемь намеренных поломок правил по одной, после доработки ещё шесть — каждую поймал test. Для шестой test дописан: сначала её не ловил ни один.
- После доработки — `pnpm vitest run` по затронутым файлам API и экрана, exit 0.
- 24 снимка 390 и 1440 px, светлая и тёмная тема: `.scratch/crm-deals/evidence/28-*`, экран на выдуманных данных без сервера.
- Не проверено: e2e и экран с живым сервером.

## Проверить себя

1. Ключ выиграл сделку, потом поправил дату выигрыша. Что вернёт отмена его изменений?
   - Ответ: ничего из этого. До ключа даты не было, сейчас она есть: значит, дата пришла вместе со статусом, а статус отмена не возвращает.
   - Строки: `apps/api/src/history/key-undo/fields.ts:139-155`
2. Почему создание сразу выигранной сделки требует права менять сделки, а не только создавать?
   - Ответ: иначе создание обходило бы право, которое спрашивает «выиграть».
   - Строки: `apps/api/src/deals/deals.ts:639-660`
3. Дату выигрыша перенесли на месяц назад. Почему число дней на последнем этапе прежнее?
   - Ответ: конец отрезка берётся из истории — дата, с которой сделку закрыли, а не дата после правки.
   - Строки: `apps/api/src/deals/stage-entries.ts:72-94`

## 11. Что нашёл review и что осталось

> VERIFIED
>
> Узкая перепроверка головы 5cd75c8f после доработки: находок нет. Затем в ветку влит main с #490 (голова cf40eac3): разрешение конфликтов в `change-text.tsx` и `project-isolation.test.ts` просмотрено, обе стороны сохранены, 0080 идёт сразу за 0079. Последняя правка (57a3ec0c) меняет только помощник даты в одном тесте, просмотрена.
>
> Act on: none
> CI: прогон 51536431281 на 57a3ec0c — зелёный.
>
> Could not verify: пояс проекта в подсказке про 3 месяца отдельной поломкой не проверялся; у `change-text.tsx` нет своего теста
> Consider: none
> Noted: none
> Dismissed: none
> Review depth: low — узкая перепроверка, scale 2026-12
> Review tokens: 120598
