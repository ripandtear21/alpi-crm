import type { Database } from '@alpi/db'
import { can, hasStandalone, type RolePermissions } from '@alpi/shared'
import type { Kysely, Transaction } from 'kysely'
import {
  type BulkAction,
  type BulkContext,
  type BulkProblem,
  BulkRecordError,
} from '../bulk/registry.ts'
import { CREATED_FIELD, recordChanges } from '../change-log/record.ts'
import type { Outcome } from '../contacts/http.ts'
import {
  type CustomValues,
  checkCustom,
  customValue,
  loadCustomRules,
  readCustomInput,
} from '../fields/values.ts'
import { TaskTemplateSchema } from '../tasks/openapi.ts'
import { checkTaskTemplate, createTask, type TaskInput } from '../tasks/tasks.ts'
import { type BulkInput, dealBulkBase, requirementsText, validateFilter } from './bulk.ts'
import {
  type DealFields,
  editDeal,
  LOSS_KEYS,
  type Loss,
  loseDeal,
  lostReasonUsable,
  type MoveTarget,
  placeInPipeline,
  placement,
  readFields,
  readLoss,
  readMoveTarget,
  reopenDeal,
  unknownKey,
  winDeal,
} from './deals.ts'
import { deleteDealLabel, lockLabels, putDealLabel, readLabelIds } from './labels.ts'
import type { DealContext, Result } from './store.ts'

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
// - Перенос заполняет поля `custom` только там, где у сделки пусто.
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

/** Отказ в запуске: код для экрана, в тексте — код и место ошибки (без названий и значений). */
const problemOf = (code: string, path?: unknown): BulkProblem => ({
  code,
  detail: typeof path === 'string' && path !== '' ? `${code}: ${path}` : code,
})

const problemFrom = (result: Outcome<unknown, string>): BulkProblem | null =>
  result.ok ? null : problemOf(result.code, result.details?.path)

const invalidParams = (path: string): BulkProblem => problemOf('INVALID_DEAL', path)

/** Лишний параметр — отказ: опечатка в названии не должна молча изменить меньше заказанного. */
const extraParam = (params: Params, allowed: readonly string[]): BulkProblem | null => {
  const extra = unknownKey(params, allowed)
  return extra === null ? null : invalidParams(extra)
}

const dealContextOf = (trx: Transaction<Database>, ctx: BulkContext): DealContext => ({
  db: trx,
  projectId: ctx.projectId,
  actorId: ctx.initiatorId,
  permissions: ctx.access.permissions,
  scope: ctx.access.permissions.scopes.deals,
  viewer: ctx.viewer,
})

/** Значение ответа функции карточки; отказ — ошибка записи с тем же кодом. */
function required<T>(result: Outcome<T, string>): T {
  if (result.ok) return result.value
  const { code, details } = result
  throw new BulkRecordError(code, requirementsText(code, details))
}

/** Данные операции, проверенные при запуске; не разобрались — строку bulk_job меняли в обход API. */
function parsed<T>(result: Result<T>): T {
  if (result.ok) return result.value
  throw new Error(`массовое действие: неверные параметры (${result.code})`)
}

interface DealChange<T> {
  /** Параметры действия. */
  keys: readonly string[]
  /** Разбор параметров: и при запуске, и на каждой записи. */
  read(params: Params): Result<T>
  /** Проверка параметров по базе при запуске. */
  check?(input: Omit<BulkInput, 'filter' | 'params'>, value: T): Promise<BulkProblem | null>
  /** Изменить одну сделку. */
  change(ctx: DealContext, id: string, value: T): Promise<Outcome<unknown, string>>
}

/** Действие с правом «сделки: изменять» поверх функции карточки. */
function dealChange<T>({ keys, read, check, change }: DealChange<T>): BulkAction {
  return {
    ...dealBulkBase,
    requires: { resource: 'deals', action: 'edit' },
    async validate({ params, ...input }) {
      const extra = extraParam(params, keys)
      if (extra) return extra
      const value = read(params)
      if (!value.ok) return problemFrom(value)
      return (await check?.(input, value.value)) ?? validateFilter(input)
    },
    async apply(trx, id, ctx) {
      required(await change(dealContextOf(trx, ctx), id, parsed(read(ctx.params))))
    },
  }
}

const refusal = (path: string): Result<never> => ({
  ok: false,
  status: 400,
  code: 'INVALID_DEAL',
  details: { path },
})

/** Поля сделки из параметров; без хотя бы одного из `needed` — отказ. */
function readNeeded(params: Params, needed: readonly (keyof DealFields)[]): Result<DealFields> {
  const missing = needed.find((key) => params[key] === undefined)
  return missing === undefined ? readFields(params) : refusal(missing)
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
    return dates.ok ? { ok: true, value: { loss: loss.value, lostAt: dates.value.lostAt } } : dates
  },
  check: async ({ db }, { loss }) =>
    loss.reasonId == null ? null : problemFrom(await lostReasonUsable(db, loss.reasonId)),
  change: (ctx, id, { loss, lostAt }) => loseDeal(ctx, id, loss, lostAt),
})

export const reopenDeals = dealChange<null>({
  keys: [],
  read: () => ({ ok: true, value: null }),
  change: (ctx, id) => reopenDeal(ctx, id),
})

const labelChange = (change: DealChange<string>['change']) =>
  dealChange<string>({
    keys: ['labelId'],
    read(params) {
      const ids = readLabelIds([params.labelId])
      if (!ids.ok) return refusal('labelId')
      const [labelId] = ids.value ?? []
      return labelId === undefined ? refusal('labelId') : { ok: true, value: labelId }
    },
    check: async (input, labelId) => problemFrom(await lockLabels(input, [labelId])),
    change,
  })

export const addDealsLabel = labelChange(putDealLabel)
export const removeDealsLabel = labelChange(deleteDealLabel)

/** Значения своих полей из параметров: объект «код → значение». */
function readCustom(params: Params): Result<CustomValues> {
  const custom = readCustomInput(params.custom)
  return custom == null ? refusal('custom') : { ok: true, value: custom }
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
    return custom.ok && Object.keys(custom.value).length === 0 ? refusal('custom') : custom
  },
  check: customProblem,
  change: (ctx, id, custom) => editDeal(ctx, id, {}, custom),
})

export const setDealsAmount = dealChange<DealFields>({
  keys: ['amount', 'currency'],
  read: (params) => readNeeded(params, ['amount', 'currency']),
  change: (ctx, id, fields) => editDeal(ctx, id, fields),
})

export const setDealsCloseDate = dealChange<DealFields>({
  keys: ['expectedCloseDate'],
  read: (params) => readNeeded(params, ['expectedCloseDate']),
  change: (ctx, id, fields) => editDeal(ctx, id, fields),
})

export const moveDeals = dealChange<{ target: MoveTarget; custom: CustomValues }>({
  keys: ['pipelineId', 'stageId', 'custom'],
  read(params) {
    const target = readMoveTarget(params)
    if (!target.ok) return target
    const custom = params.custom === undefined ? undefined : readCustom(params)
    if (custom && !custom.ok) return custom
    const values = custom?.value ?? {}
    // Перенос только заполняет пустое: очистить им поле нельзя.
    if (Object.values(values).some((value) => value === null)) return refusal('custom')
    return { ok: true, value: { target: target.value, custom: values } }
  },
  async check(input, { target, custom }) {
    const place = await placement(input, target.pipelineId, target.stageId)
    return problemFrom(place) ?? customProblem(input, custom)
  },
  change: (ctx, id, { target, custom }) =>
    placeInPipeline(ctx, id, target, (row) =>
      Object.fromEntries(
        Object.entries(custom).filter(([code]) => customValue(row.custom, code) === null),
      ),
    ),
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
    const task = {
      db: trx,
      projectId: ctx.projectId,
      actorId: ctx.initiatorId,
      actorApiKeyId: null,
      permissions: ctx.access.permissions,
      viewer: ctx.viewer,
    }
    const created = required(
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
