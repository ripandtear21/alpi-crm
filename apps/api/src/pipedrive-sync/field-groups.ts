import type { Database } from '@alpi/db'
import { type FieldEntity, fieldGroupAccess, fieldGroupAccessRank } from '@alpi/shared'
import type { Transaction } from 'kysely'
import { effectivePermissions } from '../roles/access.ts'

// Группы полей как в Pipedrive (тикет crm-pipedrive-sync/34; решение владельца 2026-12-24, пункт 9).
//
// API Pipedrive группу поля не отдаёт ни в v1, ни в v2: в официальных описаниях `*Fields` её нет
// (developers.pipedrive.com/docs/api/v1/openapi.yaml и openapi-v2.yaml, проверено 2026-12-24).
// Поэтому группы — таблица FIELD_GROUPS по осмотру аккаунта (docs/research/our-pipedrive.md,
// раздел 2, и pipedrive-fields-audit.md). Ключей полей в ней нет: репозиторий публичный.
//
// - Поле находит группу по записи, типу и названию. Строки нет или подходят две — группа
//   PIPEDRIVE_FIELD_GROUP; итог загрузки и пробный прогон называют такие поля.
// - Группа ставится только новому полю (fields.ts): поле, которое человек перенёс, остаётся на месте.
// - Группу в CRM переименовали — новые поля идут в неё, вторая не создаётся: groupsForNewFields.
// - Права ролей загрузка не меняет. Роли, которой ограничили группу «Pipedrive», новое поле в
//   другой группе стало бы доступнее, поэтому оно остаётся в «Pipedrive» (`restricted`).

/** Группа для полей, которых нет в таблице. */
export const PIPEDRIVE_FIELD_GROUP = 'Pipedrive'

/** Чьё поле — словами отчётов. */
export const FIELD_ENTITY_NAMES: Readonly<Record<FieldEntity, string>> = {
  deal: 'сделка',
  contact: 'контакт',
  organization: 'организация',
}

/** Группа → тип поля Pipedrive → названия полей. Порядок групп — порядок их создания. */
export type FieldGroupTable = Readonly<
  Record<FieldEntity, Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>>
>

/**
 * Полей брони и пакетов (PURCHASE_FIELDS, fields.ts) здесь нет: они не заводятся. Поля, которые в
 * Pipedrive без группы, — тоже: их место — «Pipedrive».
 */
export const FIELD_GROUPS: FieldGroupTable = {
  deal: {
    Резюме: { monetary: ['Очікування'], date: ['Дата очікування'] },
    ВПК: {
      varchar: ['Кол-во точек'],
      text: [
        'Этап ВПК',
        'Сфера бизнеса (ВПК)',
        'Сайт или соцсети',
        'Формат точки',
        'Какие проблемы',
        'Что хочу от встречи',
        'Страна (ВПК)',
      ],
    },
    Квалификация: {
      varchar: ['Название компании'],
      text: [
        'Доп.',
        'Страна регистрации',
        'Локация',
        'Первичный запрос',
        'Сайт',
        'Соц. сети',
        'Комментарий',
      ],
      double: ['Как давно работают (лет)', 'К-во бизнес-юнитов'],
      enum: [
        'Эксперт',
        'Направление бизнеса',
        'Запросы на франшизу',
        'Обращался к конкурентам',
        'Приоритет',
        'VIP',
      ],
      set: ['Hunter', 'Подготовка к встрече', 'Кто в компании / Роль'],
    },
    'Franch AI': {
      varchar: [
        'Професія клієнта',
        'Первичное касание',
        'Telegram',
        'Канал',
        'Город',
        'OC',
        'Минуты просмотра',
      ],
      text: ['Страница оплаты', 'UTM_Source(СО)', 'UTM_Term(СО)', 'Комментарии'],
      double: ['Score', 'Процент времени просмотра'],
      date: ['Дата виграної угоди', 'Дата (страница оплаты)'],
      daterange: ['Взятий в роботу'],
      address: ['Локация'],
      enum: [
        'Менеджер саппорту',
        'Пріоритет',
        "Бар'єр",
        'Купівельний намір',
        'ТИПАЖ ЦА',
        'Direct / Inst',
        'Головний мотив в AI',
        'Деталізація закриття',
        'Відділ продажів',
        'Тип клієнта',
      ],
      set: ['Якість ліда', 'SQL', 'Тип закриття', 'Потік'],
    },
    Встреча: {
      varchar: ['Страна', 'Действующий бизнес'],
      text: [
        'Канал в мессенджерах',
        'Комментарий к оценке',
        'Запись 1-й встречи',
        'Запись 2-й встречи',
        'Обоснование оценки',
        'С кем сравнивали',
      ],
      monetary: ['Цена договора'],
      date: ['Дата следующего звонка'],
      enum: [
        'Материалы перед встречей',
        'Оценка встречи',
        'Презентация',
        'Планирует оплату',
        'Интерес',
        'Потенциальный бюджет',
      ],
    },
    Вебинар: {
      varchar: [
        'Webinar ID',
        'Рівень прогріву',
        'Название вебинара',
        'Сделка WFP',
        'Статус',
        'UTM_Source (вебінар)',
        'UTM_Term (вебінар)',
        'UTM_Content (вебінар)',
        'Начал смотреть',
        'Закончил смотреть',
        'Кнопки',
        'Вебинар (ID)',
      ],
      text: [
        'webinar title (array)',
        'webinar title',
        'Название вебинара (массив)',
        'UTM_Webinar',
        'UTM_Medium (вебінар)',
        'UTM_Campaign (вебінар)',
        'Zenedu',
      ],
      date: ['Webinar Date'],
      enum: ['В таблице', 'Вебинар'],
      set: ['Интерес к AI'],
    },
    Курс: { varchar: ['Девайс'], enum: ['Интерес к курсу'] },
    Метки: {
      varchar: ['ad_id', 'Кваліфікація', 'Системное поле (тест)', 'UTM_Content'],
      text: [
        'subscriber_id',
        'referrer',
        'fbc',
        'fbp',
        'fbclid',
        'gbraid',
        'wbraid',
        'gclid',
        'user_agent',
        'session_id',
        'client_id',
        'URLs',
        'Форма',
        'URL',
        'UTM Source',
        'UTM Campaign',
        'UTM Medium',
        'UTM Term',
        'UTM History',
      ],
      date: ['visit_time', 'Дата регистрации'],
      time: ['Время регистрации'],
      enum: ['Реанимация', 'Подрядчик'],
    },
    Разное: {
      varchar: [
        'rs_utm_content',
        'rs_utm_source',
        'rs_utm_medium',
        'rs_utm_term',
        'rs_utm_campaign',
        'rs_google_client_id',
      ],
      double: ['Bitrix ID'],
      date: ['Дата изменения'],
    },
  },
  contact: {
    Франч: { text: ['Комментарий'], set: ['Роль в компании', 'Письменный канал'] },
  },
  organization: {
    Компания: {
      varchar: ['Название компании', 'Страна'],
      text: [
        'Комментарий по бизнесу',
        'Как давно работают',
        'К-во бизнес-юнитов (точек)',
        'Сайт',
        'Канал в мессенджерах',
      ],
      enum: ['VIP'],
      // Опечатка — как в аккаунте.
      set: ['Напраление бизнеса'],
    },
    Разное: {
      varchar: [
        'rs_utm_term',
        'rs_utm_campaign',
        'rs_utm_content',
        'rs_utm_medium',
        'rs_utm_source',
        'rs_google_client_id',
      ],
    },
  },
}

/** Лишние пробелы в настройках Pipedrive не видны: осмотр их не заметил бы. */
const sameName = (name: string) => name.normalize().replace(/\s+/g, ' ').trim()

/** Группа поля по таблице; null — строки нет или их больше одной. */
export function tableGroup(
  entity: FieldEntity,
  field: { name: string; type: string },
  table: FieldGroupTable = FIELD_GROUPS,
): string | null {
  const name = sameName(field.name)
  const found = Object.entries(table[entity]).flatMap(([group, types]) =>
    Object.hasOwn(types, field.type)
      ? (types[field.type] ?? []).filter((n) => n === name).map(() => group)
      : [],
  )
  return found.length === 1 ? (found[0] ?? null) : null
}

interface NamedField {
  key: string
  name: string
  type: string
}

/** Группы новых полей: ключ поля Pipedrive → id группы CRM. */
export interface NewFieldGroups {
  groupOf: ReadonlyMap<string, string>
  /** Поля, оставленные в «Pipedrive»: в своей группе они стали бы доступнее роли. */
  restricted: string[]
}

/**
 * Группы для полей `fresh`, которые сейчас заведёт синхронизация; недостающие создаёт — в порядке
 * таблицы, «Pipedrive» последней. `placed` — поля, уже связанные с CRM, и их группы.
 *
 * Группа ищется по названию. Такой нет — возможно, её переименовали: берётся группа, где сейчас
 * больше всего её полей, кроме других групп таблицы и «Pipedrive» (в проекте, загруженном до тикета
 * 34, все поля лежат там). Новая группа с прежним названием открыла бы поле роли, которой закрыли
 * переименованную.
 */
export async function groupsForNewFields(
  trx: Transaction<Database>,
  projectId: string,
  entity: FieldEntity,
  fresh: readonly NamedField[],
  placed: readonly (NamedField & { groupId: string })[],
): Promise<NewFieldGroups> {
  const groupOf = new Map<string, string>()
  const restricted: string[] = []
  if (fresh.length === 0) return { groupOf, restricted }
  const rows = await trx
    .selectFrom('field_group')
    .select(['id', 'name_uk', 'position'])
    .where('entity', '=', entity)
    .orderBy('position')
    .orderBy('created_at')
    .orderBy('id')
    .execute()
  const names = [...Object.keys(FIELD_GROUPS[entity]), PIPEDRIVE_FIELD_GROUP]
  const nameOf = (field: NamedField) => tableGroup(entity, field) ?? PIPEDRIVE_FIELD_GROUP

  const find = (name: string, except?: string): string | undefined => {
    const named = rows.find((row) => row.name_uk === name)
    if (named) return named.id
    const own = placed.filter((field) => nameOf(field) === name)
    let renamed: { id: string; fields: number } | undefined
    for (const { id, name_uk } of rows) {
      if (id === except || names.includes(name_uk)) continue
      const fields = own.filter((field) => field.groupId === id).length
      if (fields > (renamed?.fields ?? 0)) renamed = { id, fields }
    }
    return renamed?.id
  }
  const common = find(PIPEDRIVE_FIELD_GROUP)
  const existing = new Map<string, string>()
  for (const name of names) {
    const id = name === PIPEDRIVE_FIELD_GROUP ? common : find(name, common)
    if (id) existing.set(name, id)
  }

  const roles = common
    ? (await trx.selectFrom('role').select(['is_admin', 'permissions']).execute()).map(
        effectivePermissions,
      )
    : []
  /** Есть роль, у которой к группе `name` доступ больше, чем к «Pipedrive». */
  const opens = (name: string) =>
    roles.some((permissions) => {
      const rank = (id: string) =>
        fieldGroupAccessRank(fieldGroupAccess(permissions, { id, entity }))
      // Группы ещё нет — доступ, с которым она появится: без записи в правах роли.
      return rank(existing.get(name) ?? '') > rank(common ?? '')
    })

  const wanted = new Map<string, string>()
  const closed = new Map(names.map((name) => [name, common !== undefined && opens(name)]))
  for (const field of fresh) {
    const name = nameOf(field)
    if (closed.get(name)) restricted.push(field.key)
    wanted.set(field.key, closed.get(name) ? PIPEDRIVE_FIELD_GROUP : name)
  }

  const used = new Set(wanted.values())
  const missing = names.filter((name) => used.has(name) && !existing.has(name))
  if (missing.length > 0) {
    const last = Math.max(0, ...rows.map((row) => row.position))
    const created = await trx
      .insertInto('field_group')
      .values(
        missing.map((name, i) => ({
          project_id: projectId,
          entity,
          name_uk: name,
          position: last + i + 1,
        })),
      )
      .returning(['id', 'name_uk'])
      .execute()
    for (const row of created) existing.set(row.name_uk, row.id)
  }
  for (const [key, name] of wanted) {
    const id = existing.get(name)
    if (id === undefined) throw new Error(`группа полей «${name}» не создана`)
    groupOf.set(key, id)
  }
  return { groupOf, restricted }
}
