import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import {
  projectQueryKey,
  useCurrentProject,
} from '../components/project-switcher/current-project.tsx'
import { projectHeaders } from '../components/project-switcher/projects-api.ts'
import { Notice } from '../ui/feedback.tsx'

// Полоса над страницей в режиме зеркала Pipedrive (тикет crm-pipedrive-sync/04, ADR 0008): пока
// проект в зеркале, данные приходят из Pipedrive, а API отвечает на их изменение 409
// PROJECT_MIRROR_READ_ONLY. Кнопки изменения не прячутся (не в этом эпике): ошибка API
// показывается экраном обычным сообщением, полоса объясняет её заранее. Режим проекта —
// `GET /api/project`, поле `pipedriveMirror` (apps/api/src/projects/projects.ts).

export interface MirrorApi {
  /** Проект в зеркале Pipedrive: его данные только для чтения. */
  isMirror(projectId: string): Promise<boolean>
}

export class MirrorApiError extends Error {
  readonly status: number

  constructor(status: number) {
    super(`Режим зеркала Pipedrive: API ответил ${status}`)
    this.name = 'MirrorApiError'
    this.status = status
  }
}

export function createMirrorApi(fetchImpl: typeof fetch = (...args) => fetch(...args)): MirrorApi {
  return {
    async isMirror(projectId) {
      const res = await fetchImpl('/api/project', {
        headers: projectHeaders(projectId),
        credentials: 'same-origin',
      })
      if (!res.ok) throw new MirrorApiError(res.status)
      const project = (await res.json()) as { pipedriveMirror?: unknown }
      return project.pipedriveMirror === true
    },
  }
}

/** Клиент по умолчанию — настоящий API (тесты подставляют свой или отвечают на fetch). */
export const MIRROR_API: MirrorApi = createMirrorApi()

/** Как долго режим проекта считается свежим, мс: он меняется раз — в день перехода. */
const STALE_MS = 5 * 60 * 1000

export function MirrorBanner({ api }: { api: MirrorApi }) {
  const { t } = useTranslation('layout')
  const { current } = useCurrentProject()
  const projectId = current?.id ?? ''
  const mirror = useQuery({
    queryKey: projectQueryKey(projectId, 'pipedrive-mirror'),
    queryFn: () => api.isMirror(projectId),
    enabled: projectId !== '',
    retry: false,
    staleTime: STALE_MS,
  })
  if (mirror.data !== true) return null
  return (
    <div className="app-layout__alerts">
      <Notice kind="status">{t('mirror.text')}</Notice>
    </div>
  )
}
