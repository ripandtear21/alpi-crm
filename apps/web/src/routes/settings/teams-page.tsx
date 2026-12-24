import type { MemberSummary, TeamSummary } from '@alpi/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  projectQueryKey,
  useCurrentProject,
} from '../../components/project-switcher/current-project.tsx'
import { JoinTeamDialog, joinsOneMore, SeveralTeamsNote, teamsOf } from './member-teams.tsx'
import type { MembersApi } from './members-api.ts'
import { useApiErrorText } from './members-page.tsx'
import { RolesApiError } from './roles-api.ts'
import { RightsFailed, useSectionRights } from './section-rights.tsx'
import './members.css'
import './settings.css'
import { Button } from '../../ui/button.tsx'

// Настройки → команды: создать команду с тимлидом, переименовать, сменить тимлида, добавить и
// убрать участников. Тимлид у команды один и сам состоит в ней (держит база). Человек может состоять
// в нескольких командах и вести несколько (тикет crm-build/30): остальные его команды подписаны рядом
// с именем, а перед добавлением ещё в одну окно говорит, кто чьи записи увидит. Тимлида отключили —
// команда временно без него (тикет crm-build/28): у неё пометка, пока не назначат нового. Меняет команды
// только администратор проекта (checkTeamChange в apps/api/src/roles/guard.ts): остальные с правом
// «користувачі та ролі» видят состав без кнопок.

export function TeamsPage({ api }: { api: MembersApi }) {
  const { t } = useTranslation('settings')
  const { current } = useCurrentProject()
  if (!current) {
    return (
      <section>
        <h1>{t('teams.title')}</h1>
        <p>{t('members.noProject')}</p>
      </section>
    )
  }
  return <TeamsEditor key={current.id} api={api} projectId={current.id} />
}

function TeamsEditor({ api, projectId }: { api: MembersApi; projectId: string }) {
  const { t } = useTranslation('settings')
  const errorText = useApiErrorText()
  const queryClient = useQueryClient()
  const membersKey = projectQueryKey(projectId, 'members')
  const teamsKey = projectQueryKey(projectId, 'teams')
  const members = useQuery({
    queryKey: membersKey,
    queryFn: () => api.list(projectId),
    retry: false,
  })
  const teams = useQuery({
    queryKey: teamsKey,
    queryFn: () => api.listTeams(projectId),
    retry: false,
  })
  const rights = useSectionRights(projectId, api.access)
  const [message, setMessage] = useState<string | null>(null)
  /** Ещё одна команда человеку: ждёт подтверждения. */
  const [joining, setJoining] = useState<{
    name: string
    team: string
    action: () => Promise<unknown>
  } | null>(null)

  const change = useMutation({
    mutationFn: (action: () => Promise<unknown>) => action(),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: membersKey })
      await queryClient.invalidateQueries({ queryKey: teamsKey })
      setMessage(t('members.saved'))
    },
    onError: (error) => setMessage(errorText(error)),
  })

  const error = members.error ?? teams.error
  if (members.isPending || teams.isPending || (rights.pending && error === null)) {
    return <p>{t('members.loading')}</p>
  }
  if (members.isError || teams.isError) {
    const denied = error instanceof RolesApiError && error.status === 403
    return (
      <section>
        <h1>{t('teams.title')}</h1>
        <p className="ui-notice" role="alert">
          {denied ? t('roles.noAccess') : t('roles.errors.unknown')}
        </p>
      </section>
    )
  }

  const run = (action: () => Promise<unknown>) => {
    setMessage(null)
    change.mutate(action)
  }
  // Тимлидом и участником команды становится только действующий участник.
  const active = members.data.filter((m) => !m.disabled)
  const nameOf = (userId: string) => {
    const member = members.data.find((m) => m.userId === userId)
    return member ? member.name || member.email : userId
  }
  /** Участие в команде: человеку из другой команды — после предупреждения. */
  const join = (team: TeamSummary, userId: string, action: () => Promise<unknown>) => {
    const member = members.data.find((m) => m.userId === userId)
    if (joinsOneMore(member, team.id)) {
      setMessage(null)
      setJoining({ name: nameOf(userId), team: team.name, action })
    } else {
      run(action)
    }
  }

  return (
    <section className="members">
      <h1>{t('teams.title')}</h1>
      <RightsFailed rights={rights} />
      {message && (
        <p className="ui-notice" role="status">
          {message}
        </p>
      )}
      {teams.data.length === 0 && <p>{t('teams.empty')}</p>}
      {teams.data.map((team) => (
        <TeamCard
          key={team.id}
          team={team}
          members={active}
          nameOf={nameOf}
          otherTeamsOf={(userId) =>
            teamsOf(
              members.data.find((m) => m.userId === userId)?.teamIds ?? [],
              teams.data,
            ).filter((other) => other.id !== team.id)
          }
          isDisabled={(userId) => members.data.some((m) => m.userId === userId && m.disabled)}
          editable={rights.isAdmin}
          pending={change.isPending}
          onRename={(name) => run(() => api.updateTeam(projectId, team.id, { name }))}
          onLead={(leadUserId) =>
            join(team, leadUserId, () => api.updateTeam(projectId, team.id, { leadUserId }))
          }
          onAdd={(userId) =>
            join(team, userId, () =>
              api.changeTeams(projectId, userId, { add: [team.id], remove: [] }),
            )
          }
          onRemove={(userId) =>
            run(() => api.changeTeams(projectId, userId, { add: [], remove: [team.id] }))
          }
          onDelete={() => run(() => api.removeTeam(projectId, team.id))}
        />
      ))}
      {rights.isAdmin && (
        <CreateTeamForm
          members={active}
          nameOf={nameOf}
          pending={change.isPending}
          onCreate={(input) => run(() => api.createTeam(projectId, input))}
        />
      )}
      {joining && (
        <JoinTeamDialog
          name={joining.name}
          team={joining.team}
          onConfirm={() => {
            setJoining(null)
            run(joining.action)
          }}
          onClose={() => setJoining(null)}
        />
      )}
    </section>
  )
}

function TeamCard({
  team,
  members,
  nameOf,
  otherTeamsOf,
  isDisabled,
  editable,
  pending,
  onRename,
  onLead,
  onAdd,
  onRemove,
  onDelete,
}: {
  team: TeamSummary
  members: MemberSummary[]
  nameOf: (userId: string) => string
  /** Остальные команды человека. */
  otherTeamsOf: (userId: string) => TeamSummary[]
  isDisabled: (userId: string) => boolean
  editable: boolean
  pending: boolean
  onRename: (name: string) => void
  onLead: (userId: string) => void
  onAdd: (userId: string) => void
  onRemove: (userId: string) => void
  onDelete: () => void
}) {
  const { t } = useTranslation('settings')
  const [name, setName] = useState(team.name)
  const [toAdd, setToAdd] = useState('')
  const outside = members.filter((m) => !m.teamIds.includes(team.id))

  return (
    <article className="members__team" aria-label={team.name}>
      {editable ? (
        <>
          <form
            onSubmit={(event: FormEvent) => {
              event.preventDefault()
              if (name.trim() !== '' && name.trim() !== team.name) onRename(name.trim())
            }}
          >
            <label>
              {t('teams.name')}{' '}
              <input
                className="ui-input ui-input--sm"
                value={name}
                maxLength={60}
                required
                onChange={(event) => setName(event.target.value)}
              />
            </label>{' '}
            <Button size="sm" type="submit" disabled={pending}>
              {t('teams.rename')}
            </Button>
          </form>
          <label>
            {t('teams.lead')}{' '}
            <select
              className="ui-select ui-select--sm"
              aria-label={t('teams.leadOf', { name: team.name })}
              value={team.leadUserId ?? ''}
              disabled={pending}
              onChange={(event) => onLead(event.target.value)}
            >
              {team.leadUserId === null && (
                <option value="" disabled>
                  {t('teams.noLead')}
                </option>
              )}
              {/* Список команд мог отстать от списка участников: тимлид всё равно виден. */}
              {team.leadUserId !== null && !members.some((m) => m.userId === team.leadUserId) && (
                <option value={team.leadUserId}>{nameOf(team.leadUserId)}</option>
              )}
              {members.map((m) => (
                <option key={m.userId} value={m.userId}>
                  {m.name || m.email}
                </option>
              ))}
            </select>
          </label>
        </>
      ) : (
        <h2>{team.name}</h2>
      )}
      {team.leadUserId === null && (
        <p className="members__no-lead">{t(editable ? 'teams.noLeadHint' : 'teams.noLead')}</p>
      )}
      <ul aria-label={t('teams.membersOf', { name: team.name })}>
        {team.memberUserIds.map((userId) => (
          <li key={userId}>
            {nameOf(userId)}
            {otherTeamsOf(userId).length > 0 && (
              <span className="members__hint">
                {' '}
                —{' '}
                {t('teams.alsoIn', {
                  teams: otherTeamsOf(userId)
                    .map((other) => `«${other.name}»`)
                    .join(', '),
                })}
              </span>
            )}
            {/* Отключённый остаётся в команде: его закрытые сделки — история команды. */}
            {isDisabled(userId) && (
              <span className="members__hint"> — {t('members.disabledMark')}</span>
            )}
            {userId === team.leadUserId ? (
              <span className="members__hint"> — {t('teams.leadMark')}</span>
            ) : (
              editable && (
                <>
                  {' '}
                  <Button
                    size="sm"
                    type="button"
                    disabled={pending}
                    onClick={() => onRemove(userId)}
                  >
                    {t('teams.remove', { name: nameOf(userId) })}
                  </Button>
                </>
              )
            )}
          </li>
        ))}
      </ul>
      {editable && (
        <>
          <label>
            {t('teams.addMember')}{' '}
            <select
              className="ui-select ui-select--sm"
              aria-label={t('teams.addMemberTo', { name: team.name })}
              value={toAdd}
              onChange={(event) => setToAdd(event.target.value)}
            >
              <option value="">—</option>
              {outside.map((m) => (
                <option key={m.userId} value={m.userId}>
                  {m.name || m.email}
                </option>
              ))}
            </select>
          </label>{' '}
          <Button
            size="sm"
            type="button"
            disabled={pending || toAdd === ''}
            onClick={() => {
              onAdd(toAdd)
              setToAdd('')
            }}
          >
            {t('teams.add')}
          </Button>{' '}
          <Button size="sm" variant="danger" type="button" disabled={pending} onClick={onDelete}>
            {t('teams.delete', { name: team.name })}
          </Button>
        </>
      )}
    </article>
  )
}

function CreateTeamForm({
  members,
  nameOf,
  pending,
  onCreate,
}: {
  members: MemberSummary[]
  nameOf: (userId: string) => string
  pending: boolean
  onCreate: (input: { name: string; leadUserId: string }) => void
}) {
  const { t } = useTranslation('settings')
  const [name, setName] = useState('')
  const [leadUserId, setLeadUserId] = useState('')
  const lead = members.find((m) => m.userId === leadUserId)
  return (
    <form
      className="members__add"
      aria-label={t('teams.new')}
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault()
        if (name.trim() !== '' && lead) {
          onCreate({ name: name.trim(), leadUserId })
          setName('')
          setLeadUserId('')
        }
      }}
    >
      <h2>{t('teams.new')}</h2>
      <label>
        {t('teams.name')}{' '}
        <input
          className="ui-input ui-input--sm"
          maxLength={60}
          required
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <label>
        {t('teams.lead')}{' '}
        <select
          className="ui-select ui-select--sm"
          required
          value={leadUserId}
          onChange={(event) => setLeadUserId(event.target.value)}
        >
          <option value="" disabled>
            —
          </option>
          {members.map((m) => (
            <option key={m.userId} value={m.userId}>
              {nameOf(m.userId)}
            </option>
          ))}
        </select>
      </label>
      {lead && name.trim() !== '' && joinsOneMore(lead, null) && (
        <SeveralTeamsNote name={nameOf(lead.userId)} teams={[name.trim()]} />
      )}
      <Button size="sm" type="submit" variant="primary" disabled={pending}>
        {t('teams.create')}
      </Button>
    </form>
  )
}
