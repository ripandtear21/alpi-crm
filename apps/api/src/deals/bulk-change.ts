import type { Database } from '@alpi/db'
import { can, hasStandalone, type RolePermissions } from '@alpi/shared'
import type { Kysely } from 'kysely'
import {
  applied,
  type CardOutcome,
  extraParam,
  parsedParams,
  problemFrom,
  problemOf,
} from '../bulk/refusals.ts'
import type { BulkAction, BulkProblem } from '../bulk/registry.ts'
import { CREATED_FIELD, recordChanges } from '../change-log/record.ts'
import { ok, refuse } from '../contacts/http.ts'
import {
  type CustomValues,
  checkCustom,
  customValue,
  loadCustomRules,
  readCustomInput,
} from '../fields/values.ts'
import { TaskTemplateSchema } from '../tasks/openapi.ts'
import { taskContextOf } from '../tasks/store.ts'
import { checkTaskTemplate, createTask, type TaskInput } from '../tasks/tasks.ts'
import { type BulkInput, dealBulkBase, requirementsText, validateFilter } from './bulk.ts'
import {
  currencyUsable,
  type DealFields,
  type DealFill,
  editDeal,
  inFill,
  LOSS_KEYS,
  type Loss,
  loseDeal,
  lostReasonUsable,
  type MoveTarget,
  organizationExists,
  placeInPipeline,
  placement,
  readBulkFill,
  readFields,
  readLoss,
  readMoveTarget,
  reopenDeal,
  winDeal,
} from './deals.ts'
import { deleteDealLabel, lockLabels, putDealLabel, readLabelIds } from './labels.ts'
import {
  type DealContext,
  type DealRow,
  dealContextOf,
  dealLabelIds,
  type Result,
} from './store.ts'
import { hasAmount, hasDealRow } from './system-requirements.ts'

// Массовые действия, которые меняют сделку так же, как её карточка (тикет crm-deals/29): выиграть,
// проиграть, открыть заново, метка, своё поле, сумма с валютой, ожидаемая дата закрытия, задача,
// перенос в другую воронку. Прежние пять (архив, передача, этап, корзина) — bulk.ts.
//
// - Правила значений, история и события — функции карточки (deals.ts, labels.ts, tasks/tasks.ts):
//   массовое действие зовёт их по одной сделке правами инициатора, своих проверок у него нет. Отказ
//   функции — строка журнала ошибок операции с тем же кодом.
// - Данные действия проверяются до запуска (`validate`, 400 INVALID_PARAMS с кодом в
//   `details.code`): форма, метка, причина, воронка с этапом, тип задачи, право на поле. Скрытое и
//   несуществующее поле — один ответ, без названия. То, что зависит от сделки (обязательные поля,
//   причина проигрыша, предел меток), проверяется на каждой.
// - Перенос заполняет поля `custom` и `fill` (тикет crm-fields/12) только там, где у сделки пусто. В
//   `fill` — то, что бывает одним на все: сумма с валютой, дата закрытия, организация, ответственный,
//   метки. Права на них — как при правке одной сделки: чужого ответственного ставит «передача сделок».
//   Прочие обязательные поля у каждой сделки свои: сделка без них остаётся на месте с кодами в журнале.
// - Задача: `ownerId` нет — ответственный сделки, у сделки общей очереди — инициатор. Создание
//   пишется в историю задачи строкой CREATED_FIELD: по ней отмена находит созданное операцией
//   (history/undo/engine.ts). Уведомление ответственному — одно на операцию (bulk/runner.ts).
// - Отмена каждого — history/bulk-undo/.

export const DEAL_CHANGE_ACTIONS = {
  win: 'deals.win',
  lose: 'deals.lose',
  reopen: 'deals.reopen',
  labelAdd: 'deals.label_add',
  labelRemove: 'deals.label_remove',
  field: 'deals.field',
  amount: 'deals.amount',
  closeDate: 'deals.close_date',
  task: 'deals.task',
  move: 'deals.move',
} as const

type Params = Record<string, unknown>

interface DealChange<T> {
  /** Параметры действия. */
  keys: readonly string[]
  /** Разбор параметров: и при запуске, и на каждой записи. */
  read(params: Params): Result<T>
  /** Проверка параметров по базе при запуске. */
  check?(input: Omit<BulkInput, 'filter' | 'params'>, value: T): Promise<BulkProblem | null>
  /** Изменить одну сделку. */
  change(ctx: DealContext, id: string, value: T): Promise<CardOutcome<unknown>>
}

/** Действие с правом «сделки: изменять» поверх функции карточки. */
function dealChange<T>({ keys, read, check, change }: DealChange<T>): BulkAction {
  return {
    ...dealBulkBase,
    requires: { resource: 'deals', action: 'edit' },
    async validate({ params, ...input }) {
      const extra = extraParam('INVALID_DEAL', params, keys)
      if (extra) return extra
      const value = read(params)
      if (!value.ok) return problemFrom(value)
      return (await check?.(input, value.value)) ?? validateFilter(input)
    },
    async apply(trx, id, ctx) {
      const deal = dealContextOf(trx, { ...ctx, actorId: ctx.initiatorId })
      applied(await change(deal, id, parsedParams(read(ctx.params))), requirementsText)
    },
  }
}

const invalid = (path: string) => refuse(400, 'INVALID_DEAL', { path })

/** Поля сделки из параметров; без хотя бы одного из `needed` — отказ. */
function readNeeded(params: Params, needed: readonly (keyof DealFields)[]): Result<DealFields> {
  const missing = needed.find((key) => params[key] === undefined)
  return missing === undefined ? readFields(params) : invalid(missing)
}

export const winDeals = dealChange<DealFields>({
  keys: ['wonAt'],
  read: (params) => readFields(params),
  change: (ctx, id, { wonAt }) => winDeal(ctx, id, wonAt),
})

export const loseDeals = dealChange<{ loss: Loss; lostAt: string | undefined }>({
  keys: [...LOSS_KEYS, 'lostAt'],
  read(params) {
    const loss = readLoss(params)
    if (!loss.ok) return loss
    const dates = readFields({ lostAt: params.lostAt })
    return dates.ok ? ok({ loss: loss.value, lostAt: dates.value.lostAt }) : dates
  },
  check: async ({ db }, { loss }) =>
    loss.reasonId == null ? null : problemFrom(await lostReasonUsable(db, loss.reasonId)),
  change: (ctx, id, { loss, lostAt }) => loseDeal(ctx, id, loss, lostAt),
})

export const reopenDeals = dealChange<null>({
  keys: [],
  read: () => ok(null),
  change: (ctx, id) => reopenDeal(ctx, id),
})

const labelChange = (change: DealChange<string>['change']) =>
  dealChange<string>({
    keys: ['labelId'],
    read(params) {
      const ids = readLabelIds([params.labelId])
      const [labelId] = (ids.ok && ids.value) || []
      return labelId === undefined ? invalid('labelId') : ok(labelId)
    },
    check: async (input, labelId) => problemFrom(await lockLabels(input, [labelId])),
    change,
  })

export const addDealsLabel = labelChange(putDealLabel)
export const removeDealsLabel = labelChange(deleteDealLabel)

/** Значения своих полей из параметров: объект «код → значение». */
function readCustom(params: Params): Result<CustomValues> {
  const custom = readCustomInput(params.custom)
  return custom == null ? invalid('custom') : ok(custom)
}

/**
 * Можно ли инициатору записать `custom`: поля, право на их группы и сами значения. Код поля в ответ не
 * идёт: у скрытого и несуществующего ответ один.
 */
async function customProblem(
  { db, permissions }: { db: Kysely<Database>; permissions: RolePermissions },
  custom: CustomValues,
): Promise<BulkProblem | null> {
  const rules = await loadCustomRules({ db, permissions }, 'deal', [custom], { lock: false })
  const checked = checkCustom(rules, {}, custom)
  return checked.ok ? null : problemOf(checked.code)
}

export const setDealsField = dealChange<CustomValues>({
  keys: ['custom'],
  read(params) {
    const custom = readCustom(params)
    return custom.ok && Object.keys(custom.value).length === 0 ? invalid('custom') : custom
  },
  check: customProblem,
  change: (ctx, id, custom) => editDeal(ctx, id, {}, custom),
})

export const setDealsAmount = dealChange<DealFields>({
  keys: ['amount', 'currency'],
  read: (params) => readNeeded(params, ['amount', 'currency']),
  check: async ({ db }, { currency }) => problemFrom(await currencyUsable(db, currency)),
  change: (ctx, id, fields) => editDeal(ctx, id, fields),
})

export const setDealsCloseDate = dealChange<DealFields>({
  keys: ['expectedCloseDate'],
  read: (params) => readNeeded(params, ['expectedCloseDate']),
  change: (ctx, id, fields) => editDeal(ctx, id, fields),
})

/**
 * Можно ли инициатору поставить валюту, организацию и метки из `fill`. Без права смотреть организации
 * любая — как несуществующая. Ответственный проверяется на сделке: себя на сделку очереди ставит каждый.
 */
async function fillProblem(
  input: Omit<BulkInput, 'filter' | 'params'>,
  { fields: { currency, organizationId }, labels = [] }: DealFill,
): Promise<BulkProblem | null> {
  const usable = inFill(await currencyUsable(input.db, currency))
  if (!usable.ok) return problemFrom(usable)
  if (
    organizationId != null &&
    !(
      can(input.permissions, 'organizations', 'view') &&
      (await organizationExists(input, organizationId))
    )
  ) {
    return problemOf('ORGANIZATION_NOT_FOUND')
  }
  return problemFrom(await lockLabels(input, labels))
}

/**
 * Что из `fill` записать сделке `row`: только пустые у неё поля. Сделке со строками товаров сумма не
 * пишется: цены строк — в валюте сделки, и новая валюта молча сменила бы их (deals/lines.ts). Сумма
 * обязательна — такая сделка остаётся на месте, с этим полем в журнале ошибок.
 */
async function emptyFields(
  ctx: DealContext,
  row: DealRow,
  { fields, labels = [] }: DealFill,
): Promise<DealFill> {
  const { amount, currency, expectedCloseDate, organizationId, ownerId } = fields
  const sum =
    amount != null &&
    currency &&
    !hasAmount(row) &&
    !(await hasDealRow(ctx.db, 'deal_product', row.id))
      ? { amount, currency }
      : {}
  const labelled =
    labels.length > 0 && ((await dealLabelIds(ctx.db, [row.id])).get(row.id) ?? []).length > 0
  return {
    fields: {
      ...sum,
      ...(expectedCloseDate && row.expected_close_date === null ? { expectedCloseDate } : {}),
      ...(organizationId && row.organization_id === null ? { organizationId } : {}),
      ...(ownerId && row.owner_id === null ? { ownerId } : {}),
    },
    labels: labelled ? [] : labels,
  }
}

export const moveDeals = dealChange<{
  target: MoveTarget
  custom: CustomValues
  fill: DealFill | undefined
}>({
  keys: ['pipelineId', 'stageId', 'custom', 'fill'],
  read(params) {
    const target = readMoveTarget(params)
    if (!target.ok) return target
    const custom = params.custom === undefined ? undefined : readCustom(params)
    if (custom && !custom.ok) return custom
    const values = custom?.value ?? {}
    // Перенос только заполняет пустое: очистить им поле нельзя.
    if (Object.values(values).some((value) => value === null)) return invalid('custom')
    const fill = readBulkFill(params.fill)
    return fill.ok ? ok({ target: target.value, custom: values, fill: fill.value }) : fill
  },
  async check(input, { target, custom, fill }) {
    const place = await placement(
      input,
      input.permissions.pipelines,
      target.pipelineId,
      target.stageId,
    )
    return (
      problemFrom(place) ??
      (await customProblem(input, custom)) ??
      (fill ? fillProblem(input, fill) : null)
    )
  },
  change: (ctx, id, { target, custom, fill }) =>
    placeInPipeline(ctx, id, target, {
      custom: (row) =>
        Object.fromEntries(
          Object.entries(custom).filter(([code]) => customValue(row.custom, code) === null),
        ),
      ...(fill ? { fill: (row) => emptyFields(ctx, row, fill) } : {}),
    }),
})

export const createDealsTask: BulkAction = {
  ...dealBulkBase,
  // Задачу создают правом «задачи: создавать»; менять саму сделку для этого не нужно, но в охвате
  // изменения она быть должна — как при создании задачи в её карточке (taskDealLinkAllowed).
  authorize: (permissions) =>
    hasStandalone(permissions, 'bulk_operations') &&
    can(permissions, 'tasks', 'create') &&
    can(permissions, 'deals', 'view'),
  async validate({ params, ...input }) {
    const template = TaskTemplateSchema.safeParse(params)
    if (!template.success) {
      const issue = template.error.issues[0]
      const extra = issue?.code === 'unrecognized_keys' ? issue.keys : []
      return problemOf('INVALID_TASK', [...(issue?.path ?? []), ...extra].join('.'))
    }
    return (
      problemFrom(await checkTaskTemplate(input, template.data as TaskInput)) ??
      validateFilter(input)
    )
  },
  async apply(trx, id, ctx) {
    const template = TaskTemplateSchema.parse(ctx.params)
    const { owner_id } = await trx
      .selectFrom('deal')
      .select('owner_id')
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    const task = taskContextOf(trx, { ...ctx, actorId: ctx.initiatorId })
    const created = applied(
      await createTask(
        task,
        {
          ...(template as TaskInput),
          dealId: id,
          ownerId: template.ownerId ?? owner_id ?? ctx.initiatorId,
        },
        { notify: false },
      ),
    )
    await recordChanges(task, { type: 'task', id: created.id }, [
      { field: CREATED_FIELD, before: false, after: true },
    ])
  },
}

/** Действия тикета 29 для реестра массовых операций (index.ts). */
export const DEAL_CHANGE_REGISTRY: ReadonlyArray<readonly [string, BulkAction]> = [
  [DEAL_CHANGE_ACTIONS.win, winDeals],
  [DEAL_CHANGE_ACTIONS.lose, loseDeals],
  [DEAL_CHANGE_ACTIONS.reopen, reopenDeals],
  [DEAL_CHANGE_ACTIONS.labelAdd, addDealsLabel],
  [DEAL_CHANGE_ACTIONS.labelRemove, removeDealsLabel],
  [DEAL_CHANGE_ACTIONS.field, setDealsField],
  [DEAL_CHANGE_ACTIONS.amount, setDealsAmount],
  [DEAL_CHANGE_ACTIONS.closeDate, setDealsCloseDate],
  [DEAL_CHANGE_ACTIONS.task, createDealsTask],
  [DEAL_CHANGE_ACTIONS.move, moveDeals],
]
