import { useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Dialog } from '../../ui/dialog.tsx'
import { projectQueryKey } from '../project-switcher/current-project.tsx'
import { NextTaskOfferContext } from './next-task-offer.ts'
import { nextWorkingDay, todayIso } from './task-draft.ts'
import { TaskForm } from './task-form.tsx'
import type { Task } from './tasks-api.ts'
import './task-form.css'

// Окно «Запланувати наступну задачу» (тикет crm-tasks/08, как в нашем Pipedrive): после
// «виконано» задачи, привязанной к сделке, человеку или организации, — форма новой задачи
// с той же привязкой, тем же типом и ответственным, на следующий рабочий день, без времени.
// «Пропустити» закрывает окно, ничего не создавая (ADR 0003: задачи сами не появляются).
//
// Провайдер стоит в каркасе приложения, а не там, где нажали «виконано»: строка «Фокуса» и
// окно метки следующей задачи исчезают сразу после отметки, и окно ушло бы вместе с ними.

interface Offer {
  projectId: string
  task: Task
}

function hasLinks(task: Task): boolean {
  return task.dealId !== null || task.organizationId !== null || task.contactIds.length > 0
}

export function NextTaskPromptProvider({ children }: { children: ReactNode }) {
  const [offer, setOffer] = useState<Offer | null>(null)
  const offerNext = useCallback((projectId: string, task: Task) => {
    if (hasLinks(task)) setOffer({ projectId, task })
  }, [])
  // Закрывается только своё предложение: «виконано» в самом окне уже открыло следующее.
  const close = (closing: Offer) => setOffer((current) => (current === closing ? null : current))
  return (
    <NextTaskOfferContext value={offerNext}>
      {children}
      {offer && <NextTaskPrompt key={offer.task.id} offer={offer} onClose={() => close(offer)} />}
    </NextTaskOfferContext>
  )
}

function NextTaskPrompt({ offer, onClose }: { offer: Offer; onClose: () => void }) {
  const { t } = useTranslation('tasks')
  const queryClient = useQueryClient()
  const { projectId, task } = offer
  return (
    <Dialog open onClose={onClose} title={t('next.title')} className="task-dialog">
      <TaskForm
        projectId={projectId}
        currentUserId={task.ownerId}
        linksOf={task}
        defaults={{
          typeId: task.typeId,
          ownerId: task.ownerId,
          startDate: nextWorkingDay(todayIso()),
        }}
        cancelLabel={t('next.skip')}
        onCancel={onClose}
        onSaved={() => {
          // Метка следующей задачи на канбане и в списке сделок (тикет crm-tasks/07) —
          // те же ключи, что у invalidateDealLabels метки.
          void queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId, 'deals') })
          void queryClient.invalidateQueries({
            queryKey: projectQueryKey(projectId, 'lists', 'deals'),
          })
          onClose()
        }}
      />
    </Dialog>
  )
}
