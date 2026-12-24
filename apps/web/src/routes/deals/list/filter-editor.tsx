import {
  type ConditionEntity,
  type FieldDefinitionSummary,
  type FilterCondition,
  type FilterGroup,
  type FilterNode,
  groupParts,
  isFilterGroup,
  parseFilter,
  SAVED_FILTER_NAME_MAX,
  type SavedFilterResponse,
  type SavedFilterVisibility,
} from '@alpi/shared'
import { type ReactNode, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  type ConditionDraft,
  ConditionRow,
  conditionOf,
  type FilterOptions,
  firstCondition,
} from '../../../components/filter-menu/condition-row.tsx'
import { InfoIcon, LockIcon } from '../../../components/filter-menu/filter-menu-icons.tsx'
import {
  choiceLabel,
  type OwnTeam,
  shareOf,
  type VisibilityChoice,
  visibilityChoices,
} from '../../../components/filter-menu/save-filter-form.tsx'
import { useFormat } from '../../../format/format-provider.tsx'
import { Button } from '../../../ui/button.tsx'
import { Checkbox } from '../../../ui/checkbox.tsx'
import { Dialog } from '../../../ui/dialog.tsx'
import { Notice } from '../../../ui/feedback.tsx'
import { Field, Input, Select } from '../../../ui/field.tsx'
import './lists.css'

export {
  type FilterOption,
  type FilterOptions,
  TEAMS_OPTION_KEY,
} from '../../../components/filter-menu/condition-row.tsx'

// Редактор фильтра списков, канбана и задач (тикет crm-deals/12; меню «Фільтр» — crm-filters/07)
// — окно по центру, как в Pipedrive (тикет crm-pipedrive-look/65): два постоянных блока
// «Відповідають УСІМ цим умовам» и «І відповідають БУДЬ-ЯКІЙ із цих умов», под ними название,
// видимость, галочка столбцов и автор; внизу «Видалити», «Попередній перегляд», «Зберегти як
// новий», «Застосувати» и «Зберегти». Модель фильтра прежняя — дерево `{ and: [...ВСЕ, { or:
// ЛЮБОЕ }] }`; сохранённое дерево, которое в два блока не укладывается, окно показывает только
// для чтения. Собранный фильтр проверяет parseFilter до применения и сохранения. Фильтр, который
// менять нельзя (`canEdit` нет), — только чтение и «Зберегти як новий» (решение владельца
// 2026-12-04: у стартовых фильтров проекта особого случая нет — права решает `canEdit` ответа API).

/**
 * «Зберегти» и «Зберегти як новий» редактора: `id` — изменить этот фильтр (`PATCH`), null —
 * создать новый (`POST`).
 */
export interface SaveFilterRequest {
  id: string | null
  name: string
  visibility: SavedFilterVisibility
  /** Которой из своих команд — только если их несколько. */
  teamId?: string
  conditions: FilterGroup
  /**
   * Галочка «Зберегти вибрані стовпці з фільтром» (тикет crm-filters/23): текущие столбцы списка
   * по порядку; null — снять столбцы с изменяемого фильтра. Нет — столбцы фильтра не меняются.
   */
  columns?: string[] | null
}

/**
 * «Попередній перегляд» (тикет crm-filters/23): первые записи по условиям редактора и их число.
 * Строку собирает список (название и 2–3 столбца) — редактор показывает её как есть.
 */
export interface FilterPreview {
  /** Подписи столбцов строк. */
  headers: string[]
  /** Первые записи (до 10): ячейки — в порядке `headers`. */
  rows: { id: string; cells: ReactNode[] }[]
  count: number
  /** Число — нижняя граница: записей не меньше, показывается как «10 000+». */
  approximate: boolean
}

/**
 * Два постоянных блока окна (тикет crm-pipedrive-look/65): условия «Відповідають УСІМ цим
 * умовам» и «І відповідають БУДЬ-ЯКІЙ із цих умов». Модель фильтра та же — дерево
 * `{ and: [...all, { or: any }] }` (пустой «ЛЮБОЕ» — без `or`).
 */
export interface FilterBlocks {
  all: FilterCondition[]
  any: FilterCondition[]
}

/** Условия узлов, если среди них нет групп; иначе null. */
function plainConditions(nodes: readonly FilterNode[]): FilterCondition[] | null {
  return nodes.every((node) => !isFilterGroup(node)) ? (nodes as FilterCondition[]) : null
}

/**
 * Дерево фильтра → блоки окна без потерь смысла; null — дерево в два блока не укладывается
 * (группа внутри группы, несколько `or`): окно показывает его только для чтения. `or` наверху из
 * одних условий — тот же блок «ЛЮБОЕ», вложенное `and` из одних условий — часть «ВСЕ» (решение
 * оркестратора волны по тикету 65: так открываются фильтры старого редактора со связкой «АБО»).
 */
export function toBlocks(filter: FilterGroup): FilterBlocks | null {
  const { op, items } = groupParts(filter)
  if (op === 'or') {
    const any = plainConditions(items)
    return any ? { all: [], any } : null
  }
  const all: FilterCondition[] = []
  let any: FilterCondition[] | null = null
  for (const item of items) {
    if (!isFilterGroup(item)) {
      all.push(item)
      continue
    }
    const group = groupParts(item)
    const conditions = plainConditions(group.items)
    if (!conditions) return null
    if (group.op === 'and') all.push(...conditions)
    else if (any === null) any = conditions
    else return null
  }
  return { all, any: any ?? [] }
}

/** Блоки окна → дерево фильтра `{ and: [...all, { or: any }] }`; пустой «ЛЮБОЕ» — без `or`. */
export function fromBlocks({ all, any }: FilterBlocks): FilterGroup {
  return { and: any.length > 0 ? [...all, { or: any }] : [...all] }
}

/** Число условий фильтра — для кнопки «Фільтр (N)». */
export function conditionCount(filter: FilterGroup): number {
  const count = (node: FilterNode): number =>
    isFilterGroup(node) ? groupParts(node).items.reduce((sum, item) => sum + count(item), 0) : 1
  return count(filter)
}

interface DraftCondition extends ConditionDraft {
  key: number
}

type BlockName = keyof FilterBlocks
type Draft = Record<BlockName, DraftCondition[]>

const BLOCKS: readonly BlockName[] = ['all', 'any']

let keys = 0
const nextKey = () => {
  keys += 1
  return keys
}

const toDraftCondition = (node: FilterCondition): DraftCondition => ({
  key: nextKey(),
  field: node.field,
  op: node.op,
  value: node.value,
})

function fromDraft(draft: Draft): FilterGroup {
  return fromBlocks({ all: draft.all.map(conditionOf), any: draft.any.map(conditionOf) })
}

/** «Попередній перегляд»: нет, идёт запрос, ответ или отказ. */
type PreviewState =
  | { kind: 'none' }
  | { kind: 'loading' }
  | { kind: 'shown'; preview: FilterPreview }
  | { kind: 'failed' }

export function FilterEditor({
  entity,
  open,
  value,
  options,
  fieldLabels = {},
  customFields = [],
  onApply,
  onClose,
  saved = null,
  visibilities = ['personal'],
  ownTeams,
  onSave,
  onDelete,
  columns,
  preview,
  userId,
}: {
  entity: ConditionEntity
  open: boolean
  value: FilterGroup
  options: FilterOptions
  /**
   * Подписи системных полей, которых нет в переводах фильтров (`filters:fields.*`): «Наступна
   * задача» берёт подпись из переводов сделок (тикет crm-tasks/07).
   */
  fieldLabels?: Partial<Record<string, string>>
  /** Пользовательские поля сущности, видимые пользователю (не в архиве). */
  customFields?: readonly FieldDefinitionSummary[]
  /** «Застосувати»: условия окна — незбережений фильтр списка, без сохранения. */
  onApply: (filter: FilterGroup) => void
  onClose: () => void
  /**
   * Открытый сохранённый фильтр (карандаш меню «Фільтр»): без `canEdit` — только чтение и
   * «Зберегти як новий». Нет — новый фильтр.
   */
  saved?: SavedFilterResponse | null
  /** Видимости, доступные по правам (allowedVisibilities); по умолчанию — «Тільки я». */
  visibilities?: readonly SavedFilterVisibility[]
  /** Свои команды: которой из них показать фильтр. */
  ownTeams: readonly OwnTeam[]
  /** «Зберегти» и «Зберегти як новий»: название, видимость и условия окна. */
  onSave: (request: SaveFilterRequest) => Promise<void>
  /** «Видалити» открытого фильтра (окончательно). */
  onDelete?: (filter: SavedFilterResponse) => Promise<void>
  /**
   * Текущие столбцы списка за редактором по порядку: есть — в окне галочка «Зберегти вибрані
   * стовпці з фільтром». Нет (канбан) — галочки нет.
   */
  columns?: readonly string[]
  /**
   * Запрос «Попередній перегляд» по условиям редактора (без сохранения и без смены списка):
   * есть — кнопка в подвале. Отказ — текст в окне.
   */
  preview?: (filter: FilterGroup) => Promise<FilterPreview>
  /**
   * Пользователь сессии: «Автор: <имя>» нового фильтра (имя — из вариантов `owner`). У
   * сохранённого автор — его `ownerId`.
   */
  userId?: string
}) {
  const { t } = useTranslation('filters')
  const id = useId()
  const [blocks] = useState(() => toBlocks(value))
  const [draft, setDraft] = useState<Draft>(() => ({
    all: (blocks?.all ?? []).map(toDraftCondition),
    any: (blocks?.any ?? []).map(toDraftCondition),
  }))
  // Права: без `canEdit` условия, «Зберегти» и «Видалити» недоступны, копия — можно.
  const locked = saved !== null && !saved.canEdit
  // Дерево не укладывается в два блока: только просмотр, сохранить нельзя ни так, ни копией.
  const grouped = blocks === null
  const readOnly = locked || grouped
  // Изменяемый фильтр открывается со своей видимостью; новый и копия чужого — с доступной.
  const initialVisibility = saved?.canEdit ? saved.visibility : (visibilities[0] ?? 'personal')
  const choices = visibilityChoices(visibilities, initialVisibility, ownTeams, saved?.teamId)
  const [visibility, setVisibility] = useState(choices.initialChoice)
  const [name, setName] = useState(saved?.name ?? '')
  const [saveColumns, setSaveColumns] = useState(Boolean(saved?.columns))
  const [nameError, setNameError] = useState<string | null>(null)
  /** Почему parseFilter не принял условия; null — подсказки нет. */
  const [invalid, setInvalid] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const [shown, setShown] = useState<PreviewState>({ kind: 'none' })
  const context = { entity, options, customFields, fieldLabels }
  const ownerId = saved ? saved.ownerId : (userId ?? null)
  const author = options.owner?.find((option) => option.value === ownerId)?.label

  function update(change: (draft: Draft) => Draft) {
    setInvalid(null)
    // Условия изменились — прежний перегляд больше не про них.
    setShown({ kind: 'none' })
    setDraft(change)
  }

  function replaceCondition(block: BlockName, key: number, next: ConditionDraft) {
    update((current) => ({
      ...current,
      [block]: current[block].map((item) => (item.key === key ? { ...item, ...next } : item)),
    }))
  }

  function removeCondition(block: BlockName, key: number) {
    update((current) => ({ ...current, [block]: current[block].filter((c) => c.key !== key) }))
  }

  function addCondition(block: BlockName) {
    update((current) => ({
      ...current,
      [block]: [...current[block], { key: nextKey(), ...firstCondition(entity) }],
    }))
  }

  /** Дерево черновика, если его принимает parseFilter; иначе — подсказка и null. */
  function checked(): FilterGroup | null {
    const parsed = parseFilter(entity, fromDraft(draft), customFields)
    if (!parsed.ok) {
      const { listLimit } = parsed.error
      setInvalid(
        listLimit === undefined ? t('editor.invalid') : t('editor.tooManyValues', { n: listLimit }),
      )
      return null
    }
    return parsed.filter
  }

  /** Условия для сохранения и перегляда: у фильтра только для чтения — сохранённые как есть. */
  function conditions(): FilterGroup | null {
    return readOnly && saved ? saved.conditions : checked()
  }

  function apply() {
    const filter = checked()
    if (filter) onApply(filter)
  }

  /**
   * Столбцы запроса «Зберегти» по галочке: стоит — текущие столбцы списка; снята у изменяемого
   * фильтра со столбцами — null (снять); иначе столбцы не отправляются.
   */
  function columnsOf(target: string | null) {
    if (!columns) return {}
    if (saveColumns) return { columns: [...columns] }
    return target !== null && saved?.columns ? { columns: null } : {}
  }

  /** «Зберегти» (`target` — id открытого фильтра) и «Зберегти як новий» (`target` — null). */
  async function save(target: string | null) {
    if (grouped) return
    const trimmed = name.trim()
    setNameError(trimmed === '' ? t('save.nameRequired') : null)
    const tree = conditions()
    if (trimmed === '' || !tree) return
    // Копия фильтра проекта у неадминистратора: «Увесь проєкт» ему недоступен — копия личная.
    // Копия фильтра чужой команды, когда своих несколько, — тоже: команда для неё не выбрана.
    const share = shareOf(visibility)
    const allowed =
      target !== null ||
      (['personal', ...visibilities].includes(share.visibility) &&
        !(visibility === 'team' && ownTeams.length > 1))
    setFailed(null)
    setBusy(true)
    try {
      await onSave({
        id: target,
        name: trimmed,
        ...(allowed ? share : { visibility: 'personal' as const }),
        conditions: tree,
        ...columnsOf(target),
      })
    } catch {
      setFailed(t('save.failed'))
    } finally {
      setBusy(false)
    }
  }

  /** «Попередній перегляд»: условия окна (или открытого фильтра только для чтения). */
  async function showPreview() {
    if (!preview) return
    const tree = conditions()
    if (!tree) return
    setShown({ kind: 'loading' })
    try {
      setShown({ kind: 'shown', preview: await preview(tree) })
    } catch {
      setShown({ kind: 'failed' })
    }
  }

  async function remove() {
    if (!saved || !onDelete) return
    try {
      await onDelete(saved)
      setConfirming(false)
    } catch {
      setFailed(t('editor.deleteFailed'))
    }
  }

  const row = (condition: ConditionDraft, key: string | number, block: BlockName | null) => (
    <ConditionRow
      key={key}
      {...context}
      condition={condition}
      readOnly={readOnly}
      onChange={(next) => block && replaceCondition(block, Number(key), next)}
      onRemove={() => block && removeCondition(block, Number(key))}
    />
  )

  const block = (which: BlockName) => (
    <section key={which} className="filter-block" aria-labelledby={`${id}-${which}`}>
      <div className="filter-block__head">
        <h3 id={`${id}-${which}`} className="filter-block__title">
          {t(`editor.blocks.${which}.title`)}
        </h3>
        <Hint text={t(`editor.blocks.${which}.hint`)} />
      </div>
      <div className="filter-block__body">
        {draft[which].length > 0 && (
          <ol className="filter-block__list">
            {draft[which].map((condition, index) => (
              <li key={condition.key} className="filter-block__item">
                <span className="filter-block__join">
                  {index === 0
                    ? t('editor.where')
                    : t(which === 'all' ? 'editor.joinAnd' : 'editor.joinOr')}
                </span>
                {row(condition, condition.key, which)}
              </li>
            ))}
          </ol>
        )}
        {!readOnly && (
          <Button
            size="sm"
            variant="quiet"
            className="filter-block__add"
            onClick={() => addCondition(which)}
          >
            <span aria-hidden="true">+</span> {t('editor.addCondition')}
          </Button>
        )}
      </div>
    </section>
  )

  const footer = (
    <>
      {saved && onDelete && saved.canEdit && (
        <Button
          variant="danger"
          className="ui-dialog__foot-start"
          onClick={() => setConfirming(true)}
        >
          {t('editor.delete')}
        </Button>
      )}
      {preview && (
        <Button
          variant="secondary"
          disabled={shown.kind === 'loading'}
          onClick={() => void showPreview()}
        >
          {t('editor.preview')}
        </Button>
      )}
      {saved && (
        <Button variant="secondary" disabled={grouped || busy} onClick={() => void save(null)}>
          {t('editor.saveAsNew')}
        </Button>
      )}
      {!readOnly && (
        <Button variant="secondary" onClick={apply}>
          {t('editor.apply')}
        </Button>
      )}
      {!locked && (
        <Button
          variant="primary"
          disabled={grouped || busy}
          onClick={() => void save(saved?.id ?? null)}
        >
          {t('editor.save')}
        </Button>
      )}
    </>
  )

  return (
    <Dialog
      open={open}
      onClose={onClose}
      className="filter-window"
      title={saved ? t('editor.editTitle', { name: saved.name }) : t('editor.newTitle')}
      footer={footer}
    >
      <div className="filter-editor">
        {locked && <Notice kind="status">{t('editor.readOnly')}</Notice>}
        {grouped ? (
          <>
            <Notice kind="status">{t('editor.grouped')}</Notice>
            <TreeView
              node={value}
              path="tree"
              render={(condition, key) => row({ ...condition, value: condition.value }, key, null)}
            />
          </>
        ) : (
          BLOCKS.map(block)
        )}
        {invalid !== null && <Notice kind="alert">{invalid}</Notice>}
        {shown.kind === 'loading' && <p role="status">{t('preview.loading')}</p>}
        {shown.kind === 'failed' && <Notice kind="alert">{t('preview.failed')}</Notice>}
        {shown.kind === 'shown' && <PreviewTable entity={entity} preview={shown.preview} />}
        <div className="filter-editor__meta">
          <Field
            label={t('editor.name')}
            error={nameError ?? undefined}
            className="filter-editor__name"
          >
            <Input
              value={name}
              maxLength={SAVED_FILTER_NAME_MAX}
              disabled={grouped}
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
          <Field label={t('editor.visibility')} className="filter-editor__visibility">
            <span className="filter-editor__lock">
              <LockIcon />
            </span>
            <Select
              value={visibility}
              disabled={grouped || choices.locked}
              onChange={(event) => setVisibility(event.target.value as VisibilityChoice)}
            >
              {choices.offered.map((option) => (
                <option key={option} value={option}>
                  {choiceLabel(option, t, 'editor.visibilities', ownTeams)}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        {columns && (
          <div className="filter-editor__columns">
            <Checkbox
              label={t('save.columns')}
              checked={saveColumns}
              disabled={grouped}
              onChange={(event) => setSaveColumns(event.target.checked)}
            />
            <Hint text={t('editor.columnsHint')} />
          </div>
        )}
        {author && <p className="filter-editor__author">{t('editor.author', { name: author })}</p>}
        {confirming && saved && (
          <section
            className="filter-editor__confirm"
            aria-label={t('editor.deleteConfirm', { name: saved.name })}
          >
            <p>{t('editor.deleteConfirm', { name: saved.name })}</p>
            <div className="filter-editor__actions">
              <Button variant="danger" size="sm" onClick={() => void remove()}>
                {t('editor.delete')}
              </Button>
              <Button variant="quiet" size="sm" onClick={() => setConfirming(false)}>
                {t('editor.cancel')}
              </Button>
            </div>
          </section>
        )}
        {failed && <Notice kind="alert">{failed}</Notice>}
      </div>
    </Dialog>
  )
}

/** «(i)»: кнопка с подсказкой одной фразой — видна при наведении и фокусе. */
function Hint({ text }: { text: string }) {
  const { t } = useTranslation('filters')
  const id = useId()
  return (
    <span className="filter-hint">
      <button
        type="button"
        className="filter-hint__button"
        aria-label={t('editor.hint')}
        aria-describedby={id}
      >
        <InfoIcon />
      </button>
      <span id={id} role="tooltip" className="filter-hint__text">
        {text}
      </span>
    </span>
  )
}

/**
 * Сохранённое дерево, которое в два блока не укладывается: группы со связкой «І» / «АБО» и
 * условия — только для просмотра.
 */
function TreeView({
  node,
  path,
  render,
}: {
  node: FilterGroup
  /** Место группы в дереве — ключи строк: дерево только для чтения, порядок не меняется. */
  path: string
  render: (condition: FilterCondition, key: string) => ReactNode
}) {
  const { t } = useTranslation('filters')
  const { op, items } = groupParts(node)
  return (
    // biome-ignore lint/a11y/useSemanticElements: группа условий одной связки, не поле формы
    <div className="filter-tree" role="group" aria-label={t(`editor.${op}`)}>
      <p className="filter-tree__op">{t(`editor.${op}`)}</p>
      {items.map((item, index) => {
        const key = `${path}.${index}`
        return isFilterGroup(item) ? (
          <TreeView key={key} node={item} path={key} render={render} />
        ) : (
          render(item, key)
        )
      })}
    </div>
  )
}

/** Первые записи «Попередній перегляд» и их число по условиям редактора. */
function PreviewTable({ entity, preview }: { entity: ConditionEntity; preview: FilterPreview }) {
  const { t } = useTranslation('filters')
  const { formatNumber } = useFormat()
  return (
    <section className="filter-preview" aria-label={t('editor.preview')}>
      <p>
        {preview.approximate
          ? t(`preview.atLeast.${entity}`, { total: `${formatNumber(preview.count)}+` })
          : t(`preview.count.${entity}`, { count: preview.count })}
      </p>
      {preview.rows.length > 0 && (
        <div className="ui-table-wrap">
          <table className="ui-table">
            <thead>
              <tr>
                {preview.headers.map((header) => (
                  <th key={header} scope="col">
                    {header}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {preview.rows.map((row) => (
                <tr key={row.id}>
                  {row.cells.map((cell, index) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: ячейки строки — по порядку заголовков
                    <td key={index}>{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
