import { todayIn } from '@alpi/shared'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useZones } from '../../format/format-provider.tsx'
import { Button } from '../../ui/button.tsx'
import { useCreateWindow } from '../create-window/create-window.tsx'
import { TaskDialog } from './task-dialog.tsx'
import { addMonths } from './task-draft.ts'

// Подсказка после выигрыша сделки (тикет crm-tasks/08): «Запланувати задачу через 3 місяці?».
// «Запланувати» открывает окно задачи: тип «Задача» (значок `task`; нет его — первый тип),
// ответственный сделки, дата — через 3 месяца после выигрыша, без времени; день выигрыша — проекта,
// «сегодня» — смотрящего (тикет crm-build/35). Выиграли задним числом и этот день прошёл — подсказки
// нет (тикет crm-deals/28). «Ні» закрывает подсказку. Окно стоит рядом с экраном
// (create-window.tsx): отказ в доступе убирает карточку, а введённое остаётся (тикет
// crm-pipedrive-look/86). Задача сама не создаётся (ADR 0003): запрос уходит только из «Зберегти»
// формы.

/** Через сколько месяцев после выигрыша предлагается задача. */
const MONTHS_AFTER_WIN = 3

export interface WonDealHintProps {
  projectId: string
  dealId: string
  /** Ответственный задачи — ответственный сделки (у сделки в общей очереди — вошедший). */
  ownerId: string
  /** Дата выигрыша, момент ISO. */
  wonAt: string
  onClose: () => void
}

export function WonDealHint({ projectId, dealId, ownerId, wonAt, onClose }: WonDealHintProps) {
  const { t } = useTranslation('tasks')
  const [planning, setPlanning] = useState(false)
  const { show, own } = useCreateWindow()
  const zones = useZones()
  const startDate = addMonths(todayIn(zones.project, new Date(wonAt)), MONTHS_AFTER_WIN)
  if (planning) return own
  if (startDate < todayIn(zones.viewer)) return null
  const plan = () => {
    setPlanning(true)
    show(
      <TaskDialog
        open
        onClose={() => {
          show(null)
          onClose()
        }}
        projectId={projectId}
        currentUserId={ownerId}
        anchor={{ entity: 'deals', id: dealId }}
        defaults={{
          typeIcon: 'task',
          ownerId,
          startDate,
          startTime: null,
        }}
      />,
    )
  }
  return (
    <section className="ui-notice" aria-label={t('won.hint')}>
      <span>{t('won.hint')}</span>
      <Button size="sm" variant="primary" onClick={plan}>
        {t('won.plan')}
      </Button>
      <Button size="sm" variant="quiet" onClick={onClose}>
        {t('won.no')}
      </Button>
    </section>
  )
}
