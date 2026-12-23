import type { MemberListEntry, MemberSummary, RoleSummary, TeamSummary } from '@alpi/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  projectQueryKey,
  useCurrentProject,
} from '../../components/project-switcher/current-project.tsx'
import { useOfflineText } from '../../offline.ts'
import { type MembersApi, MembersApiError } from './members-api.ts'
import { type RolesApi, RolesApiError } from './roles-api.ts'
import { useRoleName } from './roles-page.tsx'
import { RightsFailed, useSectionRights } from './section-rights.tsx'
import { TransferDealsDialog } from './transfer-deals-dialog.tsx'
import './members.css'
import './settings.css'
import { Button } from '../../ui/button.tsx'

// Настройки → пользователи: участники проекта с ролью, командой, приёмом новых сделок и
// отключением; передача открытых сделок перед отключением (тикет crm-deals/09, диалог
// transfer-deals-dialog.tsx); добавление существующего пользователя или новой учётной записи с
// временным паролем (показывается один раз); временный пароль участнику без пароля —
// перенесённому из Pipedrive (тикет crm-pipedrive-sync/06). Что кому можно, решает API (права и
// правила guard.ts): экран показывает его отказ текстом. Поля и кнопки, на которые прав точно нет,
// экран не показывает (тикет crm-pipedrive-look/72): менять — «користувачі та ролі: змінювати»,
// добавлять — «створювати», передавать сделки — «передача угод» и «угоди: змінювати», команды,
// участие администратора и своё собственное — только администратор.

/** Текст ошибки API: сначала коды участников, затем коды ролей. */
export function useApiErrorText() {
  const { t } = useTranslation('settings')
  const offlineText = useOfflineText()
  return (error: unknown) => {
    const offline = offlineText(error)
    if (offline) return offline
    const code = error instanceof RolesApiError ? error.code : ''
    const count = error instanceof MembersApiError ? error.details?.count : undefined
    if (code === 'HAS_OPEN_DEALS' && typeof count === 'number') {
      return t('members.errors.HAS_OPEN_DEALS_NUMBER', { number: count })
    }
    return t(`members.errors.${code}`, {
      defaultValue: t(`roles.errors.${code}`, { defaultValue: t('roles.errors.unknown') }),
    })
  }
}

export function MembersPage({ api, roles }: { api: MembersApi; roles: RolesApi }) {
  const { t } = useTranslation('settings')
  const { current } = useCurrentProject()
  if (!current) {
    return (
      <section>
        <h1>{t('members.title')}</h1>
        <p>{t('members.noProject')}</p>
      </section>
    )
  }
  return <MembersEditor key={current.id} api={api} roles={roles} projectId={current.id} />
}

function MembersEditor({
  api,
  roles,
  projectId,
}: {
  api: MembersApi
  roles: RolesApi
  projectId: string
}) {
  const { t } = useTranslation('settings')
  const roleName = useRoleName()
  const errorText = useApiErrorText()
  const queryClient = useQueryClient()
  const membersKey = projectQueryKey(projectId, 'members')
  const teamsKey = projectQueryKey(projectId, 'teams')
  const rolesKey = projectQueryKey(projectId, 'roles')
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
  const roleList = useQuery({
    queryKey: rolesKey,
    queryFn: () => roles.list(projectId),
    retry: false,
  })
  const rights = useSectionRights(projectId, api.access)
  const allowed = rights.actions('users_roles')
  const [message, setMessage] = useState<string | null>(null)
  const [password, setPassword] = useState<{ email: string; value: string } | null>(null)
  /** Чьи сделки передаются: открыт диалог передачи. */
  const [transferOf, setTransferOf] = useState<MemberSummary | null>(null)

  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: membersKey })
    await queryClient.invalidateQueries({ queryKey: teamsKey })
    // Число участников роли — на экране ролей.
    await queryClient.invalidateQueries({ queryKey: rolesKey })
  }

  const change = useMutation({
    mutationFn: (action: () => Promise<unknown>) => action(),
    onSuccess: async () => {
      await refresh()
      setMessage(t('members.saved'))
    },
    onError: (error) => setMessage(errorText(error)),
  })

  const error = members.error ?? teams.error ?? roleList.error
  if (
    members.isPending ||
    teams.isPending ||
    roleList.isPending ||
    (rights.pending && error === null)
  ) {
    return <p>{t('members.loading')}</p>
  }
  if (members.isError || teams.isError || roleList.isError) {
    const denied = error instanceof RolesApiError && error.status === 403
    return (
      <section>
        <h1>{t('members.title')}</h1>
        <p className="ui-notice" role="alert">
          {denied ? t('roles.noAccess') : t('roles.errors.unknown')}
        </p>
      </section>
    )
  }

  /** Своё участие и участие администратора меняет только администратор (guard.ts). */
  const editable = (member: MemberSummary) =>
    allowed.edit &&
    (rights.isAdmin ||
      (member.userId !== rights.userId &&
        !roleList.data.some((role) => role.id === member.roleId && role.isAdmin)))

  const run = (action: () => Promise<unknown>) => {
    setMessage(null)
    change.mutate(action)
  }

  return (
    <section className="members">
      <h1>{t('members.title')}</h1>
      <RightsFailed rights={rights} />

      {password && (
        <TemporaryPassword
          email={password.email}
          password={password.value}
          onDone={() => setPassword(null)}
        />
      )}

      <div className="ui-table-wrap">
        <table className="ui-table members__table">
          <caption>{t('members.listLabel')}</caption>
          <thead>
            <tr>
              <th scope="col">{t('members.user')}</th>
              <th scope="col">{t('members.role')}</th>
              <th scope="col">{t('members.team')}</th>
              <th scope="col">{t('members.acceptsNewDeals')}</th>
              <th scope="col">{t('members.status')}</th>
            </tr>
          </thead>
          <tbody>
            {members.data.map((member) => (
              <MemberRow
                key={member.userId}
                member={member}
                roles={roleList.data}
                teams={teams.data}
                roleName={roleName}
                editable={editable(member)}
                teamEditable={rights.isAdmin}
                transferable={rights.has('transfer_deals') && rights.can('deals', 'edit')}
                pending={change.isPending}
                onRole={(roleId) => run(() => api.setRole(projectId, member.userId, roleId))}
                onTeam={(teamId) => run(() => api.setTeam(projectId, member.userId, teamId))}
                onAccepts={(value) =>
                  run(() => api.setAcceptsNewDeals(projectId, member.userId, value))
                }
                onToggle={() =>
                  run(() =>
                    member.disabled
                      ? api.enable(projectId, member.userId)
                      : api.disable(projectId, member.userId),
                  )
                }
                onTransfer={() => {
                  setMessage(null)
                  setTransferOf(member)
                }}
                onIssuePassword={() =>
                  run(async () => {
                    const issued = await api.issueTemporaryPassword(projectId, member.userId)
                    setPassword({ email: issued.member.email, value: issued.temporaryPassword })
                  })
                }
              />
            ))}
          </tbody>
        </table>
      </div>
      {message && (
        <p className="ui-notice" role="status">
          {message}
        </p>
      )}

      {transferOf && (
        <TransferDealsDialog
          // Новый участник — новый диалог: шаг и ход операции прежнего не переходят к нему.
          key={transferOf.userId}
          api={api}
          projectId={projectId}
          member={transferOf}
          members={members.data}
          errorText={errorText}
          canDisable={editable(transferOf)}
          canUndo={rights.isAdmin || rights.has('bulk_operations')}
          onClose={() => {
            setTransferOf(null)
            // Сделки могли уйти и без отключения: список участников — заново.
            void refresh()
          }}
          onDisabled={async (userId) => {
            // Отключение могло закончиться, когда диалог уже закрыт и открыт для другого
            // участника: закрываем только диалог того, кого отключили.
            setTransferOf((current) => (current?.userId === userId ? null : current))
            await refresh()
            setMessage(t('members.saved'))
          }}
        />
      )}

      {allowed.create && (
        <AddMemberForm
          roles={roleList.data}
          // Команду новому участнику назначает только администратор.
          teams={rights.isAdmin ? teams.data : null}
          roleName={roleName}
          onSubmit={async (input) => {
            setMessage(null)
            try {
              if (input.name === null) {
                await api.addExisting(projectId, input)
                setMessage(t('members.added'))
              } else {
                const created = await api.create(projectId, { ...input, name: input.name })
                setPassword({ email: created.member.email, value: created.temporaryPassword })
                setMessage(t('members.created'))
              }
              await refresh()
              return true
            } catch (error) {
              setMessage(errorText(error))
              return false
            }
          }}
        />
      )}
    </section>
  )
}

function MemberRow({
  member,
  roles,
  teams,
  roleName,
  editable,
  teamEditable,
  transferable,
  pending,
  onRole,
  onTeam,
  onAccepts,
  onToggle,
  onTransfer,
  onIssuePassword,
}: {
  member: MemberListEntry
  roles: RoleSummary[]
  teams: TeamSummary[]
  roleName: (role: RoleSummary) => string
  /** Роль, приём новых сделок, отключение и временный пароль. */
  editable: boolean
  teamEditable: boolean
  transferable: boolean
  pending: boolean
  onRole: (roleId: string) => void
  onTeam: (teamId: string | null) => void
  onAccepts: (value: boolean) => void
  onToggle: () => void
  onTransfer: () => void
  onIssuePassword: () => void
}) {
  const { t } = useTranslation('settings')
  const who = member.name || member.email
  const role = roles.find((item) => item.id === member.roleId)
  return (
    <tr className={member.disabled ? 'members__disabled' : undefined}>
      <th scope="row">
        {member.name}
        <span className="members__email">{member.email}</span>
      </th>
      <td>
        {editable ? (
          <select
            className="ui-select ui-select--sm"
            aria-label={t('members.roleOf', { name: who })}
            value={member.roleId}
            disabled={pending}
            onChange={(event) => onRole(event.target.value)}
          >
            {roles.map((item) => (
              <option key={item.id} value={item.id}>
                {roleName(item)}
              </option>
            ))}
          </select>
        ) : (
          role && roleName(role)
        )}
      </td>
      <td>
        {teamEditable ? (
          <select
            className="ui-select ui-select--sm"
            aria-label={t('members.teamOf', { name: who })}
            value={member.teamId ?? ''}
            disabled={pending}
            onChange={(event) => onTeam(event.target.value === '' ? null : event.target.value)}
          >
            <option value="">{t('members.noTeam')}</option>
            {teams.map((team) => (
              <option key={team.id} value={team.id}>
                {team.name}
              </option>
            ))}
          </select>
        ) : (
          (teams.find((team) => team.id === member.teamId)?.name ?? t('members.noTeam'))
        )}
      </td>
      <td>
        <input
          type="checkbox"
          aria-label={t('members.acceptsOf', { name: who })}
          checked={member.acceptsNewDeals}
          disabled={pending || !editable}
          onChange={(event) => onAccepts(event.target.checked)}
        />
      </td>
      <td>
        {member.disabled ? t('members.disabled') : t('members.active')}{' '}
        {editable && (
          <Button size="sm" type="button" disabled={pending} onClick={onToggle}>
            {member.disabled
              ? t('members.enable', { name: who })
              : t('members.disable', { name: who })}
          </Button>
        )}
        {transferable && !member.disabled && (
          <>
            {' '}
            <Button size="sm" type="button" disabled={pending} onClick={onTransfer}>
              {t('members.transfer.open', { name: who })}
            </Button>
          </>
        )}
        {editable && !member.disabled && !member.hasPassword && (
          <>
            {' '}
            <Button
              size="sm"
              type="button"
              disabled={pending}
              aria-label={t('members.issuePasswordOf', { name: who })}
              onClick={onIssuePassword}
            >
              {t('members.issuePassword')}
            </Button>
          </>
        )}
      </td>
    </tr>
  )
}

interface AddInput {
  email: string
  /** null — существующий пользователь; строка — новая учётная запись с этим именем. */
  name: string | null
  roleId: string
  teamId: string | null
}

function AddMemberForm({
  roles,
  teams,
  roleName,
  onSubmit,
}: {
  roles: RoleSummary[]
  /** null — выбора команды нет: участник добавляется без команды. */
  teams: TeamSummary[] | null
  roleName: (role: RoleSummary) => string
  onSubmit: (input: AddInput) => Promise<boolean>
}) {
  const { t } = useTranslation('settings')
  const [isNew, setIsNew] = useState(false)
  const [pending, setPending] = useState(false)
  // По умолчанию — роль «менеджер», если она есть: её дают чаще всего.
  const defaultRole = roles.find((r) => r.templateKey === 'manager') ?? roles[0]

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const formElement = event.currentTarget
    const form = new FormData(formElement)
    const teamId = String(form.get('teamId') ?? '')
    setPending(true)
    const done = await onSubmit({
      email: String(form.get('email')).trim(),
      name: isNew ? String(form.get('name')).trim() : null,
      roleId: String(form.get('roleId')),
      teamId: teamId === '' ? null : teamId,
    })
    setPending(false)
    if (done) formElement.reset()
  }

  return (
    <form className="members__add" aria-label={t('members.addLabel')} onSubmit={submit}>
      <h2>{t('members.addLabel')}</h2>
      <label>
        <input
          type="checkbox"
          checked={isNew}
          onChange={(event) => setIsNew(event.target.checked)}
        />{' '}
        {t('members.createNew')}
      </label>
      <p className="members__hint">{isNew ? t('members.createHint') : t('members.addHint')}</p>
      <label>
        {t('members.email')}{' '}
        <input
          className="ui-input ui-input--sm"
          name="email"
          type="email"
          required
          maxLength={254}
        />
      </label>
      {isNew && (
        <label>
          {t('members.name')}{' '}
          <input className="ui-input ui-input--sm" name="name" required maxLength={100} />
        </label>
      )}
      <label>
        {t('members.role')}{' '}
        <select className="ui-select ui-select--sm" name="roleId" defaultValue={defaultRole?.id}>
          {roles.map((role) => (
            <option key={role.id} value={role.id}>
              {roleName(role)}
            </option>
          ))}
        </select>
      </label>
      {teams && (
        <label>
          {t('members.team')}{' '}
          <select className="ui-select ui-select--sm" name="teamId" defaultValue="">
            <option value="">{t('members.noTeam')}</option>
            {teams.map((team) => (
              <option key={team.id} value={team.id}>
                {team.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <Button size="sm" type="submit" variant="primary" disabled={pending}>
        {isNew ? t('members.createSubmit') : t('members.addSubmit')}
      </Button>
    </form>
  )
}

/**
 * Временный пароль новой учётной записи или перенесённого участника: показывается один раз, с
 * кнопкой копирования.
 */
function TemporaryPassword({
  email,
  password,
  onDone,
}: {
  email: string
  password: string
  onDone: () => void
}) {
  const { t } = useTranslation('settings')
  const [copied, setCopied] = useState(false)
  return (
    <section className="members__password" aria-label={t('members.passwordLabel')}>
      <p>{t('members.passwordHint', { email })}</p>
      <code>{password}</code>{' '}
      <Button
        size="sm"
        type="button"
        onClick={async () => {
          // Без доступа к буферу (не HTTPS, запрет браузера) пароль остаётся на экране — его
          // можно выделить и скопировать вручную.
          try {
            await navigator.clipboard.writeText(password)
            setCopied(true)
          } catch {
            setCopied(false)
          }
        }}
      >
        {copied ? t('members.copied') : t('members.copy')}
      </Button>{' '}
      <Button size="sm" type="button" onClick={onDone}>
        {t('members.passwordDone')}
      </Button>
    </section>
  )
}
