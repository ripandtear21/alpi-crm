import type { LostReasonGroupSummary, LostReasonSummary } from '@alpi/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  projectQueryKey,
  useCurrentProject,
} from '../../components/project-switcher/current-project.tsx'
import { StaleNotice } from '../../components/stale-notice/stale-notice.tsx'
import { loadFailed } from '../../offline.ts'
import { Button } from '../../ui/button.tsx'
import { Switch } from '../../ui/checkbox.tsx'
import { lostReasonRequiredKey, useLostReasonRequired } from '../deals/lost-reason-required.ts'
import {
  AddForm,
  ArchiveButton,
  moved,
  type Notice,
  NoticeLine,
  OrderButtons,
  RenameForm,
  useDirectoryErrorText,
} from './directory-controls.tsx'
import type { DirectoryChange, PipelinesApi } from './pipelines-api.ts'
import { RolesApiError } from './roles-api.ts'
import { type AllowedActions, RightsFailed, useSectionRights } from './section-rights.tsx'

// Настройки → Причины проигрыша (тикет crm-deals/02): группы и причины — создать,
// переименовать, переставить кнопками, отправить в архив и вернуть. Причины не удаляются:
// архивная не предлагается при проигрыше, но остаётся у старых сделок. Права — как у воронок:
// без права «воронки и этапы» — список без форм и кнопок. Сверху — настройка проекта «Вимагати
// причину програшу» (тикет crm-deals/25): меняет право «доступ до налаштувань проєкту», без него —
// строкой.

export function LostReasonsPage({ api }: { api: PipelinesApi }) {
  const { t } = useTranslation('settings')
  const { current } = useCurrentProject()
  if (!current) {
    return (
      <section>
        <h1>{t('lostReasons.title')}</h1>
        <p>{t('lostReasons.noProject')}</p>
      </section>
    )
  }
  return <LostReasonsEditor key={current.id} api={api} projectId={current.id} />
}

function LostReasonsEditor({ api, projectId }: { api: PipelinesApi; projectId: string }) {
  const { t } = useTranslation('settings')
  const errorText = useDirectoryErrorText()
  const queryClient = useQueryClient()
  const key = projectQueryKey(projectId, 'lost-reasons')
  const groups = useQuery({
    queryKey: key,
    queryFn: () => api.listLostReasons(projectId),
    retry: false,
  })
  const rights = useSectionRights(projectId, api.access)
  const allowed = rights.actions('pipelines')
  const required = useLostReasonRequired(projectId, api.lostReasonRequired)
  const [notice, setNotice] = useState<Notice>(null)

  const change = useMutation({
    mutationFn: (action: () => Promise<unknown>) => action(),
    onSuccess: () => setNotice({ kind: 'status', text: t('directory.saved') }),
    onError: (error) => setNotice({ kind: 'alert', text: errorText(error) }),
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: key }),
        queryClient.invalidateQueries({ queryKey: lostReasonRequiredKey(projectId) }),
      ]),
  })

  /** Выполняет изменение; true — API принял его (формы создания очищаются только тогда). */
  const run = (action: () => Promise<unknown>): Promise<boolean> => {
    setNotice(null)
    return change.mutateAsync(action).then(
      () => true,
      // Отказ уже показан сообщением (onError).
      () => false,
    )
  }
  const setting = (
    <>
      {!loadFailed(required) && required.data !== undefined && (
        <div className="directory__card">
          {rights.has('project_settings') ? (
            <Switch
              label={t('lostReasons.required')}
              checked={required.data}
              disabled={change.isPending}
              onCheckedChange={(value) =>
                void run(async () =>
                  // Ответ — сразу на экран: перечитывание после него может оборваться.
                  queryClient.setQueryData(
                    lostReasonRequiredKey(projectId),
                    await api.setLostReasonRequired(projectId, value),
                  ),
                )
              }
            />
          ) : (
            <p>
              {t('lostReasons.required')}:{' '}
              {t(required.data ? 'lostReasons.requiredOn' : 'lostReasons.requiredOff')}
            </p>
          )}
          <p className="directory__hint">{t('lostReasons.requiredHint')}</p>
        </div>
      )}
      {loadFailed(required) && (
        <p className="ui-notice" role="alert">
          {t('lostReasons.requiredFailed')}
        </p>
      )}
    </>
  )

  if (groups.isPending || (rights.pending && !groups.isError))
    return <p>{t('lostReasons.loading')}</p>
  if (loadFailed(groups)) {
    const denied = groups.error instanceof RolesApiError && groups.error.status === 403
    return (
      <section className="directory">
        <h1>{t('lostReasons.title')}</h1>
        <p className="ui-notice" role="alert">
          {denied ? t('lostReasons.noAccess') : t('roles.errors.unknown')}
        </p>
        {/* Настройка не зависит от права видеть сделки, как и в API: справочник закрыт, она — нет. */}
        {rights.has('project_settings') && (
          <>
            <NoticeLine notice={notice} />
            {setting}
          </>
        )}
      </section>
    )
  }
  const ids = groups.data.map((g) => g.id)

  return (
    <section className="directory">
      <h1>{t('lostReasons.title')}</h1>
      <p className="directory__hint">{t('lostReasons.hint')}</p>
      <RightsFailed rights={rights} />
      <NoticeLine notice={notice} />
      <StaleNotice queryKey={key} />
      {setting}
      {groups.data.length === 0 && <p>{t('lostReasons.empty')}</p>}
      {groups.data.map((group, index) => (
        <GroupCard
          key={group.id}
          group={group}
          index={index}
          count={groups.data.length}
          allowed={allowed}
          pending={change.isPending}
          onMove={(delta) => run(() => api.reorderGroups(projectId, moved(ids, index, delta)))}
          onChange={(value) => run(() => api.updateGroup(projectId, group.id, value))}
          onAddReason={(name) => run(() => api.createReason(projectId, group.id, name))}
          onChangeReason={(reasonId, value) =>
            run(() => api.updateReason(projectId, reasonId, value))
          }
          onReorderReasons={(reasonIds) =>
            run(() => api.reorderReasons(projectId, group.id, reasonIds))
          }
        />
      ))}
      {allowed.create && (
        <CreateGroupForm
          pending={change.isPending}
          onCreate={(name) => run(() => api.createGroup(projectId, name))}
        />
      )}
    </section>
  )
}

function GroupCard({
  group,
  index,
  count,
  allowed,
  pending,
  onMove,
  onChange,
  onAddReason,
  onChangeReason,
  onReorderReasons,
}: {
  group: LostReasonGroupSummary
  index: number
  count: number
  allowed: AllowedActions
  pending: boolean
  onMove: (delta: -1 | 1) => void
  onChange: (change: DirectoryChange) => void
  onAddReason: (name: string) => Promise<boolean>
  onChangeReason: (reasonId: string, change: DirectoryChange) => void
  onReorderReasons: (ids: string[]) => void
}) {
  const { t } = useTranslation('settings')
  const archived = group.archivedAt !== null
  const reasonIds = group.reasons.map((r) => r.id)
  return (
    <article
      className={archived ? 'directory__card directory__card--archived' : 'directory__card'}
      aria-label={group.name}
    >
      <h2>
        {group.name}
        {archived && <span className="directory__mark"> · {t('directory.archivedMark')}</span>}
      </h2>
      {allowed.edit && (
        <div className="directory__row">
          <RenameForm
            key={group.name}
            label={t('lostReasons.groupNameOf', { name: group.name })}
            value={group.name}
            submitLabel={t('lostReasons.rename')}
            pending={pending}
            onSubmit={(name) => onChange({ name })}
          />
          <OrderButtons
            name={group.name}
            index={index}
            count={count}
            pending={pending}
            onMove={onMove}
          />
          <ArchiveButton
            archived={archived}
            pending={pending}
            onChange={(value) => onChange({ archived: value })}
          />
        </div>
      )}
      {group.reasons.length === 0 && (
        <p className="directory__hint">{t('lostReasons.noReasons')}</p>
      )}
      <ol className="directory__list" aria-label={t('lostReasons.reasonsOf', { name: group.name })}>
        {group.reasons.map((reason, reasonIndex) => (
          <ReasonRow
            key={`${reason.id}|${reason.name}`}
            reason={reason}
            index={reasonIndex}
            count={group.reasons.length}
            editable={allowed.edit}
            pending={pending}
            onChange={(value) => onChangeReason(reason.id, value)}
            onMove={(delta) => onReorderReasons(moved(reasonIds, reasonIndex, delta))}
          />
        ))}
      </ol>
      {allowed.create && (
        <AddForm
          label={t('lostReasons.newReasonOf', { name: group.name })}
          pending={pending}
          onAdd={onAddReason}
        />
      )}
    </article>
  )
}

function ReasonRow({
  reason,
  index,
  count,
  editable,
  pending,
  onChange,
  onMove,
}: {
  reason: LostReasonSummary
  index: number
  count: number
  editable: boolean
  pending: boolean
  onChange: (change: DirectoryChange) => void
  onMove: (delta: -1 | 1) => void
}) {
  const { t } = useTranslation('settings')
  const archived = reason.archivedAt !== null
  if (!editable) {
    return (
      <li className={archived ? 'directory__card--archived' : undefined}>
        <span>{reason.name}</span>
        {archived && <span className="directory__mark">{t('directory.archivedMark')}</span>}
      </li>
    )
  }
  return (
    <li className={archived ? 'directory__card--archived' : undefined}>
      <RenameForm
        label={t('lostReasons.reasonName', { name: reason.name })}
        value={reason.name}
        submitLabel={t('lostReasons.rename')}
        pending={pending}
        onSubmit={(name) => onChange({ name })}
      />
      {archived && <span className="directory__mark">{t('directory.archivedMark')}</span>}
      <OrderButtons
        name={reason.name}
        index={index}
        count={count}
        pending={pending}
        onMove={onMove}
      />
      <ArchiveButton
        archived={archived}
        pending={pending}
        onChange={(value) => onChange({ archived: value })}
      />
    </li>
  )
}

function CreateGroupForm({
  pending,
  onCreate,
}: {
  pending: boolean
  onCreate: (name: string) => Promise<boolean>
}) {
  const { t } = useTranslation('settings')
  return (
    <form
      className="directory__card directory__settings"
      aria-label={t('lostReasons.newGroup')}
      onSubmit={async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault()
        const element = event.currentTarget
        const name = String(new FormData(element).get('name') ?? '').trim()
        // Очищается только после ответа API: при отказе введённое остаётся.
        if (name !== '' && (await onCreate(name))) element.reset()
      }}
    >
      <h2>{t('lostReasons.newGroup')}</h2>
      <label>
        {t('lostReasons.groupName')}{' '}
        <input className="ui-input ui-input--sm" name="name" maxLength={80} required />
      </label>
      <Button size="sm" type="submit" variant="primary" disabled={pending}>
        {t('lostReasons.createGroup')}
      </Button>
    </form>
  )
}
