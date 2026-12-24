import type { MemberSummary, TeamSummary } from '@alpi/shared'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../../ui/button.tsx'
import { Checkbox } from '../../ui/checkbox.tsx'
import { Dialog } from '../../ui/dialog.tsx'
import type { TeamsChange } from './members-api.ts'

// Человек в нескольких командах (тикет crm-build/30): выбор его команд и предупреждение перед ещё
// одной командой. С охватом «своей команды» видны записи людей всех команд, поэтому новая команда
// открывает записи в обе стороны.

/** Команды из `teamIds`; удалённой, которой в списке уже нет, — нет и здесь. */
export const teamsOf = (teamIds: readonly string[], teams: readonly TeamSummary[]): TeamSummary[] =>
  teamIds.flatMap((id) => teams.find((team) => team.id === id) ?? [])

/** Участник уже состоит в другой команде, а в этой — нет: перед добавлением нужно предупреждение. */
export const joinsOneMore = (member: MemberSummary | undefined, teamId: string | null): boolean =>
  member !== undefined &&
  member.teamIds.length > 0 &&
  (teamId === null || !member.teamIds.includes(teamId))

/** Кто чьи записи увидит. `name` — null: участника ещё нет, его добавляют сейчас. */
export function SeveralTeamsNote({
  name,
  teams,
}: {
  name: string | null
  /** Названия добавляемых команд. */
  teams: readonly string[]
}) {
  const { t } = useTranslation('settings')
  return (
    <p className="ui-notice members__several-teams">
      {t('members.teams.note', {
        name: name ?? t('members.teams.newMember'),
        teams: teams.map((team) => `«${team}»`).join(', '),
      })}
    </p>
  )
}

/** Команды участника списком флажков. Команду, которую он ведёт, снять нельзя: сначала другой тимлид. */
export function MemberTeamsDialog({
  member,
  teams,
  onSave,
  onClose,
}: {
  member: MemberSummary
  teams: TeamSummary[]
  onSave: (change: TeamsChange) => void
  onClose: () => void
}) {
  const { t } = useTranslation('settings')
  // Команды на момент открытия: список участников может перечитаться, пока окно открыто, и команда,
  // добавленная тем временем кем-то другим, не должна уйти в «вывести».
  const [initial] = useState<readonly string[]>(member.teamIds)
  const [chosen, setChosen] = useState<readonly string[]>(initial)
  const name = member.name || member.email
  const added = teams.filter((team) => chosen.includes(team.id) && !initial.includes(team.id))
  const change = {
    add: added.map((team) => team.id),
    remove: initial.filter((id) => !chosen.includes(id)),
  }
  const changed = change.add.length + change.remove.length > 0
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('members.teams.title', { name })}
      className="member-teams"
      footer={
        <>
          <Button size="sm" type="button" onClick={onClose}>
            {t('members.teams.cancel')}
          </Button>
          <Button
            size="sm"
            type="button"
            variant="primary"
            disabled={!changed}
            onClick={() => onSave(change)}
          >
            {t('members.teams.save')}
          </Button>
        </>
      }
    >
      <TeamCheckboxes
        teams={teams}
        chosen={chosen}
        isLocked={(team) => team.leadUserId === member.userId}
        onChange={setChosen}
      />
      {added.length > 0 && chosen.length > 1 && (
        <SeveralTeamsNote name={name} teams={added.map((team) => team.name)} />
      )}
    </Dialog>
  )
}

/** Флажки команд — в окне участника и в форме добавления. */
export function TeamCheckboxes({
  teams,
  chosen,
  isLocked,
  onChange,
}: {
  teams: readonly TeamSummary[]
  chosen: readonly string[]
  /** Человек ведёт эту команду. */
  isLocked?: (team: TeamSummary) => boolean
  onChange: (teamIds: string[]) => void
}) {
  const { t } = useTranslation('settings')
  return (
    <fieldset className="member-teams__list">
      <legend>{t('members.teams.legend')}</legend>
      {teams.length === 0 && <p className="members__hint">{t('teams.empty')}</p>}
      {teams.map((team) => {
        const locked = isLocked?.(team) ?? false
        return (
          <Checkbox
            key={team.id}
            label={locked ? `${team.name} — ${t('teams.leadMark')}` : team.name}
            checked={chosen.includes(team.id)}
            disabled={locked}
            onChange={(event) =>
              onChange(
                event.target.checked
                  ? [...chosen, team.id]
                  : chosen.filter((teamId) => teamId !== team.id),
              )
            }
          />
        )
      })}
    </fieldset>
  )
}

/** Подтверждение перед ещё одной командой на экране «Команды»: участником или тимлидом. */
export function JoinTeamDialog({
  name,
  team,
  onConfirm,
  onClose,
}: {
  name: string
  team: string
  onConfirm: () => void
  onClose: () => void
}) {
  const { t } = useTranslation('settings')
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('members.teams.joinTitle', { name, team })}
      className="member-teams"
      footer={
        <>
          <Button size="sm" type="button" onClick={onClose}>
            {t('members.teams.cancel')}
          </Button>
          <Button size="sm" type="button" variant="primary" onClick={onConfirm}>
            {t('members.teams.join')}
          </Button>
        </>
      }
    >
      <SeveralTeamsNote name={name} teams={[team]} />
    </Dialog>
  )
}
