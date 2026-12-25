import { type Insertable, Kysely, PostgresDialect, sql, type Updateable } from 'kysely'
import { NO_MIGRATIONS } from 'kysely/migration'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SOURCE_TIMES } from '../migrations/0059_pipedrive_sync_model.ts'
import { createDb, createProject, type Database, setPipedriveMirror, withProject } from './index.ts'
import { createMigrator, migrateToLatest } from './migrate.ts'
import type {
  DealLabelLinkTable,
  DealLabelTable,
  FilterFavoriteTable,
  FilterPinTable,
  NotificationTable,
  SavedFilterTable,
  TaskTable,
  ViewSettingTable,
} from './schema.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Настоящие миграции из packages/db/migrations и row-level security на embedded PostgreSQL.
// owner — суперпользователь, под которым идут миграции (служебный доступ);
// app — отдельная роль входа, член alpi_app: не суперпользователь, без BYPASSRLS, не владелец.

const APP_USER = 'alpi_test_app'
const APP_PASSWORD = 'alpi_test_app'

const migrationNames = [
  '0001_project_isolation',
  '0002_auth',
  '0003_projects',
  '0004_roles',
  '0005_audit',
  '0006_teams',
  '0007_jobs_bulk',
  '0008_pipelines',
  '0009_contacts',
  '0010_deals',
  '0011_products',
  '0012_notes_files',
  '0014_saved_filters',
  '0015_search',
  '0016_fields',
  '0017_field_values',
  '0018_field_filters',
  '0019_api_keys',
  '0020_idempotency',
  '0021_webhook_events',
  '0023_note_api_key_author',
  '0024_webhook_delivery',
  '0025_intake_sources',
  '0026_merge',
  '0027_contact_merge',
  '0028_registration_intake',
  '0029_duplicates',
  '0030_webinar_views',
  '0031_history_operation',
  '0032_history_undo',
  '0033_note_file_trash',
  '0034_note_history_text',
  '0035_exchange_rate',
  '0036_tasks',
  '0037_task_type_starter',
  '0038_notifications',
  '0039_saved_filter_model',
  '0040_deal_touch',
  '0041_task_deal_idx',
  '0042_builtin_filters',
  '0043_deal_stage_entry',
  '0044_starter_filters',
  '0045_view_settings',
  '0046_saved_filter_columns',
  '0047_user_preferences',
  '0048_deal_lost_comment',
  '0049_filter_favorite_all',
  '0050_deal_labels',
  '0051_note_pinned',
  '0053_record_owner',
  '0054_deal_lost_field_codes',
  '0056_view_setting_kanban_view',
  '0057_note_html',
  '0058_view_setting_list_columns',
  '0059_pipedrive_sync_model',
  '0060_pipedrive_issue_version',
  '0061_pipedrive_deal_history',
  '0062_registration_created_idx',
  '0063_idempotency_author_access',
  '0064_sign_in_attempt',
  '0066_merged_tasks',
  '0067_several_open_deals',
  '0068_intake_source_deal_mode',
  '0069_external_link_record_idx',
  '0070_pipedrive_pipeline_skip',
  '0071_task_note_length',
  '0072_task_without_date',
  '0073_lost_without_reason',
  '0074_seven_card_fields',
  '0075_phones_as_entered',
  '0076_team_without_lead',
  '0077_deal_without_contact',
  '0078_line_discount_tax_comment',
  '0079_fields_from_pipedrive',
  '0080_deal_created_at_editable',
  '0081_intake_source_settings',
  '0082_several_teams',
  '0083_webinar_views_of_contact',
  '0084_sign_in_reset_notice',
  '0085_morning_reminder',
  '0086_file_api_key_author',
  '0087_note_edited',
  '0088_value_lists',
  '0089_required_system_fields',
  '0090_deal_pipeline_owner_index',
  '0091_next_task_window',
  '0092_personal_time_zone',
  '0093_intake_deal_targets',
  '0094_file_task',
  '0095_more_required_fields',
  '0096_project_currencies',
  '0097_product_prices',
  '0098_exchange_rate_currencies',
  '0099_intake_money_field_currency',
]

/**
 * Ключи значков типа задачи, которые пускает task_type_icon_values (0036_tasks). Тот же список —
 * TASK_TYPE_ICONS в packages/shared/src/tasks: @alpi/db от @alpi/shared не зависит, поэтому список
 * повторён здесь и сверяется с проверкой таблицы.
 */
const TASK_TYPE_ICON_KEYS = [
  'call',
  'meeting',
  'task',
  'deadline',
  'email',
  'lunch',
  'bell',
  'tool',
  'finish',
  'suitcase',
  'bubble',
  'linegraph',
]

/**
 * Ключи цветов метки сделки, которые пускает deal_label_color_values (0050_deal_labels). Тот же
 * список — DEAL_LABEL_COLORS в packages/shared/src/deal-labels.ts: @alpi/db от @alpi/shared не
 * зависит, поэтому список повторён здесь и сверяется с проверкой таблицы.
 */
const DEAL_LABEL_COLOR_KEYS = ['green', 'blue', 'red', 'yellow', 'orange', 'purple', 'pink', 'gray']

/**
 * Значения task.priority и task.busy — как TASK_PRIORITIES, TASK_BUSY_VALUES; начальные коды
 * справочника результатов (0088_value_lists) — как STARTER_VALUES.taskResults.
 */
const TASK_PRIORITY_KEYS = ['low', 'medium', 'high']
const TASK_BUSY_KEYS = ['busy', 'free']
const TASK_RESULT_KEYS = [
  'connected',
  'voicemail',
  'no_answer',
  'completed',
  'rescheduled',
  'no_show',
  'cancelled',
]

const tablesOfMigration = [
  'project',
  'project_member',
  'external_link',
  // 0002_auth — таблицы Better Auth
  'user',
  'session',
  'account',
  'verification',
  'two_factor',
  'rate_limit',
  // 0004_roles
  'role',
  // 0005_audit
  'audit_log',
  'system_audit_log',
  // 0006_teams
  'team',
  // 0082_several_teams
  'team_member',
  // 0007_jobs_bulk (таблицы pg-boss — в своей схеме pgboss, не здесь)
  'bulk_job',
  'bulk_job_error',
  // 0008_pipelines
  'pipeline',
  'stage',
  'lost_reason_group',
  'lost_reason',
  // 0009_contacts
  'organization',
  'contact',
  'contact_phone',
  'contact_email',
  'change_log',
  // 0010_deals
  'deal',
  'deal_participant',
  // 0011_products
  'product',
  'deal_product',
  // 0012_notes_files
  'note',
  'file',
  // 0014_saved_filters
  'saved_filter',
  // 0016_fields (и колонка custom у deal, contact, organization)
  'field_group',
  'field_definition',
  'field_pipeline',
  'field_required_stage',
  'field_option',
  // 0018_field_filters
  'custom_value',
  'pipeline_card_field',
  // 0089_required_system_fields
  'system_field_required_stage',
  // 0019_api_keys
  'api_key',
  // 0020_idempotency
  'idempotency_record',
  // 0021_webhook_events
  'webhook_event',
  // 0024_webhook_delivery
  'webhook_endpoint',
  'webhook_delivery',
  'webhook_delivery_attempt',
  // 0025_intake_sources
  'intake_source',
  // 0026_merge
  'merge_record',
  'merge_moved_item',
  // 0028_registration_intake
  'registration',
  'intake_event',
  'inbound_request',
  // 0029_duplicates
  'duplicate_pair',
  'not_duplicate',
  // 0031_history_operation
  'history_operation',
  'history_operation_created',
  'history_operation_record',
  // 0032_history_undo
  'history_undo_item',
  // 0035_exchange_rate
  'exchange_rate',
  // 0036_tasks
  'task_type',
  'task',
  'task_contact',
  // 0038_notifications
  'notification',
  'notification_setting',
  // 0039_saved_filter_model
  'filter_favorite',
  'filter_pin',
  // 0043_deal_stage_entry
  'deal_stage_entry',
  // 0045_view_settings
  'view_setting',
  // 0047_user_preferences
  'user_preference',
  // 0050_deal_labels
  'deal_label',
  'deal_label_link',
  // 0059_pipedrive_sync_model
  'pipedrive_route',
  'pipedrive_cursor',
  'pipedrive_inbox',
  'pipedrive_issue',
  'pipedrive_unmapped',
  // 0064_sign_in_attempt
  'sign_in_attempt',
  'known_device',
  // 0070_pipedrive_pipeline_skip
  'pipedrive_pipeline_skip',
  // 0073_lost_without_reason
  'project_setting',
  // 0081_intake_source_settings
  'intake_source_field',
  // 0083_webinar_views_of_contact
  'webinar_view',
  // 0084_sign_in_reset_notice
  'accepted_code',
  // 0088_value_lists
  'task_result',
  'contact_language',
  // 0096_project_currencies
  'project_currency',
  // 0097_product_prices
  'product_price',
]

describe('схема и изоляция проектов', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>
  let projectA: string
  let projectB: string

  beforeAll(async () => {
    testDb = await startTestDatabase()
    owner = createDb(testDb.connectionString)
    await migrateToLatest(owner)

    await sql`create role ${sql.id(APP_USER)} login password ${sql.lit(APP_PASSWORD)} in role alpi_app`.execute(
      owner,
    )
    const url = new URL(testDb.connectionString)
    url.username = APP_USER
    url.password = APP_PASSWORD
    // Одно соединение в пуле: проверки «после withProject» идут по тому же соединению,
    // на котором проект был выставлен.
    const pool = new pg.Pool({ connectionString: url.href, max: 1 })
    // Как в createDb (index.ts): ошибка, пришедшая событием на соединение (например, 57P01 при
    // остановке базы), без обработчика стала бы необработанной ошибкой процесса, и Vitest
    // выходил с кодом 1 при всех зелёных тестах (тикет crm-filters/26).
    const onConnectionError = (error: Error) => {
      console.warn(`PostgreSQL оборвал соединение роли приложения: ${error.message}`)
    }
    pool.on('error', onConnectionError)
    pool.on('connect', (client) => client.on('error', onConnectionError))
    app = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })

    const projects = await owner
      .insertInto('project')
      .values([
        { code: 'alpi', name: 'ALPI' },
        { code: 'franch', name: 'Франч' },
      ])
      .returning(['id', 'code'])
      .execute()
    projectA = projects.find((p) => p.code === 'alpi')?.id ?? ''
    projectB = projects.find((p) => p.code === 'franch')?.id ?? ''

    await owner
      .insertInto('external_link')
      .values([
        {
          project_id: projectA,
          entity_type: 'deal',
          entity_id: 'a1',
          source: 'pipedrive',
          external_id: '1',
        },
        {
          project_id: projectA,
          entity_type: 'deal',
          entity_id: 'a2',
          source: 'pipedrive',
          external_id: '2',
        },
        {
          project_id: projectB,
          entity_type: 'deal',
          entity_id: 'b1',
          source: 'pipedrive',
          external_id: '1',
        },
      ])
      .execute()
    // project_member.user_id ссылается на учётную запись.
    await owner
      .insertInto('user')
      .values([
        { id: 'user-1', name: 'Перший', email: 'user-1@example.test' },
        { id: 'user-2', name: 'Другий', email: 'user-2@example.test' },
      ])
      .execute()
    await owner
      .insertInto('project_member')
      .values([
        { project_id: projectA, user_id: 'user-1', role_id: adminRoleOf(projectA) },
        { project_id: projectB, user_id: 'user-1', role_id: adminRoleOf(projectB) },
        { project_id: projectB, user_id: 'user-2', role_id: adminRoleOf(projectB) },
      ])
      .execute()
  })

  /** Роль администратора проекта (шаблон, созданный вместе с проектом) — подзапросом. */
  function adminRoleOf(projectId: string) {
    return owner
      .selectFrom('role')
      .select('id')
      .where('project_id', '=', projectId)
      .where('is_admin', '=', true)
  }

  afterAll(async () => {
    await app?.destroy()
    // pg-pool завершает end() раньше, чем соединения на деле закрыты (index.js, _remove): база,
    // остановленная сразу, оборвала бы живое соединение с 57P01. Ждём, пока соединения роли
    // приложения не уйдут с сервера.
    try {
      if (owner) await appConnectionsClosed(owner)
    } finally {
      await owner?.destroy()
      await testDb?.stop()
    }
  })

  /** Ждёт, пока на сервере не останется соединений роли приложения; не дольше 10 с. */
  async function appConnectionsClosed(db: Kysely<Database>) {
    const deadline = Date.now() + 10_000
    for (;;) {
      const { rows } = await sql<{ open: number }>`
        select count(*)::int as open from pg_stat_activity where usename = ${APP_USER}
      `.execute(db)
      const open = rows[0]?.open ?? 0
      if (open === 0) return
      if (Date.now() > deadline) {
        throw new Error(`соединения роли ${APP_USER} не закрылись за 10 с (открыто: ${open})`)
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  describe('миграции из packages/db/migrations', () => {
    it('применены на чистую базу: таблицы есть, миграция записана', async () => {
      const applied = await sql<{ name: string }>`select name from kysely_migration`.execute(owner)
      expect(applied.rows.map((r) => r.name)).toEqual(migrationNames)
      expect(await existingTables(owner)).toEqual([...tablesOfMigration].sort())
    })

    it('откатываются до пустой схемы и применяются заново', async () => {
      // Откат на отдельной базе того же кластера, чтобы не трогать данные остальных тестов.
      await sql`create database rollback_check`.execute(owner)
      const url = new URL(testDb.connectionString)
      url.pathname = '/rollback_check'
      const scratch = createDb(url.href)
      try {
        await migrateToLatest(scratch)
        expect(await existingTables(scratch)).toEqual([...tablesOfMigration].sort())
        expect(await pgBossVersion(scratch)).toBeGreaterThan(0)

        const down = await createMigrator(scratch).migrateTo(NO_MIGRATIONS)
        expect(down.error).toBeUndefined()
        expect(down.results?.map((r) => [r.migrationName, r.direction, r.status])).toEqual(
          [...migrationNames].reverse().map((name) => [name, 'Down', 'Success']),
        )
        expect(await existingTables(scratch)).toEqual([])
        expect(await pgBossVersion(scratch)).toBeNull()

        const again = await migrateToLatest(scratch)
        expect(again.map((r) => [r.migrationName, r.status])).toEqual(
          migrationNames.map((name) => [name, 'Success']),
        )
        expect(await existingTables(scratch)).toEqual([...tablesOfMigration].sort())
        expect(await pgBossVersion(scratch)).toBeGreaterThan(0)
      } finally {
        await scratch.destroy()
      }
    })

    it('откат 0023_note_api_key_author удаляет только заметки ключей, заметки пользователей остаются', async () => {
      await sql`create database rollback_0023_check`.execute(owner)
      const url = new URL(testDb.connectionString)
      url.pathname = '/rollback_0023_check'
      const scratch = createDb(url.href)
      try {
        await migrateToLatest(scratch)
        await scratch
          .insertInto('user')
          .values({ id: 'author', name: 'Автор', email: 'author@example.test' })
          .execute()
        // Два проекта: в каждом контакт, заметка пользователя и заметка ключа.
        const kept: string[] = []
        const removed: string[] = []
        for (const [n, code] of ['alpi', 'franch'].entries()) {
          const { id: projectId } = await scratch
            .insertInto('project')
            .values({ code, name: code })
            .returning('id')
            .executeTakeFirstOrThrow()
          const { id: apiKeyId } = await scratch
            .insertInto('api_key')
            .values({
              project_id: projectId,
              name: `Ключ ${n}`,
              secret_hash: String(n).repeat(64),
              secret_prefix: `prefix0${n}`,
              created_by: 'author',
            })
            .returning('id')
            .executeTakeFirstOrThrow()
          const { id: contactId } = await scratch
            .insertInto('contact')
            .values({
              project_id: projectId,
              first_name: 'Вигадана',
              created_by_api_key_id: apiKeyId,
            })
            .returning('id')
            .executeTakeFirstOrThrow()
          const note = (author: { author_id: string } | { author_api_key_id: string }) =>
            scratch
              .insertInto('note')
              .values({ project_id: projectId, contact_id: contactId, text: 'Нотатка', ...author })
              .returning('id')
              .executeTakeFirstOrThrow()
          kept.push((await note({ author_id: 'author' })).id)
          removed.push((await note({ author_api_key_id: apiKeyId })).id)
        }

        // Откат до 0021: сначала 0092–0024 (личный часовой пояс, окно следующей задачи, индекс сделок по воронке, обязательные системные поля, справочники результатов задач и языков, правка чужой заметки, ключ — автор файла, утреннее напоминание, уведомление о сбросе входа, просмотры вебинара у клиента, настройка источника заявок, правка даты создания сделки, поля из Pipedrive, скидка и налог строки товара, сделка без контакта, задачи без даты, модель синхронизации с Pipedrive, колонки списков, заметки с форматированием, воронка и выбор канбана, коды полей проигрыша, владелец записи, закреплённые заметки, метки сделок, «Усі» в «Обране», поля проигрыша, личные настройки, столбцы фильтров,
        // настройки вида, стартовые фильтры, история этапов, встроенные фильтры, индекс задач сделки,
        // «Час оновлення», модель фильтров,
        // уведомления, стартовые типы и задачи, курсы НБУ,
        // история и корзина заметок, просмотры, дубли, приём регистраций, слияния, источники,
        // доставка событий — данных в них нет), затем 0023.
        const down = await createMigrator(scratch).migrateTo('0021_webhook_events')
        expect(down.error).toBeUndefined()
        expect(down.results?.map((r) => [r.migrationName, r.direction, r.status])).toEqual([
          ['0099_intake_money_field_currency', 'Down', 'Success'],
          ['0098_exchange_rate_currencies', 'Down', 'Success'],
          ['0097_product_prices', 'Down', 'Success'],
          ['0096_project_currencies', 'Down', 'Success'],
          ['0095_more_required_fields', 'Down', 'Success'],
          ['0094_file_task', 'Down', 'Success'],
          ['0093_intake_deal_targets', 'Down', 'Success'],
          ['0092_personal_time_zone', 'Down', 'Success'],
          ['0091_next_task_window', 'Down', 'Success'],
          ['0090_deal_pipeline_owner_index', 'Down', 'Success'],
          ['0089_required_system_fields', 'Down', 'Success'],
          ['0088_value_lists', 'Down', 'Success'],
          ['0087_note_edited', 'Down', 'Success'],
          ['0086_file_api_key_author', 'Down', 'Success'],
          ['0085_morning_reminder', 'Down', 'Success'],
          ['0084_sign_in_reset_notice', 'Down', 'Success'],
          ['0083_webinar_views_of_contact', 'Down', 'Success'],
          ['0082_several_teams', 'Down', 'Success'],
          ['0081_intake_source_settings', 'Down', 'Success'],
          ['0080_deal_created_at_editable', 'Down', 'Success'],
          ['0079_fields_from_pipedrive', 'Down', 'Success'],
          ['0078_line_discount_tax_comment', 'Down', 'Success'],
          ['0077_deal_without_contact', 'Down', 'Success'],
          ['0076_team_without_lead', 'Down', 'Success'],
          ['0075_phones_as_entered', 'Down', 'Success'],
          ['0074_seven_card_fields', 'Down', 'Success'],
          ['0073_lost_without_reason', 'Down', 'Success'],
          ['0072_task_without_date', 'Down', 'Success'],
          ['0071_task_note_length', 'Down', 'Success'],
          ['0070_pipedrive_pipeline_skip', 'Down', 'Success'],
          ['0069_external_link_record_idx', 'Down', 'Success'],
          ['0068_intake_source_deal_mode', 'Down', 'Success'],
          ['0067_several_open_deals', 'Down', 'Success'],
          ['0066_merged_tasks', 'Down', 'Success'],
          ['0064_sign_in_attempt', 'Down', 'Success'],
          ['0063_idempotency_author_access', 'Down', 'Success'],
          ['0062_registration_created_idx', 'Down', 'Success'],
          ['0061_pipedrive_deal_history', 'Down', 'Success'],
          ['0060_pipedrive_issue_version', 'Down', 'Success'],
          ['0059_pipedrive_sync_model', 'Down', 'Success'],
          ['0058_view_setting_list_columns', 'Down', 'Success'],
          ['0057_note_html', 'Down', 'Success'],
          ['0056_view_setting_kanban_view', 'Down', 'Success'],
          ['0054_deal_lost_field_codes', 'Down', 'Success'],
          ['0053_record_owner', 'Down', 'Success'],
          ['0051_note_pinned', 'Down', 'Success'],
          ['0050_deal_labels', 'Down', 'Success'],
          ['0049_filter_favorite_all', 'Down', 'Success'],
          ['0048_deal_lost_comment', 'Down', 'Success'],
          ['0047_user_preferences', 'Down', 'Success'],
          ['0046_saved_filter_columns', 'Down', 'Success'],
          ['0045_view_settings', 'Down', 'Success'],
          ['0044_starter_filters', 'Down', 'Success'],
          ['0043_deal_stage_entry', 'Down', 'Success'],
          ['0042_builtin_filters', 'Down', 'Success'],
          ['0041_task_deal_idx', 'Down', 'Success'],
          ['0040_deal_touch', 'Down', 'Success'],
          ['0039_saved_filter_model', 'Down', 'Success'],
          ['0038_notifications', 'Down', 'Success'],
          ['0037_task_type_starter', 'Down', 'Success'],
          ['0036_tasks', 'Down', 'Success'],
          ['0035_exchange_rate', 'Down', 'Success'],
          ['0034_note_history_text', 'Down', 'Success'],
          ['0033_note_file_trash', 'Down', 'Success'],
          ['0032_history_undo', 'Down', 'Success'],
          ['0031_history_operation', 'Down', 'Success'],
          ['0030_webinar_views', 'Down', 'Success'],
          ['0029_duplicates', 'Down', 'Success'],
          ['0028_registration_intake', 'Down', 'Success'],
          ['0027_contact_merge', 'Down', 'Success'],
          ['0026_merge', 'Down', 'Success'],
          ['0025_intake_sources', 'Down', 'Success'],
          ['0024_webhook_delivery', 'Down', 'Success'],
          ['0023_note_api_key_author', 'Down', 'Success'],
        ])

        const notes = await sql<{ id: string; author_id: string }>`
          select id, author_id from note order by id
        `.execute(scratch)
        expect(notes.rows).toEqual([...kept].sort().map((id) => ({ id, author_id: 'author' })))
        expect(removed).toHaveLength(2)
        // Контакты, созданные ключом, откат не трогает — пропадает только колонка создателя-ключа.
        const contacts = await sql<{ count: string }>`select count(*) from contact`.execute(scratch)
        expect(contacts.rows[0]?.count).toBe('2')

        // База, где 0023 уже применена (как рабочая до этой ветки), принимает 0024 следом:
        // мигратор идёт строго по порядку, номер меньше 0023 он бы отклонил.
        const to0023 = await createMigrator(scratch).migrateTo('0023_note_api_key_author')
        expect(to0023.error).toBeUndefined()
        const latest = await migrateToLatest(scratch)
        expect(latest.map((r) => [r.migrationName, r.status])).toEqual([
          ['0024_webhook_delivery', 'Success'],
          ['0025_intake_sources', 'Success'],
          ['0026_merge', 'Success'],
          ['0027_contact_merge', 'Success'],
          ['0028_registration_intake', 'Success'],
          ['0029_duplicates', 'Success'],
          ['0030_webinar_views', 'Success'],
          ['0031_history_operation', 'Success'],
          ['0032_history_undo', 'Success'],
          ['0033_note_file_trash', 'Success'],
          ['0034_note_history_text', 'Success'],
          ['0035_exchange_rate', 'Success'],
          ['0036_tasks', 'Success'],
          ['0037_task_type_starter', 'Success'],
          ['0038_notifications', 'Success'],
          ['0039_saved_filter_model', 'Success'],
          ['0040_deal_touch', 'Success'],
          ['0041_task_deal_idx', 'Success'],
          ['0042_builtin_filters', 'Success'],
          ['0043_deal_stage_entry', 'Success'],
          ['0044_starter_filters', 'Success'],
          ['0045_view_settings', 'Success'],
          ['0046_saved_filter_columns', 'Success'],
          ['0047_user_preferences', 'Success'],
          ['0048_deal_lost_comment', 'Success'],
          ['0049_filter_favorite_all', 'Success'],
          ['0050_deal_labels', 'Success'],
          ['0051_note_pinned', 'Success'],
          ['0053_record_owner', 'Success'],
          ['0054_deal_lost_field_codes', 'Success'],
          ['0056_view_setting_kanban_view', 'Success'],
          ['0057_note_html', 'Success'],
          ['0058_view_setting_list_columns', 'Success'],
          ['0059_pipedrive_sync_model', 'Success'],
          ['0060_pipedrive_issue_version', 'Success'],
          ['0061_pipedrive_deal_history', 'Success'],
          ['0062_registration_created_idx', 'Success'],
          ['0063_idempotency_author_access', 'Success'],
          ['0064_sign_in_attempt', 'Success'],
          ['0066_merged_tasks', 'Success'],
          ['0067_several_open_deals', 'Success'],
          ['0068_intake_source_deal_mode', 'Success'],
          ['0069_external_link_record_idx', 'Success'],
          ['0070_pipedrive_pipeline_skip', 'Success'],
          ['0071_task_note_length', 'Success'],
          ['0072_task_without_date', 'Success'],
          ['0073_lost_without_reason', 'Success'],
          ['0074_seven_card_fields', 'Success'],
          ['0075_phones_as_entered', 'Success'],
          ['0076_team_without_lead', 'Success'],
          ['0077_deal_without_contact', 'Success'],
          ['0078_line_discount_tax_comment', 'Success'],
          ['0079_fields_from_pipedrive', 'Success'],
          ['0080_deal_created_at_editable', 'Success'],
          ['0081_intake_source_settings', 'Success'],
          ['0082_several_teams', 'Success'],
          ['0083_webinar_views_of_contact', 'Success'],
          ['0084_sign_in_reset_notice', 'Success'],
          ['0085_morning_reminder', 'Success'],
          ['0086_file_api_key_author', 'Success'],
          ['0087_note_edited', 'Success'],
          ['0088_value_lists', 'Success'],
          ['0089_required_system_fields', 'Success'],
          ['0090_deal_pipeline_owner_index', 'Success'],
          ['0091_next_task_window', 'Success'],
          ['0092_personal_time_zone', 'Success'],
          ['0093_intake_deal_targets', 'Success'],
          ['0094_file_task', 'Success'],
          ['0095_more_required_fields', 'Success'],
          ['0096_project_currencies', 'Success'],
          ['0097_product_prices', 'Success'],
          ['0098_exchange_rate_currencies', 'Success'],
          ['0099_intake_money_field_currency', 'Success'],
        ])
      } finally {
        await scratch.destroy()
      }
    })

    it('external_link уникальна по (проект, тип, источник, внешний id)', async () => {
      await expect(
        owner
          .insertInto('external_link')
          .values({
            project_id: projectA,
            entity_type: 'deal',
            entity_id: 'a3',
            source: 'pipedrive',
            external_id: '1',
          })
          .execute(),
      ).rejects.toThrow(/duplicate key value violates unique constraint/)
    })

    it('участник проекта — только существующая учётная запись', async () => {
      await expect(
        owner
          .insertInto('project_member')
          .values({ project_id: projectA, user_id: 'no-such-user', role_id: adminRoleOf(projectA) })
          .execute(),
      ).rejects.toThrow(/project_member_user_id_fkey/)
    })
  })

  describe('row-level security', () => {
    it('select * from external_link без where внутри withProject(A) возвращает только строки A', async () => {
      const rows = await withProject(app, projectA, (trx) =>
        trx.selectFrom('external_link').selectAll().execute(),
      )
      expect(rows.map((r) => r.entity_id).sort()).toEqual(['a1', 'a2'])
      expect(rows.every((r) => r.project_id === projectA)).toBe(true)

      const raw = await withProject(app, projectB, (trx) =>
        sql<{ entity_id: string }>`select * from external_link`.execute(trx),
      )
      expect(raw.rows.map((r) => r.entity_id)).toEqual(['b1'])
    })

    it('project_member внутри withProject видит только участников своего проекта', async () => {
      const rows = await withProject(app, projectB, (trx) =>
        trx.selectFrom('project_member').select(['user_id', 'project_id']).execute(),
      )
      expect(rows.map((r) => r.user_id).sort()).toEqual(['user-1', 'user-2'])
      expect(rows.every((r) => r.project_id === projectB)).toBe(true)
    })

    it('без выставленного проекта — ноль строк, в том числе после конца транзакции withProject', async () => {
      expect(await app.selectFrom('external_link').selectAll().execute()).toEqual([])

      await withProject(app, projectA, (trx) =>
        trx.selectFrom('external_link').selectAll().execute(),
      )
      // То же соединение (пул из одного): значение было локальным для транзакции.
      expect(await app.selectFrom('external_link').selectAll().execute()).toEqual([])
      expect(await app.selectFrom('project_member').selectAll().execute()).toEqual([])
    })

    it('внутри withProject(A) нельзя записать или перенести строку в проект B', async () => {
      await expect(
        withProject(app, projectA, (trx) =>
          trx
            .insertInto('external_link')
            .values({
              project_id: projectB,
              entity_type: 'deal',
              entity_id: 'x',
              source: 'bitrix',
              external_id: '99',
            })
            .execute(),
        ),
      ).rejects.toThrow(/row-level security/)

      await expect(
        withProject(app, projectA, (trx) =>
          trx.updateTable('external_link').set({ project_id: projectB }).execute(),
        ),
      ).rejects.toThrow(/row-level security/)

      // Чужие строки для update и delete невидимы: ничего не изменено.
      const deleted = await withProject(app, projectA, (trx) =>
        trx.deleteFrom('external_link').where('project_id', '=', projectB).executeTakeFirst(),
      )
      expect(deleted.numDeletedRows).toBe(0n)
      const all = await owner.selectFrom('external_link').select('entity_id').execute()
      expect(all.map((r) => r.entity_id).sort()).toEqual(['a1', 'a2', 'b1'])
    })

    it('служебная роль (владелец, под ней идут миграции) видит строки всех проектов', async () => {
      const rows = await owner.selectFrom('external_link').select('project_id').execute()
      expect(new Set(rows.map((r) => r.project_id))).toEqual(new Set([projectA, projectB]))
    })

    it('каждая таблица с project_id под RLS и с политикой', async () => {
      const { rows } = await sql<{ table: string; rls: boolean; policies: number }>`
        select c.relname as table, c.relrowsecurity as rls,
          (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r'
          and exists (
            select from pg_attribute a
            where a.attrelid = c.oid and a.attname = 'project_id' and not a.attisdropped
          )
        order by c.relname
      `.execute(owner)
      expect(rows).toEqual([
        { table: 'api_key', rls: true, policies: 1 },
        { table: 'audit_log', rls: true, policies: 1 },
        { table: 'bulk_job', rls: true, policies: 1 },
        { table: 'bulk_job_error', rls: true, policies: 1 },
        { table: 'change_log', rls: true, policies: 1 },
        { table: 'contact', rls: true, policies: 1 },
        { table: 'contact_email', rls: true, policies: 1 },
        { table: 'contact_language', rls: true, policies: 1 },
        { table: 'contact_phone', rls: true, policies: 1 },
        { table: 'custom_value', rls: true, policies: 1 },
        { table: 'deal', rls: true, policies: 1 },
        { table: 'deal_label', rls: true, policies: 1 },
        { table: 'deal_label_link', rls: true, policies: 1 },
        { table: 'deal_participant', rls: true, policies: 1 },
        { table: 'deal_product', rls: true, policies: 1 },
        { table: 'deal_stage_entry', rls: true, policies: 1 },
        { table: 'duplicate_pair', rls: true, policies: 1 },
        { table: 'external_link', rls: true, policies: 1 },
        { table: 'field_definition', rls: true, policies: 1 },
        { table: 'field_group', rls: true, policies: 1 },
        { table: 'field_option', rls: true, policies: 1 },
        { table: 'field_pipeline', rls: true, policies: 1 },
        { table: 'field_required_stage', rls: true, policies: 1 },
        { table: 'file', rls: true, policies: 1 },
        { table: 'filter_favorite', rls: true, policies: 1 },
        { table: 'filter_pin', rls: true, policies: 1 },
        { table: 'history_operation', rls: true, policies: 1 },
        { table: 'history_operation_created', rls: true, policies: 1 },
        { table: 'history_operation_record', rls: true, policies: 1 },
        { table: 'history_undo_item', rls: true, policies: 1 },
        { table: 'idempotency_record', rls: true, policies: 1 },
        { table: 'inbound_request', rls: true, policies: 1 },
        { table: 'intake_event', rls: true, policies: 1 },
        { table: 'intake_source', rls: true, policies: 1 },
        { table: 'intake_source_field', rls: true, policies: 1 },
        { table: 'lost_reason', rls: true, policies: 1 },
        { table: 'lost_reason_group', rls: true, policies: 1 },
        { table: 'merge_moved_item', rls: true, policies: 1 },
        { table: 'merge_record', rls: true, policies: 1 },
        { table: 'not_duplicate', rls: true, policies: 1 },
        { table: 'note', rls: true, policies: 1 },
        { table: 'notification', rls: true, policies: 1 },
        { table: 'notification_setting', rls: true, policies: 1 },
        { table: 'organization', rls: true, policies: 1 },
        { table: 'pipedrive_issue', rls: true, policies: 1 },
        // Таблица аккаунта (0059): project_id — куда ведёт маршрут воронки Pipedrive, а не
        // принадлежность строки проекту; маршрут читается до выбора проекта.
        { table: 'pipedrive_route', rls: false, policies: 0 },
        { table: 'pipedrive_unmapped', rls: true, policies: 1 },
        { table: 'pipeline', rls: true, policies: 1 },
        { table: 'pipeline_card_field', rls: true, policies: 1 },
        { table: 'product', rls: true, policies: 1 },
        { table: 'product_price', rls: true, policies: 1 },
        { table: 'project_currency', rls: true, policies: 1 },
        { table: 'project_member', rls: true, policies: 1 },
        { table: 'project_setting', rls: true, policies: 1 },
        { table: 'registration', rls: true, policies: 1 },
        { table: 'role', rls: true, policies: 1 },
        { table: 'saved_filter', rls: true, policies: 1 },
        { table: 'stage', rls: true, policies: 1 },
        { table: 'system_field_required_stage', rls: true, policies: 1 },
        { table: 'task', rls: true, policies: 1 },
        { table: 'task_contact', rls: true, policies: 1 },
        { table: 'task_result', rls: true, policies: 1 },
        { table: 'task_type', rls: true, policies: 1 },
        { table: 'team', rls: true, policies: 1 },
        { table: 'team_member', rls: true, policies: 1 },
        { table: 'view_setting', rls: true, policies: 1 },
        { table: 'webhook_delivery', rls: true, policies: 1 },
        { table: 'webhook_delivery_attempt', rls: true, policies: 1 },
        { table: 'webhook_endpoint', rls: true, policies: 1 },
        { table: 'webhook_event', rls: true, policies: 1 },
        { table: 'webinar_view', rls: true, policies: 1 },
      ])
    })

    it('withProject отказывает при id проекта не в формате uuid', async () => {
      await expect(withProject(app, 'alpi', async () => 1)).rejects.toThrow(/uuid/)
    })
  })

  // Представления *_search (0015_search) выполняются с правами владельца таблиц, и политика
  // RLS на них не действует: проект ограничивает только условие в самом представлении.
  describe('представления поиска *_search для роли приложения', () => {
    /** Для каждого представления — id, которые оно должно отдать в проекте. */
    type SearchIds = Record<string, string[]>
    const seeded = new Map<string, SearchIds>()

    /** По одной строке в каждую таблицу поиска проекта; текст одинаков у обоих проектов. */
    async function seedSearchRows(projectId: string): Promise<SearchIds> {
      const organization = await owner
        .insertInto('organization')
        .values({ project_id: projectId, name: 'Поиск Тов' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const contact = await owner
        .insertInto('contact')
        .values({ project_id: projectId, first_name: 'Поиск', last_name: 'Тестовий' })
        .returning('id')
        .executeTakeFirstOrThrow()
      await owner
        .insertInto('contact_phone')
        .values({
          project_id: projectId,
          contact_id: contact.id,
          phone: '050 111 22 33',
          phone_key: '+380501112233',
          label: 'робочий',
        })
        .execute()
      await owner
        .insertInto('contact_email')
        .values({ project_id: projectId, contact_id: contact.id, email: 'poshuk@example.test' })
        .execute()
      const pipeline = await owner
        .insertInto('pipeline')
        .values({ project_id: projectId, code: 'search_iso', name: 'Пошук', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const stage = await owner
        .insertInto('stage')
        .values({ project_id: projectId, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const deal = await owner
        .insertInto('deal')
        .values({
          project_id: projectId,
          title: 'Поиск сделка',
          pipeline_id: pipeline.id,
          stage_id: stage.id,
          primary_contact_id: contact.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      return {
        contact_email_search: [contact.id],
        contact_phone_search: [contact.id],
        contact_search: [contact.id],
        deal_search: [deal.id],
        organization_search: [organization.id],
      }
    }

    /** id из представления под ролью приложения (внутри withProject или без проекта). */
    async function idsOf(view: string, projectId: string | null): Promise<string[]> {
      const query = (db: Kysely<Database>) =>
        sql<{ id: string }>`select id from ${sql.table(view)}`.execute(db)
      const { rows } =
        projectId === null ? await query(app) : await withProject(app, projectId, query)
      return rows.map((r) => r.id).sort()
    }

    beforeAll(async () => {
      seeded.set(projectA, await seedSearchRows(projectA))
      seeded.set(projectB, await seedSearchRows(projectB))
    })

    it('в схеме ровно эти представления поиска — каждое проверено ниже', async () => {
      const { rows } = await sql<{ viewname: string }>`
        select viewname from pg_views
        where schemaname = 'public' and viewname like '%\\_search'
        order by viewname
      `.execute(owner)
      expect(rows.map((r) => r.viewname)).toEqual(Object.keys(seeded.get(projectA) ?? {}).sort())
    })

    it('внутри withProject(A) каждое отдаёт только строки A, внутри withProject(B) — только B', async () => {
      for (const project of [projectA, projectB]) {
        for (const [view, ids] of Object.entries(seeded.get(project) ?? {})) {
          expect({ view, ids: await idsOf(view, project) }).toEqual({ view, ids: [...ids].sort() })
        }
      }
    })

    it('без выставленного app.project_id каждое отдаёт ноль строк', async () => {
      for (const view of Object.keys(seeded.get(projectA) ?? {})) {
        expect({ view, ids: await idsOf(view, null) }).toEqual({ view, ids: [] })
      }
    })
  })

  // Конструктор полей (0016_fields): группы, описания, видимость, правила и варианты.
  describe('таблицы конструктора полей для роли приложения', () => {
    const fieldTables = [
      'field_group',
      'field_definition',
      'field_pipeline',
      'field_required_stage',
      'system_field_required_stage',
      'field_option',
    ] as const

    /** По строке в каждую таблицу конструктора проекта; код поля одинаков у обоих проектов. */
    async function seedFields(projectId: string) {
      const pipeline = await owner
        .insertInto('pipeline')
        .values({ project_id: projectId, code: 'fields_iso', name: 'Поля', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const stage = await owner
        .insertInto('stage')
        .values({ project_id: projectId, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const group = await owner
        .insertInto('field_group')
        .values({ project_id: projectId, entity: 'deal', name_uk: 'Основне' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const field = await owner
        .insertInto('field_definition')
        .values({
          project_id: projectId,
          entity: 'deal',
          group_id: group.id,
          code: 'motyv',
          name_uk: 'Мотив',
          type: 'single_option',
          pipeline_visibility: 'selected',
          required: 'stages',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await owner
        .insertInto('field_pipeline')
        .values({ project_id: projectId, field_id: field.id, pipeline_id: pipeline.id })
        .execute()
      await owner
        .insertInto('field_required_stage')
        .values({
          project_id: projectId,
          field_id: field.id,
          pipeline_id: pipeline.id,
          stage_id: stage.id,
        })
        .execute()
      await owner
        .insertInto('system_field_required_stage')
        .values({
          project_id: projectId,
          pipeline_id: pipeline.id,
          field: 'amount',
          stage_id: stage.id,
        })
        .execute()
      await owner
        .insertInto('field_option')
        .values({ project_id: projectId, field_id: field.id, name_uk: 'Перший' })
        .execute()
      return { groupId: group.id }
    }

    let groupOfA = ''

    beforeAll(async () => {
      groupOfA = (await seedFields(projectA)).groupId
      await seedFields(projectB)
    })

    it('select * без where внутри withProject(B) отдаёт только строки B; без проекта — ноль', async () => {
      for (const table of fieldTables) {
        const { rows } = await withProject(app, projectB, (trx) =>
          sql<{ project_id: string }>`select * from ${sql.table(table)}`.execute(trx),
        )
        expect({ table, count: rows.length }).toEqual({ table, count: 1 })
        expect(rows.every((r) => r.project_id === projectB)).toBe(true)
        const outside = await sql`select * from ${sql.table(table)}`.execute(app)
        expect({ table, count: outside.rows.length }).toEqual({ table, count: 0 })
      }
    })

    it('внутри withProject(B) нельзя записать поле в группу проекта A', async () => {
      await expect(
        withProject(app, projectB, (trx) =>
          trx
            .insertInto('field_definition')
            .values({
              project_id: projectB,
              entity: 'deal',
              group_id: groupOfA,
              code: 'chuzhe',
              name_uk: 'Чуже',
              type: 'text',
            })
            .execute(),
        ),
      ).rejects.toThrow(/foreign key/)
      await expect(
        withProject(app, projectB, (trx) =>
          trx
            .insertInto('field_group')
            .values({ project_id: projectA, entity: 'deal', name_uk: 'Чужа' })
            .execute(),
        ),
      ).rejects.toThrow(/row-level security/)
    })
  })

  // Значения полей (0017_field_values): GIN-индекс jsonb_path_ops по custom у сделки, контакта и
  // организации. Поиск по значению идёт индексом, а строки отдаёт таблица со своей политикой.
  describe('индекс значений custom для роли приложения', () => {
    const tables = ['deal', 'contact', 'organization'] as const
    /** id строк с custom {"motyv": "spilne"} по проектам и таблицам. */
    const seeded = new Map<string, Record<(typeof tables)[number], string>>()

    async function seedValues(projectId: string) {
      const custom = JSON.stringify({ motyv: 'spilne' })
      const organization = await owner
        .insertInto('organization')
        .values({ project_id: projectId, name: 'Значення', custom })
        .returning('id')
        .executeTakeFirstOrThrow()
      const contact = await owner
        .insertInto('contact')
        .values({ project_id: projectId, first_name: 'Значення', custom })
        .returning('id')
        .executeTakeFirstOrThrow()
      const pipeline = await owner
        .insertInto('pipeline')
        .values({ project_id: projectId, code: 'values_iso', name: 'Значення', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const stage = await owner
        .insertInto('stage')
        .values({ project_id: projectId, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const deal = await owner
        .insertInto('deal')
        .values({
          project_id: projectId,
          title: 'Значення',
          pipeline_id: pipeline.id,
          stage_id: stage.id,
          primary_contact_id: contact.id,
          custom,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      return { deal: deal.id, contact: contact.id, organization: organization.id }
    }

    beforeAll(async () => {
      seeded.set(projectA, await seedValues(projectA))
      seeded.set(projectB, await seedValues(projectB))
    })

    it('индексы есть: GIN jsonb_path_ops по custom', async () => {
      const { rows } = await sql<{ indexname: string; indexdef: string }>`
        select indexname, indexdef from pg_indexes
        where schemaname = 'public' and indexname like '%_custom_idx' order by indexname
      `.execute(owner)
      expect(rows.map((r) => r.indexname)).toEqual([
        'contact_custom_idx',
        'deal_custom_idx',
        'organization_custom_idx',
      ])
      for (const row of rows) expect(row.indexdef).toMatch(/USING gin \(custom jsonb_path_ops\)/)
    })

    it('поиск по значению (одинаковому у A и B) внутри withProject(B) отдаёт только строку B; без проекта — ноль', async () => {
      for (const table of tables) {
        // Индекс находит строки обоих проектов; отдаёт их таблица, и политика оставляет свои.
        // Оператор @> (jsonb_contains) не LEAKPROOF: под row-level security PostgreSQL проверяет
        // его после условия политики, поэтому план роли приложения здесь не проверяется.
        const search = (trx: Kysely<Database>) =>
          sql<{ id: string }>`
            select id from ${sql.table(table)} where custom @> '{"motyv": "spilne"}'
          `.execute(trx)
        const inB = await withProject(app, projectB, search)
        expect({ table, ids: inB.rows.map((r) => r.id) }).toEqual({
          table,
          ids: [seeded.get(projectB)?.[table]],
        })
        const outside = await app.transaction().execute(search)
        expect({ table, count: outside.rows.length }).toEqual({ table, count: 0 })
      }
    })

    it('custom не принимает не-объект', async () => {
      for (const table of tables) {
        await expect(
          sql`update ${sql.table(table)} set custom = '[1]' where id = ${seeded.get(projectA)?.[table]}`.execute(
            owner,
          ),
          table,
        ).rejects.toThrow(new RegExp(`${table}_custom_object`))
      }
    })
  })

  // Задачи (0036_tasks, тикет crm-tasks/01): типы задач, задачи и люди задачи под RLS; тип,
  // ответственный, сделка, организация, контакт и ключ API — только своего проекта (составные
  // внешние ключи); проверки времени, результата и значений — в самой базе.
  describe('задачи для роли приложения', () => {
    const taskTables = ['task_type', 'task', 'task_contact'] as const

    /** Записи проекта, на которые ссылаются задачи. */
    interface TaskWorld {
      typeId: string
      taskId: string
      dealId: string
      organizationId: string
      contactId: string
      apiKeyId: string
      /** Участник только этого проекта. */
      ownerId: string
    }
    const world = new Map<string, TaskWorld>()
    const of = (projectId: string): TaskWorld => {
      const found = world.get(projectId)
      if (!found) throw new Error('мир задач проекта не создан')
      return found
    }

    /** Тип, сделка, организация, контакт, ключ API, задача и её контакт — служебной ролью. */
    async function seedTasks(projectId: string, ownerId: string, n: number): Promise<TaskWorld> {
      const organization = await owner
        .insertInto('organization')
        .values({ project_id: projectId, name: 'Задачі Тов' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const contact = await owner
        .insertInto('contact')
        .values({ project_id: projectId, first_name: 'Задача', last_name: 'Вигадана' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const pipeline = await owner
        .insertInto('pipeline')
        .values({ project_id: projectId, code: 'tasks_iso', name: 'Задачі', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const stage = await owner
        .insertInto('stage')
        .values({ project_id: projectId, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const deal = await owner
        .insertInto('deal')
        .values({
          project_id: projectId,
          title: 'Угода із задачею',
          pipeline_id: pipeline.id,
          stage_id: stage.id,
          primary_contact_id: contact.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const apiKey = await owner
        .insertInto('api_key')
        .values({
          project_id: projectId,
          name: 'Ключ задач',
          secret_hash: String.fromCharCode(97 + n).repeat(64),
          secret_prefix: `tasks00${n}`,
          created_by: 'user-1',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const type = await owner
        .insertInto('task_type')
        .values({ project_id: projectId, name: 'Звонок 📞', icon: 'call', sort: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const task = await owner
        .insertInto('task')
        .values({
          project_id: projectId,
          type_id: type.id,
          subject: 'Подзвонити',
          start_date: '2026-12-10',
          start_time: '10:00',
          end_date: '2026-12-10',
          end_time: '10:30',
          owner_id: ownerId,
          deal_id: deal.id,
          organization_id: organization.id,
          created_by: 'user-1',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await owner
        .insertInto('task_contact')
        .values({ project_id: projectId, task_id: task.id, contact_id: contact.id })
        .execute()
      return {
        typeId: type.id,
        taskId: task.id,
        dealId: deal.id,
        organizationId: organization.id,
        contactId: contact.id,
        apiKeyId: apiKey.id,
        ownerId,
      }
    }

    beforeAll(async () => {
      // Участник только проекта A (user-1 — в обоих, user-2 — только в B).
      await owner
        .insertInto('user')
        .values({ id: 'task-user-a', name: 'Тільки A', email: 'task-user-a@example.test' })
        .execute()
      await owner
        .insertInto('project_member')
        .values({ project_id: projectA, user_id: 'task-user-a', role_id: adminRoleOf(projectA) })
        .execute()
      world.set(projectA, await seedTasks(projectA, 'task-user-a', 0))
      world.set(projectB, await seedTasks(projectB, 'user-2', 1))
    })

    /** Задача проекта B со своими ссылками; `overrides` меняет поля. */
    function taskOfB(overrides: Partial<Insertable<TaskTable>> = {}): Insertable<TaskTable> {
      const b = of(projectB)
      return {
        project_id: projectB,
        type_id: b.typeId,
        subject: 'Зустріч',
        start_date: '2026-12-11',
        end_date: '2026-12-11',
        owner_id: b.ownerId,
        created_by: 'user-2',
        ...overrides,
      }
    }

    /** Значения, которые пускает проверка `constraint` вида `column in (...)`, по алфавиту. */
    async function checkValues(table: string, constraint: string): Promise<string[]> {
      const { rows } = await sql<{ definition: string }>`
        select pg_get_constraintdef(oid) as definition from pg_constraint
        where conname = ${constraint} and conrelid = ${`public.${table}`}::regclass
      `.execute(owner)
      expect(rows, constraint).toHaveLength(1)
      return [...(rows[0]?.definition ?? '').matchAll(/'([a-z_]+)'::text/g)]
        .map((m) => m[1] ?? '')
        .sort()
    }

    /** Вставка задачи под ролью приложения внутри withProject(B). */
    const insertTaskInB = (overrides: Partial<Insertable<TaskTable>> = {}) =>
      withProject(app, projectB, (trx) =>
        trx.insertInto('task').values(taskOfB(overrides)).returning('id').executeTakeFirstOrThrow(),
      )

    it('select * без where: внутри withProject(A) — только строки A, внутри B — только B, без проекта — ноль', async () => {
      for (const [projectId, other] of [
        [projectA, projectB],
        [projectB, projectA],
      ] as const) {
        for (const table of taskTables) {
          const { rows } = await withProject(app, projectId, (trx) =>
            sql<{ project_id: string }>`select * from ${sql.table(table)}`.execute(trx),
          )
          expect({ table, count: rows.length }).toEqual({ table, count: 1 })
          expect({ table, foreign: rows.filter((r) => r.project_id === other).length }).toEqual({
            table,
            foreign: 0,
          })
        }
      }
      for (const table of taskTables) {
        const outside = await sql`select * from ${sql.table(table)}`.execute(app)
        expect({ table, count: outside.rows.length }).toEqual({ table, count: 0 })
      }
      // Задачу A по её id в контексте B не найти.
      const byId = await withProject(app, projectB, (trx) =>
        trx.selectFrom('task').select('id').where('id', '=', of(projectA).taskId).execute(),
      )
      expect(byId).toEqual([])
    })

    it('внутри withProject(B) задача с типом, ответственным, сделкой, организацией или ключом проекта A — отказ базы', async () => {
      const a = of(projectA)
      const cases: [Partial<Insertable<TaskTable>>, string][] = [
        [{ type_id: a.typeId }, 'task_type_fkey'],
        [{ owner_id: a.ownerId }, 'task_owner_fkey'],
        [{ deal_id: a.dealId }, 'task_deal_fkey'],
        [{ organization_id: a.organizationId }, 'task_organization_fkey'],
        [{ created_by: null, api_key_id: a.apiKeyId }, 'task_api_key_fkey'],
      ]
      for (const [overrides, constraint] of cases) {
        await expect(insertTaskInB(overrides), constraint).rejects.toThrow(
          new RegExp(`violates foreign key constraint "${constraint}"`),
        )
      }
      // Те же поля из своего проекта принимаются.
      const b = of(projectB)
      await expect(
        insertTaskInB({ deal_id: b.dealId, organization_id: b.organizationId }),
      ).resolves.toMatchObject({ id: expect.any(String) })
      await expect(
        insertTaskInB({ created_by: null, api_key_id: b.apiKeyId }),
      ).resolves.toMatchObject({ id: expect.any(String) })
    })

    it('внутри withProject(B) правка задачи на тип, ответственного, сделку, организацию или ключ корзины проекта A — отказ базы', async () => {
      const a = of(projectA)
      const b = of(projectB)
      const updates: [Updateable<TaskTable>, string][] = [
        [{ type_id: a.typeId }, 'task_type_fkey'],
        [{ owner_id: a.ownerId }, 'task_owner_fkey'],
        [{ deal_id: a.dealId }, 'task_deal_fkey'],
        [{ organization_id: a.organizationId }, 'task_organization_fkey'],
        [
          { deleted_at: new Date(), deleted_by_api_key_id: a.apiKeyId },
          'task_deleted_by_api_key_fkey',
        ],
      ]
      for (const [set, constraint] of updates) {
        await expect(
          withProject(app, projectB, (trx) =>
            trx.updateTable('task').set(set).where('id', '=', b.taskId).execute(),
          ),
          constraint,
        ).rejects.toThrow(new RegExp(`violates foreign key constraint "${constraint}"`))
      }
      // Ключ своего проекта в корзине принимается.
      const trashed = await insertTaskInB({ subject: 'У кошик' })
      await withProject(app, projectB, (trx) =>
        trx
          .updateTable('task')
          .set({ deleted_at: new Date(), deleted_by_api_key_id: b.apiKeyId })
          .where('id', '=', trashed.id)
          .execute(),
      )
      const inTrash = await owner
        .selectFrom('task')
        .select('deleted_by_api_key_id')
        .where('id', '=', trashed.id)
        .executeTakeFirstOrThrow()
      expect(inTrash.deleted_by_api_key_id).toBe(b.apiKeyId)
    })

    it('task_contact: повтор пары (задача, контакт) — отказ первичного ключа', async () => {
      const b = of(projectB)
      await expect(
        withProject(app, projectB, (trx) =>
          trx
            .insertInto('task_contact')
            .values({ project_id: projectB, task_id: b.taskId, contact_id: b.contactId })
            .execute(),
        ),
      ).rejects.toThrow(/duplicate key value violates unique constraint "task_contact_pkey"/)
    })

    it('task_contact: контакт проекта A к задаче B и задача A под проектом B — отказ базы', async () => {
      const a = of(projectA)
      const b = of(projectB)
      await expect(
        withProject(app, projectB, (trx) =>
          trx
            .insertInto('task_contact')
            .values({ project_id: projectB, task_id: b.taskId, contact_id: a.contactId })
            .execute(),
        ),
      ).rejects.toThrow(/violates foreign key constraint "task_contact_contact_fkey"/)
      await expect(
        withProject(app, projectB, (trx) =>
          trx
            .insertInto('task_contact')
            .values({ project_id: projectB, task_id: a.taskId, contact_id: b.contactId })
            .execute(),
        ),
      ).rejects.toThrow(/violates foreign key constraint "task_contact_task_fkey"/)
    })

    it('внутри withProject(A) нельзя записать строку задач в проект B; чужие строки не меняются и не удаляются', async () => {
      const b = of(projectB)
      await expect(
        withProject(app, projectA, (trx) =>
          trx
            .insertInto('task_type')
            .values({ project_id: projectB, name: 'Чужий', icon: 'task' })
            .execute(),
        ),
      ).rejects.toThrow(/row-level security/)
      await expect(
        withProject(app, projectA, (trx) => trx.insertInto('task').values(taskOfB()).execute()),
      ).rejects.toThrow(/row-level security/)
      await expect(
        withProject(app, projectA, (trx) =>
          trx
            .insertInto('task_contact')
            .values({ project_id: projectB, task_id: b.taskId, contact_id: b.contactId })
            .execute(),
        ),
      ).rejects.toThrow(/row-level security/)

      const touched = await withProject(app, projectA, async (trx) => ({
        updated: (
          await trx
            .updateTable('task')
            .set({ subject: 'Чуже' })
            .where('id', '=', b.taskId)
            .executeTakeFirst()
        ).numUpdatedRows,
        deleted: (await trx.deleteFrom('task').where('id', '=', b.taskId).executeTakeFirst())
          .numDeletedRows,
        unlinked: (
          await trx.deleteFrom('task_contact').where('task_id', '=', b.taskId).executeTakeFirst()
        ).numDeletedRows,
      }))
      expect(touched).toEqual({ updated: 0n, deleted: 0n, unlinked: 0n })
      const kept = await owner
        .selectFrom('task')
        .select('subject')
        .where('id', '=', b.taskId)
        .executeTakeFirstOrThrow()
      expect(kept.subject).toBe('Подзвонити')
    })

    it('задача без даты видна только в своём проекте: чужую не прочитать, не изменить и не создать', async () => {
      const { id } = await insertTaskInB({ start_date: null, end_date: null })
      const undated = (trx: Kysely<Database>) =>
        trx.selectFrom('task').select('id').where('start_date', 'is', null).execute()
      expect(await withProject(app, projectB, undated)).toEqual([{ id }])
      expect(await withProject(app, projectA, undated)).toEqual([])
      const dated = await withProject(app, projectA, (trx) =>
        trx
          .updateTable('task')
          .set({ start_date: '2026-12-11', end_date: '2026-12-11' })
          .where('id', '=', id)
          .executeTakeFirst(),
      )
      expect(dated.numUpdatedRows).toBe(0n)
      await expect(
        withProject(app, projectA, (trx) =>
          trx
            .insertInto('task')
            .values(taskOfB({ start_date: null, end_date: null }))
            .execute(),
        ),
      ).rejects.toThrow(/row-level security/)
    })

    it('проверки задачи: конец раньше начала, end_time без start_time, result у невыполненной, чужие значения — отказ базы', async () => {
      const refused: [string, Partial<Insertable<TaskTable>>, string][] = [
        [
          'конец днём раньше',
          { start_date: '2026-12-11', end_date: '2026-12-10' },
          'task_end_after_start',
        ],
        [
          'конец раньше в тот же день',
          { start_time: '10:00', end_time: '09:59' },
          'task_end_after_start',
        ],
        ['end_time без start_time', { end_time: '10:00' }, 'task_end_time_needs_start_time'],
        ['без начала, но с концом', { start_date: null }, 'task_dates_together'],
        [
          'время без даты',
          { start_date: null, end_date: null, start_time: '10:00' },
          'task_time_needs_date',
        ],
        ['result у невыполненной', { result: 'connected' }, 'task_result_only_done'],
        ['done_by у невыполненной', { done_by: 'user-2' }, 'task_done_by_only_done'],
        ['неизвестный priority', { priority: 'urgent' }, 'task_priority_values'],
        ['неизвестный busy', { busy: 'maybe' }, 'task_busy_values'],
        ['пустая тема', { subject: '   ' }, 'task_subject_valid'],
        ['тема длиннее 255', { subject: 'т'.repeat(256) }, 'task_subject_valid'],
        ['ни пользователя, ни ключа', { created_by: null }, 'task_one_creator'],
        ['и пользователь, и ключ', { api_key_id: of(projectB).apiKeyId }, 'task_one_creator'],
      ]
      for (const [why, overrides, constraint] of refused) {
        await expect(insertTaskInB(overrides), why).rejects.toThrow(
          new RegExp(`violates check constraint "${constraint}"`),
        )
      }
      // Результата нет в справочнике своего проекта (0088_value_lists).
      await expect(
        insertTaskInB({ done_at: '2026-12-11T10:00:00Z', result: 'won' }),
      ).rejects.toThrow(/violates foreign key constraint "task_result_fkey"/)
      // Кто положил в корзину — только у задачи в корзине и не вместе: пользователь или ключ.
      // Вставить эти столбцы роль приложения не может, поэтому проверки — правкой.
      const target = await insertTaskInB({ subject: 'Корзина' })
      const trashUpdates: [string, Updateable<TaskTable>, string][] = [
        ['удалил — вне корзины', { deleted_by: 'user-2' }, 'task_deleted_by_in_trash'],
        [
          'удалил ключ — вне корзины',
          { deleted_by_api_key_id: of(projectB).apiKeyId },
          'task_deleted_by_api_key_in_trash',
        ],
        [
          'удалили и пользователь, и ключ',
          {
            deleted_at: new Date(),
            deleted_by: 'user-2',
            deleted_by_api_key_id: of(projectB).apiKeyId,
          },
          'task_deleted_by_api_key_in_trash',
        ],
      ]
      for (const [why, set, constraint] of trashUpdates) {
        await expect(
          withProject(app, projectB, (trx) =>
            trx.updateTable('task').set(set).where('id', '=', target.id).execute(),
          ),
          why,
        ).rejects.toThrow(new RegExp(`violates check constraint "${constraint}"`))
      }

      // Граничные случаи, которые база принимает.
      const accepted: [string, Partial<Insertable<TaskTable>>][] = [
        ['на день без времени', {}],
        ['со временем начала без конца', { start_time: '09:00' }],
        ['нулевой длительности', { start_time: '09:00', end_time: '09:00' }],
        [
          'на несколько дней, конец по часам раньше начала',
          {
            start_date: '2026-12-11',
            start_time: '18:00',
            end_date: '2026-12-12',
            end_time: '09:00',
          },
        ],
        [
          'выполненная с результатом и важностью',
          {
            done_at: '2026-12-11T10:00:00Z',
            done_by: 'user-2',
            result: 'no_answer',
            priority: 'high',
            busy: 'free',
          },
        ],
        ['тема ровно 255', { subject: 'т'.repeat(255) }],
      ]
      for (const [why, overrides] of accepted) {
        await expect(insertTaskInB(overrides), why).resolves.toMatchObject({
          id: expect.any(String),
        })
      }
      // Каждое значение списков принимается, и проверки пускают ровно эти списки — не больше.
      for (const priority of TASK_PRIORITY_KEYS) {
        await expect(insertTaskInB({ priority }), priority).resolves.toMatchObject({
          id: expect.any(String),
        })
      }
      for (const busy of TASK_BUSY_KEYS) {
        await expect(insertTaskInB({ busy }), busy).resolves.toMatchObject({
          id: expect.any(String),
        })
      }
      for (const result of TASK_RESULT_KEYS) {
        await expect(
          insertTaskInB({ done_at: '2026-12-11T10:00:00Z', result }),
          result,
        ).resolves.toMatchObject({ id: expect.any(String) })
      }
      expect(await checkValues('task', 'task_priority_values')).toEqual(
        [...TASK_PRIORITY_KEYS].sort(),
      )
      expect(await checkValues('task', 'task_busy_values')).toEqual([...TASK_BUSY_KEYS].sort())
      const starter = await owner
        .selectFrom('task_result')
        .select('code')
        .where('project_id', '=', projectB)
        .orderBy('position')
        .execute()
      expect(starter.map((row) => row.code)).toEqual(TASK_RESULT_KEYS)

      const fresh = await withProject(app, projectB, async (trx) => {
        const { id } = await trx
          .insertInto('task')
          .values(taskOfB())
          .returning('id')
          .executeTakeFirstOrThrow()
        return trx
          .selectFrom('task')
          .select(['busy', 'priority', 'result', 'done_at', 'deleted_at'])
          .where('id', '=', id)
          .executeTakeFirstOrThrow()
      })
      expect(fresh).toEqual({
        busy: 'busy',
        priority: null,
        result: null,
        done_at: null,
        deleted_at: null,
      })
    })

    it('проверки типа задачи: название 1–80, значок из набора, название уникально среди неархивных проекта', async () => {
      const insertType = (projectId: string, name: string, icon = 'task') =>
        withProject(app, projectId, (trx) =>
          trx
            .insertInto('task_type')
            .values({ project_id: projectId, name, icon })
            .returning('id')
            .executeTakeFirstOrThrow(),
        )
      await expect(insertType(projectB, '  ')).rejects.toThrow(
        /violates check constraint "task_type_name_valid"/,
      )
      await expect(insertType(projectB, 'н'.repeat(81))).rejects.toThrow(
        /violates check constraint "task_type_name_valid"/,
      )
      await expect(insertType(projectB, 'н'.repeat(80))).resolves.toMatchObject({
        id: expect.any(String),
      })
      await expect(insertType(projectB, 'Обід', 'pizza')).rejects.toThrow(
        /violates check constraint "task_type_icon_values"/,
      )
      // Проверка пускает ровно этот набор ключей — не больше.
      expect(await checkValues('task_type', 'task_type_icon_values')).toEqual(
        [...TASK_TYPE_ICON_KEYS].sort(),
      )
      for (const icon of TASK_TYPE_ICON_KEYS) {
        await expect(insertType(projectB, `Значок ${icon}`, icon), icon).resolves.toMatchObject({
          id: expect.any(String),
        })
      }

      // Дубль действующего названия (без учёта регистра) — отказ; в другом проекте — можно.
      await expect(insertType(projectB, 'звонок 📞')).rejects.toThrow(
        /duplicate key value violates unique constraint "task_type_name_active"/,
      )
      await expect(insertType(projectA, 'Дожим')).resolves.toMatchObject({ id: expect.any(String) })
      await expect(insertType(projectB, 'Дожим')).resolves.toMatchObject({ id: expect.any(String) })
      // После архива название свободно.
      await withProject(app, projectB, (trx) =>
        trx
          .updateTable('task_type')
          .set({ archived_at: new Date() })
          .where('name', '=', 'Дожим')
          .execute(),
      )
      await expect(insertType(projectB, 'Дожим')).resolves.toMatchObject({ id: expect.any(String) })
    })

    it("change_log принимает entity_type 'task'; удаление задачи стирает её историю, и только её", async () => {
      const b = of(projectB)
      const removed = await insertTaskInB({ subject: 'Видалити' })
      const log = (entityId: string) =>
        withProject(app, projectB, (trx) =>
          trx
            .insertInto('change_log')
            .values({
              project_id: projectB,
              actor_id: 'user-2',
              entity_type: 'task',
              entity_id: entityId,
              field: 'subject',
              before: JSON.stringify(null),
              after: JSON.stringify('Видалити'),
            })
            .execute(),
        )
      await log(removed.id)
      await log(b.taskId)
      const historyOf = async (entityId: string) =>
        (
          await owner
            .selectFrom('change_log')
            .select('field')
            .where('entity_type', '=', 'task')
            .where('entity_id', '=', entityId)
            .execute()
        ).length
      expect(await historyOf(removed.id)).toBe(1)

      await withProject(app, projectB, (trx) =>
        trx.deleteFrom('task').where('id', '=', removed.id).execute(),
      )
      expect(await historyOf(removed.id)).toBe(0)
      expect(await historyOf(b.taskId)).toBe(1)
    })

    it('окончательное удаление сделки уносит её задачи с их людьми; организации и контакта — только отвязывает', async () => {
      const b = of(projectB)
      // Отдельная сделка со своей задачей: общий мир проекта B не трогаем.
      const deal = await owner
        .selectFrom('deal')
        .select(['pipeline_id', 'stage_id', 'primary_contact_id'])
        .where('id', '=', b.dealId)
        .executeTakeFirstOrThrow()
      const contact = await owner
        .insertInto('contact')
        .values({ project_id: projectB, first_name: 'Тимчасовий' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const organization = await owner
        .insertInto('organization')
        .values({ project_id: projectB, name: 'Тимчасова' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const doomedDeal = await owner
        .insertInto('deal')
        .values({
          project_id: projectB,
          title: 'Угода на видалення',
          pipeline_id: deal.pipeline_id,
          stage_id: deal.stage_id,
          primary_contact_id: contact.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const ofDeal = await insertTaskInB({ deal_id: doomedDeal.id })
      const ofOrganization = await insertTaskInB({ organization_id: organization.id })
      await owner
        .insertInto('task_contact')
        .values([
          { project_id: projectB, task_id: ofDeal.id, contact_id: b.contactId },
          { project_id: projectB, task_id: ofOrganization.id, contact_id: contact.id },
        ])
        .execute()

      await owner.deleteFrom('deal').where('id', '=', doomedDeal.id).execute()
      await owner.deleteFrom('organization').where('id', '=', organization.id).execute()
      await owner.deleteFrom('contact').where('id', '=', contact.id).execute()

      const left = await owner
        .selectFrom('task')
        .select(['id', 'organization_id'])
        .where('id', 'in', [ofDeal.id, ofOrganization.id])
        .execute()
      expect(left).toEqual([{ id: ofOrganization.id, organization_id: null }])
      const links = await owner
        .selectFrom('task_contact')
        .select('task_id')
        .where('task_id', 'in', [ofDeal.id, ofOrganization.id])
        .execute()
      expect(links).toEqual([])
    })

    it('права роли приложения: тип — без удаления, задача — вставка и правка по списку столбцов, люди задачи — заменяются', async () => {
      const tableGrants = async (table: string) =>
        (
          await sql<{ privilege: string }>`
            select p.privilege_type as privilege
            from pg_class c, aclexplode(c.relacl) p
            where c.oid = ${`public.${table}`}::regclass and p.grantee = 'alpi_app'::regrole
          `.execute(owner)
        ).rows
          .map((r) => r.privilege)
          .sort()
      const columnGrants = async (table: string) =>
        (
          await sql<{ grant: string }>`
            select a.attname || ': ' || p.privilege_type as grant
            from pg_attribute a, aclexplode(a.attacl) p
            where a.attrelid = ${`public.${table}`}::regclass and p.grantee = 'alpi_app'::regrole
          `.execute(owner)
        ).rows
          .map((r) => r.grant)
          .sort()
      const grantsOf = (privilege: string, columns: string[]) =>
        columns.map((column) => `${column}: ${privilege}`)

      expect(await tableGrants('task_type')).toEqual(['SELECT'])
      expect(await columnGrants('task_type')).toEqual(
        [
          ...grantsOf('INSERT', ['project_id', 'name', 'icon', 'sort']),
          ...grantsOf('UPDATE', ['name', 'icon', 'sort', 'archived_at']),
        ].sort(),
      )

      const taskData = [
        'type_id',
        'subject',
        'start_date',
        'start_time',
        'end_date',
        'end_time',
        'priority',
        'busy',
        'note',
        // 0079 (тикет crm-deals/23).
        'location',
        'owner_id',
        'deal_id',
        'organization_id',
        'done_at',
        'done_by',
        'result',
      ]
      expect(await tableGrants('task')).toEqual(['DELETE', 'SELECT'])
      expect(await columnGrants('task')).toEqual(
        [
          ...grantsOf('INSERT', ['project_id', ...taskData, 'created_by', 'api_key_id']),
          ...grantsOf('UPDATE', [
            ...taskData,
            'updated_at',
            'deleted_at',
            'deleted_by',
            'deleted_by_api_key_id',
          ]),
        ].sort(),
      )

      expect(await tableGrants('task_contact')).toEqual(['DELETE', 'INSERT', 'SELECT'])
      expect(await columnGrants('task_contact')).toEqual([])

      // Сменить id, проект или автора задачи роль приложения не может.
      for (const set of [
        { project_id: projectA },
        { created_by: 'user-1' },
        { created_at: new Date() },
      ] as const) {
        await expect(
          withProject(app, projectB, (trx) =>
            sql`update task set ${sql.ref(Object.keys(set)[0] ?? '')} = ${Object.values(set)[0]}`.execute(
              trx,
            ),
          ),
        ).rejects.toThrow(/permission denied for table task/)
      }
    })

    it('индексы: задачи ответственного по дате, открытые задачи сделки, корзина, задачи контакта', async () => {
      const { rows } = await sql<{ name: string; definition: string }>`
        select indexname as name, indexdef as definition from pg_indexes
        where schemaname = 'public' and tablename in ('task', 'task_contact')
          and indexname in (
            'task_owner_start_idx', 'task_deal_open_idx', 'task_trash_idx', 'task_contact_contact_idx'
          )
        order by indexname
      `.execute(owner)
      expect(rows.map((r) => r.name)).toEqual([
        'task_contact_contact_idx',
        'task_deal_open_idx',
        'task_owner_start_idx',
        'task_trash_idx',
      ])
      const definition = (name: string) => rows.find((r) => r.name === name)?.definition ?? ''
      expect(definition('task_owner_start_idx')).toMatch(/\(project_id, owner_id, start_date\)$/)
      expect(definition('task_deal_open_idx')).toMatch(
        /\(project_id, deal_id\) WHERE \(\(done_at IS NULL\) AND \(deleted_at IS NULL\)\)$/,
      )
      expect(definition('task_contact_contact_idx')).toMatch(/\(project_id, contact_id\)$/)
      // Корзина — как note_trash_idx (0033_note_file_trash).
      expect(definition('task_trash_idx')).toMatch(
        /\(project_id, deleted_at DESC, id DESC\) WHERE \(deleted_at IS NOT NULL\)$/,
      )
    })
  })

  // Колокольчик (0038_notifications, тикет crm-tasks/11): уведомления и настройка минут под RLS;
  // получатель, задача и ключ-автор — только своего проекта; форма уведомления — в самой базе.
  // «Только свои строки» внутри проекта держит API (apps/api/src/notifications), не база.
  describe('уведомления для роли приложения', () => {
    const notificationTables = ['notification', 'notification_setting'] as const

    interface NotificationWorld {
      taskId: string
      apiKeyId: string
      /** Участник только этого проекта. */
      memberId: string
    }
    const world = new Map<string, NotificationWorld>()
    const of = (projectId: string): NotificationWorld => {
      const found = world.get(projectId)
      if (!found) throw new Error('мир уведомлений проекта не создан')
      return found
    }

    /** Тип, задача, ключ API, одно уведомление и настройка участника — служебной ролью. */
    async function seedNotifications(
      projectId: string,
      memberId: string,
      n: number,
    ): Promise<NotificationWorld> {
      const type = await owner
        .insertInto('task_type')
        .values({ project_id: projectId, name: `Нагадування ${n}`, icon: 'bell', sort: 50 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const task = await owner
        .insertInto('task')
        .values({
          project_id: projectId,
          type_id: type.id,
          subject: 'Нагадати',
          start_date: '2026-12-10',
          start_time: '10:00',
          end_date: '2026-12-10',
          owner_id: memberId,
          created_by: memberId,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const apiKey = await owner
        .insertInto('api_key')
        .values({
          project_id: projectId,
          name: 'Ключ сповіщень',
          secret_hash: String.fromCharCode(101 + n).repeat(64),
          secret_prefix: `notify0${n}`,
          created_by: memberId,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await owner
        .insertInto('notification')
        .values({
          project_id: projectId,
          user_id: memberId,
          kind: 'task_assigned',
          task_id: task.id,
          actor_api_key_id: apiKey.id,
        })
        .execute()
      await owner
        .insertInto('notification_setting')
        .values({ project_id: projectId, user_id: memberId, reminder_minutes: 5 })
        .execute()
      return { taskId: task.id, apiKeyId: apiKey.id, memberId }
    }

    beforeAll(async () => {
      // Участник только проекта A — новый; в B — user-2 (только в B): число участников B
      // проверяет тест таблицы project ниже.
      await owner
        .insertInto('user')
        .values({ id: 'notify-user-a', name: 'Сповіщення A', email: 'notify-user-a@example.test' })
        .execute()
      await owner
        .insertInto('project_member')
        .values({ project_id: projectA, user_id: 'notify-user-a', role_id: adminRoleOf(projectA) })
        .execute()
      world.set(projectA, await seedNotifications(projectA, 'notify-user-a', 0))
      world.set(projectB, await seedNotifications(projectB, 'user-2', 1))
    })

    /** Вставка уведомления под ролью приложения внутри withProject(B). */
    const insertInB = (values: Partial<Insertable<NotificationTable>>) =>
      withProject(app, projectB, (trx) =>
        trx
          .insertInto('notification')
          .values({
            project_id: projectB,
            user_id: of(projectB).memberId,
            kind: 'task_reminder',
            task_id: of(projectB).taskId,
            task_start_at: new Date('2026-12-10T08:00:00Z'),
            ...values,
          })
          .returning('id')
          .executeTakeFirstOrThrow(),
      )

    it('select * без where: внутри withProject(A) — только строки A, внутри B — только B, без проекта — ноль', async () => {
      for (const [projectId, other] of [
        [projectA, projectB],
        [projectB, projectA],
      ] as const) {
        for (const table of notificationTables) {
          const { rows } = await withProject(app, projectId, (trx) =>
            sql<{ project_id: string }>`select * from ${sql.table(table)}`.execute(trx),
          )
          expect({ table, count: rows.length }).toEqual({ table, count: 1 })
          expect({ table, foreign: rows.filter((r) => r.project_id === other).length }).toEqual({
            table,
            foreign: 0,
          })
        }
      }
      for (const table of notificationTables) {
        const outside = await sql`select * from ${sql.table(table)}`.execute(app)
        expect({ table, count: outside.rows.length }).toEqual({ table, count: 0 })
      }
      // Отметить прочитанным уведомление A из контекста B нельзя: строки не видно.
      const marked = await withProject(app, projectB, (trx) =>
        trx
          .updateTable('notification')
          .set({ read_at: new Date() })
          .where('user_id', '=', of(projectA).memberId)
          .executeTakeFirst(),
      )
      expect(marked.numUpdatedRows).toBe(0n)
    })

    it('внутри withProject(B) получатель, задача или ключ-автор проекта A — отказ базы', async () => {
      const a = of(projectA)
      await expect(insertInB({ user_id: a.memberId })).rejects.toThrow(
        /notification_recipient_fkey/,
      )
      await expect(insertInB({ task_id: a.taskId })).rejects.toThrow(/notification_task_fkey/)
      await expect(
        insertInB({
          kind: 'task_assigned',
          task_start_at: null,
          actor_api_key_id: a.apiKeyId,
        }),
      ).rejects.toThrow(/notification_api_key_fkey/)
      await expect(
        withProject(app, projectB, (trx) =>
          trx
            .insertInto('notification_setting')
            .values({ project_id: projectB, user_id: a.memberId, reminder_minutes: 15 })
            .execute(),
        ),
      ).rejects.toThrow(/notification_setting_member_fkey/)
      // Строка с project_id другого проекта — отказ политики RLS.
      await expect(insertInB({ project_id: projectA })).rejects.toThrow(/row-level security/)
    })

    it('напоминание о том же начале задачи — одно; о другом начале — новое', async () => {
      const start = new Date('2026-12-11T08:00:00Z')
      await insertInB({ task_start_at: start })
      await expect(insertInB({ task_start_at: start })).rejects.toThrow(
        /notification_reminder_once/,
      )
      await insertInB({ task_start_at: new Date('2026-12-11T09:00:00Z') })
    })

    it('форма уведомления, вид и минуты — проверки базы', async () => {
      const b = of(projectB)
      const cases: [Partial<Insertable<NotificationTable>>, RegExp][] = [
        [{ kind: 'mention' }, /notification_kind_values/],
        [{ task_start_at: null }, /notification_reminder_shape/],
        [{ actor_user_id: b.memberId }, /notification_reminder_shape/],
        [{ kind: 'task_assigned' }, /notification_assigned_shape/],
        [{ kind: 'task_assigned', task_start_at: null }, /notification_assigned_shape/],
        [
          {
            kind: 'task_assigned',
            task_start_at: null,
            actor_user_id: b.memberId,
            actor_api_key_id: b.apiKeyId,
          },
          /notification_assigned_shape/,
        ],
        [
          { kind: 'task_assigned', task_start_at: null, actor_user_id: b.memberId, count: 3 },
          /notification_task_or_count/,
        ],
        [
          { kind: 'task_assigned', task_start_at: null, actor_user_id: b.memberId, task_id: null },
          /notification_task_or_count/,
        ],
      ]
      for (const [values, error] of cases) {
        await expect(insertInB(values), String(error)).rejects.toThrow(error)
      }
      // «Вам передали 3 задачі» — без задачи, со счётчиком.
      await insertInB({
        kind: 'task_assigned',
        task_start_at: null,
        actor_user_id: b.memberId,
        task_id: null,
        count: 3,
      })
      await expect(
        withProject(app, projectB, (trx) =>
          trx
            .updateTable('notification_setting')
            .set({ reminder_minutes: 7 })
            .where('user_id', '=', b.memberId)
            .execute(),
        ),
      ).rejects.toThrow(/notification_setting_minutes_values/)
    })

    it('роль приложения меняет у уведомления только read_at; окончательное удаление задачи уносит её уведомления', async () => {
      const b = of(projectB)
      await expect(
        withProject(app, projectB, (trx) =>
          trx
            .updateTable('notification')
            .set({ user_id: 'user-1' })
            .where('user_id', '=', b.memberId)
            .execute(),
        ),
      ).rejects.toThrow(/permission denied for table notification/)
      const read = await withProject(app, projectB, (trx) =>
        trx
          .updateTable('notification')
          .set({ read_at: new Date() })
          .where('user_id', '=', b.memberId)
          .executeTakeFirst(),
      )
      expect(read.numUpdatedRows).toBeGreaterThan(0n)

      const { id: taskId } = await owner
        .insertInto('task')
        .values({
          project_id: projectB,
          type_id: (
            await owner
              .selectFrom('task')
              .select('type_id')
              .where('id', '=', b.taskId)
              .executeTakeFirstOrThrow()
          ).type_id,
          subject: 'Видалити',
          start_date: '2026-12-12',
          start_time: '09:00',
          end_date: '2026-12-12',
          owner_id: b.memberId,
          created_by: b.memberId,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await insertInB({ task_id: taskId })
      await withProject(app, projectB, (trx) =>
        trx.deleteFrom('task').where('id', '=', taskId).execute(),
      )
      const left = await owner
        .selectFrom('notification')
        .select('id')
        .where('task_id', '=', taskId)
        .execute()
      expect(left).toEqual([])
    })

    it('удаление ключа API (тестовые ключи seed) уносит уведомления, где он автор; остальные целы', async () => {
      const b = of(projectB)
      const key = await owner
        .insertInto('api_key')
        .values({
          project_id: projectB,
          name: 'Ключ seed',
          secret_hash: 'ab'.repeat(32),
          secret_prefix: 'notify09',
          created_by: b.memberId,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const { id } = await insertInB({
        kind: 'task_assigned',
        task_start_at: null,
        actor_api_key_id: key.id,
      })
      const before = await owner
        .selectFrom('notification')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('project_id', '=', projectB)
        .executeTakeFirstOrThrow()

      await owner.deleteFrom('api_key').where('id', '=', key.id).execute()

      expect(
        await owner.selectFrom('notification').select('id').where('id', '=', id).execute(),
      ).toEqual([])
      const after = await owner
        .selectFrom('notification')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('project_id', '=', projectB)
        .executeTakeFirstOrThrow()
      expect(Number(after.n)).toBe(Number(before.n) - 1)
    })
  })

  // Тикет crm-filters/01: фильтр ключа API, «Обране» и закреплённые фильтры.
  describe('фильтры: ключ-владелец, «Обране» и закреплённые для роли приложения', () => {
    const favoriteTables = ['filter_favorite', 'filter_pin'] as const

    interface FilterWorld {
      /** Участник проекта; в A — только A. */
      memberId: string
      teamId: string
      apiKeyId: string
      /** Личный фильтр участника. */
      filterId: string
      /** Фильтр ключа API с видимостью «проект». */
      keyFilterId: string
    }
    const world = new Map<string, FilterWorld>()
    const of = (projectId: string): FilterWorld => {
      const found = world.get(projectId)
      if (!found) throw new Error('мир фильтров проекта не создан')
      return found
    }

    /**
     * Команда (тимлид — `lead`), ключ API, личный фильтр и фильтр ключа, «Обране» четырёх видов и
     * закреплённый фильтр участника `memberId` — служебной ролью.
     */
    async function seedFilters(
      projectId: string,
      memberId: string,
      lead: string,
      n: number,
    ): Promise<FilterWorld> {
      const teamId = await owner.transaction().execute(async (trx) => {
        const team = await trx
          .insertInto('team')
          .values({ project_id: projectId, name: `Фільтри ${n}`, lead_user_id: lead })
          .returning('id')
          .executeTakeFirstOrThrow()
        await trx
          .insertInto('team_member')
          .values({ project_id: projectId, team_id: team.id, user_id: lead })
          .execute()
        return team.id
      })
      const apiKey = await owner
        .insertInto('api_key')
        .values({
          project_id: projectId,
          name: 'Ключ фільтрів',
          secret_hash: String.fromCharCode(99 + n).repeat(64),
          secret_prefix: `filter0${n}`,
          created_by: memberId,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const filter = await owner
        .insertInto('saved_filter')
        .values({
          project_id: projectId,
          entity: 'deals',
          name: 'Мої відкриті',
          visibility: 'personal',
          owner_id: memberId,
          filter: JSON.stringify({ and: [] }),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const keyFilter = await owner
        .insertInto('saved_filter')
        .values({
          project_id: projectId,
          entity: 'deals',
          name: 'Фільтр ключа',
          visibility: 'project',
          api_key_id: apiKey.id,
          filter: JSON.stringify({ and: [] }),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await owner
        .insertInto('filter_favorite')
        .values([
          { project_id: projectId, user_id: memberId, kind: 'filter', saved_filter_id: filter.id },
          { project_id: projectId, user_id: memberId, kind: 'user', target_user_id: lead },
          { project_id: projectId, user_id: memberId, kind: 'team', team_id: teamId },
          // «Усі» без цели (тикет crm-filters/40).
          { project_id: projectId, user_id: memberId, kind: 'all' },
        ])
        .execute()
      await owner
        .insertInto('filter_pin')
        .values({ project_id: projectId, user_id: memberId, saved_filter_id: filter.id })
        .execute()
      return {
        memberId,
        teamId,
        apiKeyId: apiKey.id,
        filterId: filter.id,
        keyFilterId: keyFilter.id,
      }
    }

    beforeAll(async () => {
      // Новый участник — только в A; в B — user-2, тимлид команды B — user-1 (он и в A, и в B):
      // число участников B проверяет тест таблицы project ниже.
      await owner
        .insertInto('user')
        .values({ id: 'filter-user-a', name: 'Фільтри A', email: 'filter-user-a@example.test' })
        .execute()
      await owner
        .insertInto('project_member')
        .values({ project_id: projectA, user_id: 'filter-user-a', role_id: adminRoleOf(projectA) })
        .execute()
      world.set(projectA, await seedFilters(projectA, 'filter-user-a', 'filter-user-a', 0))
      world.set(projectB, await seedFilters(projectB, 'user-2', 'user-1', 1))
    })

    it('select * без where: внутри withProject(A) — только строки A, внутри B — только B, без проекта — ноль', async () => {
      for (const [projectId, other] of [
        [projectA, projectB],
        [projectB, projectA],
      ] as const) {
        for (const table of favoriteTables) {
          const { rows } = await withProject(app, projectId, (trx) =>
            sql<{ project_id: string }>`select * from ${sql.table(table)}`.execute(trx),
          )
          expect({ table, count: rows.length }).toEqual({
            table,
            count: table === 'filter_favorite' ? 4 : 1,
          })
          expect({ table, foreign: rows.filter((r) => r.project_id === other).length }).toEqual({
            table,
            foreign: 0,
          })
        }
        // Фильтр ключа другого проекта не виден ни списком, ни по id.
        const keyFilters = await withProject(app, projectId, (trx) =>
          sql<{ id: string }>`select * from saved_filter where api_key_id is not null`.execute(trx),
        )
        expect(keyFilters.rows.map((r) => r.id)).toEqual([of(projectId).keyFilterId])
        const foreign = await withProject(app, projectId, (trx) =>
          trx
            .selectFrom('saved_filter')
            .select('id')
            .where('id', '=', of(other).keyFilterId)
            .execute(),
        )
        expect(foreign).toEqual([])
      }
      for (const table of favoriteTables) {
        const outside = await sql`select * from ${sql.table(table)}`.execute(app)
        expect({ table, count: outside.rows.length }).toEqual({ table, count: 0 })
      }
    })

    it('внутри withProject(B) «Обране», закреплённый и фильтр ключа со ссылкой на проект A — отказ базы', async () => {
      const a = of(projectA)
      const b = of(projectB)
      const favorite = (values: Partial<Insertable<FilterFavoriteTable>>) =>
        withProject(app, projectB, (trx) =>
          trx
            .insertInto('filter_favorite')
            .values({ project_id: projectB, user_id: b.memberId, kind: 'filter', ...values })
            .execute(),
        )
      await expect(favorite({ saved_filter_id: a.filterId })).rejects.toThrow(
        /filter_favorite_saved_filter_fkey/,
      )
      await expect(favorite({ kind: 'team', team_id: a.teamId })).rejects.toThrow(
        /filter_favorite_team_fkey/,
      )
      await expect(favorite({ kind: 'user', target_user_id: a.memberId })).rejects.toThrow(
        /filter_favorite_target_user_fkey/,
      )
      await expect(
        favorite({ user_id: a.memberId, saved_filter_id: b.keyFilterId }),
      ).rejects.toThrow(/filter_favorite_user_fkey/)
      await expect(
        favorite({ project_id: projectA, saved_filter_id: b.keyFilterId }),
      ).rejects.toThrow(/row-level security/)

      const pin = (values: Partial<Insertable<FilterPinTable>>) =>
        withProject(app, projectB, (trx) =>
          trx
            .insertInto('filter_pin')
            .values({
              project_id: projectB,
              user_id: b.memberId,
              saved_filter_id: b.keyFilterId,
              ...values,
            })
            .execute(),
        )
      await expect(pin({ saved_filter_id: a.filterId })).rejects.toThrow(
        /filter_pin_saved_filter_fkey/,
      )
      await expect(pin({ user_id: a.memberId })).rejects.toThrow(/filter_pin_user_fkey/)
      await expect(pin({ project_id: projectA })).rejects.toThrow(/row-level security/)

      const savedFilter = (values: Partial<Insertable<SavedFilterTable>>) =>
        withProject(app, projectB, (trx) =>
          trx
            .insertInto('saved_filter')
            .values({
              project_id: projectB,
              entity: 'deals',
              name: 'Чужий ключ',
              visibility: 'personal',
              filter: JSON.stringify({ and: [] }),
              ...values,
            })
            .execute(),
        )
      await expect(savedFilter({ api_key_id: a.apiKeyId })).rejects.toThrow(
        /saved_filter_api_key_fkey/,
      )
      await expect(
        savedFilter({ owner_id: b.memberId, updated_by_api_key_id: a.apiKeyId }),
      ).rejects.toThrow(/saved_filter_updated_by_api_key_fkey/)

      // Строки A из контекста B не удаляются: их не видно.
      const deleted = await withProject(app, projectB, (trx) =>
        trx.deleteFrom('filter_favorite').where('user_id', '=', a.memberId).executeTakeFirst(),
      )
      expect(deleted.numDeletedRows).toBe(0n)
      const unpinned = await withProject(app, projectB, (trx) =>
        trx.deleteFrom('filter_pin').where('saved_filter_id', '=', a.filterId).executeTakeFirst(),
      )
      expect(unpinned.numDeletedRows).toBe(0n)
      const left = await owner
        .selectFrom('filter_favorite')
        .select('id')
        .where('project_id', '=', projectA)
        .execute()
      expect(left).toHaveLength(4)
    })

    it('роль приложения: «Обране» и закреплённые — чтение, вставка, правка, удаление; новые столбцы фильтра и этапа — вставка и правка', async () => {
      const { rows } = await sql<{ table: string; privilege: string }>`
        select t.name as table, p.privilege
        from unnest(array['filter_favorite', 'filter_pin']) as t(name)
        cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) as p(privilege)
        where has_table_privilege('alpi_app', t.name, p.privilege)
        order by t.name, p.privilege
      `.execute(owner)
      expect(rows).toEqual(
        ['filter_favorite', 'filter_pin'].flatMap((table) =>
          ['DELETE', 'INSERT', 'SELECT', 'UPDATE'].map((privilege) => ({ table, privilege })),
        ),
      )
      const columns = await sql<{ column: string; insert: boolean; update: boolean }>`
        select c.t || '.' || c.col as column,
          has_column_privilege('alpi_app', c.t, c.col, 'INSERT') as insert,
          has_column_privilege('alpi_app', c.t, c.col, 'UPDATE') as update
        from (values ('saved_filter', 'api_key_id'), ('saved_filter', 'builtin_key'),
          ('saved_filter', 'source_pipedrive_id'), ('saved_filter', 'updated_by'),
          ('saved_filter', 'updated_by_api_key_id'), ('stage', 'rotting_days')) as c(t, col)
        order by 1
      `.execute(owner)
      expect(columns.rows).toEqual(
        [
          'saved_filter.api_key_id',
          'saved_filter.builtin_key',
          'saved_filter.source_pipedrive_id',
          'saved_filter.updated_by',
          'saved_filter.updated_by_api_key_id',
          'stage.rotting_days',
        ].map((column) => ({ column, insert: true, update: true })),
      )
    })
  })

  describe('история этапов сделки (deal_stage_entry) для роли приложения', () => {
    interface StageWorld {
      stages: [string, string]
      dealId: string
    }
    const world = new Map<string, StageWorld>()
    const of = (projectId: string): StageWorld => {
      const found = world.get(projectId)
      if (!found) throw new Error(`нет данных проекта ${projectId}`)
      return found
    }

    /** Воронка с двумя этапами и сделка на первом — служебной ролью; историю пишет триггер. */
    async function seedStageHistory(projectId: string): Promise<StageWorld> {
      const pipeline = await owner
        .insertInto('pipeline')
        .values({ project_id: projectId, code: 'history', name: 'Історія', position: 90 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const rows = await owner
        .insertInto('stage')
        .values([
          { project_id: projectId, pipeline_id: pipeline.id, name: 'Новий', position: 1 },
          { project_id: projectId, pipeline_id: pipeline.id, name: 'Зустріч', position: 2 },
        ])
        .returning(['id', 'position'])
        .execute()
      const stage = (position: number) => rows.find((r) => r.position === position)?.id ?? ''
      const contact = await owner
        .insertInto('contact')
        .values({ project_id: projectId, first_name: 'Історія', last_name: 'Вигадана' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const deal = await owner
        .insertInto('deal')
        .values({
          project_id: projectId,
          title: 'Угода з історією',
          pipeline_id: pipeline.id,
          stage_id: stage(1),
          primary_contact_id: contact.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      return { stages: [stage(1), stage(2)], dealId: deal.id }
    }

    beforeAll(async () => {
      world.set(projectA, await seedStageHistory(projectA))
      world.set(projectB, await seedStageHistory(projectB))
    })

    it('select * без where: внутри withProject(A) — только строки A, внутри B — только B, без проекта — ноль', async () => {
      for (const [projectId, other] of [
        [projectA, projectB],
        [projectB, projectA],
      ] as const) {
        const { rows } = await withProject(app, projectId, (trx) =>
          sql<{ project_id: string; deal_id: string }>`select * from deal_stage_entry`.execute(trx),
        )
        // Сделки других блоков этого файла тоже получили историю: проверяем проект каждой строки.
        expect(new Set(rows.map((r) => r.project_id))).toEqual(new Set([projectId]))
        expect(rows.map((r) => r.deal_id)).toContain(of(projectId).dealId)
        expect(rows.map((r) => r.deal_id)).not.toContain(of(other).dealId)
      }
      const outside = await sql`select * from deal_stage_entry`.execute(app)
      expect(outside.rows).toEqual([])
      // Историю сделки A по её id в контексте B не найти.
      const byDeal = await withProject(app, projectB, (trx) =>
        trx
          .selectFrom('deal_stage_entry')
          .select('id')
          .where('deal_id', '=', of(projectA).dealId)
          .execute(),
      )
      expect(byDeal).toEqual([])
    })

    it('роль приложения строки только читает: вставка, правка и удаление — отказ базы, и в своём проекте', async () => {
      const grants = await sql<{ privilege: string }>`
        select p.privilege_type as privilege
        from pg_class c, aclexplode(c.relacl) p
        where c.oid = 'public.deal_stage_entry'::regclass and p.grantee = 'alpi_app'::regrole
      `.execute(owner)
      expect(grants.rows.map((r) => r.privilege)).toEqual(['SELECT'])
      const b = of(projectB)
      const attempts = [
        sql`insert into deal_stage_entry (project_id, deal_id, stage_id, entered_at)
          values (${projectB}, ${b.dealId}, ${b.stages[1]}, now())`,
        sql`update deal_stage_entry set entered_at = now() - interval '1 year'`,
        sql`delete from deal_stage_entry`,
      ]
      for (const attempt of attempts) {
        await expect(withProject(app, projectB, (trx) => attempt.execute(trx))).rejects.toThrow(
          /permission denied/,
        )
      }
    })

    it('смена этапа ролью приложения внутри withProject(B) пишет строку проекта B; сделку A не задевает', async () => {
      const a = of(projectA)
      const b = of(projectB)
      await withProject(app, projectB, (trx) =>
        trx
          .updateTable('deal')
          .set({ stage_id: b.stages[1], stage_changed_at: sql`now()` })
          .where('id', '=', b.dealId)
          .execute(),
      )
      const history = await owner
        .selectFrom('deal_stage_entry')
        .select(['project_id', 'deal_id', 'stage_id'])
        .where('deal_id', 'in', [a.dealId, b.dealId])
        .orderBy('entered_at')
        .execute()
      expect(history).toEqual([
        { project_id: projectA, deal_id: a.dealId, stage_id: a.stages[0] },
        { project_id: projectB, deal_id: b.dealId, stage_id: b.stages[0] },
        { project_id: projectB, deal_id: b.dealId, stage_id: b.stages[1] },
      ])
    })

    it('составные ключи: сделка или этап другого проекта — отказ базы и у служебной роли', async () => {
      const a = of(projectA)
      const b = of(projectB)
      // Каждый случай нарушает ровно один ключ: остальные значения — своего проекта.
      const cases: [string, string, string, string][] = [
        [projectA, b.dealId, a.stages[0], 'deal_stage_entry_deal_fkey'],
        [projectB, a.dealId, b.stages[0], 'deal_stage_entry_deal_fkey'],
        [projectB, b.dealId, a.stages[0], 'deal_stage_entry_stage_fkey'],
      ]
      for (const [projectId, dealId, stageId, constraint] of cases) {
        await expect(
          owner
            .insertInto('deal_stage_entry')
            .values({
              project_id: projectId,
              deal_id: dealId,
              stage_id: stageId,
              entered_at: sql`now()`,
            })
            .execute(),
        ).rejects.toThrow(new RegExp(`foreign key constraint "${constraint}"`))
      }
    })
  })

  // Настройки вида (тикет crm-filters/24): сортировка канбана пользователя в проекте. Проект —
  // политика RLS; участник — составной ключ на project_member; форма значения — проверки базы.
  // «Только свои строки» внутри проекта держит API (apps/api/src/view-settings), не база.
  describe('настройки вида (view_setting) для роли приложения', () => {
    beforeAll(async () => {
      await owner
        .insertInto('user')
        .values({ id: 'view-user-a', name: 'Вид A', email: 'view-user-a@example.test' })
        .execute()
      await owner
        .insertInto('project_member')
        .values({ project_id: projectA, user_id: 'view-user-a', role_id: adminRoleOf(projectA) })
        .execute()
      await owner
        .insertInto('view_setting')
        .values([
          {
            project_id: projectA,
            user_id: 'view-user-a',
            deal_kanban_sort_column: 'amount',
            deal_kanban_sort_direction: 'asc',
          },
          {
            project_id: projectB,
            user_id: 'user-2',
            deal_kanban_sort_column: 'title',
            deal_kanban_sort_direction: 'desc',
          },
        ])
        .execute()
    })

    const insertInB = (values: Partial<Insertable<ViewSettingTable>>) =>
      withProject(app, projectB, (trx) =>
        trx
          .insertInto('view_setting')
          .values({
            project_id: projectB,
            user_id: 'user-1',
            deal_kanban_sort_column: 'createdAt',
            deal_kanban_sort_direction: 'desc',
            ...values,
          })
          .execute(),
      )

    it('select * без where: внутри withProject(A) — только строка A, внутри B — только B, без проекта — ноль', async () => {
      const inA = await withProject(app, projectA, (trx) =>
        trx.selectFrom('view_setting').selectAll().execute(),
      )
      expect(inA.map((r) => [r.user_id, r.deal_kanban_sort_column])).toEqual([
        ['view-user-a', 'amount'],
      ])
      const inB = await withProject(app, projectB, (trx) =>
        trx.selectFrom('view_setting').selectAll().execute(),
      )
      expect(inB.map((r) => [r.user_id, r.deal_kanban_sort_column])).toEqual([['user-2', 'title']])
      const outside = await sql`select * from view_setting`.execute(app)
      expect(outside.rows).toHaveLength(0)
      // Изменить строку A из контекста B нельзя: её не видно.
      const changed = await withProject(app, projectB, (trx) =>
        trx
          .updateTable('view_setting')
          .set({ deal_kanban_sort_column: 'owner' })
          .where('user_id', '=', 'view-user-a')
          .executeTakeFirst(),
      )
      expect(changed.numUpdatedRows).toBe(0n)
    })

    it('внутри withProject(B): строка проекта A — отказ RLS, участник только A — отказ ключа', async () => {
      await expect(insertInB({ project_id: projectA, user_id: 'view-user-a' })).rejects.toThrow(
        /row-level security/,
      )
      await expect(insertInB({ user_id: 'view-user-a' })).rejects.toThrow(
        /view_setting_member_fkey/,
      )
    })

    it('поле и направление сортировки — проверки базы; удаление строки роли приложения запрещено', async () => {
      await expect(insertInB({ deal_kanban_sort_column: 'id' })).rejects.toThrow(
        /view_setting_kanban_sort_column_values/,
      )
      await expect(insertInB({ deal_kanban_sort_direction: 'up' })).rejects.toThrow(
        /view_setting_kanban_sort_direction_values/,
      )
      await insertInB({})
      await expect(
        withProject(app, projectB, (trx) =>
          trx.deleteFrom('view_setting').where('user_id', '=', 'user-1').execute(),
        ),
      ).rejects.toThrow(/permission denied/)
    })

    // Воронка и выбор канбана (тикет crm-pipedrive-look/13, 0056_view_setting_kanban_view).
    describe('воронка и выбор канбана', () => {
      const pipelineIn = async (projectId: string, code: string) =>
        (
          await owner
            .insertInto('pipeline')
            .values({ project_id: projectId, code, name: 'Вид канбана', position: 95 })
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id

      const updateInB = (values: {
        deal_kanban_pipeline_id?: string | null
        deal_kanban_selection?: string | null
      }) =>
        withProject(app, projectB, (trx) =>
          trx
            .updateTable('view_setting')
            .set(values)
            .where('user_id', '=', 'user-2')
            .returning(['deal_kanban_pipeline_id', 'deal_kanban_selection'])
            .executeTakeFirstOrThrow(),
        )

      it('роль приложения пишет воронку своего проекта и выбор; воронка чужого проекта — отказ ключа', async () => {
        const ownPipeline = await pipelineIn(projectB, 'view-own')
        const foreignPipeline = await pipelineIn(projectA, 'view-foreign')
        expect(
          await updateInB({
            deal_kanban_pipeline_id: ownPipeline,
            deal_kanban_selection: JSON.stringify({ owner: 'me', closed: '1' }),
          }),
        ).toEqual({
          deal_kanban_pipeline_id: ownPipeline,
          deal_kanban_selection: { owner: 'me', closed: '1' },
        })
        await expect(updateInB({ deal_kanban_pipeline_id: foreignPipeline })).rejects.toThrow(
          /view_setting_kanban_pipeline_fkey/,
        )
      })

      it('выбор — только объект; удалённая воронка обнуляет только воронку, строка остаётся', async () => {
        for (const value of ['"owner=me"', '[]', '1']) {
          await expect(updateInB({ deal_kanban_selection: value })).rejects.toThrow(
            /view_setting_kanban_selection_object/,
          )
        }
        const doomed = await pipelineIn(projectB, 'view-doomed')
        await updateInB({
          deal_kanban_pipeline_id: doomed,
          deal_kanban_selection: JSON.stringify({ filter_id: 'x' }),
        })
        await owner.deleteFrom('pipeline').where('id', '=', doomed).execute()
        const row = await owner
          .selectFrom('view_setting')
          .select(['deal_kanban_pipeline_id', 'deal_kanban_selection', 'deal_kanban_sort_column'])
          .where('project_id', '=', projectB)
          .where('user_id', '=', 'user-2')
          .executeTakeFirstOrThrow()
        expect(row).toEqual({
          deal_kanban_pipeline_id: null,
          deal_kanban_selection: { filter_id: 'x' },
          deal_kanban_sort_column: 'title',
        })
      })
    })

    // Колонки списков (тикет crm-pipedrive-look/14, 0058_view_setting_list_columns).
    describe('колонки списков', () => {
      const columnsInB = (value: string) =>
        withProject(app, projectB, (trx) =>
          trx
            .updateTable('view_setting')
            .set({ list_columns: value })
            .where('user_id', '=', 'user-2')
            .returning('list_columns')
            .executeTakeFirstOrThrow(),
        )

      it('роль приложения пишет наборы колонок своего проекта; из чужого проекта их не видно и не изменить', async () => {
        const columns = { deals: ['amount', 'title'], tasks: ['subject', 'done'] }
        expect(await columnsInB(JSON.stringify(columns))).toEqual({ list_columns: columns })
        // Из проекта A строку проекта B не видно и не изменить.
        const fromA = await withProject(app, projectA, (trx) =>
          trx
            .updateTable('view_setting')
            .set({ list_columns: '{}' })
            .where('user_id', '=', 'user-2')
            .returning('list_columns')
            .execute(),
        )
        expect(fromA).toEqual([])
        const row = await owner
          .selectFrom('view_setting')
          .select('list_columns')
          .where('project_id', '=', projectB)
          .where('user_id', '=', 'user-2')
          .executeTakeFirstOrThrow()
        expect(row).toEqual({ list_columns: columns })
      })

      it('форма — объект известных списков с массивами строк', async () => {
        for (const value of [
          '[]',
          '"deals"',
          '{"leads": ["title"]}',
          '{"deals": "title"}',
          '{"deals": [1]}',
          '{"tasks": [["done"]]}',
        ]) {
          await expect(columnsInB(value), value).rejects.toThrow(/view_setting_list_columns_shape/)
        }
        expect(await columnsInB('{}')).toEqual({ list_columns: {} })
      })
    })
  })

  describe('метки сделок (deal_label, deal_label_link) для роли приложения', () => {
    const labelTables = ['deal_label', 'deal_label_link'] as const

    interface LabelWorld {
      labelId: string
      dealId: string
      apiKeyId: string
      pipelineId: string
      stageId: string
    }
    const world = new Map<string, LabelWorld>()
    const of = (projectId: string): LabelWorld => {
      const found = world.get(projectId)
      if (!found) throw new Error(`нет данных меток проекта ${projectId}`)
      return found
    }

    /** Сделка, ключ API, метка и метка на сделке — служебной ролью. */
    async function seedLabels(projectId: string, n: number): Promise<LabelWorld> {
      const pipeline = await owner
        .insertInto('pipeline')
        .values({ project_id: projectId, code: 'labels_iso', name: 'Мітки', position: 91 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const stage = await owner
        .insertInto('stage')
        .values({ project_id: projectId, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const apiKey = await owner
        .insertInto('api_key')
        .values({
          project_id: projectId,
          name: 'Ключ міток',
          secret_hash: String(7 + n).repeat(64),
          secret_prefix: `labels0${n}`,
          created_by: 'user-1',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const label = await owner
        .insertInto('deal_label')
        .values({ project_id: projectId, name: 'Після зустрічі', color: 'green', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const world = {
        labelId: label.id,
        dealId: '',
        apiKeyId: apiKey.id,
        pipelineId: pipeline.id,
        stageId: stage.id,
      }
      world.dealId = await seedDeal(projectId, world, 'Угода з міткою')
      await owner
        .insertInto('deal_label_link')
        .values({
          project_id: projectId,
          deal_id: world.dealId,
          label_id: label.id,
          created_by: 'user-1',
        })
        .execute()
      return world
    }

    /** Сделка нового контакта в воронке меток проекта — служебной ролью. */
    async function seedDeal(
      projectId: string,
      { pipelineId, stageId }: Pick<LabelWorld, 'pipelineId' | 'stageId'>,
      title: string,
    ): Promise<string> {
      const contact = await owner
        .insertInto('contact')
        .values({ project_id: projectId, first_name: 'Мітка', last_name: 'Вигадана' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const deal = await owner
        .insertInto('deal')
        .values({
          project_id: projectId,
          title,
          pipeline_id: pipelineId,
          stage_id: stageId,
          primary_contact_id: contact.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      return deal.id
    }

    beforeAll(async () => {
      world.set(projectA, await seedLabels(projectA, 0))
      world.set(projectB, await seedLabels(projectB, 1))
    })

    /** Новая метка проекта B под ролью приложения; `values` меняет поля. */
    const insertLabelInB = (values: Partial<Insertable<DealLabelTable>> = {}) =>
      withProject(app, projectB, (trx) =>
        trx
          .insertInto('deal_label')
          .values({ project_id: projectB, name: 'Нова', color: 'blue', position: 2, ...values })
          .returning('id')
          .executeTakeFirstOrThrow(),
      )

    /** Метка на сделке проекта B под ролью приложения; `values` меняет поля. */
    const insertLinkInB = (values: Partial<Insertable<DealLabelLinkTable>>) =>
      withProject(app, projectB, (trx) =>
        trx
          .insertInto('deal_label_link')
          .values({
            project_id: projectB,
            deal_id: of(projectB).dealId,
            label_id: of(projectB).labelId,
            ...values,
          })
          .execute(),
      )

    it('select * без where: внутри withProject(A) — только строки A, внутри B — только B, без проекта — ноль', async () => {
      for (const [projectId, other] of [
        [projectA, projectB],
        [projectB, projectA],
      ] as const) {
        for (const table of labelTables) {
          const { rows } = await withProject(app, projectId, (trx) =>
            sql<{ project_id: string }>`select * from ${sql.table(table)}`.execute(trx),
          )
          expect({ table, count: rows.length }).toEqual({ table, count: 1 })
          expect({ table, foreign: rows.filter((r) => r.project_id === other).length }).toEqual({
            table,
            foreign: 0,
          })
        }
        // Связь проекта A по id её метки в контексте B не найти.
        const byId = await withProject(app, other, (trx) =>
          trx
            .selectFrom('deal_label_link')
            .select('deal_id')
            .where('label_id', '=', of(projectId).labelId)
            .execute(),
        )
        expect(byId).toEqual([])
      }
      for (const table of labelTables) {
        const outside = await sql`select * from ${sql.table(table)}`.execute(app)
        expect({ table, rows: outside.rows }).toEqual({ table, rows: [] })
      }
    })

    it('внутри withProject(B) нельзя записать метку и связь в проект A, а чужие строки не меняются', async () => {
      await expect(insertLabelInB({ project_id: projectA })).rejects.toThrow(/row-level security/)
      await expect(
        insertLinkInB({
          project_id: projectA,
          deal_id: of(projectA).dealId,
          label_id: of(projectA).labelId,
          created_by: 'user-1',
        }),
      ).rejects.toThrow(/row-level security/)
      // Чужие строки для update и delete невидимы: ничего не изменено.
      const result = await withProject(app, projectB, async (trx) => ({
        renamed: await trx
          .updateTable('deal_label')
          .set({ name: 'Захоплено' })
          .where('id', '=', of(projectA).labelId)
          .executeTakeFirst(),
        deleted: await trx
          .deleteFrom('deal_label_link')
          .where('label_id', '=', of(projectA).labelId)
          .executeTakeFirst(),
      }))
      expect(result.renamed.numUpdatedRows).toBe(0n)
      expect(result.deleted.numDeletedRows).toBe(0n)
      const label = await owner
        .selectFrom('deal_label')
        .select('name')
        .where('id', '=', of(projectA).labelId)
        .executeTakeFirstOrThrow()
      expect(label.name).toBe('Після зустрічі')
      const links = await owner
        .selectFrom('deal_label_link')
        .select('deal_id')
        .where('label_id', '=', of(projectA).labelId)
        .execute()
      expect(links).toEqual([{ deal_id: of(projectA).dealId }])
    })

    it('связь с меткой, сделкой или ключом чужого проекта не вставляется (составные ключи)', async () => {
      const dealB = await seedDeal(projectB, of(projectB), 'Угода без міток')
      await expect(
        insertLinkInB({ deal_id: dealB, label_id: of(projectA).labelId, created_by: 'user-1' }),
      ).rejects.toThrow(/violates foreign key constraint "deal_label_link_label_fkey"/)
      await expect(
        insertLinkInB({ deal_id: of(projectA).dealId, created_by: 'user-1' }),
      ).rejects.toThrow(/violates foreign key constraint "deal_label_link_deal_fkey"/)
      await expect(
        insertLinkInB({ deal_id: dealB, created_by_api_key_id: of(projectA).apiKeyId }),
      ).rejects.toThrow(/violates foreign key constraint "deal_label_link_api_key_fkey"/)
      // Своя метка на своей сделке — можно, ключом своего проекта; повтор пары — отказ.
      await insertLinkInB({ deal_id: dealB, created_by_api_key_id: of(projectB).apiKeyId })
      await expect(insertLinkInB({ deal_id: dealB, created_by: 'user-2' })).rejects.toThrow(
        /duplicate key value violates unique constraint "deal_label_link_pkey"/,
      )
      await owner.deleteFrom('deal').where('id', '=', dealB).execute()
    })

    it('автор связи — ровно один: без автора и с двумя авторами не вставляется', async () => {
      const label = await insertLabelInB({ name: 'Автор' })
      await expect(insertLinkInB({ label_id: label.id })).rejects.toThrow(
        /violates check constraint "deal_label_link_one_author"/,
      )
      await expect(
        insertLinkInB({
          label_id: label.id,
          created_by: 'user-2',
          created_by_api_key_id: of(projectB).apiKeyId,
        }),
      ).rejects.toThrow(/violates check constraint "deal_label_link_one_author"/)
      await insertLinkInB({ label_id: label.id, created_by: 'user-2' })
      await owner.deleteFrom('deal_label').where('id', '=', label.id).execute()
    })

    it('название 1–50 без пробелов по краям, уникально в проекте без учёта регистра; цвет — из восьми', async () => {
      for (const name of ['', '   ', ' Пробіл', 'м'.repeat(51)]) {
        await expect(insertLabelInB({ name }), JSON.stringify(name)).rejects.toThrow(
          /violates check constraint "deal_label_name_valid"/,
        )
      }
      await expect(insertLabelInB({ name: 'після ЗУСТРІЧІ' })).rejects.toThrow(
        /duplicate key value violates unique constraint "deal_label_name_key"/,
      )
      await expect(insertLabelInB({ color: 'teal' })).rejects.toThrow(
        /violates check constraint "deal_label_color_values"/,
      )
      const { rows } = await sql<{ definition: string }>`
        select pg_get_constraintdef(oid) as definition from pg_constraint
        where conname = 'deal_label_color_values' and conrelid = 'public.deal_label'::regclass
      `.execute(owner)
      expect(
        [...(rows[0]?.definition ?? '').matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]).sort(),
      ).toEqual([...DEAL_LABEL_COLOR_KEYS].sort())
      // 50 символов — можно.
      const ok = await insertLabelInB({ name: 'м'.repeat(50) })
      await owner.deleteFrom('deal_label').where('id', '=', ok.id).execute()
    })

    it('удаление метки уносит её связи; окончательное удаление сделки — тоже, метка остаётся', async () => {
      const label = await insertLabelInB({ name: 'Каскад' })
      await insertLinkInB({ label_id: label.id, created_by: 'user-2' })
      await withProject(app, projectB, (trx) =>
        trx.deleteFrom('deal_label').where('id', '=', label.id).execute(),
      )
      const links = await owner
        .selectFrom('deal_label_link')
        .select('deal_id')
        .where('label_id', '=', label.id)
        .execute()
      expect(links).toEqual([])

      const temp = await seedDeal(projectB, of(projectB), 'Тимчасова')
      await insertLinkInB({ deal_id: temp, created_by: 'user-2' })
      await owner.deleteFrom('deal').where('id', '=', temp).execute()
      const left = await owner
        .selectFrom('deal_label_link')
        .select('label_id')
        .where('deal_id', '=', temp)
        .execute()
      expect(left).toEqual([])
      const kept = await owner
        .selectFrom('deal_label')
        .select('id')
        .where('id', '=', of(projectB).labelId)
        .execute()
      expect(kept).toHaveLength(1)
    })

    it('права роли приложения: метка — правка по списку столбцов, связь — без правки', async () => {
      const tableGrants = async (table: string) =>
        (
          await sql<{ privilege: string }>`
            select p.privilege_type as privilege
            from pg_class c, aclexplode(c.relacl) p
            where c.oid = ${`public.${table}`}::regclass and p.grantee = 'alpi_app'::regrole
          `.execute(owner)
        ).rows
          .map((r) => r.privilege)
          .sort()
      const columnGrants = async (table: string) =>
        (
          await sql<{ grant: string }>`
            select a.attname || ': ' || p.privilege_type as grant
            from pg_attribute a, aclexplode(a.attacl) p
            where a.attrelid = ${`public.${table}`}::regclass and p.grantee = 'alpi_app'::regrole
          `.execute(owner)
        ).rows
          .map((r) => r.grant)
          .sort()
      const grantsOf = (privilege: string, columns: string[]) =>
        columns.map((column) => `${column}: ${privilege}`)

      expect(await tableGrants('deal_label')).toEqual(['DELETE', 'SELECT'])
      expect(await columnGrants('deal_label')).toEqual(
        [
          ...grantsOf('INSERT', ['project_id', 'name', 'color', 'position', 'created_by']),
          ...grantsOf('UPDATE', ['name', 'color', 'position', 'updated_at']),
        ].sort(),
      )
      expect(await tableGrants('deal_label_link')).toEqual(['DELETE', 'SELECT'])
      expect(await columnGrants('deal_label_link')).toEqual(
        grantsOf('INSERT', [
          'project_id',
          'deal_id',
          'label_id',
          'created_by',
          'created_by_api_key_id',
          'created_by_intake_source_id',
        ]).sort(),
      )

      // Проект и автора метки роль приложения сменить не может; связь не правится вовсе.
      for (const set of [{ project_id: projectA }, { created_by: 'user-2' }] as const) {
        await expect(
          withProject(app, projectB, (trx) =>
            trx
              .updateTable('deal_label')
              .set(set as Updateable<DealLabelTable>)
              .where('id', '=', of(projectB).labelId)
              .execute(),
          ),
          JSON.stringify(set),
        ).rejects.toThrow(/permission denied/)
      }
      await expect(
        withProject(app, projectB, (trx) =>
          trx
            .updateTable('deal_label_link')
            .set({ created_at: new Date() } as Updateable<DealLabelLinkTable>)
            .where('label_id', '=', of(projectB).labelId)
            .execute(),
        ),
      ).rejects.toThrow(/permission denied/)
    })
  })

  // Модель синхронизации с Pipedrive (тикет crm-pipedrive-sync/02, 0059_pipedrive_sync_model).
  describe('синхронизация с Pipedrive (0059) для роли приложения', () => {
    const unmapped = new Map<string, string>()
    const issues = new Map<string, string>()
    let accountIssueId = ''

    beforeAll(async () => {
      for (const projectId of [projectA, projectB]) {
        const row = await owner
          .insertInto('pipedrive_unmapped')
          .values({
            project_id: projectId,
            entity_type: 'deal',
            entity_id: `deal-${projectId}`,
            data: JSON.stringify({ test_field: 'значення' }),
          })
          .returning('id')
          .executeTakeFirstOrThrow()
        unmapped.set(projectId, row.id)
        const issue = await owner
          .insertInto('pipedrive_issue')
          .values({ project_id: projectId, entity: 'deal', pipedrive_id: '7', code: 'NO_CONTACT' })
          .returning('id')
          .executeTakeFirstOrThrow()
        issues.set(projectId, issue.id)
      }
      const account = await owner
        .insertInto('pipedrive_issue')
        .values({ project_id: null, entity: 'deal', pipedrive_id: '8', code: 'NO_ROUTE' })
        .returning('id')
        .executeTakeFirstOrThrow()
      accountIssueId = account.id
    })

    const idOf = (rows: Map<string, string>, projectId: string) => rows.get(projectId) ?? ''

    it('pipedrive_unmapped и pipedrive_issue: строки A не видны и не меняются в контексте B', async () => {
      for (const table of ['pipedrive_unmapped', 'pipedrive_issue'] as const) {
        const ids = table === 'pipedrive_unmapped' ? unmapped : issues
        const seen = await withProject(app, projectB, (trx) =>
          sql<{ id: string }>`select id from ${sql.table(table)}`.execute(trx),
        )
        expect(seen.rows.map((r) => r.id)).toEqual([idOf(ids, projectB)])

        const changed = await withProject(app, projectB, (trx) =>
          sql`update ${sql.table(table)} set project_id = ${projectB} where id = ${idOf(ids, projectA)}`.execute(
            trx,
          ),
        )
        expect(changed.numAffectedRows).toBe(0n)
        const row = await sql<{ project_id: string }>`
          select project_id from ${sql.table(table)} where id = ${idOf(ids, projectA)}
        `.execute(owner)
        expect(row.rows).toEqual([{ project_id: projectA }])
      }

      const deleted = await withProject(app, projectB, (trx) =>
        trx
          .deleteFrom('pipedrive_unmapped')
          .where('id', '=', idOf(unmapped, projectA))
          .executeTakeFirst(),
      )
      expect(deleted.numDeletedRows).toBe(0n)

      await expect(
        withProject(app, projectB, (trx) =>
          trx
            .insertInto('pipedrive_unmapped')
            .values({ project_id: projectA, entity_type: 'deal', entity_id: 'x', data: '{}' })
            .execute(),
        ),
      ).rejects.toThrow(/row-level security/)
      await expect(
        withProject(app, projectB, (trx) =>
          trx
            .insertInto('pipedrive_issue')
            .values({ project_id: projectA, entity: 'deal', pipedrive_id: '9', code: 'NO_CONTACT' })
            .execute(),
        ),
      ).rejects.toThrow(/row-level security/)
    })

    it('проблема без проекта: роли приложения не видна обычным select, видна через pipedrive_account_issues()', async () => {
      const inProject = await withProject(app, projectA, (trx) =>
        trx.selectFrom('pipedrive_issue').select('id').execute(),
      )
      expect(inProject.map((r) => r.id)).toEqual([idOf(issues, projectA)])
      expect(await app.selectFrom('pipedrive_issue').select('id').execute()).toEqual([])

      await expect(
        withProject(app, projectA, (trx) =>
          trx
            .insertInto('pipedrive_issue')
            .values({ project_id: null, entity: 'deal', pipedrive_id: '9', code: 'NO_ROUTE' })
            .execute(),
        ),
      ).rejects.toThrow(/row-level security/)

      const expected = [
        {
          id: accountIssueId,
          entity: 'deal',
          pipedrive_id: '8',
          code: 'NO_ROUTE',
          blocking: false,
          first_seen_at: expect.any(Date),
          last_seen_at: expect.any(Date),
          resolved_at: null,
        },
      ]
      // Функция отдаёт только строки без проекта: и без проекта, и внутри withProject.
      const plain = await sql`select * from pipedrive_account_issues()`.execute(app)
      expect(plain.rows).toEqual(expected)
      const inside = await withProject(app, projectA, (trx) =>
        sql`select * from pipedrive_account_issues()`.execute(trx),
      )
      expect(inside.rows).toEqual(expected)
    })

    it('версия проблемы (source_time, миграция 0060): B не меняет версию проблемы A; функции аккаунта закрывают только не новее версии', async () => {
      const changed = await withProject(app, projectB, (trx) =>
        sql`update pipedrive_issue set source_time = now() where id = ${idOf(issues, projectA)}`.execute(
          trx,
        ),
      )
      expect(changed.numAffectedRows).toBe(0n)
      const row = await owner
        .selectFrom('pipedrive_issue')
        .select('source_time')
        .where('id', '=', idOf(issues, projectA))
        .executeTakeFirstOrThrow()
      expect(row.source_time).toBeNull()

      const newer = '2026-05-01T00:00:00Z'
      const older = '2026-04-01T00:00:00Z'
      await sql`select pipedrive_account_issue_raise('deal', '11', 'NO_ROUTE', true, ${newer}::timestamptz)`.execute(
        app,
      )
      // Повтор старой версией хранит самую новую.
      await sql`select pipedrive_account_issue_raise('deal', '11', 'NO_ROUTE', true, ${older}::timestamptz)`.execute(
        app,
      )
      const stored = async () =>
        owner
          .selectFrom('pipedrive_issue')
          .select(['source_time', 'resolved_at'])
          .where('project_id', 'is', null)
          .where('pipedrive_id', '=', '11')
          .executeTakeFirstOrThrow()
      expect(new Date((await stored()).source_time ?? 0).toISOString()).toBe(
        new Date(newer).toISOString(),
      )
      const notClosed = await sql<{ n: number }>`
        select pipedrive_account_issue_resolve('deal', '11', 'NO_ROUTE', ${older}::timestamptz) as n
      `.execute(app)
      expect(notClosed.rows[0]?.n).toBe(0)
      expect((await stored()).resolved_at).toBeNull()
      const closed = await sql<{ n: number }>`
        select pipedrive_account_issue_resolve('deal', '11', 'NO_ROUTE', ${newer}::timestamptz) as n
      `.execute(app)
      expect(closed.rows[0]?.n).toBe(1)
      expect((await stored()).resolved_at).not.toBeNull()
    })

    it('проблема — только id и код: имя или телефон в pipedrive_id и code база не пускает', async () => {
      for (const values of [
        { pipedrive_id: 'Іван Петренко', code: 'NO_CONTACT' },
        { pipedrive_id: '+380 67 000 00 00', code: 'NO_CONTACT' },
        { pipedrive_id: '7', code: 'Немає контакту' },
      ]) {
        await expect(
          owner
            .insertInto('pipedrive_issue')
            .values({ project_id: projectA, entity: 'deal', ...values })
            .execute(),
        ).rejects.toThrow(/pipedrive_issue_.*_check/)
      }
    })

    it('права роли приложения: таблицы аккаунта — select, insert, update, delete; проблемы — без delete', async () => {
      const { rows } = await sql<{ table: string; privileges: string[] }>`
        select t.name as "table", array_agg(p.privilege order by p.privilege) as privileges
        from unnest(array['pipedrive_route', 'pipedrive_cursor', 'pipedrive_inbox',
          'pipedrive_issue', 'pipedrive_unmapped', 'pipedrive_pipeline_skip']) as t(name)
        cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE',
          'REFERENCES', 'TRIGGER']) as p(privilege)
        where has_table_privilege(${APP_USER}, t.name, p.privilege)
        group by t.name
        order by t.name
      `.execute(owner)
      const full = ['DELETE', 'INSERT', 'SELECT', 'UPDATE']
      expect(rows).toEqual([
        { table: 'pipedrive_cursor', privileges: full },
        { table: 'pipedrive_inbox', privileges: full },
        { table: 'pipedrive_issue', privileges: ['INSERT', 'SELECT', 'UPDATE'] },
        { table: 'pipedrive_pipeline_skip', privileges: ['DELETE', 'INSERT', 'SELECT'] },
        { table: 'pipedrive_route', privileges: full },
        { table: 'pipedrive_unmapped', privileges: full },
      ])
    })

    it('индекс external_link_record_idx: номер Pipedrive ищется по записи CRM', async () => {
      const { rows } = await sql<{ name: string; definition: string }>`
        select indexname as name, indexdef as definition from pg_indexes
        where schemaname = 'public' and tablename = 'external_link'
          and indexname in ('external_link_record_idx', 'external_link_entity_idx')
      `.execute(owner)
      expect(rows.map((r) => r.name)).toEqual(['external_link_record_idx'])
      expect(rows[0]?.definition).toMatch(/\(project_id, entity_id, entity_type, source\)$/)
    })

    it('поиск ссылки по id внешней системы идёт по уникальному ключу и без статистики таблицы', async () => {
      const trx = await owner.startTransaction().execute()
      try {
        // Как посреди первичной загрузки: строк много, а статистики о них ещё нет.
        await sql`
          insert into external_link (project_id, entity_type, entity_id, source, external_id)
          select ${projectA}::uuid, 'contact', gen_random_uuid()::text, 'pipedrive', n::text
          from generate_series(1, 5000) n
        `.execute(trx)
        const { rows } = await sql<{ 'QUERY PLAN': string }>`
          explain select entity_id from external_link
          where project_id = ${sql.lit(projectA)}::uuid and entity_type = 'contact'
            and source = 'pipedrive' and external_id = '4321'
        `.execute(trx)
        expect(rows.map((r) => r['QUERY PLAN']).join('\n')).toContain(
          'external_link_project_id_entity_type_source_external_id_key',
        )
      } finally {
        await trx.rollback().execute()
      }
    })

    it('функции 0059 — security definer с фиксированным search_path, EXECUTE только у alpi_app', async () => {
      const { rows } = await sql<{
        name: string
        definer: boolean
        config: string[]
        grantees: string[]
      }>`
        select p.proname as name, p.prosecdef as definer, p.proconfig as config,
          array(
            select case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end
            from aclexplode(p.proacl) a
            where a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner
            order by 1
          ) as grantees
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname like 'pipedrive%'
        order by p.proname
      `.execute(owner)
      const definer = {
        definer: true,
        config: ['search_path=pg_catalog, pg_temp'],
        grantees: ['alpi_app'],
      }
      expect(rows).toEqual([
        { name: 'pipedrive_account_issue_raise', ...definer },
        { name: 'pipedrive_account_issue_resolve', ...definer },
        { name: 'pipedrive_account_issues', ...definer },
        { name: 'pipedrive_apply_source_times', ...definer },
        { name: 'pipedrive_replace_deal_history', ...definer },
        { name: 'pipedrive_replace_stage_entries', ...definer },
      ])
    })

    it('белый список pipedrive_apply_source_times — ровно столбцы времени, которые роль приложения не вставляет', async () => {
      const { rows } = await sql<{ table: string; column: string }>`
        select c.table_name as "table", c.column_name as "column"
        from information_schema.columns c
        where c.table_schema = 'public'
          and c.table_name in ('deal', 'contact', 'organization', 'note', 'file', 'task',
            'deal_product')
          and c.column_name in ('created_at', 'updated_at', 'stage_changed_at')
          and not has_column_privilege('alpi_app', c.table_name, c.column_name, 'INSERT')
        order by 1, 2
      `.execute(owner)
      const listed = Object.entries(SOURCE_TIMES)
        .flatMap(([table, columns]) => columns.map((column) => ({ table, column })))
        .sort((x, y) => `${x.table}.${x.column}`.localeCompare(`${y.table}.${y.column}`))
      expect(rows).toEqual(listed)
      // deal_product.created_at роль приложения вставляет сама — в списке его нет.
      expect(listed.some((r) => r.table === 'deal_product')).toBe(false)
    })

    it('роль приложения не может вставить deal.created_at и изменить project.pipedrive_mirror', async () => {
      await expect(
        withProject(app, projectA, (trx) =>
          sql`
            insert into deal (project_id, title, pipeline_id, stage_id, primary_contact_id, created_at)
            values (${projectA}, 'x', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), now())
          `.execute(trx),
        ),
      ).rejects.toThrow(/permission denied for table deal/)
      await expect(
        withProject(app, projectA, (trx) =>
          trx
            .updateTable('project')
            .set({ pipedrive_mirror: true })
            .where('id', '=', projectA)
            .execute(),
        ),
      ).rejects.toThrow(/permission denied for table project/)
      await expect(setPipedriveMirror(app, projectA, true)).rejects.toThrow(
        /permission denied for table project/,
      )
    })

    it('setPipedriveMirror служебной ролью ставит и снимает флаг, снятие пишет pipedrive_switched_at', async () => {
      const { id } = await createProject(owner, { code: 'mirror', name: 'Дзеркало' })
      const mirror = () =>
        owner
          .selectFrom('project')
          .select(['pipedrive_mirror', 'pipedrive_switched_at'])
          .where('id', '=', id)
          .executeTakeFirstOrThrow()
      expect(await mirror()).toEqual({ pipedrive_mirror: false, pipedrive_switched_at: null })

      const on = await setPipedriveMirror(owner, id, true)
      expect(on).toMatchObject({ id, pipedrive_mirror: true, pipedrive_switched_at: null })
      expect(await mirror()).toEqual({ pipedrive_mirror: true, pipedrive_switched_at: null })

      const before = Date.now()
      const off = await setPipedriveMirror(owner, id, false)
      expect(off.pipedrive_mirror).toBe(false)
      expect(off.pipedrive_switched_at?.getTime()).toBeGreaterThanOrEqual(before - 1000)
      expect(await mirror()).toEqual({
        pipedrive_mirror: false,
        pipedrive_switched_at: off.pipedrive_switched_at,
      })

      // Снова в зеркале: время выхода очищается.
      expect(await setPipedriveMirror(owner, id, true)).toMatchObject({
        pipedrive_mirror: true,
        pipedrive_switched_at: null,
      })

      const missing = '00000000-0000-4000-8000-000000000000'
      await expect(setPipedriveMirror(owner, missing, true)).rejects.toThrow(missing)
    })

    it('pipedrive_mirror по умолчанию false у новых и у существовавших до 0059 проектов', async () => {
      const created = await createProject(owner, { code: 'fresh', name: 'Новий' })
      expect(created.pipedrive_mirror).toBe(false)

      await sql`create database mirror_default_check`.execute(owner)
      const url = new URL(testDb.connectionString)
      url.pathname = '/mirror_default_check'
      const scratch = createDb(url.href)
      try {
        const to0058 = await createMigrator(scratch).migrateTo('0058_view_setting_list_columns')
        expect(to0058.error).toBeUndefined()
        await sql`insert into project (code, name) values ('old', 'Старий')`.execute(scratch)
        const latest = await migrateToLatest(scratch)
        expect(latest.map((r) => [r.migrationName, r.status])).toEqual([
          ['0059_pipedrive_sync_model', 'Success'],
          ['0060_pipedrive_issue_version', 'Success'],
          ['0061_pipedrive_deal_history', 'Success'],
          ['0062_registration_created_idx', 'Success'],
          ['0063_idempotency_author_access', 'Success'],
          ['0064_sign_in_attempt', 'Success'],
          ['0066_merged_tasks', 'Success'],
          ['0067_several_open_deals', 'Success'],
          ['0068_intake_source_deal_mode', 'Success'],
          ['0069_external_link_record_idx', 'Success'],
          ['0070_pipedrive_pipeline_skip', 'Success'],
          ['0071_task_note_length', 'Success'],
          ['0072_task_without_date', 'Success'],
          ['0073_lost_without_reason', 'Success'],
          ['0074_seven_card_fields', 'Success'],
          ['0075_phones_as_entered', 'Success'],
          ['0076_team_without_lead', 'Success'],
          ['0077_deal_without_contact', 'Success'],
          ['0078_line_discount_tax_comment', 'Success'],
          ['0079_fields_from_pipedrive', 'Success'],
          ['0080_deal_created_at_editable', 'Success'],
          ['0081_intake_source_settings', 'Success'],
          ['0082_several_teams', 'Success'],
          ['0083_webinar_views_of_contact', 'Success'],
          ['0084_sign_in_reset_notice', 'Success'],
          ['0085_morning_reminder', 'Success'],
          ['0086_file_api_key_author', 'Success'],
          ['0087_note_edited', 'Success'],
          ['0088_value_lists', 'Success'],
          ['0089_required_system_fields', 'Success'],
          ['0090_deal_pipeline_owner_index', 'Success'],
          ['0091_next_task_window', 'Success'],
          ['0092_personal_time_zone', 'Success'],
          ['0093_intake_deal_targets', 'Success'],
          ['0094_file_task', 'Success'],
          ['0095_more_required_fields', 'Success'],
          ['0096_project_currencies', 'Success'],
          ['0097_product_prices', 'Success'],
          ['0098_exchange_rate_currencies', 'Success'],
          ['0099_intake_money_field_currency', 'Success'],
        ])
        const { rows } = await sql<{
          pipedrive_mirror: boolean
          pipedrive_switched_at: Date | null
        }>`
          select pipedrive_mirror, pipedrive_switched_at from project where code = 'old'
        `.execute(scratch)
        expect(rows).toEqual([{ pipedrive_mirror: false, pipedrive_switched_at: null }])
      } finally {
        await scratch.destroy()
      }
    })
  })

  describe('роль приложения', () => {
    it('не суперпользователь, без BYPASSRLS, не владеет таблицами и не член роли владельца', async () => {
      const roles = await sql<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>`
        select rolname, rolsuper, rolbypassrls from pg_roles
        where rolname in ('alpi_app', ${APP_USER}) order by rolname
      `.execute(owner)
      expect(roles.rows).toEqual([
        { rolname: 'alpi_app', rolsuper: false, rolbypassrls: false },
        { rolname: APP_USER, rolsuper: false, rolbypassrls: false },
      ])

      const owners = await sql<{ tablename: string; owned_by_app: boolean }>`
        select tablename, pg_has_role(${APP_USER}, tableowner, 'MEMBER') as owned_by_app
        from pg_tables where schemaname = 'public' order by tablename
      `.execute(owner)
      expect(owners.rows.length).toBeGreaterThanOrEqual(tablesOfMigration.length)
      expect(owners.rows.filter((r) => r.owned_by_app)).toEqual([])
    })

    it('схема pg-boss: роль приложения пользуется очередью, но ничем в схеме не владеет', async () => {
      const objects = await sql<{ kind: string; name: string; owned_by_app: boolean }>`
        select 'schema' as kind, n.nspname as name,
          pg_has_role(${APP_USER}, n.nspowner, 'MEMBER') as owned_by_app
        from pg_namespace n where n.nspname = 'pgboss'
        union all
        select 'table', c.relname, pg_has_role(${APP_USER}, c.relowner, 'MEMBER')
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'pgboss' and c.relkind in ('r', 'p')
      `.execute(owner)
      expect(objects.rows.some((r) => r.kind === 'table' && r.name === 'job')).toBe(true)
      expect(objects.rows.filter((r) => r.owned_by_app)).toEqual([])

      // Права очереди есть: читать и писать строки, звать функции pg-boss.
      const queues = await sql<{ n: number }>`select count(*)::int as n from pgboss.queue`.execute(
        app,
      )
      expect(queues.rows[0]?.n).toBeGreaterThanOrEqual(0)
      // Менять схему — нет.
      await expect(sql`create table pgboss.intruder (id int)`.execute(app)).rejects.toThrow(
        /permission denied/,
      )
      await expect(sql`drop table pgboss.job`.execute(app)).rejects.toThrow(/must be owner/)
    })

    it('не может отключить RLS ни на таблице, ни для своей сессии', async () => {
      await expect(
        sql`alter table external_link disable row level security`.execute(app),
      ).rejects.toThrow(/must be owner/)
      await expect(
        sql`alter table project_member no force row level security`.execute(app),
      ).rejects.toThrow(/must be owner/)
      await expect(
        sql`drop policy project_isolation on external_link`.execute(app),
      ).rejects.toThrow(/must be owner/)

      // row_security = off для роли без BYPASSRLS — ошибка запроса, а не все строки.
      await expect(
        app.transaction().execute(async (trx) => {
          await sql`set local row_security = off`.execute(trx)
          return sql`select * from external_link`.execute(trx)
        }),
      ).rejects.toThrow(/row-level security/)
    })

    it('не может создавать таблицы в схеме public', async () => {
      await expect(sql`create table intruder (id int)`.execute(app)).rejects.toThrow(
        /permission denied for schema public/,
      )
    })
  })

  // На project нет RLS: любое право записи у роли приложения задело бы чужой проект.
  describe('таблица project для роли приложения — только чтение', () => {
    it('из всех прав на project у alpi_app и у роли входа есть только SELECT', async () => {
      const { rows } = await sql<{ role: string; privilege: string }>`
        select r.role, p.privilege
        from unnest(array['alpi_app', ${APP_USER}]) as r(role)
        cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE',
          'REFERENCES', 'TRIGGER']) as p(privilege)
        where has_table_privilege(r.role, 'project', p.privilege)
        order by r.role
      `.execute(owner)
      expect(rows).toEqual([
        { role: 'alpi_app', privilege: 'SELECT' },
        { role: APP_USER, privilege: 'SELECT' },
      ])
    })

    it('delete проекта B внутри withProject(A) отказывает, строки B целы', async () => {
      await expect(
        withProject(app, projectA, (trx) =>
          trx.deleteFrom('project').where('id', '=', projectB).execute(),
        ),
      ).rejects.toThrow(/permission denied for table project/)
      await expect(
        withProject(app, projectA, (trx) => sql`delete from project`.execute(trx)),
      ).rejects.toThrow(/permission denied for table project/)

      expect(await rowsOfProject(owner, projectB)).toEqual({
        project: 1,
        external_link: 1,
        project_member: 2,
      })
    })

    it('update проекта B внутри withProject(A) отказывает, проект не изменён', async () => {
      await expect(
        withProject(app, projectA, (trx) =>
          trx.updateTable('project').set({ name: 'Чужой' }).where('id', '=', projectB).execute(),
        ),
      ).rejects.toThrow(/permission denied for table project/)

      const b = await owner
        .selectFrom('project')
        .select(['code', 'name'])
        .where('id', '=', projectB)
        .executeTakeFirst()
      expect(b).toEqual({ code: 'franch', name: 'Франч' })
    })

    it('createProject: роль приложения создать проект не может, служебная роль — может', async () => {
      await expect(createProject(app, { code: 'intruder', name: 'Чужак' })).rejects.toThrow(
        /permission denied for table project/,
      )
      expect(
        await owner.selectFrom('project').select('id').where('code', '=', 'intruder').execute(),
      ).toEqual([])

      const created = await createProject(owner, { code: 'third', name: 'Третий' })
      expect(created).toMatchObject({
        code: 'third',
        name: 'Третий',
        default_locale: 'uk',
        timezone: 'Europe/Kyiv',
      })
      expect(created.id).toMatch(/^[0-9a-f-]{36}$/)

      // Созданный проект виден приложению: project оно читает.
      const seen = await withProject(app, created.id, (trx) =>
        trx.selectFrom('project').select(['id', 'code']).where('id', '=', created.id).execute(),
      )
      expect(seen).toEqual([{ id: created.id, code: 'third' }])
    })
  })
})

async function rowsOfProject(
  db: Kysely<Database>,
  projectId: string,
): Promise<{ project: number; external_link: number; project_member: number }> {
  const { rows } = await sql<{ project: number; external_link: number; project_member: number }>`
    select
      (select count(*)::int from project where id = ${projectId}) as project,
      (select count(*)::int from external_link where project_id = ${projectId}) as external_link,
      (select count(*)::int from project_member where project_id = ${projectId}) as project_member
  `.execute(db)
  return rows[0] ?? { project: 0, external_link: 0, project_member: 0 }
}

/** Версия схемы pg-boss в базе; null — схемы нет. */
async function pgBossVersion(db: Kysely<Database>): Promise<number | null> {
  const { rows } = await sql<{ exists: boolean }>`
    select to_regclass('pgboss.version') is not null as exists
  `.execute(db)
  if (!rows[0]?.exists) return null
  const version = await sql<{ version: string }>`select version from pgboss.version`.execute(db)
  return Number(version.rows[0]?.version ?? 0)
}

async function existingTables(db: Kysely<Database>): Promise<string[]> {
  const { rows } = await sql<{ tablename: string }>`
    select tablename from pg_tables
    where schemaname = 'public' and tablename not like 'kysely_%'
    order by tablename
  `.execute(db)
  return rows.map((r) => r.tablename)
}
