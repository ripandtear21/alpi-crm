import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../../ui/button.tsx'
import { TaskDialog } from './task-dialog.tsx'
import { addMonths } from './task-draft.ts'

// Подсказка после выигрыша сделки (тикет crm-tasks/08): «Запланувати задачу через 3 місяці?».
// «Запланувати» открывает окно задачи: тип «Задача» (значок `task`; нет его — первый тип),
// ответственный сделки, дата — через 3 месяца после выигрыша, без времени. «Ні» закрывает
// подсказку. Задача сама не создаётся (ADR 0003): запрос уходит только из «Зберегти» формы.

/** Через сколько месяцев после выигрыша предлагается задача. */
const MONTHS_AFTER_WIN = 3

export interface WonDealHintProps {
  projectId: string
  dealId: string
  /** Ответственный задачи — ответственный сделки (у сделки в общей очереди — вошедший). */
  ownerId: string
  /** День выигрыша, YYYY-MM-DD. */
  wonOn: string
  onClose: () => void
}

export function WonDealHint({ projectId, dealId, ownerId, wonOn, onClose }: WonDealHintProps) {
  const { t } = useTranslation('tasks')
  const [planning, setPlanning] = useState(false)
  if (planning) {
    return (
      <TaskDialog
        open
        onClose={onClose}
        projectId={projectId}
        currentUserId={ownerId}
        anchor={{ entity: 'deals', id: dealId }}
        defaults={{
          typeIcon: 'task',
          ownerId,
          startDate: addMonths(wonOn, MONTHS_AFTER_WIN),
          startTime: null,
        }}
      />
    )
  }
  return (
    <section className="ui-notice" aria-label={t('won.hint')}>
      <span>{t('won.hint')}</span>
      <Button size="sm" variant="primary" onClick={() => setPlanning(true)}>
        {t('won.plan')}
      </Button>
      <Button size="sm" variant="quiet" onClick={onClose}>
        {t('won.no')}
      </Button>
    </section>
  )
}
