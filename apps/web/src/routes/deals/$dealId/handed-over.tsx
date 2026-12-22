import type { QueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import {
  projectQueryKey,
  useProjectCode,
} from '../../../components/project-switcher/current-project.tsx'
import { tasksQueryKey } from '../../../components/task-form/tasks-api-context.tsx'
import { timelineQueryKey } from '../../../components/timeline/timeline.tsx'
import { registrationsQueryKey } from './registrations/registrations.tsx'

// Ответственный передал свою сделку, и она ушла из его охвата (тикет crm-pipedrive-look/78):
// вместо карточки — сообщение, что передача прошла, а не экран «немає доступу».

/**
 * Забыть ответы о сделке, которая больше не видна: сама сделка, её лента и регистрации, карточки
 * контактов с их лентами и сделками, сделки организаций, а с ними закрытые сейчас канбан и
 * списки — иначе «назад» на миг показал бы прежние данные. Контакты и организации — все:
 * участников сделки ячейка списка не знает, а лишние просто перечитаются.
 */
export function dropDealCache(queryClient: QueryClient, projectId: string, dealId: string) {
  for (const queryKey of [
    projectQueryKey(projectId, 'deal', dealId),
    timelineQueryKey(projectId, 'deals', dealId),
    registrationsQueryKey(projectId, { kind: 'deal', id: dealId }),
    projectQueryKey(projectId, 'contact'),
    projectQueryKey(projectId, 'contact-deals'),
    projectQueryKey(projectId, 'timeline', 'contacts'),
    projectQueryKey(projectId, 'organization-deals'),
  ]) {
    queryClient.removeQueries({ queryKey })
  }
  for (const queryKey of [
    projectQueryKey(projectId, 'deals'),
    projectQueryKey(projectId, 'lists'),
  ]) {
    queryClient.removeQueries({ queryKey, type: 'inactive' })
  }
}

/**
 * Сменился ответственный сделки: её открытые задачи — уже у нового (тикет crm-pipedrive-look/85).
 * Список и счётчик «Задач», календарь, задачи «Фокуса» закрытых карточек и подписи сделок задач
 * забываются: из кэша они на миг показали бы ушедшую задачу, а подпись её сделки спросила бы
 * сервер и получила 404. Открытое сейчас перечитывается.
 */
export function dropMovedTasks(queryClient: QueryClient, projectId: string) {
  for (const queryKey of [
    tasksQueryKey(projectId),
    projectQueryKey(projectId, 'task-link-name'),
    projectQueryKey(projectId, 'timeline'),
  ]) {
    queryClient.removeQueries({ queryKey, type: 'inactive' })
  }
  void queryClient.invalidateQueries({ queryKey: tasksQueryKey(projectId) })
}

/** Сообщение на месте карточки: на странице сделки и в боковой панели канбана. */
export function HandedOverNotice({ name }: { name: string }) {
  const { t } = useTranslation('deal-card')
  const code = useProjectCode()
  // Меню, из которого передали сделку, исчезло вместе с карточкой: фокус — на сообщение.
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => heading.current?.focus(), [])
  return (
    <section className="no-access">
      <h1 ref={heading} tabIndex={-1}>
        {t('handedOver.title')}
      </h1>
      <p>{t('handedOver.text', { name })}</p>
      <Link to="/p/$code/deals" params={{ code }}>
        {t('handedOver.back')}
      </Link>
    </section>
  )
}
