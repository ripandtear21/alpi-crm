// Участники и команды проекта в ответах API (тикет crm-foundation/06): `/members`, `/teams`.

/** Участник проекта (`GET /members`). */
export interface MemberSummary {
  userId: string
  email: string
  name: string
  roleId: string
  /** Команда участника; null — ни в одной команде. */
  teamId: string | null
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
}

/**
 * Участник проекта в справочнике `GET /api/v1/users` (тикет crm-api/04): для ключа API и
 * интеграций. Пароли, 2FA и роли не отдаются.
 */
export interface ProjectUser {
  id: string
  name: string
  /** Команда участника; null — ни в одной команде. */
  teamId: string | null
  /** Участие не отключено. */
  active: boolean
  /** Только если у роли есть «пользователи и роли: смотреть» (персональные данные). */
  email?: string
}

/**
 * Ответ `POST /members/new` (участник и временный пароль новой учётной записи) и
 * `POST /members/:userId/temporary-password` (временный пароль перенесённому участнику).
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
  /** Тимлид: участник этой команды. */
  leadUserId: string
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
  /** Тимлид. Только ключу API и сессии с правом «пользователи и роли: смотреть». */
  leadUserId?: string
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
  /** У участника есть открытые сделки: сначала передайте их. */
  | 'HAS_OPEN_DEALS'
  /** Участник ведёт команду: сначала назначьте команде другого тимлида. */
  | 'MEMBER_IS_TEAM_LEAD'
  | 'INVALID_TEAM'
  | 'TEAM_NOT_FOUND'
  | 'TEAM_NAME_TAKEN'
  /** Пользователь уже ведёт другую команду. */
  | 'LEADS_OTHER_TEAM'
  /** Тимлидом назначен отключённый участник. */
  | 'TEAM_LEAD_DISABLED'
  /** Получатель сделок не участник проекта или его участие отключено (тикет crm-deals/09). */
  | 'OWNER_NOT_MEMBER'
  /** Временный пароль — только учётной записи без пароля (тикет crm-pipedrive-sync/06). */
  | 'MEMBER_HAS_PASSWORD'
  /**
   * Учётная запись заблокирована (отключена в Pipedrive или администратором): временный пароль
   * не выдаётся — войти она всё равно не может (тикет crm-pipedrive-sync/06).
   */
  | 'MEMBER_BANNED'
  /**
   * Пользователь состоит и в других проектах, а у выдающего временный пароль нет там права
   * «пользователи и роли: изменять» над ним: учётная запись общая для всех проектов.
   */
  | 'MEMBER_IN_OTHER_PROJECTS'

/** Тело `POST /v1/members/:userId/transfer-deals`: кому передать; null — в общую очередь. */
export interface TransferDealsRequest {
  toUserId: string | null
}

/**
 * Ход массовой операции — часть ответа `GET /v1/bulk-jobs/:id` и запуска передачи сделок
 * (apps/api/src/bulk/routes.ts, BulkJobSummary), которую показывает диалог передачи.
 */
export interface BulkJobProgress {
  id: string
  status: 'queued' | 'running' | 'done' | 'failed'
  /** Сделок всего; null — выбор ещё не развёрнут. */
  total: number | null
  /** Обработано, с ошибкой — тоже. */
  processed: number
  /** С ошибкой: эти сделки не переданы. */
  failed: number
  /** Почему операция остановилась целиком. */
  failure: string | null
}
