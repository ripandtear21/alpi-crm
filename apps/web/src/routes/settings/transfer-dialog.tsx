import {
  type BulkJobProgress,
  CLOSED_TRANSFER_KINDS,
  type ClosedTransferKind,
  type MemberListEntry,
  type MemberRecords,
  type MemberSummary,
  type MemberTransferRequest,
  type TeamSummary,
  TRANSFER_KINDS,
  type TransferKind,
} from '@alpi/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, type ReactNode, useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { projectQueryKey } from '../../components/project-switcher/current-project.tsx'
import { Button } from '../../ui/button.tsx'
import { Checkbox } from '../../ui/checkbox.tsx'
import { Dialog } from '../../ui/dialog.tsx'
import { dropMovedTasks } from '../deals/$dealId/handed-over.tsx'
import { useHistoryApi } from './history/history-api.tsx'
import { operationUndo, UndoDialog } from './history/undo-dialog.tsx'
import { joinsOneMore, SeveralTeamsNote } from './member-teams.tsx'
import type { MembersApi } from './members-api.ts'

// Окно «Передати записи» на экране участников (тикет crm-build/28; прежде — только открытые сделки,
// crm-deals/09): какие виды записей и кому — одному, нескольким поровну или без ответственного,
// затем ход массовой операции. Участник может быть уже отключён; окно можно закрыть и вернуться:
// передача идёт на сервере, а её ход открывается по `transferJobId` списка участников. Права и
// охват проверяет API; окно показывает его отказ текстом.
//
// Закрытые сделки и выполненные задачи — одной отдельной галочкой с их числом (тикет crm-build/36);
// она снята: без неё они остаются за участником.
//
// Участник вёл команду и отключён — вверху окна выбор нового тимлида, для каждой его команды свой
// (тикет crm-build/30). Под ним — действующие ключи API отключённого (member-keys.tsx, тикет
// crm-build/29): передача от них не зависит.
//
// Диалог модальный (showModal): пока он открыт, страница за ним недоступна, и передачу другого
// участника не начать поверх недоконченной. Экран участников вдобавок пересоздаёт диалог на
// каждого участника (key), чтобы ход чужой операции не достался следующему.
//
// После передачи — «Скасувати»: вместо диалога открывается окно отката передачи (тикет
// crm-history/07, undo-dialog.tsx); записи возвращаются прежнему ответственному.

/** Как часто спрашивать ход операции, мс. */
const POLL_MS = 1000

/** Сколько записей всех видов. */
export const recordsTotal = (records: MemberRecords | undefined): number =>
  TRANSFER_KINDS.reduce((sum, kind) => sum + (records?.[kind] ?? 0), 0)

/** Какое закрытое числится за участником — из видов, которые роль вправе передавать. */
export const closedKindsOf = (
  member: MemberListEntry,
  kinds: readonly TransferKind[],
): ClosedTransferKind[] =>
  CLOSED_TRANSFER_KINDS.filter(
    (kind) => kinds.includes(kind) && (member.closedRecords?.[kind] ?? 0) > 0,
  )

type Step =
  | { kind: 'choose' }
  | { kind: 'running'; jobId: string }
  | { kind: 'undo'; jobId: string }

export function TransferDialog({
  api,
  projectId,
  member,
  members,
  kinds,
  errorText,
  canUndo,
  teams,
  keys,
  onAssignLead,
  onClose,
}: {
  api: MembersApi
  projectId: string
  /** Чьи записи. */
  member: MemberListEntry
  /** Участники проекта: получатели — действующие, кроме самого участника. */
  members: MemberSummary[]
  /** Виды записей, которые роль вправе передавать. */
  kinds: readonly TransferKind[]
  /** Текст отказа API — тот же, что у экрана участников. */
  errorText: (error: unknown) => string
  /** Право откатить свою массовую операцию (apps/api/src/history/undo/engine.ts, mayUndo). */
  canUndo: boolean
  /** Команды, которые вёл отключённый участник; пусто — не вёл или менять команды нельзя. */
  teams: TeamSummary[]
  /** Ключи API участника: видны, когда он отключён. */
  keys: ReactNode
  onAssignLead: (teamId: string, leadUserId: string) => Promise<unknown>
  onClose: () => void
}) {
  const { t } = useTranslation('settings')
  const { t: tHistory } = useTranslation('history')
  const history = useHistoryApi()
  const queryClient = useQueryClient()
  const [step, setStep] = useState<Step>(
    member.transferJobId ? { kind: 'running', jobId: member.transferJobId } : { kind: 'choose' },
  )

  const job = useQuery({
    queryKey: projectQueryKey(projectId, 'bulk-job', step.kind === 'running' ? step.jobId : null),
    queryFn: () => api.bulkJob(projectId, step.kind === 'running' ? step.jobId : ''),
    enabled: step.kind === 'running',
    retry: false,
    refetchInterval: (query) => (finished(query.state.data) ? false : POLL_MS),
  })

  // Со сделками ушли их открытые задачи (тикет crm-pipedrive-look/85): «Задачі» перечитываются, а с
  // ними и список участников — сколько записей осталось.
  const transferred = finished(job.data)
  useEffect(() => {
    if (!transferred) return
    dropMovedTasks(queryClient, projectId)
    void queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId, 'members') })
  }, [transferred, queryClient, projectId])

  const progress = job.data
  if (step.kind === 'undo') {
    return (
      <UndoDialog
        projectId={projectId}
        title={tHistory('dialog.titleOf', { action: tHistory('actions.members.transfer') })}
        actions={operationUndo(history, projectId, { bulkJobId: step.jobId })}
        onFinished={() => dropMovedTasks(queryClient, projectId)}
        onClose={onClose}
      />
    )
  }
  const undoable =
    canUndo && transferred && progress !== undefined && progress.processed > progress.failed
  const held = kinds.filter((kind) => (member.records?.[kind] ?? 0) > 0)
  const closed = closedKindsOf(member, kinds)
  const anything = held.length + closed.length > 0
  const others = members.filter((m) => !m.disabled && m.userId !== member.userId)
  return (
    <Dialog
      // Открыт всё время, пока смонтирован: экран участников монтирует диалог на участника.
      // Escape, кнопка «Закрыть» в заголовке, щелчок по затемнению и закрытие браузером
      // (событие close) убирают диалог через onClose.
      open
      onClose={onClose}
      title={t('members.transfer.title', { name: member.name || member.email })}
      className="transfer-dialog"
    >
      {member.disabled && <p className="members__hint">{t('members.transfer.disabledHint')}</p>}
      {teams.map((team) => (
        <NewLead
          key={team.id}
          team={team}
          formerLeadId={member.userId}
          candidates={others}
          errorText={errorText}
          onAssign={(leadUserId) => onAssignLead(team.id, leadUserId)}
        />
      ))}
      {member.disabled && keys}

      {step.kind === 'choose' &&
        (anything ? (
          <TransferForm
            member={member}
            kinds={held}
            closedKinds={closed}
            recipients={others}
            errorText={errorText}
            onSubmit={async (input) => {
              const started = await api.transfer(projectId, member.userId, input)
              setStep({ kind: 'running', jobId: started.id })
            }}
          />
        ) : (
          <p>{t('members.transfer.nothing')}</p>
        ))}

      {step.kind === 'running' && (
        <div className="transfer-dialog__progress">
          {job.isError ? (
            <p className="ui-notice" role="alert">
              {errorText(job.error)}
            </p>
          ) : (
            <Progress job={progress} />
          )}
          {!transferred && !job.isError && (
            <p className="members__hint">{t('members.transfer.background')}</p>
          )}
          {transferred && anything && (
            <Button size="sm" type="button" onClick={() => setStep({ kind: 'choose' })}>
              {t('members.transfer.more')}
            </Button>
          )}
          {undoable && (
            <Button
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => setStep({ kind: 'undo', jobId: step.jobId })}
            >
              {tHistory('undo')}
            </Button>
          )}
        </div>
      )}
    </Dialog>
  )
}

/** Какие записи и кому. */
function TransferForm({
  member,
  kinds,
  closedKinds,
  recipients,
  errorText,
  onSubmit,
}: {
  member: MemberListEntry
  /** Виды, которых у участника больше нуля. */
  kinds: readonly TransferKind[]
  /** То же о закрытых сделках и выполненных задачах. */
  closedKinds: readonly ClosedTransferKind[]
  recipients: MemberSummary[]
  errorText: (error: unknown) => string
  onSubmit: (input: MemberTransferRequest) => Promise<void>
}) {
  const { t } = useTranslation('settings')
  const formId = useId()
  const [skipped, setSkipped] = useState<readonly TransferKind[]>([])
  const [withClosed, setWithClosed] = useState(false)
  const [toQueue, setToQueue] = useState(false)
  const [people, setPeople] = useState<readonly string[]>([])
  const [message, setMessage] = useState<string | null>(null)
  const [pending, setPending] = useState(false)

  // Задачи без ответственного не бывает: в очередь она не уходит.
  const allowed = (kind: TransferKind) => !(toQueue && kind === 'tasks')
  const chosen = kinds.filter((kind) => allowed(kind) && !skipped.includes(kind))
  const closedAllowed = closedKinds.filter(allowed)
  const chosenClosed = withClosed ? closedAllowed : []
  // Получателя могли отключить, пока окно открыто.
  const toUserIds = toQueue
    ? []
    : recipients.flatMap((m) => (people.includes(m.userId) ? [m.userId] : []))
  const ready = chosen.length + chosenClosed.length > 0 && (toQueue || toUserIds.length > 0)

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!ready || pending) return
    setMessage(null)
    setPending(true)
    try {
      await onSubmit({
        kinds: chosen,
        ...(chosenClosed.length > 0 ? { closedKinds: chosenClosed } : {}),
        toUserIds,
      })
    } catch (error) {
      setMessage(errorText(error))
      setPending(false)
    }
  }

  return (
    <form className="transfer-dialog__form" onSubmit={submit}>
      <fieldset disabled={pending}>
        <legend>{t('members.transfer.what')}</legend>
        {kinds.map((kind) => (
          <Checkbox
            key={kind}
            label={t(`members.transfer.kinds.${kind}`, { number: member.records?.[kind] ?? 0 })}
            checked={chosen.includes(kind)}
            disabled={!allowed(kind)}
            onChange={(event) =>
              setSkipped(
                event.target.checked ? skipped.filter((k) => k !== kind) : [...skipped, kind],
              )
            }
          />
        ))}
        {closedKinds.length > 0 && (
          <>
            <Checkbox
              label={t('members.transfer.closed.label', {
                // Без ответственного задачи не уходят — и в числе их нет.
                list: (closedAllowed.length > 0 ? closedAllowed : closedKinds)
                  .map((kind) =>
                    t(`members.transfer.closed.${kind}`, {
                      number: member.closedRecords?.[kind] ?? 0,
                    }),
                  )
                  .join(', '),
              })}
              aria-describedby={`${formId}-closed`}
              checked={chosenClosed.length > 0}
              disabled={closedAllowed.length === 0}
              onChange={(event) => setWithClosed(event.target.checked)}
            />
            <p className="members__hint" id={`${formId}-closed`}>
              {t('members.transfer.closed.hint')}
              {/* В общую очередь задачи не уходят. */}
              {!toQueue && closedKinds.includes('deals') && (
                <> {t('members.transfer.closed.dealTasks')}</>
              )}
            </p>
          </>
        )}
        {toQueue && [...kinds, ...closedKinds].includes('tasks') && (
          <p className="members__hint">{t('members.transfer.tasksNeedOwner')}</p>
        )}
      </fieldset>
      <fieldset disabled={pending}>
        <legend>{t('members.transfer.to')}</legend>
        <label className="ui-check">
          <input
            type="radio"
            name={`${formId}-to`}
            checked={!toQueue}
            onChange={() => setToQueue(false)}
          />
          <span>{t('members.transfer.people')}</span>
        </label>
        {!toQueue && (
          <div className="transfer-dialog__people">
            {recipients.map((m) => (
              <Checkbox
                key={m.userId}
                label={m.name || m.email}
                checked={people.includes(m.userId)}
                onChange={(event) =>
                  setPeople(
                    event.target.checked
                      ? [...people, m.userId]
                      : people.filter((id) => id !== m.userId),
                  )
                }
              />
            ))}
          </div>
        )}
        <label className="ui-check">
          <input
            type="radio"
            name={`${formId}-to`}
            checked={toQueue}
            onChange={() => setToQueue(true)}
          />
          <span>{t('members.transfer.queue')}</span>
        </label>
      </fieldset>
      <Button size="sm" type="submit" variant="primary" disabled={!ready} busy={pending}>
        {t('members.transfer.submit')}
      </Button>
      {message && (
        <p className="ui-notice" role="status">
          {message}
        </p>
      )}
    </form>
  )
}

/** Команда осталась без тимлида: назначить другого. */
function NewLead({
  team,
  formerLeadId,
  candidates,
  errorText,
  onAssign,
}: {
  team: TeamSummary
  /** Отключённый: пока список команд не перечитан, тимлидом в нём ещё он. */
  formerLeadId: string
  candidates: MemberSummary[]
  errorText: (error: unknown) => string
  onAssign: (leadUserId: string) => Promise<unknown>
}) {
  const { t } = useTranslation('settings')
  const [leadUserId, setLeadUserId] = useState('')
  const [message, setMessage] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  if (team.leadUserId !== null && team.leadUserId !== formerLeadId) {
    return <p role="status">{t('members.transfer.leadAssigned', { team: team.name })}</p>
  }
  const lead = candidates.find((m) => m.userId === leadUserId)
  return (
    <form
      className="transfer-dialog__form"
      onSubmit={async (event) => {
        event.preventDefault()
        setMessage(null)
        setPending(true)
        try {
          await onAssign(leadUserId)
        } catch (error) {
          setMessage(errorText(error))
        } finally {
          setPending(false)
        }
      }}
    >
      <p>{t('members.transfer.noLead', { team: team.name })}</p>
      <label>
        {t('members.transfer.newLead')}{' '}
        <select
          className="ui-select ui-select--sm"
          value={leadUserId}
          disabled={pending}
          onChange={(event) => setLeadUserId(event.target.value)}
        >
          <option value="">—</option>
          {candidates.map((m) => (
            <option key={m.userId} value={m.userId}>
              {m.name || m.email}
            </option>
          ))}
        </select>
      </label>
      {lead && joinsOneMore(lead, team.id) && (
        <SeveralTeamsNote name={lead.name || lead.email} teams={[team.name]} />
      )}
      <Button size="sm" type="submit" disabled={leadUserId === ''} busy={pending}>
        {t('members.transfer.assignLead')}
      </Button>
      {message && (
        <p className="ui-notice" role="status">
          {message}
        </p>
      )}
    </form>
  )
}

function finished(job: BulkJobProgress | undefined): boolean {
  return job?.status === 'done' || job?.status === 'failed'
}

function Progress({ job }: { job: BulkJobProgress | undefined }) {
  const { t } = useTranslation('settings')
  const { t: tHistory } = useTranslation('history')
  if (!job || job.total === null) {
    return (
      <p role="status" aria-live="polite">
        {t('members.transfer.preparing')}
      </p>
    )
  }
  const transferred = job.processed - job.failed
  return (
    <div role="status" aria-live="polite">
      <progress
        max={Math.max(job.total, 1)}
        value={job.total === 0 ? 1 : job.processed}
        aria-label={t('members.transfer.progressLabel')}
      />
      <p>
        {job.status === 'failed'
          ? t('members.transfer.stopped', {
              code: tHistory(`dialog.failures.${job.failure}` as 'dialog.failures.RECORDS_BUSY', {
                defaultValue: job.failure ?? '',
              }),
            })
          : job.status === 'done'
            ? t('members.transfer.done', { transferred, total: job.total })
            : t('members.transfer.running', { processed: job.processed, total: job.total })}
      </p>
      {job.failed > 0 && <p>{t('members.transfer.failed', { failed: job.failed })}</p>}
    </div>
  )
}
