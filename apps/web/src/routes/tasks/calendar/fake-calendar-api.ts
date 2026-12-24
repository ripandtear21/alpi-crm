import { fullPermissions, type RolePermissions } from '@alpi/shared'
import type { FakeTasksApi } from '../../../components/task-form/fake-tasks-api.ts'
import { type FakeTasksScreenApi, fakeTasksScreenApi } from '../fake-tasks-screen-api.ts'
import type { TaskCalendarApi } from './calendar-api.ts'

// Подставной клиент календаря «Задачі» для тестов: задачи и участники — те же, что у подставного
// общего клиента (fakeTasksApi), список — как у подставного клиента экрана (fakeTasksScreenApi).
// `permissions` — права пользователя `userId`: по умолчанию все; тест меняет их до отрисовки.

export interface FakeTaskCalendarApi extends TaskCalendarApi {
  permissions: RolePermissions
  calls: FakeTasksScreenApi['calls']
}

export function fakeTaskCalendarApi(
  tasks: FakeTasksApi,
  today: string,
  userId: string,
): FakeTaskCalendarApi {
  const screen = fakeTasksScreenApi(tasks, today)
  const api: FakeTaskCalendarApi = {
    permissions: fullPermissions(),
    calls: screen.calls,
    list: (projectId, query) => screen.list(projectId, query),
    filterOwners: (projectId) => screen.filterOwners(projectId),
    async access() {
      return {
        userId,
        teamId: null,
        teams: [],
        isAdmin: false,
        permissions: structuredClone(api.permissions),
      }
    },
  }
  return api
}
