import type { ColumnType, Generated } from 'kysely'

// Типы таблиц описаны вручную по migrations/0001_project_isolation.ts, 0002_auth.ts, 0004_roles.ts, 0005_audit.ts,
// 0006_teams.ts, 0007_jobs_bulk.ts, 0008_pipelines.ts, 0009_contacts.ts, 0010_deals.ts, 0011_products.ts и 0016_fields.ts; меняются
// вместе с миграциями. shortcut: без kysely-codegen расхождение с базой ловят только тесты на настоящей
// базе, перейти на codegen, когда таблиц станет больше нескольких.

/** Метка времени: читается как Date, при вставке необязательна (default now()). */
type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>

/**
 * Проект — отдельный бизнес. Глобальная таблица, без row-level security: приложение её только
 * читает, создаёт и меняет проекты служебная роль (`createProject`).
 */
export interface ProjectTable {
  id: Generated<string>
  code: string
  name: string
  default_locale: Generated<string>
  timezone: Generated<string>
  created_at: Timestamp
  updated_at: Timestamp
  /**
   * Проект в зеркале Pipedrive (ADR 0008, 0059_pipedrive_sync_model). Ставит и снимает служебная
   * роль (`setPipedriveMirror`).
   */
  pipedrive_mirror: Generated<boolean>
  /** Когда проект вышел из зеркала Pipedrive; null — не выходил или снова в зеркале. */
  pipedrive_switched_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >
}

/**
 * Настройки проекта (migrations/0073_lost_without_reason.ts), строка на проект; строки нет —
 * значения по умолчанию. Видна только в контексте своего проекта.
 */
export interface ProjectSettingTable {
  project_id: string
  /** «Требовать причину проигрыша»; по умолчанию false. */
  lost_reason_required: Generated<boolean>
  updated_at: Timestamp
}

/** Доступ пользователя к проекту. Видна только в контексте своего проекта. */
export interface ProjectMemberTable {
  id: Generated<string>
  project_id: string
  /** id учётной записи (`user.id`). */
  user_id: string
  /** Роль проекта (`role.id` того же проекта); у участника ровно одна роль. */
  role_id: string
  /** «Принимает новые сделки»: по умолчанию да. */
  accepts_new_deals: Generated<boolean>
  /** Участие отключено: пользователь не входит в проект. null — действует. */
  disabled_at: Date | string | null
  disabled_by: string | null
  created_at: Timestamp
  updated_at: Timestamp
  created_by: string | null
}

/**
 * Команда проекта. Видна только в контексте своего проекта. Тимлид один (`lead_user_id`) и сам
 * состоит в команде — защищает база (migrations/0006_teams.ts, 0082_several_teams.ts); вести он может
 * несколько команд.
 */
export interface TeamTable {
  id: Generated<string>
  project_id: string
  name: string
  /**
   * id учётной записи тимлида: участник этой команды (`team_member`). null — тимлида отключили,
   * нового ещё не назначили (migrations/0076_team_without_lead.ts).
   */
  lead_user_id: string | null
  created_at: Timestamp
  updated_at: Timestamp
  created_by: string | null
}

/**
 * Кто в какой команде (migrations/0082_several_teams.ts): строка на пару «команда — участник», у
 * участника может быть несколько команд. Видна только в контексте своего проекта.
 */
export interface TeamMemberTable {
  project_id: string
  team_id: string
  user_id: string
  /** Когда добавили: по нему и `team_id` упорядочены команды участника. */
  joined_at: Timestamp
  created_by: string | null
}

/**
 * Роль проекта. Видна только в контексте своего проекта. Роль «администратор» (`is_admin`)
 * не удаляется и не меняется — защищает база (migrations/0004_roles.ts).
 */
export interface RoleTable {
  id: Generated<string>
  project_id: string
  name: string
  /** Шаблон-источник: 'admin' | 'head' | 'teamlead' | 'manager'; null — своя роль. */
  template_key: string | null
  is_admin: Generated<boolean>
  /**
   * Права роли (RolePermissions из @alpi/shared). Читается объектом, пишется строкой JSON:
   * форму проверяет parseRolePermissions до записи.
   */
  permissions: ColumnType<unknown, string, string>
  created_at: Timestamp
  updated_at: Timestamp
  created_by: string | null
}

/**
 * Воронка проекта (migrations/0008_pipelines.ts). `code` уникален в проекте, «воронка
 * допродаж» (`is_upsell`) — не больше одной в проекте.
 */
export interface PipelineTable {
  id: Generated<string>
  project_id: string
  code: string
  name: string
  position: Generated<number>
  is_upsell: Generated<boolean>
  archived_at: Date | string | null
  created_at: Timestamp
  updated_at: Timestamp
  created_by: string | null
}

/** Этап воронки. Удаляется отметкой `deleted_at`: закрытые сделки на нём остаются. */
export interface StageTable {
  id: Generated<string>
  project_id: string
  pipeline_id: string
  name: string
  position: Generated<number>
  /**
   * Срок неактивности «Неактивна (днів)», 1…3650 (migrations/0039_saved_filter_model.ts);
   * null — выключено.
   */
  rotting_days: ColumnType<number | null, number | null | undefined, number | null>
  deleted_at: Date | string | null
  created_at: Timestamp
  updated_at: Timestamp
  created_by: string | null
}

/** Группа причин проигрыша; название уникально в проекте. */
export interface LostReasonGroupTable {
  id: Generated<string>
  project_id: string
  name: string
  position: Generated<number>
  archived_at: Date | string | null
  created_at: Timestamp
  updated_at: Timestamp
  created_by: string | null
}

/** Причина проигрыша; название уникально в группе. */
export interface LostReasonTable {
  id: Generated<string>
  project_id: string
  group_id: string
  name: string
  position: Generated<number>
  archived_at: Date | string | null
  created_at: Timestamp
  updated_at: Timestamp
  created_by: string | null
}

/** Внешняя ссылка: запись CRM ↔ запись во внешней системе (pipedrive, bitrix). */
export interface ExternalLinkTable {
  id: Generated<string>
  project_id: string
  entity_type: string
  entity_id: string
  source: string
  external_id: string
  created_at: Timestamp
  updated_at: Timestamp
  created_by: string | null
  /**
   * Email человека в Pipedrive при последнем сопоставлении (migrations/0084_sign_in_reset_notice.ts);
   * null — не ссылка `user` или неизвестен.
   */
  source_email: Generated<string | null>
  /**
   * Только у ссылок `note` (migrations/0087_note_edited.ts): версия заметки, которую убрал человек или
   * ключ API и которой в базе уже нет. Ставит триггер базы; null — такой не было.
   */
  removed_version: Generated<Date | string | null>
}

// Таблицы Better Auth: глобальные, без row-level security. Пишет в них Better Auth
// (apps/api/src/auth/auth.ts); id строк генерирует он же.

/** Учётная запись пользователя, одна на всю систему. */
export interface UserTable {
  id: string
  name: string
  email: string
  email_verified: Generated<boolean>
  image: string | null
  created_at: Timestamp
  updated_at: Timestamp
  two_factor_enabled: Generated<boolean>
  /** Роль плагина admin (вне проектов): 'admin' — владелец системы. */
  role: string | null
  banned: Generated<boolean>
  ban_reason: string | null
  ban_expires: Date | null
  /** Временный пароль: до его смены API пускает только к смене пароля и выходу. */
  must_change_password: Generated<boolean>
}

export interface SessionTable {
  id: string
  expires_at: Date
  token: string
  created_at: Timestamp
  updated_at: Timestamp
  ip_address: string | null
  user_agent: string | null
  user_id: string
  impersonated_by: string | null
  /** Сессия прошла второй фактор: только у таких доступ к API при включённой 2FA. */
  two_factor_verified: Generated<boolean>
}

export interface AccountTable {
  id: string
  account_id: string
  provider_id: string
  user_id: string
  access_token: string | null
  refresh_token: string | null
  id_token: string | null
  access_token_expires_at: Date | null
  refresh_token_expires_at: Date | null
  scope: string | null
  /** Хэш пароля. */
  password: string | null
  created_at: Timestamp
  updated_at: Timestamp
}

export interface VerificationTable {
  id: string
  identifier: string
  value: string
  expires_at: Date
  created_at: Timestamp
  updated_at: Timestamp
}

export interface TwoFactorTable {
  id: string
  /** Зашифрованный секрет TOTP. */
  secret: string
  /** Зашифрованные резервные коды. */
  backup_codes: string
  user_id: string
  verified: Generated<boolean | null>
  failed_verification_count: Generated<number | null>
  locked_until: Date | null
}

export interface RateLimitTable {
  id: string
  key: string
  count: number
  /** Миллисекунды Unix; bigint `pg` читает строкой. */
  last_request: ColumnType<string, number | string, number | string>
}

/** Попытка входа, занявшая место в пределе неудач (migrations/0064_sign_in_attempt.ts). */
export interface SignInAttemptTable {
  id: Generated<string>
  /** Путь Better Auth: /sign-in/email, /two-factor/verify-totp… */
  path: string
  ip: string
  /** SHA-256 от email в нижнем регистре. */
  account: string | null
  /** Браузер, в котором эта учётная запись уже входила с кодом 2FA. */
  device: string | null
  /** Миллисекунды Unix; bigint `pg` читает строкой. */
  at: ColumnType<string, number | string, number | string>
  /** Пароль или код ещё проверяется. */
  pending: Generated<boolean>
}

/**
 * Браузер, где учётная запись вошла с кодом 2FA (migrations/0064_sign_in_attempt.ts), или начатый
 * вход, который ждёт кода (apps/api/src/auth/pending-sign-in.ts).
 */
export interface KnownDeviceTable {
  /** Номер из подписанной cookie. */
  id: string
  user_id: string
  /** SHA-256 от email в нижнем регистре; у начатого входа — `pending`. */
  account: string
  /** Последний вход с кодом (начало входа), миллисекунды Unix; bigint `pg` читает строкой. */
  seen_at: ColumnType<string, number | string, number | string>
}

/** Принятый код второго фактора: второй раз действие он не подтвердит (0084_sign_in_reset_notice). */
export interface AcceptedCodeTable {
  user_id: string
  /** HMAC-SHA-256 кода с ключом API; самого кода здесь нет. */
  code_hash: string
  /** Миллисекунды Unix; bigint `pg` читает строкой. */
  accepted_at: ColumnType<string, number | string, never>
}

/**
 * Запись журнала (migrations/0005_audit.ts). Только добавление: роль приложения не может ни
 * изменить, ни удалить строку.
 */
interface AuditColumns {
  id: Generated<string>
  occurred_at: Timestamp
  /** Кто действовал (`user.id`); null — неизвестный пользователь или система. */
  actor_id: string | null
  /** Адрес клиента (inet; `pg` читает строкой). */
  ip: string | null
  /** Код действия из `@alpi/shared` (AuditAction). */
  action: string
  entity_type: string | null
  entity_id: string | null
  /** Подробности. Читается объектом, пишется строкой JSON. */
  details: ColumnType<Record<string, unknown>, string | undefined, never>
}

/** Журнал проекта: виден только в контексте своего проекта. */
export interface AuditLogTable extends AuditColumns {
  project_id: string
  /**
   * Ключ API, по запросу которого действовали (migrations/0019_api_keys.ts); не вместе с
   * `actor_id`.
   */
  actor_api_key_id: ColumnType<string | null, string | null | undefined, never>
}

/**
 * Журнал событий вне проекта (входы, 2FA). Роль приложения только добавляет строки; читает их
 * владелец системы через функцию `system_audit_events`.
 */
export interface SystemAuditLogTable extends AuditColumns {
  /** Email, который вводили при неудачном входе; у остальных событий null. */
  attempted_email: string | null
}

/** Состояние массовой операции: в очереди, идёт, закончена, остановлена целиком. */
export type BulkJobStatus = 'queued' | 'running' | 'done' | 'failed'

/**
 * Массовая операция (migrations/0007_jobs_bulk.ts). Видна только в контексте своего проекта;
 * роль приложения строки не удаляет.
 */
export interface BulkJobTable {
  id: Generated<string>
  project_id: string
  /** Кто запустил (`user.id`). */
  initiator_id: string
  /** Код действия из реестра массовых действий. */
  action: string
  /** `{ ids: [...] }` или `{ filter: {...} }`. Читается объектом, пишется строкой JSON. */
  selection: ColumnType<Record<string, unknown>, string, never>
  params: ColumnType<Record<string, unknown>, string | undefined, never>
  /**
   * Личный часовой пояс инициатора на момент запуска (0092_personal_time_zone): в нём считаются
   * относительные даты выбора; null — пояс проекта.
   */
  time_zone: ColumnType<string | null, string | null | undefined, never>
  /** Записи в порядке обработки; null — выбор ещё не развёрнут. */
  record_ids: string[] | null
  status: ColumnType<BulkJobStatus, BulkJobStatus | undefined, BulkJobStatus>
  total: number | null
  /** Обработано записей, с ошибкой — тоже. */
  processed: Generated<number>
  /** Записей с ошибкой. */
  failed: Generated<number>
  /** Почему операция остановилась целиком (`status = 'failed'`). */
  failure: string | null
  created_at: Timestamp
  started_at: Date | string | null
  finished_at: Date | string | null
}

/** Ошибка массовой операции по одной записи: запись не изменена. */
export interface BulkJobErrorTable {
  project_id: string
  bulk_job_id: string
  /** Место записи в `bulk_job.record_ids`. */
  position: number
  record_id: string
  code: string
  message: string | null
}

/**
 * Организация (migrations/0009_contacts.ts). Видна только в контексте своего проекта.
 * `deleted_at` — в корзине.
 */
export interface OrganizationTable {
  id: Generated<string>
  project_id: string
  name: string
  address: string | null
  website: string | null
  created_at: Timestamp
  updated_at: Timestamp
  created_by: string | null
  deleted_at: Date | string | null
  /** Значения пользовательских полей по коду (migrations/0016_fields.ts): объект JSON. */
  custom: ColumnType<Record<string, unknown>, string | undefined, string>
  deleted_by: string | null
  /** …или ключ API (migrations/0086); не вместе с `deleted_by`, только с `deleted_at`. */
  deleted_by_api_key_id: ColumnType<string | null, string | null | undefined, string | null>
  /**
   * Владелец организации (migrations/0053_record_owner.ts): участник проекта или null. На
   * видимость не влияет.
   */
  owner_id: ColumnType<string | null, string | null | undefined, string | null>
}

/**
 * Контакт — человек в проекте. Организация не больше одной. Охват считается от владельца
 * (`owner_id`), создателя (`created_by`) и доступных сделок (apps/api/src/contacts/scope.ts, тикет
 * crm-deals/30). `deleted_at` — в корзине.
 */
export interface ContactTable {
  id: Generated<string>
  project_id: string
  first_name: string
  last_name: string | null
  /** Язык общения — код из справочника contact_language; null — не указан. */
  language: string | null
  organization_id: string | null
  possible_duplicate: Generated<boolean>
  created_at: Timestamp
  updated_at: Timestamp
  created_by: string | null
  deleted_at: Date | string | null
  /** Значения пользовательских полей по коду (migrations/0016_fields.ts): объект JSON. */
  custom: ColumnType<Record<string, unknown>, string | undefined, string>
  deleted_by: string | null
  /** …или ключ API (migrations/0086); не вместе с `deleted_by`, только с `deleted_at`. */
  deleted_by_api_key_id: ColumnType<string | null, string | null | undefined, string | null>
  /** Ключ API, создавший контакт (migrations/0023); не вместе с `created_by`. */
  created_by_api_key_id: string | null
  /**
   * Контакт слит с этим (migrations/0027_contact_merge.ts) и скрыт: нет в списках, поиске и корзине;
   * запрос по id — 404 CONTACT_MERGED. Вместе с `merged_at`.
   */
  merged_into_id: ColumnType<string | null, never, string | null>
  merged_at: ColumnType<Date | string | null, never, Date | string | null>
  /** С каким контактом связана отметка «возможный дубль»; null — не связана или его нет. */
  possible_duplicate_of: ColumnType<string | null, string | null | undefined, string | null>
  /**
   * Владелец контакта (migrations/0053_record_owner.ts): участник проекта или null — менеджер,
   * за которым числится контакт, как «Владелец» персоны в Pipedrive.
   */
  owner_id: ColumnType<string | null, string | null | undefined, string | null>
  /** Должность (migrations/0079_fields_from_pipedrive.ts). */
  job_title: string | null
  /** date: читать как текст (to_char), иначе драйвер сдвинет день часовым поясом. */
  birthday: string | null
}

/**
 * Телефон контакта: номер как введён и ключ сравнения (migrations/0075_phones_as_entered.ts, тикет
 * crm-deals/18). Не больше одного основного у контакта; один номер бывает у нескольких контактов.
 */
export interface ContactPhoneTable {
  id: Generated<string>
  project_id: string
  contact_id: string
  /** Как введён: хотя бы одна цифра, до 100 знаков (phoneText из @alpi/shared). */
  phone: string
  /** Ключ точного сравнения (phoneKey из @alpi/shared); пишется вместе с `phone`. */
  phone_key: string
  /** Цифры ключа, для поиска по части номера; считает база. */
  phone_digits: ColumnType<string, never, never>
  /** Последние 9 цифр ключа (phoneTail из @alpi/shared); считает база. */
  phone_tail: ColumnType<string, never, never>
  /** Подпись номера («рабочий»): пишет загрузка из Pipedrive; null — нет. */
  label: ColumnType<string | null, string | null | undefined, string | null>
  is_primary: Generated<boolean>
  created_at: Timestamp
}

/** Email контакта в нижнем регистре; не больше одного основного у контакта. */
export interface ContactEmailTable {
  id: Generated<string>
  project_id: string
  contact_id: string
  email: string
  is_primary: Generated<boolean>
  created_at: Timestamp
}

/**
 * Журнал изменений «было → стало». Только добавление: роль приложения не может ни изменить, ни
 * удалить строку (историю стирает только `purge_from_trash` вместе с самой записью из корзины).
 */
export interface ChangeLogTable {
  id: Generated<string>
  project_id: string
  occurred_at: Timestamp
  actor_id: string | null
  /** Автор — ключ API (migrations/0019_api_keys.ts); не вместе с `actor_id`. */
  actor_api_key_id: ColumnType<string | null, string | null | undefined, never>
  /**
   * Автор — источник регистраций (migrations/0025_intake_sources.ts); не вместе с `actor_id` и
   * `actor_api_key_id`.
   */
  actor_intake_source_id: ColumnType<string | null, string | null | undefined, never>
  entity_type: string
  entity_id: string
  field: string
  /** Было и стало: значения JSON. Читаются значением, пишутся строкой JSON. */
  before: ColumnType<unknown, string | null, never>
  after: ColumnType<unknown, string | null, never>
  /**
   * Подписи номеров контакта до правки, {номер: подпись} (migrations/0075_phones_as_entered.ts):
   * только у поля `phones`; пишется строкой JSON. null — подписей не было.
   */
  phone_labels: ColumnType<Record<string, string> | null, string | null | undefined, never>
  /**
   * Отметка `deal.amount_entered` до правки суммы (migrations/0089_required_system_fields.ts): только у
   * поля `amount` сделки. null — неизвестна: строка записана раньше или пришла из Pipedrive.
   */
  amount_entered: ColumnType<boolean | null, boolean | null | undefined, never>
  /**
   * Операция, которой сделано изменение (migrations/0031_history_operation.ts); null — ручная
   * правка, приём регистраций, система. Ставит триггер из описания операции в транзакции
   * (apps/api/src/history): при вставке не передаётся, не меняется.
   */
  operation_id: ColumnType<string | null, never, never>
  /**
   * Время вставки строки (clock_timestamp(), migrations/0032_history_undo.ts), а не начала
   * транзакции, как `occurred_at`: по нему откат упорядочивает правки поля. У строк до 0032 — null.
   */
  recorded_at: ColumnType<Date | null, never, never>
  /**
   * Откуда строка: 'pipedrive' — перенесена из changelog Pipedrive (migrations/
   * 0061_pipedrive_deal_history.ts; пишет и заменяет только функция
   * pipedrive_replace_deal_history), null — своя строка CRM. Роль приложения столбец не пишет.
   */
  source: ColumnType<'pipedrive' | null, never, never>
  /**
   * Сделка, от которой отвязали задачу (`before` поля `dealId`), — для поиска по индексу
   * (migrations/0076_team_without_lead.ts); у остальных строк null. Ставит триггер.
   */
  task_deal_before: ColumnType<string | null, never, never>
}

/** Вид операции: массовая операция, изменяющий запрос ключа API, откат. */
export type HistoryOperationKind = 'bulk' | 'api_key_request' | 'undo'

/**
 * Операция (migrations/0031_history_operation.ts): то, что откатывается целиком. Создаёт её
 * триггер базы при первой записи истории или созданного в транзакции с описанием операции;
 * роль приложения не вставляет и не удаляет, меняет только `finished_at`, `undo_until` (ровно
 * конец + 720 часов) и `undone_by`.
 */
export interface HistoryOperationTable {
  id: string
  project_id: string
  kind: ColumnType<HistoryOperationKind, HistoryOperationKind, never>
  /** Массовая операция (`kind = 'bulk'`; у отката — его фоновая задача, если есть). */
  bulk_job_id: ColumnType<string | null, string | null | undefined, never>
  /** Ключ API — ссылка и автор (`kind = 'api_key_request'`); не вместе с `actor_id`. */
  api_key_id: ColumnType<string | null, string | null | undefined, never>
  /** Автор-пользователь (`user.id`); не вместе с `api_key_id`. */
  actor_id: ColumnType<string | null, string | null | undefined, never>
  started_at: ColumnType<Date, Date | string | undefined, never>
  finished_at: ColumnType<Date | null, never, Date | string>
  /** До какого момента операцию можно откатить: конец + 30 дней. */
  undo_until: ColumnType<Date | null, never, Date | string>
  /**
   * Откат, который её отменил (внешний ключ — только на операцию вида `undo`); снимается, если
   * этот откат остановлен целиком (apps/api/src/bulk/runner.ts, failBulkJob).
   */
  undone_by: ColumnType<string | null, never, string | null>
  /** 'undo' при `undone_by`, иначе null: вычисляемый столбец для внешнего ключа. */
  undone_by_kind: ColumnType<'undo' | null, never, never>
  /** Что откатывает откат: операция… */
  undo_of_id: ColumnType<string | null, string | null | undefined, never>
  /** …или ключ и период `undo_from`–`undo_to`. */
  undo_api_key_id: ColumnType<string | null, string | null | undefined, never>
  undo_from: ColumnType<Date | null, Date | string | null | undefined, never>
  undo_to: ColumnType<Date | null, Date | string | null | undefined, never>
}

/** Что создала операция. Пишут только триггеры `after insert` на этих таблицах. */
export type HistoryCreatedKind =
  | 'deal'
  | 'contact'
  | 'organization'
  | 'note'
  | 'file'
  | 'deal_product'

export interface HistoryOperationCreatedTable {
  project_id: string
  operation_id: string
  entity_type: HistoryCreatedKind
  entity_id: string
  created_at: Timestamp
}

/**
 * Какие записи операция затронула: одна строка на пару «операция — запись». Пишут только
 * триггеры; не удаляется при окончательном удалении записи из корзины.
 */
export interface HistoryOperationRecordTable {
  project_id: string
  operation_id: string
  entity_type: string
  entity_id: string
}

/** Итог по записи или полю в отчёте отката. */
export type HistoryUndoOutcome = 'reverted' | 'skipped'

/**
 * Строка отчёта отката (migrations/0032_history_undo.ts): запись (`field` null) или поле, итог,
 * причина пропуска (коды — packages/shared/src/history). Только добавляется, хранится без срока.
 */
export interface HistoryUndoItemTable {
  id: Generated<string>
  project_id: string
  /** Откат: операция вида `undo`. */
  undo_id: string
  undo_kind: ColumnType<'undo', never, never>
  entity_type: string
  entity_id: string
  /** Поле в именах API; null — вся запись. */
  field: string | null
  outcome: HistoryUndoOutcome
  /** Причина пропуска (UNDO_SKIP_REASONS); null у вернувшегося. */
  reason: string | null
  /** Код отказа у REFUSED. */
  detail: string | null
  /** Более поздняя правка (CHANGED_AFTER, CHANGED_AFTER_CREATE): строка истории, время, автор. */
  later_change_id: string | null
  later_at: Date | string | null
  later_actor_id: string | null
  later_api_key_id: string | null
  later_intake_source_id: string | null
  /** Оставшаяся запись после слияния (MERGED). */
  merged_into_id: string | null
  created_at: ColumnType<Date, never, never>
}

/** Откуда курс: 'nbu' — загружен из НБУ, 'seed' — выдуманный курс `pnpm seed`. */
export type ExchangeRateSource = 'nbu' | 'seed'

/**
 * Курс НБУ на дату (migrations/0035_exchange_rate.ts): гривен за единицу валюты. Общая для
 * проектов, без RLS; роль приложения читает, добавляет и уточняет строки, но не удаляет.
 */
export interface ExchangeRateTable {
  /** date: читать как текст (to_char), иначе драйвер сдвинет её часовым поясом. */
  rate_date: string
  /** Код ISO 4217 (0098_exchange_rate_currencies); UAH не бывает: её курс — всегда 1. */
  currency: string
  /** numeric(18, 6): читается строкой, пишется числом или строкой. */
  rate: ColumnType<string, number | string, number | string>
  source: ColumnType<ExchangeRateSource, ExchangeRateSource | undefined, ExchangeRateSource>
  fetched_at: Timestamp
}

/**
 * Сделка (migrations/0010_deals.ts). Видна только в контексте своего проекта. `owner_id`
 * null — сделка в общей очереди; `archived_at` — отметка архива (не статус); `deleted_at` — в
 * корзине. Открытых сделок у основного контакта в воронке может быть несколько (0067).
 */
export interface DealTable {
  id: Generated<string>
  project_id: string
  title: string
  pipeline_id: string
  stage_id: string
  /** 'open' | 'won' | 'lost'. */
  status: Generated<string>
  lost_reason_id: string | null
  /**
   * Причина проигрыша свободным вводом, до 200 символов (migrations/0048_deal_lost_comment.ts):
   * у проигранной сделки не больше одного из `lost_reason_id` и `lost_reason_text`; оба null —
   * причина не указана (migrations/0073_lost_without_reason.ts).
   */
  lost_reason_text: string | null
  /** Комментарий к проигрышу, до 2000 символов; у открытой и выигранной — null. */
  lost_comment: string | null
  /** numeric(14, 2): читается строкой, пишется числом или строкой. */
  amount: ColumnType<string, number | string | undefined, number | string>
  /**
   * Сумму указали явно, в том числе 0 (migrations/0089_required_system_fields.ts): так «указали 0»
   * отличается от «не указали». Наружу не отдаётся.
   */
  amount_entered: Generated<boolean>
  /** Код из списка валют проекта (ProjectCurrencyTable). */
  currency: Generated<string>
  owner_id: string | null
  /** Основной контакт; null — сделка без контакта (migrations/0077_deal_without_contact.ts). */
  primary_contact_id: string | null
  /**
   * Прежний основной контакт, который ушёл в корзину, а сделка осталась без него (0077): его
   * восстановление вернёт контакт сделке. Наружу не отдаётся.
   */
  trashed_contact_id: ColumnType<string | null, never, string | null>
  organization_id: string | null
  won_at: Date | string | null
  lost_at: Date | string | null
  stage_changed_at: Timestamp
  /** date: читать как текст (to_char), иначе драйвер сдвинет её часовым поясом. */
  expected_close_date: string | null
  archived_at: Date | string | null
  created_at: Timestamp
  updated_at: Timestamp
  created_by: string | null
  deleted_at: Date | string | null
  /** Значения пользовательских полей по коду (migrations/0016_fields.ts): объект JSON. */
  custom: ColumnType<Record<string, unknown>, string | undefined, string>
  deleted_by: string | null
  /** …или ключ API (migrations/0086); не вместе с `deleted_by`, только с `deleted_at`. */
  deleted_by_api_key_id: ColumnType<string | null, string | null | undefined, string | null>
  /**
   * Сделка слита с этой (migrations/0026_merge.ts) и скрыта: нет в канбане, списке, поиске и
   * корзине; запрос по id — 404 DEAL_MERGED. Вместе с `merged_at`.
   */
  merged_into_id: ColumnType<string | null, never, string | null>
  merged_at: ColumnType<Date | string | null, never, Date | string | null>
}

/**
 * Вход сделки на этап (migrations/0043_deal_stage_entry.ts): строку пишет триггер базы при
 * создании сделки и смене этапа, `entered_at` — `deal.stage_changed_at`. Видна только в контексте
 * своего проекта; роль приложения строки только читает. Уходит вместе со сделкой.
 */
export interface DealStageEntryTable {
  id: Generated<string>
  project_id: string
  deal_id: string
  stage_id: string
  entered_at: Timestamp
}

/** Участник сделки с ролью; основной контакт сделки здесь не дублируется. */
export interface DealParticipantTable {
  id: Generated<string>
  project_id: string
  deal_id: string
  contact_id: string
  role: string | null
  created_at: Timestamp
  created_by: string | null
}

/**
 * Товар каталога (migrations/0011_products.ts). Виден только в контексте своего проекта. Цены —
 * ProductPriceTable. Не удаляется: archived_at.
 */
export interface ProductTable {
  id: Generated<string>
  project_id: string
  name: string
  archived_at: Date | string | null
  created_at: Timestamp
  updated_at: Timestamp
  created_by: string | null
}

/**
 * Цена товара в одной валюте из списка проекта (migrations/0097_product_prices.ts). Цены нет — нет
 * строки, ноль — это цена.
 */
export interface ProductPriceTable {
  project_id: ColumnType<string, string, never>
  product_id: ColumnType<string, string, never>
  currency: ColumnType<string, string, never>
  /** numeric(14, 2): читается строкой, пишется числом или строкой. */
  price: ColumnType<string, number | string, number | string>
}

/**
 * Строка товара в сделке: количество больше нуля, цена за единицу в валюте сделки. Сумма строки —
 * `lineTotal` (packages/shared/src/deal-lines.ts).
 */
export interface DealProductTable {
  id: Generated<string>
  project_id: string
  deal_id: string
  product_id: string
  /** numeric(13, 6): читается строкой («2.500000»), пишется числом или строкой. */
  quantity: ColumnType<string, number | string, number | string>
  /** numeric(14, 2): читается строкой, пишется числом или строкой. */
  unit_price: ColumnType<string, number | string, number | string>
  /** Скидка: процент или сумма в валюте сделки, вид — `discount_type`; 0 — без скидки. */
  discount: ColumnType<string, number | string | undefined, number | string>
  /** DISCOUNT_TYPES (@alpi/shared, проверка в базе). */
  discount_type: Generated<'percentage' | 'amount'>
  /** Ставка налога, процент; как она действует — `tax_method`. */
  tax: ColumnType<string, number | string | undefined, number | string>
  /** TAX_METHODS (@alpi/shared, проверка в базе): `inclusive` — уже в цене, `exclusive` — сверху. */
  tax_method: Generated<'none' | 'inclusive' | 'exclusive'>
  /** Примечание; null — нет. */
  comment: ColumnType<string | null, string | null | undefined, string | null>
  created_at: Timestamp
  updated_at: Timestamp
  created_by: string | null
}

/** Заметка к сделке, контакту или организации (migrations/0012_notes_files.ts): ровно одна ссылка. */
export interface NoteTable {
  id: Generated<string>
  project_id: string
  deal_id: string | null
  contact_id: string | null
  organization_id: string | null
  text: string
  /** Автор — пользователь или ключ API (migrations/0023): ровно одно из двух. */
  author_id: string | null
  author_api_key_id: string | null
  created_at: Timestamp
  updated_at: Timestamp
  /**
   * В корзине (migrations/0033): кладут удаление заметки человеком (тикет crm-deals/30) и ключом
   * (migrations/0034), откат операции и загрузка из Pipedrive; через 30 дней — стирается.
   */
  deleted_at: Date | string | null
  /** Кто положил в корзину: пользователь… */
  deleted_by: string | null
  /** …или ключ API (migrations/0034); не вместе с `deleted_by`, только с `deleted_at`. */
  deleted_by_api_key_id: ColumnType<string | null, string | null | undefined, string | null>
  /**
   * Закреплена с этого момента; null — не закреплена (migrations/0051, тикет
   * crm-pipedrive-look/02). Кто закрепил, не хранится — это в журнале проекта.
   */
  pinned_at: ColumnType<
    Date | string | null,
    Date | string | null | undefined,
    Date | string | null
  >
  /** Последняя правка текста (migrations/0087); null — не меняли. Автор заметки прежний. */
  edited_at: Generated<Date | string | null>
  /** Кто изменил: пользователь… */
  edited_by: Generated<string | null>
  /** …или ключ API; ровно один и только вместе с `edited_at`. */
  edited_by_api_key_id: Generated<string | null>
}

/**
 * Файл к сделке, контакту, организации или задаче: строка о файле, содержимое — объект в хранилище
 * (apps/api/src/storage) по ключу `storage_key`. Содержимое не меняется.
 */
export interface FileTable {
  /** Задаёт API: id входит в ключ объекта, который пишется до строки. */
  id: string
  project_id: string
  deal_id: string | null
  contact_id: string | null
  organization_id: string | null
  /** Файл задачи (migrations/0094); запись у файла одна. */
  task_id: ColumnType<string | null, string | null | undefined, never>
  name: string
  /** Тип, размер и ключ пусты только у файла-ссылки (`external_url`). */
  content_type: string | null
  /** bigint: читается строкой. */
  size: ColumnType<string | null, number | null, never>
  storage_key: string | null
  /** Адрес https файла на другом сайте (migrations/0079): содержимого в хранилище нет. */
  external_url: ColumnType<string | null, string | null | undefined, never>
  /** Автор — пользователь или ключ API (migrations/0086): ровно одно из двух. */
  author_id: string | null
  author_api_key_id: ColumnType<string | null, string | null | undefined, never>
  created_at: Timestamp
  /** В корзине (migrations/0033), как у заметки. */
  deleted_at: Date | string | null
  deleted_by: string | null
  /** …или ключ API (migrations/0086); не вместе с `deleted_by`, только с `deleted_at`. */
  deleted_by_api_key_id: ColumnType<string | null, string | null | undefined, string | null>
}

/**
 * Ключ стартового фильтра (BUILTIN_FILTER_KEYS в packages/shared/src/saved-filters): отметка
 * «из стартового набора», не владелец (migrations/0044_starter_filters.ts).
 */
export type BuiltinFilterKeyColumn = 'open_without_tasks' | 'lost' | 'stale' | 'older_than_3_months'

/**
 * Сохранённый фильтр списка (migrations/0014_saved_filters.ts, 0039_saved_filter_model.ts,
 * 0044_starter_filters.ts, 0046_saved_filter_columns.ts): дерево условий формата packages/shared/src/filters. Видимость team —
 * у фильтра есть team_id. Автор — не больше одного из owner_id (пользователь) и api_key_id (ключ
 * API); без автора — только стартовый фильтр (builtin_key), и он виден всему проекту (project).
 * У фильтра ключа нет видимости team. Автор меняется только у стартового фильтра без автора:
 * смена видимости на personal или team делает автором того, кто меняет.
 */
export interface SavedFilterTable {
  id: Generated<string>
  project_id: string
  entity: 'deals' | 'contacts' | 'organizations' | 'tasks'
  name: string
  visibility: 'personal' | 'team' | 'project'
  team_id: string | null
  owner_id: ColumnType<string | null, string | null | undefined, string | null>
  api_key_id: ColumnType<string | null, string | null | undefined, string | null>
  builtin_key: ColumnType<
    BuiltinFilterKeyColumn | null,
    BuiltinFilterKeyColumn | null | undefined,
    never
  >
  /** id фильтра в нашем Pipedrive у перенесённых; уникален в проекте и сущности. */
  source_pipedrive_id: ColumnType<number | null, number | null | undefined, number | null>
  /** Читается объектом, пишется строкой JSON. */
  filter: ColumnType<Record<string, unknown>, string, string>
  /**
   * Столбцы списка, сохранённые с фильтром (migrations/0046_saved_filter_columns.ts): массив
   * ключей от 1 до 50; null — фильтр столбцы не меняет. Читается массивом, пишется строкой JSON.
   */
  columns: ColumnType<string[] | null, string | null | undefined, string | null>
  created_at: Timestamp
  updated_at: Timestamp
  /** Кто изменил последним: пользователь или ключ API (не оба). */
  updated_by: ColumnType<string | null, string | null | undefined, string | null>
  updated_by_api_key_id: ColumnType<string | null, string | null | undefined, string | null>
}

/**
 * «Обране» пользователя (migrations/0039_saved_filter_model.ts): по `kind` задана ровно одна
 * цель — фильтр, человек (участник проекта) или команда. Удаление цели уносит строку.
 * `all` — «Усі» без цели, не больше одной у пользователя в проекте (0049_filter_favorite_all).
 */
/** Вид строки «Обране» — FILTER_FAVORITE_KINDS в packages/shared/src/saved-filters. */
type FilterFavoriteKind = 'filter' | 'user' | 'team' | 'all'

export interface FilterFavoriteTable {
  id: Generated<string>
  project_id: string
  /** Чьё «Обране» — участник проекта. */
  user_id: string
  kind: ColumnType<FilterFavoriteKind, FilterFavoriteKind, never>
  saved_filter_id: ColumnType<string | null, string | null | undefined, never>
  target_user_id: ColumnType<string | null, string | null | undefined, never>
  team_id: ColumnType<string | null, string | null | undefined, never>
  sort: ColumnType<number, number | undefined, number>
  created_at: ColumnType<Date, Date | string | undefined, never>
}

/** Закреплённый фильтр пользователя (migrations/0039_saved_filter_model.ts). */
export interface FilterPinTable {
  id: Generated<string>
  project_id: string
  user_id: string
  saved_filter_id: ColumnType<string, string, never>
  sort: ColumnType<number, number | undefined, number>
  created_at: ColumnType<Date, Date | string | undefined, never>
}

/** Сущность с пользовательскими полями. */
type FieldEntityColumn = ColumnType<
  'deal' | 'contact' | 'organization',
  'deal' | 'contact' | 'organization',
  never
>

/** Группа пользовательских полей одной сущности (migrations/0016_fields.ts). */
export interface FieldGroupTable {
  id: Generated<string>
  project_id: string
  entity: FieldEntityColumn
  name_uk: string
  name_ru: string | null
  position: Generated<number>
  created_at: Timestamp
  updated_at: Timestamp
  created_by: string | null
}

/**
 * Описание пользовательского поля: код уникален в проекте и сущности; правила кода, типа и
 * окончательного удаления держит база (триггер field_definition_guard).
 */
export interface FieldDefinitionTable {
  id: Generated<string>
  project_id: string
  entity: FieldEntityColumn
  group_id: string
  code: string
  name_uk: string
  name_ru: string | null
  /** Один из FIELD_TYPES (packages/shared/src/fields). */
  type: string
  position: Generated<number>
  /** 'all' — во всех воронках; 'selected' — в воронках из field_pipeline. */
  pipeline_visibility: Generated<'all' | 'selected'>
  /** 'none' | 'always' | 'stages' (правила — field_required_stage). */
  required: Generated<'none' | 'always' | 'stages'>
  is_important: Generated<boolean>
  is_frequently_filtered: Generated<boolean>
  first_value_at: Date | string | null
  archived_at: Date | string | null
  purge_requested_at: Date | string | null
  /**
   * Идёт смена типа поля с данными (migrations/0017_field_values.ts): фоновая задача
   * переписывает значения в этот тип; null — смены нет.
   */
  converting_to: string | null
  /**
   * Ускорение «часто фильтруют» (migrations/0018_field_filters.ts): building — копия значений
   * в custom_value строится, ready — готова, failed — задача упала (текст в index_error); null —
   * не нужна. Ставит и снимает триггер field_definition_index; ready и failed — фоновая задача.
   */
  index_state: Generated<'building' | 'ready' | 'failed' | null>
  index_error: Generated<string | null>
  /** Копия, для которой работает задача: новая при каждой постановке building. */
  index_token: Generated<string | null>
  created_at: Timestamp
  updated_at: Timestamp
  created_by: string | null
}

/**
 * Копия значений полей с ускорением «часто фильтруют» (migrations/0018_field_filters.ts):
 * строка на значение, держит триггер custom_value_sync.
 */
export interface CustomValueTable {
  project_id: string
  field_id: string
  record_id: string
  /** 0 — значение; 1 — начало интервала дат; 2 — конец. */
  part: Generated<number>
  value_text: string | null
  value_number: number | null
}

/** Поле сделки на карточке канбана воронки: позиция 1…7 (0074_seven_card_fields). */
export interface PipelineCardFieldTable {
  project_id: string
  pipeline_id: string
  field_id: string
  position: number
}

/** Воронка, в которой видно поле сделки с видимостью 'selected'. */
export interface FieldPipelineTable {
  project_id: string
  field_id: string
  pipeline_id: string
  visibility: Generated<'selected'>
}

/** Правило «обязательно с этапа»: `stage_id` null — только при выигрыше. */
export interface FieldRequiredStageTable {
  project_id: string
  field_id: string
  pipeline_id: string
  stage_id: string | null
  required: Generated<'stages'>
}

/**
 * Поле, обязательное с этапа, кроме своих полей сделки (тикеты crm-fields/11 и 12): `stage_id` null —
 * только при выигрыше.
 */
export interface SystemFieldRequiredStageTable {
  project_id: string
  pipeline_id: string
  /** Код из REQUIRABLE_SYSTEM_FIELDS (packages/shared/src/fields/system.ts) или `custom:<field_id>`. */
  field: string
  stage_id: string | null
  /** Своё поле контакта или организации; null — системное. */
  field_id: string | null
}

/** Вариант списка: id стабилен, удаления нет — только архив. */
export interface FieldOptionTable {
  id: Generated<string>
  project_id: string
  field_id: string
  name_uk: string
  name_ru: string | null
  position: Generated<number>
  archived_at: Date | string | null
  created_at: Timestamp
  updated_at: Timestamp
  created_by: string | null
}

/** Таблицы базы для типов Kysely. */
/**
 * Ключ API проекта (migrations/0019_api_keys.ts). Виден только в контексте своего проекта.
 * Отпечаток секрета роль приложения пишет, но не читает: ключ по секрету находит функция
 * `api_key_by_secret_hash`. Строка не удаляется; отозванный ключ не меняется.
 */
export interface ApiKeyTable {
  id: Generated<string>
  project_id: string
  name: string
  /** null — роль отозванного или истёкшего ключа удалена. */
  role_id: string | null
  /** SHA-256 секрета, hex. Читать его роль приложения не может. */
  secret_hash: ColumnType<never, string, string>
  /** Первые 8 символов секрета — для показа в списке. */
  secret_prefix: string
  created_by: string
  created_at: Timestamp
  expires_at: Date | null
  revoked_at: Date | null
  revoked_by: string | null
  last_used_at: Date | null
}

/**
 * Ответ для повтора по `Idempotency-Key` (migrations/0020_idempotency.ts). Виден только в
 * контексте своего проекта. Пока запрос выполняется — без ответа; ответы 5xx не хранятся.
 */
export interface IdempotencyRecordTable {
  id: Generated<string>
  project_id: string
  author_type: 'user' | 'api_key'
  author_id: string
  key: string
  /** SHA-256 метода, пути и тела запроса, hex; у загрузки файла вместо тела — его SHA-256. */
  fingerprint: string
  response_status: number | null
  response_content_type: string | null
  response_body: string | null
  /**
   * Права автора на момент первого запроса (0063_idempotency_author_access): читаются объектом,
   * пишутся строкой JSON. null — ответ с ошибкой или запись до миграции.
   */
  author_access: ColumnType<unknown, string | null | undefined, string | null>
  created_at: Timestamp
}

/**
 * Исходящее событие (migrations/0021_webhook_events.ts): пишется той же транзакцией, что
 * изменение, только добавлением. Виден только в контексте своего проекта.
 */
export interface WebhookEventTable {
  /** `evt_` и UUID. */
  id: ColumnType<string, string, never>
  project_id: ColumnType<string, string, never>
  type: ColumnType<string, string, never>
  occurred_at: ColumnType<Date, Date | string, never>
  entity_type: ColumnType<string, string, never>
  entity_id: ColumnType<string, string, never>
  /** Тело события целиком: тип, время, data (packages/shared/src/events). */
  body: ColumnType<Record<string, unknown>, string, never>
  actor_type: ColumnType<
    'user' | 'api_key' | 'intake_source',
    'user' | 'api_key' | 'intake_source',
    never
  >
  actor_id: ColumnType<string, string, never>
  created_at: ColumnType<Date, Date | string | undefined, never>
}

/** Состояние адреса автоматизации (migrations/0024_webhook_delivery.ts). */
export type WebhookEndpointState = 'active' | 'disabled'

/** Почему адрес отключён: ответ 410, 5 суток без успеха или вручную. */
export type WebhookDisabledReason = 'gone_410' | 'failing_5_days' | 'manual'

/** Состояние доставки события на адрес. */
export type WebhookDeliveryState = 'pending' | 'succeeded' | 'failed' | 'cancelled'

/** Ошибка попытки без ответа: таймаут, TLS, DNS, адрес запрещён (SSRF), прочая ошибка сети. */
export type WebhookAttemptError = 'timeout' | 'tls' | 'dns' | 'forbidden_address' | 'network'

/**
 * Адрес автоматизации (migrations/0024_webhook_delivery.ts). Секрет подписи — только
 * зашифрованным (apps/api/src/events/secret.ts); виден только в контексте своего проекта.
 */
export interface WebhookEndpointTable {
  id: ColumnType<string, string | undefined, never>
  project_id: ColumnType<string, string, never>
  url: string
  description: string | null
  event_types: string[]
  /** `v1.` и base64 от iv, тега и шифротекста AES-256-GCM. */
  secret_encrypted: string
  previous_secret_encrypted: string | null
  /** До какого времени события подписываются и предыдущим секретом. */
  previous_secret_expires_at: Date | null
  state: Generated<WebhookEndpointState>
  disabled_reason: WebhookDisabledReason | null
  disabled_at: Date | null
  /**
   * Первая неудачная попытка серии. Серия начинается заново после успеха, включения адреса и
   * перерыва без неудач дольше суток (WEBHOOK_FAILING_GAP_HOURS). Отсюда считаются 5 суток без
   * успеха.
   */
  failing_since: Date | null
  /** Последняя неудачная попытка; успех и включение сбрасывают в null, как и failing_since. */
  last_failure_at: Date | null
  last_success_at: Date | null
  created_by: ColumnType<string, string, never>
  created_at: ColumnType<Date, never, never>
  updated_at: Generated<Date>
}

/** Доставка события на адрес: одна строка на пару «событие × адрес». */
export interface WebhookDeliveryTable {
  id: Generated<string>
  project_id: ColumnType<string, string, never>
  event_id: ColumnType<string, string, never>
  endpoint_id: ColumnType<string, string, never>
  state: Generated<WebhookDeliveryState>
  attempts: Generated<number>
  /** Самое раннее время следующей попытки; null — попыток больше не будет. */
  next_attempt_at: Date | null
  succeeded_at: Date | null
  created_at: ColumnType<Date, never, never>
  updated_at: Generated<Date>
}

/** Одна попытка доставки. Только добавление. */
export interface WebhookDeliveryAttemptTable {
  id: ColumnType<string, never, never>
  project_id: ColumnType<string, string, never>
  delivery_id: ColumnType<string, string, never>
  attempted_at: ColumnType<Date, Date | string | undefined, never>
  status_code: ColumnType<number | null, number | null, never>
  error: ColumnType<WebhookAttemptError | null, WebhookAttemptError | null, never>
  duration_ms: ColumnType<number, number, never>
  /** Первые 1 КБ тела ответа (UTF-8). */
  response_body: ColumnType<string | null, string | null, never>
}

/**
 * Источник регистраций (migrations/0025_intake_sources.ts). Виден только в контексте своего
 * проекта. Отпечаток ключа роль приложения пишет, но не читает: источник по ключу находит
 * функция `intake_source_by_key_hash`. Строка не удаляется. `deal_mode` —
 * 0068_intake_source_deal_mode; `stage_id` и право менять название и воронку —
 * 0081_intake_source_settings.
 */
export interface IntakeSourceTable {
  id: Generated<string>
  project_id: ColumnType<string, string, never>
  name: string
  pipeline_id: string
  /** Этап новой сделки, из той же воронки; null — первый. Может быть удалённым. */
  stage_id: ColumnType<string | null, never, string | null>
  /** SHA-256 ключа, hex. Читать его роль приложения не может. */
  key_hash: ColumnType<never, string, string>
  /** Первые 12 символов ключа — для показа в списке. */
  key_prefix: string
  /** Куда идёт заявка: в открытую сделку контакта (нет её — в новую) или всегда в новую. */
  deal_mode: Generated<'open_deal' | 'new_deal'>
  created_by: ColumnType<string, string, never>
  created_at: ColumnType<Date, Date | string | undefined, never>
  disabled_at: Date | null
  disabled_by: string | null
  last_used_at: Date | null
}

/**
 * Соответствие «ключ заявки → поле сделки» источника (migrations/0081_intake_source_settings.ts).
 * `field_id` null — поле удалили; `field_type` — тип поля, под который соответствие настроили.
 * `target` — поле самой сделки (0093_intake_deal_targets): тогда `field_id` и `field_type` пусты.
 * `currency` — валюта числа, в котором она не названа: у суммы всегда, у своего поля — только с
 * `field_type` «money» и по желанию (0099_intake_money_field_currency).
 */
export interface IntakeSourceFieldTable {
  id: Generated<string>
  project_id: ColumnType<string, string, never>
  intake_source_id: ColumnType<string, string, never>
  position: number
  key: ColumnType<string, string, never>
  field_id: ColumnType<string | null, string | null, never>
  field_type: ColumnType<string | null, string | null, never>
  /** IntakeDealTarget (packages/shared); null — пользовательское поле. */
  target: ColumnType<string | null, string | null | undefined, never>
  currency: ColumnType<string | null, string | null | undefined, never>
  created_at: ColumnType<Date, never, never>
}

/**
 * Слияние двух записей (migrations/0026_merge.ts): контактов (тикет crm-intake/01), сделок
 * (тикет crm-intake/02). Строка не удаляется; меняются только отметки отката.
 */
export interface MergeRecordTable {
  id: Generated<string>
  project_id: string
  /** 'contact' | 'deal'. */
  entity_type: string
  survivor_id: string
  merged_id: string
  /** Слияние, в том же действии которого объединены и эти записи (сделки — тикет 04). */
  parent_id: string | null
  merged_by: string
  merged_at: Timestamp
  undo_until: Date | string
  undone_by: string | null
  undone_at: Date | string | null
}

/** Что перешло при слиянии: вид из реестра apps/api/src/merge, id записи, поле и значение. */
export interface MergeMovedItemTable {
  id: Generated<string>
  project_id: string
  merge_id: string
  kind: string
  item_id: string | null
  field: string | null
  /** JSON: читается значением, пишется строкой JSON. */
  value: ColumnType<unknown, string | null, never>
}

/** Строковое поле регистрации: пишется при вставке, не меняется. */
type RegistrationText = ColumnType<string | null, string | null | undefined, never>

/**
 * Регистрация (migrations/0028_registration_intake.ts, тикет crm-intake/06): поля заметки
 * Pipedrive «Информация из формы», остальное — в `extra`. Меняются только контакт и сделка — их
 * переносит слияние. Удаляется вместе с контактом (окончательное удаление); окончательное
 * удаление сделки оставляет её у контакта с `deal_id` null.
 */
export interface RegistrationTable {
  id: Generated<string>
  project_id: string
  intake_source_id: ColumnType<string, string, never>
  /** id события у источника: уникален в пределах источника. */
  event_id: ColumnType<string, string, never>
  contact_id: string
  /** null — сделку удалили окончательно, регистрация осталась у контакта. */
  deal_id: string | null
  created_at: ColumnType<Date, Date | string | undefined, never>
  name: RegistrationText
  /** Телефон в E.164; null — не прислан или не разобран (тогда как прислан — `phone_raw`). */
  phone: RegistrationText
  phone_raw: RegistrationText
  dial_code: RegistrationText
  email: RegistrationText
  form: RegistrationText
  webinar: RegistrationText
  plan_name: RegistrationText
  page_url: RegistrationText
  referrer: RegistrationText
  utm_source: RegistrationText
  utm_medium: RegistrationText
  utm_campaign: RegistrationText
  utm_term: RegistrationText
  utm_content: RegistrationText
  ad_id: RegistrationText
  gclid: RegistrationText
  gbraid: RegistrationText
  wbraid: RegistrationText
  fbclid: RegistrationText
  fbp: RegistrationText
  fbc: RegistrationText
  registered_at: ColumnType<Date | null, Date | string | null | undefined, never>
  user_agent: RegistrationText
  /** Остальные ключи тела, как прислал источник: объект JSON. */
  extra: ColumnType<Record<string, unknown>, string | undefined, never>
  /**
   * Последний просмотр вебинара (migrations/0030, тикет crm-intake/08): новый просмотр заменяет
   * все пять столбцов; пока просмотра не было — null.
   */
  view_started_at: ColumnType<Date | null, never, Date | string | null>
  view_finished_at: ColumnType<Date | null, never, Date | string | null>
  view_minutes: ColumnType<number | null, never, number | null>
  /** Поля просмотра сверх трёх названных: объект JSON, пишется строкой. */
  view_extra: ColumnType<Record<string, unknown> | null, never, string | null>
  view_updated_at: ColumnType<Date | null, never, Date | string | null>
}

/**
 * Пара «источник, event_id» входящего (migrations/0028): хранится вечно, без персональных
 * данных. `registration_id` — null, пока регистрация пишется, и после её окончательного удаления.
 */
export interface IntakeEventTable {
  project_id: string
  intake_source_id: string
  /** 'registration' | 'webinar_view' (migrations/0030). */
  kind: string
  event_id: string
  registration_id: string | null
  created_at: ColumnType<Date, Date | string | undefined, never>
}

/**
 * Просмотр вебинара (migrations/0083, тикет crm-intake/17). Контакта нет — телефон и email лежат как
 * пришли, а `phone_key` и `email_key` — ключи поиска. Контакт есть — ключей нет, а телефон и email —
 * только те, которых нет у контакта.
 */
export interface WebinarViewTable {
  id: Generated<string>
  project_id: string
  intake_source_id: ColumnType<string, string, never>
  /** null — просмотр перенесён из регистрации без события. */
  event_id: ColumnType<string | null, string | null | undefined, never>
  contact_id: string | null
  /** Регистрация, найденная по названию вебинара; null — без неё. */
  registration_id: string | null
  /** Название вебинара, как пришло. */
  webinar: ColumnType<string, string, never>
  started_at: ColumnType<Date | null, Date | string | null | undefined, never>
  finished_at: ColumnType<Date | null, Date | string | null | undefined, never>
  minutes: ColumnType<number | null, number | null | undefined, never>
  /** Остальные поля просмотра: объект JSON, пишется строкой. */
  extra: ColumnType<Record<string, unknown>, string | undefined, never>
  phone: string | null
  dial_code: string | null
  email: string | null
  phone_key: string | null
  email_key: string | null
  created_at: ColumnType<Date, Date | string | undefined, never>
}

/** Журнал входящих (migrations/0028): строка не меняется; ночная очистка — через 30 дней. */
export interface InboundRequestTable {
  id: Generated<string>
  project_id: string
  /** Канал: 'intake.registration' | 'intake.webinar_view'. */
  channel: string
  intake_source_id: string | null
  received_at: ColumnType<Date, Date | string | undefined, never>
  status_code: number
  /** 'accepted' | 'repeat' | 'error' | 'unmatched' (просмотр без регистрации, migrations/0030). */
  outcome: string
  error_code: string | null
  event_id: string | null
  /** Сырое тело запроса, как пришло. */
  body: string
  /** id созданного или найденного: JSON, пишется строкой. */
  result: ColumnType<Record<string, unknown> | null, string | null, never>
  warnings: ColumnType<string[], string[] | undefined, never>
  /** Значения, не попавшие в поля сделки (0081): [{key, fieldId, reason}]; пишется строкой JSON. */
  field_issues: ColumnType<unknown, string | undefined, never>
  /** Строка журнала, которую провели заново. */
  replay_of: string | null
}

/**
 * Пара похожих записей, найденная надсмотрщиком за дублями (migrations/0029): a_id < b_id;
 * пишет и удаляет только apps/api/src/duplicates.
 */
export interface DuplicatePairTable {
  project_id: string
  /** Только 'contact': пары сделок убрала migrations/0067. */
  entity_type: string
  a_id: string
  b_id: string
  /** 'phone' | 'email' | 'mark' | 'name_phone'. */
  reason: string
  found_at: ColumnType<Date, Date | string | undefined, never>
}

/** Пара с отметкой «не дубль» (migrations/0029): a_id < b_id; строка не меняется. */
export interface NotDuplicateTable {
  project_id: string
  /** 'contact' | 'deal' ('deal' — отметки до migrations/0067). */
  entity_type: string
  a_id: string
  b_id: string
  marked_by: string
  marked_at: ColumnType<Date, Date | string | undefined, never>
}

/**
 * Тип задачи (migrations/0036_tasks.ts) — справочник проекта. Не удаляется: `archived_at`;
 * архивный тип остаётся у старых задач. Название уникально без учёта регистра среди
 * неархивных типов проекта.
 */
export interface TaskTypeTable {
  id: Generated<string>
  project_id: string
  name: string
  /** Ключ значка из TASK_TYPE_ICONS (@alpi/shared). */
  icon: string
  sort: ColumnType<number, number | undefined, number>
  archived_at: Date | string | null
  created_at: ColumnType<Date, Date | string | undefined, never>
}

/**
 * Задача (migrations/0036_tasks.ts). Видна только в контексте своего проекта. Тип, ответственный,
 * сделка, организация и ключ API — того же проекта (составные внешние ключи). Дата и время — в
 * часовом поясе проекта; без `start_time` — задача на день; без `start_date` — задача без даты
 * (0072_task_without_date): тогда пусты и `end_date`, и оба времени. `deleted_at` — в корзине.
 */
export interface TaskTable {
  id: Generated<string>
  project_id: string
  type_id: string
  subject: string
  /** date: читать как текст (to_char), иначе драйвер сдвинет её часовым поясом; null — без даты. */
  start_date: string | null
  /** time без пояса, 'HH:MM:SS'; null — задача на день или без даты. */
  start_time: string | null
  /** date, не раньше start_date; пуста только вместе с ней. */
  end_date: string | null
  /** time без пояса; только вместе с `start_time`. */
  end_time: string | null
  /** TaskPriority (@alpi/shared); null — не задана. */
  priority: string | null
  /** TaskBusy (@alpi/shared). */
  busy: ColumnType<string, string | undefined, string>
  note: string | null
  /** Место: адрес, комната или ссылка (migrations/0079_fields_from_pipedrive.ts). */
  location: string | null
  owner_id: string
  deal_id: string | null
  organization_id: string | null
  done_at: Date | string | null
  /** Кто отметил выполненной — пользователь; только вместе с `done_at`. */
  done_by: string | null
  /** Код из справочника task_result; только у выполненной. */
  result: string | null
  /** Автор — пользователь или ключ API: ровно одно из двух. */
  created_by: ColumnType<string | null, string | null | undefined, never>
  api_key_id: ColumnType<string | null, string | null | undefined, never>
  created_at: ColumnType<Date, Date | string | undefined, never>
  updated_at: Timestamp
  deleted_at: Date | string | null
  /** Кто положил в корзину: пользователь… */
  deleted_by: string | null
  /** …или ключ API; не вместе с `deleted_by`, только с `deleted_at`. */
  deleted_by_api_key_id: string | null
}

/**
 * Значение справочника «код — название» (migrations/0088_value_lists.ts): таблицы task_result —
 * результаты задач, contact_language — языки контакта. Записи хранят `code`: он уникален в проекте и
 * после создания не меняется. Начальные значения каждому проекту вставляет триггер на project.
 */
export interface ValueListTable {
  id: Generated<string>
  project_id: string
  code: ColumnType<string, string, never>
  name_uk: string
  /** Русское название; null — показывается украинское. */
  name_ru: string | null
  position: ColumnType<number, number | undefined, number>
  /** Архивное значение остаётся у записей, но для новых не предлагается. */
  archived_at: Date | string | null
  /** Когда значение впервые записали в запись; ставит триггер. С ним удалить нельзя — только архив. */
  first_used_at: ColumnType<Date | null, Date | string | null | undefined, never>
  created_at: ColumnType<Date, Date | string | undefined, never>
  updated_at: Timestamp
}

/**
 * Валюта проекта (migrations/0096_project_currencies.ts): `code` — ISO 4217, его хранят сделки, деньги
 * своих полей и источники заявок. Начальные EUR, UAH, USD каждому проекту вставляет триггер на project.
 */
export interface ProjectCurrencyTable {
  project_id: ColumnType<string, string, never>
  code: ColumnType<string, string, never>
  position: ColumnType<number, number | undefined, number>
  /** Валюта новой сделки, для которой её не назвали: одна на проект, не в архиве. */
  is_default: ColumnType<boolean, boolean | undefined, boolean>
  /** Архивная валюта остаётся у записей, но для новых не выбирается. */
  archived_at: Date | string | null
  /** Когда валюту впервые записали; ставит триггер. С ним удалить нельзя — только архив. */
  first_used_at: ColumnType<Date | null, Date | string | null | undefined, never>
  created_at: ColumnType<Date, Date | string | undefined, never>
  updated_at: Timestamp
}

/** Человек (контакт), привязанный к задаче; строки заменяются удалением и вставкой. */
export interface TaskContactTable {
  project_id: string
  task_id: string
  contact_id: string
}

/**
 * Метка сделки (migrations/0050_deal_labels.ts) — справочник проекта. Название уникально в
 * проекте без учёта регистра; цвет — ключ из DEAL_LABEL_COLORS (@alpi/shared). Удаление
 * настоящее: связи со сделками уходят каскадом.
 */
export interface DealLabelTable {
  id: Generated<string>
  project_id: string
  name: string
  /** DealLabelColor (@alpi/shared, проверка в базе). */
  color: string
  /** Порядок в справочнике: 1, 2, 3… */
  position: ColumnType<number, number | undefined, number>
  created_at: ColumnType<Date, Date | string | undefined, never>
  updated_at: Timestamp
  /** Кто завёл; null — не пользователь (перенос из Pipedrive). */
  created_by: ColumnType<string | null, string | null | undefined, never>
}

/**
 * Метка на сделке (migrations/0050_deal_labels.ts): сделка и метка — того же проекта (составные
 * внешние ключи). Строку не меняют, а удаляют и вставляют.
 */
export interface DealLabelLinkTable {
  project_id: string
  deal_id: string
  label_id: string
  created_at: ColumnType<Date, Date | string | undefined, never>
  /** Автор — пользователь, ключ API или источник заявок (0093): ровно один (проверка в базе). */
  created_by: ColumnType<string | null, string | null | undefined, never>
  created_by_api_key_id: ColumnType<string | null, string | null | undefined, never>
  created_by_intake_source_id: ColumnType<string | null, string | null | undefined, never>
}

/**
 * Уведомление колокольчика (migrations/0038_notifications.ts) — получателю `user_id` в проекте.
 * Видно в контексте своего проекта; «только свои» держит условие `user_id` в запросах API.
 */
export interface NotificationTable {
  id: Generated<string>
  project_id: string
  /** Получатель — участник проекта. */
  user_id: string
  /** NotificationKind (apps/api/src/notifications). */
  kind: string
  /** null — одна строка о нескольких задачах (`count` > 1: передача, утро) или вид без задачи. */
  task_id: string | null
  /** Повторная заявка (migrations/0083); у уведомлений о задачах — null. */
  registration_id: ColumnType<string | null, string | null | undefined, never>
  /** Открытая сделка получателя, когда заявка создала другую, новую (migrations/0093). */
  open_deal_id: ColumnType<string | null, string | null | undefined, never>
  count: ColumnType<number, number | undefined, never>
  /** Автор «призначили» — пользователь или ключ API; сброса входа — пользователь; у напоминания — никого. */
  actor_user_id: ColumnType<string | null, string | null | undefined, never>
  actor_api_key_id: ColumnType<string | null, string | null | undefined, never>
  /** Начало задачи, о котором напомнили; только у напоминания. */
  task_start_at: ColumnType<Date | null, Date | string | null | undefined, never>
  /** День утреннего напоминания (migrations/0085); у остальных — null. */
  task_day: ColumnType<string | null, string | null | undefined, never>
  created_at: ColumnType<Date, Date | string | undefined, never>
  read_at: Date | string | null
}

/** Напоминания пользователя в проекте; строки нет — по умолчанию (за 15 минут, утром в 9). */
export interface NotificationSettingTable {
  project_id: string
  user_id: string
  /** 0, 5, 10, 15, 30 или 60 (проверка в базе). */
  reminder_minutes: Generated<number>
  /** Час утреннего напоминания, 0–23 (migrations/0085); null — выключено. */
  morning_hour: Generated<number | null>
  /** Последний день, за который утреннее напоминание уже разобрано; пишет только фоновая задача. */
  morning_sent_on: ColumnType<string | null, string | null | undefined, string | null>
  updated_at: Timestamp
}

/**
 * Настройки вида пользователя в проекте (migrations/0045_view_settings.ts); строки нет — по
 * умолчанию (DEFAULT_KANBAN_SORT, @alpi/shared).
 */
export interface ViewSettingTable {
  project_id: string
  user_id: string
  /** Поле «Сортувати за» канбана сделок: KANBAN_SORT_COLUMNS (@alpi/shared, проверка в базе). */
  deal_kanban_sort_column: string
  /** 'asc' | 'desc'. */
  deal_kanban_sort_direction: string
  /**
   * Воронка канбана (migrations/0056_view_setting_kanban_view.ts); null — не выбиралась.
   * Воронка своего проекта; архивную API читает как null.
   */
  deal_kanban_pipeline_id: ColumnType<string | null, string | null | undefined, string | null>
  /**
   * Выбор канбана в параметрах адреса (`filter_id`, `owner`, `team`, `q`, `filter`, `closed`);
   * null — не выбирался. Запись — JSON-строкой.
   */
  deal_kanban_selection: ColumnType<
    Record<string, unknown> | null,
    string | null | undefined,
    string | null
  >
  /**
   * Колонки списков (migrations/0058_view_setting_list_columns.ts): `{ deals?, contacts?,
   * organizations?, tasks? }` — упорядоченные ключи колонок; ключа нет — по умолчанию. Запись —
   * JSON-строкой.
   */
  list_columns: ColumnType<Partial<Record<string, string[]>>, string | undefined, string>
  updated_at: Timestamp
}

/**
 * Личные настройки пользователя (migrations/0047_user_preferences.ts, 0091_next_task_window.ts,
 * 0092_personal_time_zone.ts): строка на пользователя, общая для всех проектов, без RLS — запрос
 * ограничивает `user_id` сессии. Строки нет — значения по умолчанию (packages/shared/src/preferences).
 */
export interface UserPreferenceTable {
  user_id: string
  /** 'uk' | 'ru'; null — не выбран, действует язык проекта (`project.default_locale`). */
  language: string | null
  /** 'dmy' | 'us'. */
  date_format: Generated<string>
  /** '24h' | '12h'. */
  time_format: Generated<string>
  /** Показывать окно «Запланувати наступну задачу». */
  next_task_prompt: Generated<boolean>
  /** Срок в этом окне: 0–30 рабочих дней. */
  next_task_days: Generated<number>
  /** Личный часовой пояс (IANA); null — пояс проекта. */
  time_zone: string | null
  /** Какой пояс компьютера уже предлагали. */
  time_zone_offered: string | null
  updated_at: Timestamp
}

/**
 * Маршрут воронки Pipedrive в проект (0059_pipedrive_sync_model). Таблица аккаунта, без RLS:
 * `project_id` — куда идут сделки воронки, а не принадлежность строки проекту.
 */
export interface PipedriveRouteTable {
  id: Generated<string>
  pipedrive_pipeline_id: number
  project_id: string
  /** Как называть воронку в проекте (`pipeline.code`). */
  pipeline_code: string
  created_at: Timestamp
  updated_at: Timestamp
}

/**
 * Воронка Pipedrive, которую владелец решил не переносить (0070_pipedrive_pipeline_skip). Таблица
 * аккаунта, без RLS.
 */
export interface PipedrivePipelineSkipTable {
  pipedrive_pipeline_id: number
  created_at: Timestamp
}

/** Состояние синхронизации по сущности Pipedrive. Таблица аккаунта, без RLS. */
export interface PipedriveCursorTable {
  entity: string
  /** Наибольший `update_time` Pipedrive, записанный в CRM. */
  last_update_time: Date | string | null
  last_poll_at: Date | string | null
  /** Последняя полная сверка. */
  last_full_at: Date | string | null
  /** Где остановилась фоновая загрузка истории или файлов. */
  backfill_state: ColumnType<
    Record<string, unknown> | null,
    string | null | undefined,
    string | null
  >
}

/** Событие вебхука Pipedrive: без тела, только что перечитать. Таблица аккаунта, без RLS. */
export interface PipedriveInboxTable {
  id: Generated<string>
  /** `meta.id` события: повтор не пишется. */
  meta_id: string
  entity: string
  action: string
  pipedrive_id: string
  received_at: Timestamp
  processed_at: Date | string | null
}

/**
 * Проблема синхронизации: только id, коды и время. RLS по проекту; строки без проекта роли
 * приложения не видны — их пишут и читают функции `pipedrive_account_issue_*` и
 * `pipedrive_account_issues()`.
 */
export interface PipedriveIssueTable {
  id: Generated<string>
  project_id: string | null
  /** Сущность Pipedrive (`deal`, `person`, `pipeline`…). */
  entity: string
  pipedrive_id: string
  /** `NO_ROUTE`, `UNKNOWN_USER`, `PENDING_LINK`… */
  code: string
  blocking: Generated<boolean>
  first_seen_at: Timestamp
  last_seen_at: Timestamp
  resolved_at: Date | string | null
  /**
   * `update_time` записи Pipedrive, версия которой подняла проблему (0060); закрывает её только
   * версия не старше. null — без версии.
   */
  source_time: Date | string | null
}

/** Значение Pipedrive, которому нет места в CRM. RLS по проекту. */
export interface PipedriveUnmappedTable {
  id: Generated<string>
  project_id: string
  entity_type: string
  entity_id: string
  data: ColumnType<Record<string, unknown>, string | undefined, string>
  created_at: Timestamp
  updated_at: Timestamp
}

export interface Database {
  project: ProjectTable
  project_setting: ProjectSettingTable
  project_member: ProjectMemberTable
  role: RoleTable
  team: TeamTable
  team_member: TeamMemberTable
  pipeline: PipelineTable
  stage: StageTable
  lost_reason_group: LostReasonGroupTable
  lost_reason: LostReasonTable
  external_link: ExternalLinkTable
  user: UserTable
  session: SessionTable
  account: AccountTable
  verification: VerificationTable
  two_factor: TwoFactorTable
  rate_limit: RateLimitTable
  sign_in_attempt: SignInAttemptTable
  known_device: KnownDeviceTable
  accepted_code: AcceptedCodeTable
  audit_log: AuditLogTable
  system_audit_log: SystemAuditLogTable
  bulk_job: BulkJobTable
  bulk_job_error: BulkJobErrorTable
  organization: OrganizationTable
  contact: ContactTable
  contact_phone: ContactPhoneTable
  contact_email: ContactEmailTable
  change_log: ChangeLogTable
  deal: DealTable
  deal_stage_entry: DealStageEntryTable
  deal_participant: DealParticipantTable
  product: ProductTable
  product_price: ProductPriceTable
  deal_product: DealProductTable
  note: NoteTable
  file: FileTable
  saved_filter: SavedFilterTable
  field_group: FieldGroupTable
  field_definition: FieldDefinitionTable
  field_pipeline: FieldPipelineTable
  field_required_stage: FieldRequiredStageTable
  system_field_required_stage: SystemFieldRequiredStageTable
  field_option: FieldOptionTable
  custom_value: CustomValueTable
  pipeline_card_field: PipelineCardFieldTable
  api_key: ApiKeyTable
  idempotency_record: IdempotencyRecordTable
  webhook_event: WebhookEventTable
  webhook_endpoint: WebhookEndpointTable
  webhook_delivery: WebhookDeliveryTable
  webhook_delivery_attempt: WebhookDeliveryAttemptTable
  intake_source: IntakeSourceTable
  intake_source_field: IntakeSourceFieldTable
  merge_record: MergeRecordTable
  merge_moved_item: MergeMovedItemTable
  registration: RegistrationTable
  intake_event: IntakeEventTable
  webinar_view: WebinarViewTable
  inbound_request: InboundRequestTable
  duplicate_pair: DuplicatePairTable
  not_duplicate: NotDuplicateTable
  history_operation: HistoryOperationTable
  history_operation_created: HistoryOperationCreatedTable
  history_operation_record: HistoryOperationRecordTable
  history_undo_item: HistoryUndoItemTable
  exchange_rate: ExchangeRateTable
  task_type: TaskTypeTable
  task_result: ValueListTable
  contact_language: ValueListTable
  project_currency: ProjectCurrencyTable
  task: TaskTable
  task_contact: TaskContactTable
  deal_label: DealLabelTable
  deal_label_link: DealLabelLinkTable
  notification: NotificationTable
  notification_setting: NotificationSettingTable
  filter_favorite: FilterFavoriteTable
  filter_pin: FilterPinTable
  view_setting: ViewSettingTable
  user_preference: UserPreferenceTable
  pipedrive_route: PipedriveRouteTable
  pipedrive_pipeline_skip: PipedrivePipelineSkipTable
  pipedrive_cursor: PipedriveCursorTable
  pipedrive_inbox: PipedriveInboxTable
  pipedrive_issue: PipedriveIssueTable
  pipedrive_unmapped: PipedriveUnmappedTable
}
