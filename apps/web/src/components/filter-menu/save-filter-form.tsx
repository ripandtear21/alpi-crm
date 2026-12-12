import { SAVED_FILTER_NAME_MAX, type SavedFilterVisibility } from '@alpi/shared'
import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../../ui/button.tsx'
import { Checkbox } from '../../ui/checkbox.tsx'
import { Notice } from '../../ui/feedback.tsx'
import { Field, Input, Select } from '../../ui/field.tsx'

// Форма «Зберегти» фильтра строки «Додати умову»: название и видимость — только доступные по
// правам (allowedVisibilities). Окно редактора держит те же поля у себя (тикет
// crm-pipedrive-look/65) и берёт отсюда выбор видимости.

export interface SaveFilterFormProps {
  initialName?: string
  initialVisibility?: SavedFilterVisibility
  /** Видимости, которые можно выбрать; «Тільки я» есть всегда. */
  visibilities: readonly SavedFilterVisibility[]
  /**
   * Галочка «Зберегти вибрані стовпці з фільтром» (тикет crm-filters/23): есть — показана, значение
   * — как она стоит при открытии формы. Нет — галочки нет, `saveColumns` в ответе не бывает.
   */
  saveColumns?: boolean
  onSubmit: (input: SaveFilterInput) => Promise<void>
  onCancel: () => void
}

/** Что ввели в форме «Зберегти». */
export interface SaveFilterInput {
  name: string
  visibility: SavedFilterVisibility
  /** Галочка столбцов — только если форма её показывала. */
  saveColumns?: boolean
}

/**
 * Видимости в выборе: «Тільки я», доступные по правам и видимость открытого фильтра — она
 * остаётся в списке, даже если сейчас её выбрать нельзя. `locked` — видимость фильтра проекта
 * ставит и снимает только администратор (тикет crm-filters/41): без права на «Увесь проєкт» её
 * видно, но не сменить. Общая у этой формы и окна редактора (тикет crm-pipedrive-look/65).
 */
export function visibilityChoices(
  visibilities: readonly SavedFilterVisibility[],
  initial: SavedFilterVisibility,
): { offered: SavedFilterVisibility[]; locked: boolean } {
  return {
    offered: [...new Set<SavedFilterVisibility>(['personal', ...visibilities, initial])],
    locked: initial === 'project' && !visibilities.includes('project'),
  }
}

export function SaveFilterForm({
  initialName = '',
  initialVisibility = 'personal',
  visibilities,
  saveColumns: initialSaveColumns,
  onSubmit,
  onCancel,
}: SaveFilterFormProps) {
  const { t } = useTranslation('filters')
  const [name, setName] = useState(initialName)
  const [visibility, setVisibility] = useState<SavedFilterVisibility>(initialVisibility)
  const [saveColumns, setSaveColumns] = useState(initialSaveColumns ?? false)
  const [error, setError] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const { offered, locked } = visibilityChoices(visibilities, initialVisibility)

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
        visibility,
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
          onChange={(event) => setVisibility(event.target.value as SavedFilterVisibility)}
        >
          {offered.map((option) => (
            <option key={option} value={option}>
              {t(`visibility.${option}`)}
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
