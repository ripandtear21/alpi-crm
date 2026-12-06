import { type Kysely, sql } from 'kysely'

// Коды полей проигрыша заняты и базой (тикет crm-pipedrive-look/47): пользовательское поле
// сделки с кодом lost_reason_text или lost_comment спуталось бы со свободной причиной и
// комментарием проигрыша (0048_deal_lost_comment) в фильтрах, импорте и выгрузке.
//
// - Проверка field_definition_code_not_system (0016_fields) пересоздаётся со снимком
//   SYSTEM_FIELD_CODES из packages/shared/src/fields — прежний снимок 0016 и два новых кода
//   сделки. Миграция не импортирует пакет; что снимок не отстал, проверяет
//   apps/api/src/fields/fields.test.ts.
// - Поле сделки с таким кодом, созданное до миграции, миграция не переименовывает: значения
//   полей лежат в deal.custom по коду, молчаливая смена кода их бы потеряла. Миграция
//   отказывает и называет проект и код — поле нужно переименовать вручную и повторить.
// - Откат возвращает список 0016: коды снова свободны, данные не трогаются.

const NEW_DEAL_CODES = ['lost_reason_text', 'lost_comment']

const COMMON_SYSTEM_CODES = [
  'id',
  'project',
  'project_id',
  'custom',
  'created_at',
  'created_by',
  'updated_at',
  'deleted_at',
  'deleted_by',
  'archived',
  'archived_at',
  'notes',
  'files',
  'timeline',
  'history',
]

/** Снимок 0016_fields: коды системных полей по сущностям до этой миграции. */
const BEFORE: Record<string, string[]> = {
  deal: [
    ...COMMON_SYSTEM_CODES,
    'title',
    'pipeline',
    'pipeline_id',
    'stage',
    'stage_id',
    'status',
    'amount',
    'currency',
    'owner',
    'owner_id',
    'lost_reason',
    'lost_reason_id',
    'contact',
    'primary_contact',
    'primary_contact_id',
    'organization',
    'organization_id',
    'participants',
    'products',
    'won_at',
    'lost_at',
    'stage_changed_at',
    'expected_close_date',
  ],
  contact: [
    ...COMMON_SYSTEM_CODES,
    'name',
    'first_name',
    'last_name',
    'phone',
    'phones',
    'email',
    'emails',
    'organization',
    'organization_id',
    'language',
    'owner',
    'possible_duplicate',
    'deals',
  ],
  organization: [
    ...COMMON_SYSTEM_CODES,
    'name',
    'address',
    'website',
    'owner',
    'contacts',
    'deals',
  ],
}

const AFTER: Record<string, string[]> = {
  ...BEFORE,
  deal: [...(BEFORE.deal ?? []), ...NEW_DEAL_CODES],
}

const list = (values: string[]) => values.map((v) => `'${v}'`).join(', ')

/** Проверка field_definition_code_not_system со списком `codes`. */
async function replaceCheck(db: Kysely<unknown>, codes: Record<string, string[]>): Promise<void> {
  const condition = Object.entries(codes)
    .map(([entity, values]) => `not (entity = '${entity}' and code in (${list(values)}))`)
    .join(' and ')
  await sql
    .raw(`
      alter table field_definition
        drop constraint field_definition_code_not_system,
        add constraint field_definition_code_not_system check (${condition})
    `)
    .execute(db)
}

export async function up(db: Kysely<unknown>): Promise<void> {
  const { rows } = await sql<{ project_id: string; code: string }>`
    select project_id, code from field_definition
    where entity = 'deal' and code in (${sql.join(NEW_DEAL_CODES)})
    order by project_id, code
  `.execute(db)
  if (rows.length > 0) {
    const taken = rows.map((r) => `проект ${r.project_id}, код ${r.code}`).join('; ')
    throw new Error(
      `field_definition_code_not_system: коды ${NEW_DEAL_CODES.join(', ')} становятся системными у сделки, а пользовательские поля с ними уже есть (${taken}) — переименуйте поля и повторите миграцию`,
    )
  }
  await replaceCheck(db, AFTER)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await replaceCheck(db, BEFORE)
}
