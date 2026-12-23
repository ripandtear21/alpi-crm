import {
  type ConditionEntity,
  type FieldDefinitionSummary,
  type FilterCondition,
  groupParts,
  isFilterGroup,
  parseFilter,
  type SavedFilterResponse,
  type SavedFilterVisibility,
} from '@alpi/shared'
import { useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../../ui/button.tsx'
import { useAutoHide } from '../../ui/feedback.tsx'
import {
  type ConditionDraft,
  ConditionRow,
  conditionOf,
  type FilterOptions,
  firstCondition,
  hasBadDate,
} from './condition-row.tsx'
import type { FilterMenuApi } from './filter-menu-api.ts'
import { filterMenuKeys, savedFiltersQuery } from './filter-menu-queries.ts'
import { SaveFilterForm } from './save-filter-form.tsx'
import { type FilterMenuValue, selectionTree } from './selection.ts'
import './filter-menu.css'

// Строка «Додати умову» (тикет crm-filters/07; spec.md, «Меню «Фільтр»»): одно или несколько
// быстрых условий поверх выбора меню — складываются с ним через «І» (selectionQuery). Наружу
// уходят только заполненные условия (их принимает parseFilter). «Зберегти як фільтр» сохраняет
// весь выбор одним деревом (selectionTree) новым фильтром.

export interface QuickConditionsProps {
  api: FilterMenuApi
  projectId: string
  entity: ConditionEntity
  /** Выбор меню и текущие быстрые условия. */
  value: FilterMenuValue
  /** Быстрые условия, заполненные полностью (их принимает parseFilter). */
  onChange: (quick: FilterCondition[]) => void
  options: FilterOptions
  customFields?: readonly FieldDefinitionSummary[]
  fieldLabels?: Partial<Record<string, string>>
  /** Видимости для «Зберегти як фільтр» (allowedVisibilities). */
  visibilities: readonly SavedFilterVisibility[]
  /** Фильтр сохранён: экран выбирает его и снимает быстрые условия. */
  onSaved: (filter: SavedFilterResponse) => void
  /**
   * Справа в строке «Додати умову» — например, «Показати закриті угоди» канбана (тикет
   * crm-pipedrive-look/50, строка 3 панели Pipedrive §2.1).
   */
  aside?: ReactNode
}

interface Draft extends ConditionDraft {
  key: number
  /** Последнее годное условие строки: действует, пока дату в ней переписывают. */
  applied?: FilterCondition | undefined
}

let keys = 0
const nextKey = () => {
  keys += 1
  return keys
}

export function QuickConditions({
  api,
  projectId,
  entity,
  value,
  onChange,
  options,
  customFields = [],
  fieldLabels = {},
  visibilities,
  onSaved,
  aside,
}: QuickConditionsProps) {
  const { t } = useTranslation('filters')
  const queryClient = useQueryClient()
  const [drafts, setDrafts] = useState<Draft[]>(() =>
    value.quick.map((condition) => ({
      key: nextKey(),
      value: undefined,
      ...condition,
      applied: condition,
    })),
  )
  const [saving, setSaving] = useState(false)
  const [savedName, setSavedName] = useState<string | null>(null)
  useAutoHide(savedName, setSavedName)

  /** Заполненное условие черновика — в том виде, в каком его примет сервер. */
  function complete(draft: Draft): FilterCondition | undefined {
    const parsed = parseFilter(entity, { and: [conditionOf(draft)] }, customFields)
    const [condition] = parsed.ok ? groupParts(parsed.filter).items : []
    return condition && !isFilterGroup(condition) ? condition : undefined
  }

  // Недописанная дата условие не снимает: список не должен вдруг показать все записи.
  const isBad = (draft: Draft) => hasBadDate(draft.value) && !complete(draft)

  function update(edited: Draft[]) {
    const next = edited.map((draft) => ({
      ...draft,
      applied: isBad(draft) ? draft.applied : complete(draft),
    }))
    setDrafts(next)
    setSavedName(null)
    const quick = next.flatMap(({ applied }) => applied ?? [])
    if (JSON.stringify(quick) !== JSON.stringify(value.quick)) onChange(quick)
  }

  async function save(input: { name: string; visibility: SavedFilterVisibility }) {
    const filters = await queryClient.ensureQueryData(savedFiltersQuery(api, projectId, entity))
    const conditions = selectionTree(value, filters)
    if (!conditions) throw new Error('выбранного фильтра больше нет')
    const created = await api.createFilter(projectId, { type: entity, ...input, conditions })
    await queryClient.invalidateQueries({ queryKey: filterMenuKeys.all(projectId, entity) })
    setSaving(false)
    setDrafts([])
    setSavedName(created.name)
    onSaved(created)
  }

  return (
    <fieldset aria-label={t('quick.label')} className="quick-conditions">
      {drafts.map((draft) => (
        <ConditionRow
          key={draft.key}
          entity={entity}
          options={options}
          customFields={customFields}
          fieldLabels={fieldLabels}
          condition={draft}
          onChange={(next) =>
            update(drafts.map((item) => (item.key === draft.key ? { ...item, ...next } : item)))
          }
          onRemove={() => update(drafts.filter((item) => item.key !== draft.key))}
        />
      ))}
      <div className="quick-conditions__actions">
        <Button
          size="sm"
          onClick={() => update([...drafts, { key: nextKey(), ...firstCondition(entity) }])}
        >
          {t('quick.add')}
        </Button>
        {value.quick.length > 0 && !saving && !drafts.some(isBad) && (
          <Button size="sm" variant="quiet" onClick={() => setSaving(true)}>
            {t('quick.saveAsFilter')}
          </Button>
        )}
        {aside != null && <div className="quick-conditions__aside">{aside}</div>}
      </div>
      {saving && (
        <SaveFilterForm
          visibilities={visibilities}
          initialVisibility="personal"
          onSubmit={save}
          onCancel={() => setSaving(false)}
        />
      )}
      {savedName && (
        <p role="status" className="visually-hidden">
          {t('quick.saved', { name: savedName })}
        </p>
      )}
    </fieldset>
  )
}
