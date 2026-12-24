import { type ProjectAccess, SAVED_FILTER_NAME_MAX, type SavedFilterVisibility } from '@alpi/shared'
import type { TFunction } from 'i18next'
import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../../ui/button.tsx'
import { Checkbox } from '../../ui/checkbox.tsx'
import { Notice } from '../../ui/feedback.tsx'
import { Field, Input, Select } from '../../ui/field.tsx'

// Форма «Зберегти» фильтра строки «Додати умову»: название и видимость — только доступные по
// правам (allowedVisibilities), а у человека в нескольких командах — какой из них (тикет
// crm-build/30). Окно редактора держит те же поля у себя (тикет
// crm-pipedrive-look/65) и берёт отсюда выбор видимости.

export interface SaveFilterFormProps {
  initialName?: string
  initialVisibility?: SavedFilterVisibility
  /** Видимости, которые можно выбрать; «Тільки я» есть всегда. */
  visibilities: readonly SavedFilterVisibility[]
  /** Свои команды (`teams` из `GET /project/access`). */
  ownTeams?: readonly OwnTeam[]
  /**
   * Галочка «Зберегти вибрані стовпці з фільтром» (тикет crm-filters/23): есть — показана, значение
   * — как она стоит при открытии формы. Нет — галочки нет, `saveColumns` в ответе не бывает.
   */
  saveColumns?: boolean
  onSubmit: (input: SaveFilterInput) => Promise<void>
  onCancel: () => void
}

export type OwnTeam = ProjectAccess['teams'][number]

/** Вариант выбора: видимость или «этой своей команде». */
export type VisibilityChoice = SavedFilterVisibility | `team:${string}`

/** Что ввели в форме «Зберегти». */
export interface SaveFilterInput {
  name: string
  visibility: SavedFilterVisibility
  /** Которой из своих команд — только если их несколько. */
  teamId?: string
  /** Галочка столбцов — только если форма её показывала. */
  saveColumns?: boolean
}

/**
 * Видимости в выборе: «Тільки я», доступные по правам и видимость открытого фильтра — она
 * остаётся в списке, даже если сейчас её выбрать нельзя. `locked` — видимость фильтра проекта
 * ставит и снимает только администратор (тикет crm-filters/41): без права на «Увесь проєкт» её
 * видно, но не сменить. Общая у этой формы и окна редактора (тикет crm-pipedrive-look/65).
 *
 * Своих команд несколько — вместо «Моя команда» по варианту на каждую (тикет crm-build/30): иначе
 * фильтр молча ушёл бы первой. Фильтр чужой команды остаётся с общей подписью.
 */
export function visibilityChoices(
  visibilities: readonly SavedFilterVisibility[],
  initial: SavedFilterVisibility,
  ownTeams: readonly OwnTeam[] = [],
  /** Команда открытого фильтра. */
  initialTeamId: string | null = null,
): { offered: VisibilityChoice[]; initialChoice: VisibilityChoice; locked: boolean } {
  const teams = ownTeams.length > 1 ? ownTeams : []
  const initialChoice: VisibilityChoice =
    initial === 'team' && teams.some((team) => team.id === initialTeamId)
      ? `team:${initialTeamId}`
      : initial
  const allowed = visibilities.flatMap<VisibilityChoice>((visibility) =>
    visibility === 'team' && teams.length > 0
      ? teams.map((team) => `team:${team.id}` as const)
      : visibility,
  )
  return {
    offered: [...new Set<VisibilityChoice>(['personal', ...allowed, initialChoice])],
    initialChoice,
    locked: initial === 'project' && !visibilities.includes('project'),
  }
}

/** Поля запроса на сохранение по выбранному варианту. */
export function shareOf(choice: VisibilityChoice): Pick<SaveFilterInput, 'visibility' | 'teamId'> {
  return choice.startsWith('team:')
    ? { visibility: 'team', teamId: choice.slice('team:'.length) }
    : { visibility: choice as SavedFilterVisibility }
}

/** Подпись варианта; `labels` — чьими словами: формы «Зберегти» или окна редактора. */
export function choiceLabel(
  choice: VisibilityChoice,
  t: TFunction<'filters'>,
  labels: 'visibility' | 'editor.visibilities',
  ownTeams: readonly OwnTeam[] = [],
): string {
  const { visibility, teamId } = shareOf(choice)
  const team = ownTeams.find(({ id }) => id === teamId)
  return team ? t('visibilityOfTeam', { name: team.name }) : t(`${labels}.${visibility}`)
}

export function SaveFilterForm({
  initialName = '',
  initialVisibility = 'personal',
  visibilities,
  ownTeams,
  saveColumns: initialSaveColumns,
  onSubmit,
  onCancel,
}: SaveFilterFormProps) {
  const { t } = useTranslation('filters')
  const [name, setName] = useState(initialName)
  const [saveColumns, setSaveColumns] = useState(initialSaveColumns ?? false)
  const [error, setError] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const { offered, initialChoice, locked } = visibilityChoices(
    visibilities,
    initialVisibility,
    ownTeams,
  )
  const [visibility, setVisibility] = useState(initialChoice)

  async function submit(event: FormEvent) {
    event.preventDefault()
    const trimmed = name.trim()
    if (trimmed === '') {
      setError(t('save.nameRequired'))
      return
    }
    setError(null)
    setFailed(false)
    setBusy(true)
    try {
      await onSubmit({
        name: trimmed,
        ...shareOf(visibility),
        ...(initialSaveColumns === undefined ? {} : { saveColumns }),
      })
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="filter-save" aria-label={t('save.title')} onSubmit={(e) => void submit(e)}>
      <Field label={t('save.name')} error={error ?? undefined}>
        <Input
          size="sm"
          value={name}
          maxLength={SAVED_FILTER_NAME_MAX}
          onChange={(event) => setName(event.target.value)}
        />
      </Field>
      <Field label={t('save.visibility')}>
        <Select
          size="sm"
          value={visibility}
          disabled={locked}
          onChange={(event) => setVisibility(event.target.value as VisibilityChoice)}
        >
          {offered.map((option) => (
            <option key={option} value={option}>
              {choiceLabel(option, t, 'visibility', ownTeams)}
            </option>
          ))}
        </Select>
      </Field>
      {initialSaveColumns !== undefined && (
        <Checkbox
          label={t('save.columns')}
          checked={saveColumns}
          onChange={(event) => setSaveColumns(event.target.checked)}
        />
      )}
      {failed && <Notice kind="alert">{t('save.failed')}</Notice>}
      <div className="filter-save__actions">
        <Button type="submit" variant="primary" size="sm" disabled={busy}>
          {t('save.submit')}
        </Button>
        <Button variant="quiet" size="sm" onClick={onCancel}>
          {t('save.cancel')}
        </Button>
      </div>
    </form>
  )
}
