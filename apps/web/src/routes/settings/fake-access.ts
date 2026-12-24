import { type ProjectAccess, ROLE_TEMPLATES, type RoleTemplateKey } from '@alpi/shared'

// Ответ `GET /project/access` для тестов: права пользователя с ролью-шаблоном нового проекта.

export function accessOf(role: RoleTemplateKey): ProjectAccess {
  const template = ROLE_TEMPLATES.find((item) => item.key === role)
  if (!template) throw new Error(`нет шаблона роли ${role}`)
  return {
    userId: 'user-1',
    teamId: null,
    teams: [],
    isAdmin: role === 'admin',
    permissions: structuredClone(template.permissions),
  }
}
