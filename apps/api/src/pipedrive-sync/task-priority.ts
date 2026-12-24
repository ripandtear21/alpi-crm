import type { Database } from '@alpi/db'
import type { TaskPriority } from '@alpi/shared'
import { type RawBuilder, sql, type Transaction } from 'kysely'
import { STANDARD_FIELDS_KEY } from './fields.ts'

// Важность задачи Pipedrive (тикет crm-pipedrive-sync/38). В задаче приходит номер варианта
// (`priority: 263`), а что он значит, сказано только в справочнике полей задач
// (`GET /api/v2/activityFields`, поле `priority`): «Mappable to a specific string using activityFields
// API» (openapi-v2.yaml Pipedrive).
//
// - Сопоставление — по названию варианта. Номера, цвет и порядок Pipedrive ни с чем не связывает,
//   а названий у него ровно три, High, Medium и Low, и менять их нельзя
//   (support.pipedrive.com/en/article/activity-priority-labels). Перевод о языке аккаунта там не
//   описан, поэтому понятны английские, украинские и русские слова (LEVELS).
// - Название понятно, только если в нём одно слово важности (и, может быть, само слово «важность»):
//   «Вище середнього» и «Терміново» не угадываются, вариант остаётся без важности и назван в итоге
//   загрузки. Итог показывает и все сопоставленные: вариант → важность CRM, сколько задач.
// - Номер, который не понят, лежит в `pipedrive_unmapped` задачи: когда вариант станет понятен,
//   важность допишет следующий проход, даже если версия задачи та же (fillPriority, tasks.ts).
// - Важность, которую меняли в CRM (строка `priority` в change_log; синхронизация туда о задачах не
//   пишет), синхронизация не трогает.

/** Справочник полей задач Pipedrive. */
export const TASK_FIELDS_PATH = '/api/v2/activityFields'

/** Слова важности в названии варианта, всех родов. */
const LEVELS: Record<TaskPriority, readonly string[]> = {
  low: ['low', 'низька', 'низький', 'низьке', 'низкая', 'низкий', 'низкое'],
  medium: ['medium', 'середня', 'середній', 'середнє', 'средняя', 'средний', 'среднее'],
  high: ['high', 'висока', 'високий', 'високе', 'высокая', 'высокий', 'высокое'],
}
const LEVEL_OF: ReadonlyMap<string, TaskPriority> = new Map(
  (Object.entries(LEVELS) as [TaskPriority, readonly string[]][]).flatMap(([level, words]) =>
    words.map((word): [string, TaskPriority] => [word, level]),
  ),
)
/** Слова, которые важности не меняют: «Високий пріоритет». */
const NOISE: ReadonlySet<string> = new Set([
  'priority',
  'importance',
  'пріоритет',
  'пріоритетність',
  'важливість',
  'приоритет',
  'приоритетность',
  'важность',
])

/** Важность CRM по словам: одно слово важности, кроме NOISE, — она; иначе null. */
function levelOf(text: string): TaskPriority | null {
  const words =
    text
      .normalize('NFC')
      .toLowerCase()
      .match(/\p{L}+/gu) ?? []
  const [word, ...rest] = words.filter((w) => !NOISE.has(w))
  return word === undefined || rest.length > 0 ? null : (LEVEL_OF.get(word) ?? null)
}

/** Вариант важности Pipedrive. */
export interface PriorityVariant {
  /** Номер варианта или понятное слово; прочий текст — TEXT_VARIANT: в нём может быть что угодно. */
  id: string
  /** Название из справочника; null — в справочнике варианта нет. */
  label: string | null
  /** Важность CRM; null — вариант не понят. */
  priority: TaskPriority | null
}

/** Вариант для текста, которого нет ни в справочнике, ни среди слов важности. */
export const TEXT_VARIANT = 'текст'

/** Правило перевода важности: одно у загрузки, опроса, сверки и пробного прогона. */
export interface TaskPriorities {
  /** Варианты справочника; пусто — справочника нет или поля важности в нём нет. */
  variants: readonly PriorityVariant[]
  /** Вариант значения `priority` задачи; важность не задана — null. */
  find(value: unknown): PriorityVariant | null
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

/** Правило по справочнику полей задач `activityFields`; пустой — понятны только слова. */
export function taskPriorities(activityFields: Iterable<unknown>): TaskPriorities {
  const options = new Map<string, PriorityVariant>()
  for (const field of activityFields) {
    if (!isObject(field) || field.field_code !== 'priority' || !Array.isArray(field.options)) {
      continue
    }
    for (const option of field.options) {
      // Номер варианта системного поля по описанию — строка, в примерах — число.
      if (!isObject(option) || (typeof option.id !== 'number' && typeof option.id !== 'string')) {
        continue
      }
      const label = typeof option.label === 'string' ? option.label.trim() : ''
      const id = String(option.id).trim()
      options.set(id, { id, label: label || null, priority: levelOf(label) })
    }
  }
  return {
    variants: [...options.values()],
    find(value) {
      const id = typeof value === 'number' || typeof value === 'string' ? String(value).trim() : ''
      if (id === '') return null
      const known = options.get(id)
      if (known) return known
      if (/^\d+$/.test(id)) return { id, label: null, priority: null }
      const priority = levelOf(id)
      return { id: priority ?? TEXT_VARIANT, label: null, priority }
    },
  }
}

/** Без справочника: только слова. */
export const PRIORITY_WORDS: TaskPriorities = taskPriorities([])

// ─── Важность в базе ─────────────────────────────────────────────────────────────────────────

/** Когда важность задачи `taskId` в последний раз меняли в CRM: люди, ключи API, откат истории. */
export const priorityEditedAt = (taskId: RawBuilder<string>) => sql<Date | null>`(
  select max(c.occurred_at) from change_log c
  where c.entity_type = 'task' and c.entity_id = ${taskId} and c.field = 'priority'
)`

/**
 * Непонятый номер важности задачи `t` (запись Pipedrive `pipedriveId`), который ждёт справочника:
 * важность пуста, и в CRM её не меняли; иначе null.
 */
export const priorityLeft = (
  t: { id: RawBuilder<string>; priority: RawBuilder<string | null> },
  pipedriveId: RawBuilder<string>,
) => sql<unknown>`case when ${t.priority} is null then (
  select u.data -> ${sql.lit(STANDARD_FIELDS_KEY)} -> 'priority' from pipedrive_unmapped u
  where u.entity_type = 'task' and u.entity_id = ${pipedriveId}
    and ${priorityEditedAt(t.id)} is null
) end`

/** Ставит важность задаче `taskId`: номер из `pipedrive_unmapped` понят и больше там не нужен. */
export async function setLeftPriority(
  trx: Transaction<Database>,
  taskId: string,
  pipedriveId: number,
  priority: TaskPriority,
): Promise<void> {
  await trx.updateTable('task').set({ priority }).where('id', '=', taskId).execute()
  const section = sql`${sql.lit(STANDARD_FIELDS_KEY)}::text`
  await sql`
    update pipedrive_unmapped set updated_at = now(), data = case
      when (data -> ${section}) - 'priority'::text = '{}'::jsonb then data - ${section}
      else data #- array[${section}, 'priority']
    end
    where entity_type = 'task' and entity_id = ${String(pipedriveId)}
  `.execute(trx)
}
