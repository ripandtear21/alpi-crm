import {
  type MemberListEntry,
  type MemberSummary,
  type RoleSummary,
  type TeamSummary,
  TRANSFER_KINDS,
  type TransferKind,
} from '@alpi/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  projectQueryKey,
  useCurrentProject,
} from '../../components/project-switcher/current-project.tsx'
import { useOfflineText } from '../../offline.ts'
import type { ApiKeysApi } from './api-keys-api.ts'
import { MemberProfileDialog, ResetSignInDialog } from './member-account.tsx'
import { activeKeysQuery, MemberKeys, MemberKeysDialog } from './member-keys.tsx'
import { MemberTeamsDialog, SeveralTeamsNote, TeamCheckboxes, teamsOf } from './member-teams.tsx'
import type { MembersApi } from './members-api.ts'
import { type RolesApi, RolesApiError } from './roles-api.ts'
import { useRoleName } from './roles-page.tsx'
import { RightsFailed, useSectionRights } from './section-rights.tsx'
import { closedKindsOf, recordsTotal, TransferDialog } from './transfer-dialog.tsx'
import './members.css'
import './settings.css'
import { Button } from '../../ui/button.tsx'

// Настройки → пользователи: участники проекта с ролью, командами (их может быть несколько, тикет
// crm-build/30: окно member-teams.tsx), приёмом новых сделок и отключением. Отключение — сразу, а записи (сделки, задачи, контакты, организации) передаются до
// или после него: у участника видно, сколько их осталось, «Передати» открывает окно
// (transfer-dialog.tsx, тикет crm-build/28); отключённому с записями или с командой, которую он вёл,
// окно открывается само. Там же — действующие ключи API, которые он создал (member-keys.tsx, тикет
// crm-build/29); передавать нечего, а ключи есть — открывается окно только с ними. Добавление существующего пользователя или новой учётной записи с
// временным паролем (показывается один раз); временный пароль участнику без пароля —
// перенесённому из Pipedrive (тикет crm-pipedrive-sync/06). Имя, email и сброс входа — окна
// member-account.tsx (тикет crm-build/31); свою учётную запись и владельца системы так не меняют, и
// кнопок у них нет (тикет crm-build/37). Что кому можно, решает API (права и
// правила guard.ts): экран показывает его отказ текстом. Поля и кнопки, на которые прав точно нет,
// экран не показывает (тикет crm-pipedrive-look/72): менять — «користувачі та ролі: змінювати»,
// добавлять — «створювати», передавать записи — «змінювати» и право менять записи этого вида
// (у сделок вдобавок «передача угод»), команды, участие администратора и своё собственное — только
// администратор.

/** Пояснение под «Приймає нові угоди»: одно на столбец, на него ссылается каждая галочка. */
const ACCEPTS_HINT_ID = 'members-accepts-hint'

/** Текст ошибки API: сначала коды участников, затем коды ролей. */
export function useApiErrorText() {
  const { t } = useTranslation('settings')
  const offlineText = useOfflineText()
  return (error: unknown) => {
    const offline = offlineText(error)
    if (offline) return offline
    const code = error instanceof RolesApiError ? error.code : ''
    return t(`members.errors.${code}`, {
      defaultValue: t(`roles.errors.${code}`, { defaultValue: t('roles.errors.unknown') }),
    })
  }
}

export function MembersPage({
  api,
  roles,
  keys,
}: {
  api: MembersApi
  roles: RolesApi
  keys: ApiKeysApi
}) {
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
  return (
    <MembersEditor key={current.id} api={api} roles={roles} keys={keys} projectId={current.id} />
  )
}

function MembersEditor({
  api,
  roles,
  keys,
  projectId,
}: {
  api: MembersApi
  roles: RolesApi
  keys: ApiKeysApi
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
    // Свой ключ под общим `members`: карточки берут тот же список без числа записей.
    queryKey: [...membersKey, 'records'],
    queryFn: () => api.listWithRecords(projectId),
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
  /** Чьи записи передаются и какие команды он вёл до отключения: открыто окно передачи. */
  const [transfer, setTransfer] = useState<{ userId: string; teamIds: string[] } | null>(null)
  /** Чьи ключи API показывает отдельное окно. */
  const [keysOf, setKeysOf] = useState<string | null>(null)
  /** Чью учётную запись меняют в окне и что в ней. */
  const [account, setAccount] = useState<{ userId: string; dialog: 'profile' | 'reset' } | null>(
    null,
  )
  /** Чьи команды выбирают в окне. */
  const [choosingTeams, setChoosingTeams] = useState<string | null>(null)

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

  /** Имя, email и вход себе и владельцу системы сервер здесь не меняет никогда. */
  const foreign = (member: MemberListEntry) =>
    member.userId !== rights.userId && !member.systemOwner

  const run = (action: () => Promise<unknown>) => {
    setMessage(null)
    change.mutate(action)
  }

  /** Какие записи роль вправе передавать (mayTransfer в apps/api/src/members/transfer-records.ts). */
  const kinds: TransferKind[] = allowed.edit
    ? TRANSFER_KINDS.filter(
        (kind) => rights.can(kind, 'edit') && (kind !== 'deals' || rights.has('transfer_deals')),
      )
    : []
  /** Ждут передачи: открытые записи или идущая передача. */
  const waiting = (member: MemberListEntry) =>
    kinds.some((kind) => (member.records?.[kind] ?? 0) > 0) || Boolean(member.transferJobId)
  /** Закрытые сделки и выполненные задачи передают по желанию: ради них окно само не открывается. */
  const transferable = (member: MemberListEntry) =>
    waiting(member) || closedKindsOf(member, kinds).length > 0

  const seesKeys = rights.can('integrations', 'view')

  /**
   * Показать ли окно ключей после отключения. Без права на ключи — всегда: появись оно только при
   * ключах, оно выдало бы, что они есть. Список не пришёл — тоже: отказ виден в окне.
   */
  const keysToShow = async (userId: string) =>
    !seesKeys ||
    (await queryClient.fetchQuery(activeKeysQuery(keys, projectId, userId)).then(
      (list) => list.length > 0,
      () => true,
    ))

  /**
   * Отключить сразу; остались записи, команда без тимлида или ключи API — открыть окно. Список
   * ключей отключения не держит: пока он идёт, строки остаются доступны (тикет crm-build/31).
   */
  const disable = (member: MemberListEntry) =>
    run(async () => {
      const led = rights.isAdmin
        ? teams.data.filter((team) => team.leadUserId === member.userId)
        : []
      await api.disable(projectId, member.userId)
      if (led.length > 0 || waiting(member)) {
        setTransfer({ userId: member.userId, teamIds: led.map((team) => team.id) })
      } else {
        void keysToShow(member.userId).then((show) => {
          if (show) setKeysOf(member.userId)
        })
      }
    })

  const source = members.data.find((member) => member.userId === transfer?.userId)
  const chooser = members.data.find((member) => member.userId === choosingTeams)
  const accountOwner = members.data.find((member) => member.userId === account?.userId)
  const keysOwner = members.data.find((member) => member.userId === keysOf)

  return (
    <section className="members">
      <h1>{t('members.title')}</h1>
      <RightsFailed rights={rights} />

      {password && (
        <TemporaryPassword
          key={password.value}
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
              <th scope="col" className="members__accepts">
                {t('members.acceptsNewDeals')}
                <span className="members__hint" id={ACCEPTS_HINT_ID}>
                  {t('members.acceptsHint')}
                </span>
              </th>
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
                nameEditable={editable(member) && foreign(member)}
                signInEditable={rights.isAdmin && foreign(member)}
                teamEditable={rights.isAdmin}
                transferable={transferable(member)}
                pending={change.isPending}
                onRole={(roleId) => run(() => api.setRole(projectId, member.userId, roleId))}
                onTeams={() => {
                  setMessage(null)
                  setChoosingTeams(member.userId)
                }}
                onAccepts={(value) =>
                  run(() => api.setAcceptsNewDeals(projectId, member.userId, value))
                }
                onToggle={() =>
                  member.disabled
                    ? run(() => api.enable(projectId, member.userId))
                    : disable(member)
                }
                onTransfer={() => {
                  setMessage(null)
                  setTransfer({ userId: member.userId, teamIds: [] })
                }}
                onKeys={
                  member.disabled && seesKeys
                    ? () => {
                        setMessage(null)
                        setKeysOf(member.userId)
                      }
                    : null
                }
                onAccount={(dialog) => {
                  setMessage(null)
                  setAccount({ userId: member.userId, dialog })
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

      {chooser && (
        <MemberTeamsDialog
          key={chooser.userId}
          member={chooser}
          teams={teams.data}
          onSave={(teamsChange) => {
            setChoosingTeams(null)
            run(() => api.changeTeams(projectId, chooser.userId, teamsChange))
          }}
          onClose={() => setChoosingTeams(null)}
        />
      )}

      {accountOwner && account?.dialog === 'profile' && (
        <MemberProfileDialog
          key={accountOwner.userId}
          member={accountOwner}
          emailEditable={rights.isAdmin}
          errorText={errorText}
          onSave={async (profile) => {
            await api.updateProfile(projectId, accountOwner.userId, profile)
            setAccount(null)
            setMessage(t('members.saved'))
            void refresh()
          }}
          onClose={() => setAccount(null)}
        />
      )}

      {accountOwner && account?.dialog === 'reset' && (
        <ResetSignInDialog
          key={accountOwner.userId}
          member={accountOwner}
          errorText={errorText}
          onReset={async (code) => {
            const reset = await api.resetSignIn(projectId, accountOwner.userId, code)
            setAccount(null)
            setPassword({ email: reset.member.email, value: reset.temporaryPassword })
            setMessage(t('members.account.resetDone'))
            void refresh()
          }}
          onClose={() => setAccount(null)}
        />
      )}

      {keysOwner && (
        <MemberKeysDialog
          key={keysOwner.userId}
          api={keys}
          projectId={projectId}
          member={keysOwner}
          rights={rights}
          onClose={() => setKeysOf(null)}
        />
      )}

      {source && (
        <TransferDialog
          // Новый участник — новый диалог: шаг и ход операции прежнего не переходят к нему.
          key={source.userId}
          api={api}
          projectId={projectId}
          member={source}
          members={members.data}
          kinds={kinds}
          errorText={errorText}
          canUndo={rights.isAdmin || rights.has('bulk_operations')}
          teams={teams.data.filter((team) => transfer?.teamIds.includes(team.id))}
          keys={
            <MemberKeys api={keys} projectId={projectId} userId={source.userId} rights={rights} />
          }
          onAssignLead={async (teamId, leadUserId) => {
            await api.updateTeam(projectId, teamId, { leadUserId })
            await refresh()
          }}
          onClose={() => {
            setTransfer(null)
            // Записи могли уйти: список участников — заново.
            void refresh()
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
  nameEditable,
  signInEditable,
  teamEditable,
  transferable,
  pending,
  onRole,
  onTeams,
  onAccepts,
  onToggle,
  onTransfer,
  onKeys,
  onAccount,
  onIssuePassword,
}: {
  member: MemberListEntry
  roles: RoleSummary[]
  teams: TeamSummary[]
  roleName: (role: RoleSummary) => string
  /** Роль, приём новых сделок и отключение. */
  editable: boolean
  /** Имя: то же, что `editable`, но не себе и не владельцу системы. */
  nameEditable: boolean
  /** Email, сброс входа и временный пароль: только администратор, не себе и не владельцу системы. */
  signInEditable: boolean
  teamEditable: boolean
  /** Есть что передать, или передача уже идёт. */
  transferable: boolean
  pending: boolean
  onRole: (roleId: string) => void
  /** Открыть выбор команд. */
  onTeams: () => void
  onAccepts: (value: boolean) => void
  onToggle: () => void
  onTransfer: () => void
  /** Открыть ключи API отключённого; null — кнопки нет. */
  onKeys: (() => void) | null
  onAccount: (dialog: 'profile' | 'reset') => void
  onIssuePassword: () => void
}) {
  const { t } = useTranslation('settings')
  const who = member.name || member.email
  const role = roles.find((item) => item.id === member.roleId)
  const own = teamsOf(member.teamIds, teams)
  return (
    <tr className={member.disabled ? 'members__disabled' : undefined}>
      <th scope="row">
        {member.name}
        <span className="members__email">{member.email}</span>
        {nameEditable && (
          <div className="members__actions">
            <Button
              size="sm"
              type="button"
              disabled={pending}
              aria-label={t(
                signInEditable ? 'members.account.editOf' : 'members.account.editNameOf',
                { name: who },
              )}
              onClick={() => onAccount('profile')}
            >
              {t(signInEditable ? 'members.account.edit' : 'members.name')}
            </Button>
          </div>
        )}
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
        {own.length === 0 ? (
          t('members.noTeam')
        ) : (
          <ul className="members__teams" aria-label={t('members.teamsOf', { name: who })}>
            {own.map((team) => (
              <li key={team.id}>{team.name}</li>
            ))}
          </ul>
        )}
        {teamEditable && (
          <div className="members__actions">
            <Button
              size="sm"
              type="button"
              disabled={pending}
              aria-label={t('members.teams.title', { name: who })}
              onClick={onTeams}
            >
              {t('members.teams.open')}
            </Button>
          </div>
        )}
      </td>
      <td>
        <input
          type="checkbox"
          aria-label={t('members.acceptsOf', { name: who })}
          aria-describedby={ACCEPTS_HINT_ID}
          checked={member.acceptsNewDeals}
          disabled={pending || !editable}
          onChange={(event) => onAccepts(event.target.checked)}
        />
      </td>
      <td>
        {member.disabled ? t('members.disabled') : t('members.active')}
        {member.disabled && recordsTotal(member.records) > 0 && (
          <span className="members__records">
            {t('members.records.left', {
              list: TRANSFER_KINDS.filter((kind) => (member.records?.[kind] ?? 0) > 0)
                .map((kind) =>
                  t(`members.records.${kind}`, { number: member.records?.[kind] ?? 0 }),
                )
                .join(', '),
            })}
          </span>
        )}
        <div className="members__actions">
          {editable && (
            <Button
              size="sm"
              type="button"
              disabled={pending}
              aria-label={t(member.disabled ? 'members.enableOf' : 'members.disableOf', {
                name: who,
              })}
              onClick={onToggle}
            >
              {t(member.disabled ? 'members.enable' : 'members.disable')}
            </Button>
          )}
          {transferable && (
            <Button
              size="sm"
              type="button"
              disabled={pending}
              aria-label={t(
                member.transferJobId ? 'members.transfer.progressOf' : 'members.transfer.openOf',
                { name: who },
              )}
              onClick={onTransfer}
            >
              {t(member.transferJobId ? 'members.transfer.progress' : 'members.transfer.open')}
            </Button>
          )}
          {onKeys && (
            <Button
              size="sm"
              type="button"
              disabled={pending}
              aria-label={t('members.keys.title', { name: who })}
              onClick={onKeys}
            >
              {t('members.keys.open')}
            </Button>
          )}
          {signInEditable && !member.disabled && !member.hasPassword && (
            <Button
              size="sm"
              type="button"
              disabled={pending}
              aria-label={t('members.issuePasswordOf', { name: who })}
              onClick={onIssuePassword}
            >
              {t('members.issuePassword')}
            </Button>
          )}
          {signInEditable && !member.disabled && member.hasPassword && (
            <Button
              size="sm"
              type="button"
              disabled={pending}
              aria-label={t('members.account.resetOf', { name: who })}
              onClick={() => onAccount('reset')}
            >
              {t('members.account.reset')}
            </Button>
          )}
        </div>
      </td>
    </tr>
  )
}

interface AddInput {
  email: string
  /** null — существующий пользователь; строка — новая учётная запись с этим именем. */
  name: string | null
  roleId: string
  teamIds: string[]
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
  const [teamIds, setTeamIds] = useState<string[]>([])
  const chosen = teamsOf(teamIds, teams ?? [])
  // По умолчанию — роль «менеджер», если она есть: её дают чаще всего.
  const defaultRole = roles.find((r) => r.templateKey === 'manager') ?? roles[0]

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const formElement = event.currentTarget
    const form = new FormData(formElement)
    setPending(true)
    const done = await onSubmit({
      email: String(form.get('email')).trim(),
      name: isNew ? String(form.get('name')).trim() : null,
      roleId: String(form.get('roleId')),
      teamIds: chosen.map((team) => team.id),
    })
    setPending(false)
    if (done) {
      formElement.reset()
      setTeamIds([])
    }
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
      {teams && teams.length > 0 && (
        <TeamCheckboxes teams={teams} chosen={teamIds} onChange={setTeamIds} />
      )}
      {chosen.length > 1 && (
        <SeveralTeamsNote name={null} teams={chosen.map((team) => team.name)} />
      )}
      <Button size="sm" type="submit" variant="primary" disabled={pending}>
        {isNew ? t('members.createSubmit') : t('members.addSubmit')}
      </Button>
    </form>
  )
}

/**
 * Временный пароль новой учётной записи, перенесённого участника или после сброса входа:
 * показывается один раз, с кнопкой копирования. Фокус переходит сюда: блок вверху страницы, а
 * действие могло быть в конце списка.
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
  const section = useRef<HTMLElement>(null)
  useEffect(() => section.current?.focus(), [])
  return (
    <section
      ref={section}
      tabIndex={-1}
      className="members__password"
      aria-label={t('members.passwordLabel')}
    >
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
