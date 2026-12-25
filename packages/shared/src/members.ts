// Участники и команды проекта в ответах API (тикет crm-foundation/06): `/members`, `/teams`.

/** Участник проекта (`GET /members`). */
export interface MemberSummary {
  userId: string
  email: string
  name: string
  roleId: string
  /** Первая из `teamIds` (для прежних внешних сервисов); null — ни в одной команде. */
  teamId: string | null
  /** Все команды участника, в порядке добавления (тикет crm-build/30). */
  teamIds: string[]
  /** «Принимает новые сделки». */
  acceptsNewDeals: boolean
  /** Участие отключено: пользователь не входит в проект. */
  disabled: boolean
}

/**
 * Участник в списке `GET /members`: вдобавок — есть ли у учётной записи пароль. Без пароля —
 * учётная запись, перенесённая из Pipedrive (тикет crm-pipedrive-sync/06): ей администратор может
 * выдать временный пароль (`POST /members/:userId/temporary-password`).
 */
export interface MemberListEntry extends MemberSummary {
  hasPassword: boolean
  /**
   * Владелец системы: его имя, email и вход другой человек не меняет (403 SYSTEM_OWNER), и экран
   * таких кнопок не показывает (тикет crm-build/37).
   */
  systemOwner: boolean
  /** Сколько записей ещё числится за участником (тикет crm-build/28); только в `GET /members?include=records`. */
  records?: MemberRecords
  /** Сколько за ним закрытых сделок и выполненных задач (тикет crm-build/36). Там же. */
  closedRecords?: MemberRecords
  /** Идущая передача его записей, ход которой смотрящему виден; null — нет. Там же. */
  transferJobId?: string | null
}

/**
 * Что передаётся от участника (тикет crm-build/28): открытые сделки вместе с их задачами, открытые
 * задачи не по этим сделкам, контакты и организации, где он владелец.
 */
export const TRANSFER_KINDS = ['deals', 'tasks', 'contacts', 'organizations'] as const
export type TransferKind = (typeof TRANSFER_KINDS)[number]

/** Число записей, которые ещё за участником; вида, который роль не смотрит, здесь нет. */
export type MemberRecords = Partial<Record<TransferKind, number>>

/**
 * Что передаётся вдобавок, по отдельной галочке (тикет crm-build/36): сделки выигранные и
 * проигранные, задачи выполненные.
 */
export const CLOSED_TRANSFER_KINDS = ['deals', 'tasks'] as const satisfies readonly TransferKind[]
export type ClosedTransferKind = (typeof CLOSED_TRANSFER_KINDS)[number]

/**
 * Участник проекта в справочнике `GET /api/v1/users` (тикет crm-api/04): для ключа API и
 * интеграций. Пароли, 2FA и роли не отдаются.
 */
export interface ProjectUser {
  id: string
  name: string
  /** Первая из `teamIds` (для прежних внешних сервисов); null — ни в одной команде. */
  teamId: string | null
  /** Все команды участника, в порядке добавления (тикет crm-build/30). */
  teamIds: string[]
  /** Участие не отключено. */
  active: boolean
  /** Галочка «Приймає нові угоди»: для внешних сервисов, CRM по ней ничего не решает. */
  acceptsNewDeals: boolean
  /** Только если у роли есть «пользователи и роли: смотреть» (персональные данные). */
  email?: string
}

/**
 * Ответ `POST /members/new` (участник и временный пароль новой учётной записи),
 * `POST /members/:userId/temporary-password` (временный пароль перенесённому участнику) и
 * `POST /members/:userId/reset-sign-in` (вместо забытого).
 */
export interface CreatedMemberResponse {
  member: MemberSummary
  /** Показывается один раз: сервер его не хранит в открытом виде и не пишет в журнал. */
  temporaryPassword: string
}

/** Команда проекта (`GET /teams`). */
export interface TeamSummary {
  id: string
  name: string
  /** Тимлид: участник этой команды; null — его отключили, нового ещё не назначили. */
  leadUserId: string | null
  /** Участники команды, тимлид среди них. */
  memberUserIds: string[]
}

/**
 * Команда в справочнике `GET /api/v1/teams` (тикеты crm-api/04, crm-filters/33): ключу API — по
 * «сделки: смотреть», сессии — по праву смотреть сделки, задачи, контакты или организации (меню
 * «Фільтр», вкладка «Власники»). Управление командами — `GET /teams`, тип TeamSummary.
 */
export interface ProjectTeam {
  id: string
  name: string
  /**
   * Тимлид; null — команда временно без него. Только ключу API и сессии с правом «пользователи и
   * роли: смотреть».
   */
  leadUserId?: string | null
  /** Участники, тимлид среди них. Только ключу API и сессии с «пользователи и роли: смотреть». */
  memberUserIds?: string[]
}

/** Коды ошибок API участников и команд (вдобавок к кодам ролей: роль назначается там же). */
export type MembersErrorCode =
  | 'INVALID_MEMBER'
  | 'USER_NOT_FOUND'
  /** Пользователь уже участник проекта (в том числе отключённый). */
  | 'MEMBER_EXISTS'
  /** Учётная запись с таким email уже есть: добавьте существующего пользователя. */
  | 'EMAIL_TAKEN'
  /** Тимлида из команды, которую он ведёт, не вывести: сначала назначьте ей другого тимлида. */
  | 'MEMBER_IS_TEAM_LEAD'
  /**
   * Прежний запрос «команда участника — эта» (`PUT /members/:userId/team`), а команд у него
   * несколько: из остальных он бы молча вышел. Состав меняет `POST /members/:userId/teams`.
   */
  | 'MEMBER_IN_SEVERAL_TEAMS'
  | 'INVALID_TEAM'
  | 'TEAM_NOT_FOUND'
  | 'TEAM_NAME_TAKEN'
  /** Тимлидом назначен отключённый участник. */
  | 'TEAM_LEAD_DISABLED'
  /** Получатель записей не участник проекта или его участие отключено (тикет crm-deals/09). */
  | 'OWNER_NOT_MEMBER'
  /** Временный пароль — только учётной записи без пароля (тикет crm-pipedrive-sync/06). */
  | 'MEMBER_HAS_PASSWORD'
  /**
   * Учётная запись заблокирована (отключена в Pipedrive или администратором): временный пароль
   * не выдаётся — войти она всё равно не может (тикет crm-pipedrive-sync/06).
   */
  | 'MEMBER_BANNED'
  /**
   * Пользователь состоит и в других проектах, а тот, кто выдаёт временный пароль, сбрасывает вход или
   * меняет email, там не администратор (для имени — нет права «пользователи и роли: изменять» над ним):
   * учётная запись общая для всех проектов.
   */
  | 'MEMBER_IN_OTHER_PROJECTS'
  // Тикет crm-build/31: сброс входа, имя и email.
  /** Свою учётную запись этими действиями не меняют; своё имя — `PATCH /members/me`. */
  | 'OWN_ACCOUNT'
  /** Учётную запись владельца системы не меняет никто другой. */
  | 'SYSTEM_OWNER'
  /** Вход отключённому участнику не сбрасывают: сначала включите его. */
  | 'MEMBER_DISABLED'
  /** Код второго фактора того, кто меняет, неверен. */
  | 'SECOND_FACTOR_INVALID'
  /** Этот код уже принят: одним кодом подтверждают одно действие. Нужен следующий. */
  | 'SECOND_FACTOR_USED'
  /** Неверных кодов слишком много; `Retry-After` — через сколько секунд повторить. */
  | 'TOO_MANY_ATTEMPTS'

/**
 * Тело `POST /members/:userId/reset-sign-in` (тикет crm-build/31): код второго фактора того, кто
 * сбрасывает. Ответ — `CreatedMemberResponse`.
 */
export interface ResetSignInRequest {
  code: string
}

/**
 * Тело `PATCH /members/:userId` (тикет crm-build/31): имя, email или оба. `code` — код второго
 * фактора того, кто правит; нужен, только когда меняется email: это логин.
 */
export interface MemberProfileRequest {
  name?: string
  email?: string
  code?: string
}

/** Тело `POST /v1/members/:userId/transfer` (тикет crm-build/28). */
export interface MemberTransferRequest {
  /** Может быть пустым, только если названы `closedKinds`. */
  kinds: TransferKind[]
  /** Закрытые сделки и выполненные задачи (тикет crm-build/36); нет поля — остаются за участником. */
  closedKinds?: ClosedTransferKind[]
  /** Кому: одному или нескольким поровну; пусто — без ответственного (кроме задач). */
  toUserIds: string[]
}

/**
 * Ход массовой операции — часть ответа `GET /v1/bulk-jobs/:id` и запуска передачи записей
 * (apps/api/src/bulk/routes.ts, BulkJobSummary), которую показывает диалог передачи.
 */
export interface BulkJobProgress {
  id: string
  status: 'queued' | 'running' | 'done' | 'failed'
  /** Записей всего; null — выбор ещё не развёрнут. */
  total: number | null
  /** Обработано, с ошибкой — тоже. */
  processed: number
  /** С ошибкой: эти записи не переданы. */
  failed: number
  /** Почему операция остановилась целиком. */
  failure: string | null
}
