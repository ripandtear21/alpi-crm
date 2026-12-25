import type { RolePermissions } from './permissions.ts'

export * from './api-keys/index.ts'
export * from './audit.ts'
export * from './bulk.ts'
export * from './contact-name.ts'
export * from './contacts.ts'
export * from './currencies.ts'
export * from './deal-copy.ts'
export * from './deal-labels.ts'
export * from './deal-lines.ts'
export * from './events/index.ts'
export * from './fields/index.ts'
export * from './files.ts'
export * from './filters/index.ts'
export * from './history/index.ts'
export * from './http.ts'
export * from './https-url.ts'
export * from './intake/index.ts'
export * from './members.ts'
export * from './merge.ts'
export * from './notes/index.ts'
export * from './nul.ts'
export * from './permissions.ts'
export * from './phone.ts'
export * from './pipelines.ts'
export * from './preferences/index.ts'
export * from './products.ts'
export * from './saved-filters/index.ts'
export * from './tasks/index.ts'
export * from './time-zone/index.ts'
export * from './unaccepted.ts'
export * from './value-lists/index.ts'

// Общие типы сервера и клиента. Типы маршрутов API клиент берёт из apps/api через Hono RPC,
// сюда кладём то, что нужно обеим сторонам независимо от маршрутов.

/** Ответ `GET /health`. */
export interface HealthResponse {
  status: 'ok'
}

/** Проект в ответах API: `GET /projects` (мои проекты), `POST /projects`, `GET /project`. */
export interface ProjectSummary {
  id: string
  code: string
  name: string
  /**
   * Часовой пояс проекта (IANA, `Europe/Kyiv` по умолчанию): в нём записано время задач, а сервер
   * считает «сегодня» и относительные даты (docs/adr/0007-otnositelnye-daty-v-filtrakh.md) — кроме
   * тех, у кого есть личный пояс (`UserPreferences.timeZone`, тикет crm-build/34). Клиент показывает
   * в нём моменты времени (тикет crm-pipedrive-look/48).
   */
  timezone: string
}

/** Настройки проекта: в ответе `GET /project` и в `PUT /project/settings` (тикет crm-deals/25). */
export interface ProjectSettings {
  /** «Требовать причину проигрыша»: без причины API отвечает 422 LOST_REASON_REQUIRED. */
  lostReasonRequired: boolean
}

/**
 * Ответ `GET /project/access`: права самого пользователя в текущем проекте (по роли участника),
 * его команды и администратор ли он. Интерфейс прячет по ним действия без права; проверяет каждый
 * запрос всё равно сервер.
 */
export interface ProjectAccess {
  userId: string
  /** Первая из `teams`; null — без команды. */
  teamId: string | null
  /**
   * Свои команды в текущем проекте, в порядке добавления (тикет crm-build/30). С названиями: по ним
   * человек выбирает, какой из своих команд показать сохранённый фильтр.
   */
  teams: { id: string; name: string }[]
  /**
   * Администратор ли пользователь в текущем проекте. По `permissions` этого не узнать: все права
   * можно включить и обычной роли.
   */
  isAdmin: boolean
  permissions: RolePermissions
}

/** Заголовок запроса с id выбранного проекта: по нему API выполняет запрос в контексте проекта. */
export const PROJECT_HEADER = 'X-Project-Id'
