import type { Database } from '@alpi/db'
import { type FieldEntity, fieldGroupAccess, fieldGroupAccessRank } from '@alpi/shared'
import { sql, type Transaction } from 'kysely'
import { listGroups } from '../fields/groups.ts'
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
// - Права ролей загрузка не меняет. Роли, которой ограничили «Pipedrive» или все группы записи,
//   новое поле в своей группе стало бы доступнее, поэтому оно остаётся в уже имеющейся (`restricted`).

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
  const [group, ...others] = Object.entries(table[entity])
    .filter(([, types]) =>
      Object.entries(types).some(([type, names]) => type === field.type && names.includes(name)),
    )
    .map(([found]) => found)
  return group !== undefined && others.length === 0 ? group : null
}

/** Группы новых полей: ключ поля Pipedrive → id группы CRM. */
interface NewFieldGroups {
  groupOf: ReadonlyMap<string, string>
  /** Поля, оставленные не в своей группе: в ней они стали бы доступнее роли. */
  restricted: string[]
}

/** Группа, которой ещё нет: записей о ней в правах ролей нет, доступ — как у новой. */
const NEW_GROUP = ''

/**
 * Группы для полей `fresh`, которые сейчас заведёт синхронизация; недостающие создаёт — в порядке
 * таблицы, «Pipedrive» последней.
 *
 * Группа ищется по названию, а если такой нет — по прежнему названию из журнала проекта: её
 * переименовали. Название носили несколько групп — берётся та, что носила его раньше. Вторая группа с прежним названием открыла бы поле роли, которой закрыли
 * переименованную.
 *
 * Новое поле не доступнее роли, чем «Pipedrive», а если её нет — чем самая открытая из имеющихся
 * групп: закрыли все — открытая новая группа показала бы поле. Иначе поле ложится в имеющуюся
 * группу, самую закрытую для ролей, которым ограничены все; при равенстве — в «Pipedrive».
 */
export async function groupsForNewFields(
  trx: Transaction<Database>,
  projectId: string,
  entity: FieldEntity,
  fresh: readonly { key: string; name: string; type: string }[],
): Promise<NewFieldGroups> {
  const groupOf = new Map<string, string>()
  const restricted: string[] = []
  if (fresh.length === 0) return { groupOf, restricted }
  const groups = await listGroups(trx, entity)
  const renames = await trx
    .selectFrom('audit_log')
    .select(['entity_id', sql<string | null>`details -> 'before' ->> 'nameUk'`.as('before')])
    .where('action', '=', 'field_group.updated')
    .where('entity_type', '=', 'field_group')
    .orderBy('occurred_at')
    .orderBy('id')
    .execute()
  const find = (name: string) =>
    groups.find((g) => g.nameUk === name) ??
    renames
      .filter((r) => r.before === name)
      .flatMap((r) => groups.filter((g) => g.id === r.entity_id))[0]
  const common = find(PIPEDRIVE_FIELD_GROUP)

  // Групп ещё нет — ограничивать нечего: первая загрузка.
  const rows =
    groups.length === 0
      ? []
      : await trx.selectFrom('role').select(['is_admin', 'permissions']).execute()
  const roles = rows.map((row) => {
    const permissions = effectivePermissions(row)
    const access = (id: string) =>
      fieldGroupAccessRank(fieldGroupAccess(permissions, { id, entity }))
    const most = Math.max(...groups.map((g) => access(g.id)))
    return {
      access,
      limit: common ? access(common.id) : most,
      allRestricted: most < access(NEW_GROUP),
    }
  })
  const fits = (id: string) => roles.every((role) => role.access(id) <= role.limit)
  const openness = (id: string) =>
    roles.reduce((sum, role) => sum + (role.allRestricted ? role.access(id) : 0), 0)
  const [holder] = [...(common ? [common] : []), ...groups]
    .filter((g) => fits(g.id))
    .sort((a, b) => openness(a.id) - openness(b.id))

  let position = Math.max(0, ...groups.map((g) => g.position))
  for (const name of [...Object.keys(FIELD_GROUPS[entity]), PIPEDRIVE_FIELD_GROUP]) {
    const fields = fresh.filter((f) => (tableGroup(entity, f) ?? PIPEDRIVE_FIELD_GROUP) === name)
    if (fields.length === 0) continue
    const found = find(name)
    let id = found?.id
    if (holder && !fits(found?.id ?? NEW_GROUP)) {
      id = holder.id
      restricted.push(...fields.map((f) => f.key))
    }
    if (id === undefined) {
      position += 1
      const created = await trx
        .insertInto('field_group')
        .values({ project_id: projectId, entity, name_uk: name, position })
        .returning('id')
        .executeTakeFirstOrThrow()
      id = created.id
    }
    for (const { key } of fields) groupOf.set(key, id)
  }
  return { groupOf, restricted }
}
