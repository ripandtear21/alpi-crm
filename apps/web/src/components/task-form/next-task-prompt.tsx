import { todayIn } from '@alpi/shared'
import { useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useCallback, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLatestNextTask, useSavePreferences, useZones } from '../../format/format-provider.tsx'
import { Button } from '../../ui/button.tsx'
import { Dialog } from '../../ui/dialog.tsx'
import { projectQueryKey } from '../project-switcher/current-project.tsx'
import { NextTaskOfferContext } from './next-task-offer.ts'
import { addWorkingDays } from './task-draft.ts'
import { TaskForm } from './task-form.tsx'
import type { Task } from './tasks-api.ts'
import './task-form.css'

// Окно «Запланувати наступну задачу» (тикет crm-tasks/08, как в нашем Pipedrive): после
// «виконано» задачи, привязанной к сделке, человеку или организации, — форма новой задачи
// с той же привязкой, тем же типом и ответственным, без времени. «Пропустити» закрывает окно, ничего
// не создавая (ADR 0003: задачи сами не появляются).
//
// Показывать ли окно и через сколько рабочих дней срок (по умолчанию — следующий рабочий день) —
// личная настройка (тикет crm-tasks/20), одна на все проекты и устройства: её спрашиваем у сервера
// при каждом «виконано». «Сегодня», от которого считается срок, — день смотрящего (тикет
// crm-build/35). Выключить окно можно и в нём самом — «Більше не показувати».
//
// Провайдер стоит в каркасе приложения, а не там, где нажали «виконано»: строка «Фокуса» и
// окно метки следующей задачи исчезают сразу после отметки, и окно ушло бы вместе с ними.

interface Offer {
  projectId: string
  task: Task
  /** Срок новой задачи: через сколько рабочих дней. */
  days: number
}

/** Открытые сейчас окна (ui/dialog.tsx). */
const openDialogs = () => [...document.querySelectorAll('dialog[open]')]

function hasLinks(task: Task): boolean {
  return task.dealId !== null || task.organizationId !== null || task.contactIds.length > 0
}

export function NextTaskPromptProvider({ children }: { children: ReactNode }) {
  const [offer, setOffer] = useState<Offer | null>(null)
  const latestNextTask = useLatestNextTask()
  // Два «виконано» подряд: окно — для последнего, в каком бы порядке ни ответил сервер.
  const lastTurn = useRef(0)
  const offerNext = useCallback(
    async (projectId: string, task: Task) => {
      if (!hasLinks(task)) return
      lastTurn.current += 1
      const turn = lastTurn.current
      const before = openDialogs()
      const { nextTaskPrompt, nextTaskDays } = await latestNextTask()
      // Пока ждали, человек открыл другое окно: поверх него своё не ставим.
      if (openDialogs().some((dialog) => !before.includes(dialog))) return
      if (nextTaskPrompt && turn === lastTurn.current) {
        setOffer({ projectId, task, days: nextTaskDays })
      }
    },
    [latestNextTask],
  )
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
  const { viewer } = useZones()
  const { projectId, task, days } = offer
  const edited = useRef(false)
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('next.title')}
      className="task-dialog"
      footer={
        <TurnOff
          // Начатую задачу выключение окна не выбрасывает: окно остаётся, пока её не сохранят или
          // не нажмут «Пропустити». Отправленную — тоже: сервер может отказать.
          onSaved={() => {
            if (!edited.current) onClose()
          }}
        />
      }
    >
      <TaskForm
        projectId={projectId}
        currentUserId={task.ownerId}
        linksOf={task}
        defaults={{
          typeId: task.typeId,
          ownerId: task.ownerId,
          startDate: addWorkingDays(todayIn(viewer), days),
        }}
        cancelLabel={t('next.skip')}
        onCancel={onClose}
        onEdited={() => {
          edited.current = true
        }}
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

/** «Більше не показувати» в подвале окна и подсказка, где включить обратно. */
function TurnOff({ onSaved }: { onSaved: () => void }) {
  const { t } = useTranslation('tasks')
  const savePreferences = useSavePreferences()
  const noteId = useId()
  const button = useRef<HTMLButtonElement>(null)
  const note = useRef<HTMLParagraphElement>(null)
  const [state, setState] = useState<'on' | 'saving' | 'off' | 'failed'>('on')

  async function turnOff() {
    if (state === 'saving') return
    setState('saving')
    const saved = await savePreferences({ nextTaskPrompt: false })
    // Кнопка исчезнет: фокус с неё — на сообщение, а не в начало страницы.
    if (saved && button.current === document.activeElement) note.current?.focus()
    setState(saved ? 'off' : 'failed')
    if (saved) onSaved()
  }

  return (
    <div className="ui-dialog__foot-start next-task-off">
      {state !== 'off' && (
        // Не disabled на время сохранения: кнопка потеряла бы фокус.
        <Button
          ref={button}
          variant="quiet"
          aria-busy={state === 'saving' || undefined}
          aria-describedby={noteId}
          onClick={() => void turnOff()}
        >
          {t('next.off')}
        </Button>
      )}
      <p
        ref={note}
        id={noteId}
        tabIndex={-1}
        className="next-task-off__note"
        role={state === 'failed' ? 'alert' : 'status'}
      >
        {state === 'failed'
          ? t('next.offFailed')
          : state === 'off'
            ? t('next.offSaved')
            : t('next.offHint')}
      </p>
    </div>
  )
}
