import type { Database } from '@alpi/db'
import { type BulkFillField, can, type RolePermissions } from '@alpi/shared'
import type { Kysely } from 'kysely'
import { problemFrom, problemOf } from '../bulk/refusals.ts'
import type { BulkProblem } from '../bulk/registry.ts'
import { ok, refuse } from '../contacts/http.ts'
import {
  type CustomValues,
  checkCustom,
  customValue,
  loadCustomRules,
  readCustomInput,
} from '../fields/values.ts'
import type { BulkInput } from './bulk.ts'
import {
  currencyUsable,
  type DealFill,
  inFill,
  organizationExists,
  type PlacedValues,
  readBulkFill,
} from './deals.ts'
import { lockLabels } from './labels.ts'
import { STAGE_FIELD_REQUIREMENTS } from './stage-requirements.ts'
import { type DealContext, type DealRow, dealLabelIds, type Result } from './store.ts'
import { hasAmount, hasDealRow } from './system-requirements.ts'

// Заполнение обязательных полей массовым действием, которое ставит сделку на этап или выигрывает её:
// перенос (тикет crm-fields/12), смена этапа и выигрыш (тикет crm-deals/35). Параметры — `custom` (свои
// поля сделки) и `fill` — то, что бывает одним на все: сумма с валютой, дата закрытия, организация,
// ответственный, метки. Без них действие идёт как раньше.
//
// - Значение получает только сделка, у которой поле пусто. Выигрывают сделки разных воронок сразу, а
//   требования у воронок свои: при выигрыше сделка получает только то, чего требует её воронка.
// - Права — как при правке одной сделки: чужого ответственного ставит «передача сделок». Организация и
//   метки проверяются до запуска, ответственный — на сделке.
// - Прочие обязательные поля у каждой сделки свои: сделка без них остаётся на месте с кодами в журнале.
// - Пишет значения placeDeal (deals.ts) — той же записью, что этап или статус; отмена возвращает их
//   вместе с ними (history/bulk-undo/deal-fields.ts).

/** Параметры действия, из которых берутся значения. */
export const BULK_VALUE_KEYS = ['custom', 'fill'] as const

/** Чем заполнить пустые поля. */
export interface BulkValues {
  custom: CustomValues
  fill: DealFill | undefined
}

/** Значения своих полей из параметров: объект «код → значение». */
export function readCustom(params: Record<string, unknown>): Result<CustomValues> {
  const custom = readCustomInput(params.custom)
  return custom == null ? refuse(400, 'INVALID_DEAL', { path: 'custom' }) : ok(custom)
}

/** `custom` и `fill` параметров; нет ни того, ни другого — undefined. */
export function readBulkValues(params: Record<string, unknown>): Result<BulkValues | undefined> {
  if (params.custom === undefined && params.fill === undefined) return ok(undefined)
  const custom: Result<CustomValues> = params.custom === undefined ? ok({}) : readCustom(params)
  if (!custom.ok) return custom
  // Действие только заполняет пустое: очистить им поле нельзя.
  if (Object.values(custom.value).some((value) => value === null)) {
    return refuse(400, 'INVALID_DEAL', { path: 'custom' })
  }
  const fill = readBulkFill(params.fill)
  return fill.ok ? ok({ custom: custom.value, fill: fill.value }) : fill
}

/**
 * Можно ли инициатору записать `custom`: поля, право на их группы и сами значения. Код поля в ответ не
 * идёт: у скрытого и несуществующего ответ один.
 */
export async function customProblem(
  { db, permissions }: { db: Kysely<Database>; permissions: RolePermissions },
  custom: CustomValues,
): Promise<BulkProblem | null> {
  const rules = await loadCustomRules({ db, permissions }, 'deal', [custom], { lock: false })
  const checked = checkCustom(rules, {}, custom)
  return checked.ok ? null : problemOf(checked.code)
}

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

/** Проверка значений при запуске. */
export async function bulkValuesProblem(
  input: Omit<BulkInput, 'filter' | 'params'>,
  values: BulkValues | undefined,
): Promise<BulkProblem | null> {
  if (values === undefined) return null
  const { custom, fill } = values
  return (await customProblem(input, custom)) ?? (fill ? fillProblem(input, fill) : null)
}

/** Какие поля нужны сделке: коды системных и своих. */
interface Needs {
  system: (code: BulkFillField) => boolean
  custom: (code: string) => boolean
}

const ANY: Needs = { system: () => true, custom: () => true }

/**
 * Что из `fill` записать сделке `row`: только пустые у неё поля, и только нужные. Сделке со строками
 * товаров сумма не пишется: цены строк — в валюте сделки, и новая валюта молча сменила бы их
 * (deals/lines.ts). Сумма обязательна — такая сделка остаётся на месте, с этим полем в журнале ошибок.
 */
async function emptyFields(
  ctx: DealContext,
  row: DealRow,
  { fields, labels = [] }: DealFill,
  { system: needs }: Needs,
): Promise<DealFill> {
  const { amount, currency, expectedCloseDate, organizationId, ownerId } = fields
  const sum =
    needs('amount') &&
    amount != null &&
    currency &&
    !hasAmount(row) &&
    !(await hasDealRow(ctx.db, 'deal_product', row.id))
      ? { amount, currency }
      : {}
  const closing = needs('expectedCloseDate') && row.expected_close_date === null
  const organized = needs('organizationId') && row.organization_id === null
  const owned = needs('ownerId') && row.owner_id === null
  const labelled =
    needs('labels') &&
    labels.length > 0 &&
    ((await dealLabelIds(ctx.db, [row.id])).get(row.id) ?? []).length === 0
  return {
    fields: {
      ...sum,
      ...(expectedCloseDate && closing ? { expectedCloseDate } : {}),
      ...(organizationId && organized ? { organizationId } : {}),
      ...(ownerId && owned ? { ownerId } : {}),
    },
    labels: labelled ? labels : [],
  }
}

/** Значения для placeDeal; `needsOf` — что нужно самой сделке. */
function placedValues(
  ctx: DealContext,
  values: BulkValues | undefined,
  needsOf: (row: DealRow) => Promise<Needs>,
): PlacedValues {
  if (values === undefined) return {}
  const { custom, fill } = values
  return {
    custom: async (row) => {
      const needs = await needsOf(row)
      return Object.fromEntries(
        Object.entries(custom).filter(
          ([code]) => needs.custom(code) && customValue(row.custom, code) === null,
        ),
      )
    },
    ...(fill ? { fill: async (row) => emptyFields(ctx, row, fill, await needsOf(row)) } : {}),
  }
}

/** Значения переноса и смены этапа: этап у всех сделок один, поэтому всё, что пусто. */
export const emptyValues = (ctx: DealContext, values: BulkValues | undefined): PlacedValues =>
  placedValues(ctx, values, async () => ANY)

/** Значения выигрыша одной сделки: только то, чего у неё нет, а выигрыш в её воронке требует. */
export function winValues(ctx: DealContext, values: BulkValues | undefined): PlacedValues {
  const read = async (row: DealRow): Promise<Needs> => {
    const target = { pipelineId: row.pipeline_id, won: true } as const
    const missing = await STAGE_FIELD_REQUIREMENTS.missingFields(ctx, target, row.custom, row)
    const system = new Set<string>(missing.system?.map((field) => field.code))
    const custom = new Set(missing.fields.map((field) => field.code))
    return { system: (code) => system.has(code), custom: (code) => custom.has(code) }
  }
  // `fill` и `custom` спрашивают об одной и той же сделке: читаем один раз.
  let needs: Promise<Needs> | undefined
  return placedValues(ctx, values, (row) => {
    needs ??= read(row)
    return needs
  })
}
