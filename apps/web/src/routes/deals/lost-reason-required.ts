import { useQuery } from '@tanstack/react-query'
import { projectQueryKey } from '../../components/project-switcher/current-project.tsx'

// Настройка проекта «Вимагати причину програшу» (тикет crm-deals/25): поле `lostReasonRequired`
// ответа `GET /api/project`. Ключ запроса общий у окна проигрыша (lost-dialog.tsx) и экрана
// «Причини програшу» (routes/settings/lost-reasons-page.tsx): после изменения окно спросит заново.

export const lostReasonRequiredKey = (projectId: string) =>
  projectQueryKey(projectId, 'lost-reason-required')

/** Настройка проекта; `load` — метод клиента экрана. Перечитывается при каждом открытии. */
export function useLostReasonRequired(
  projectId: string,
  load: (projectId: string) => Promise<boolean>,
) {
  return useQuery({
    queryKey: lostReasonRequiredKey(projectId),
    queryFn: () => load(projectId),
    retry: false,
  })
}
