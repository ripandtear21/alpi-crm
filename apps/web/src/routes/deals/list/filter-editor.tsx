import {
  type ConditionEntity,
  type FieldDefinitionSummary,
  type FilterCondition,
  type FilterGroup,
  type FilterNode,
  groupParts,
  isFilterGroup,
  parseFilter,
  type SavedFilterResponse,
  type SavedFilterVisibility,
} from '@alpi/shared'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  type ConditionDraft,
  ConditionRow,
  conditionOf,
  type FilterOptions,
  firstCondition,
} from '../../../components/filter-menu/condition-row.tsx'
import {
  SaveFilterForm,
  type SaveFilterInput,
} from '../../../components/filter-menu/save-filter-form.tsx'
import { Button } from '../../../ui/button.tsx'
import { SidePanel } from '../../../ui/dialog.tsx'
import { Notice } from '../../../ui/feedback.tsx'
import { Field, Select } from '../../../ui/field.tsx'
import './lists.css'

export {
  type FilterOption,
  type FilterOptions,
  TEAMS_OPTION_KEY,
} from '../../../components/filter-menu/condition-row.tsx'

// Редактор фильтра списков и канбана (тикет crm-deals/12; меню «Фільтр» — тикет crm-filters/07):
// условия «поле — оператор — значение» (строка условия — components/filter-menu/condition-row),
// связка всего фильтра І/АБО и группы условий со своей связкой внутри. Собранный здесь фильтр
// проверяет parseFilter до применения и сохранения. Из меню «Фільтр» редактор открывает
// сохранённый фильтр: «Зберегти» (название и видимость — по правам), «Зберегти як новий»,
// «Видалити»; фильтр, который менять нельзя (`canEdit` нет), — только для чтения и
// «Зберегти як новий» (решение владельца 2026-12-04: у стартовых фильтров проекта особого
// случая нет — права решает `canEdit` ответа API).

/**
 * «Зберегти» и «Зберегти як новий» редактора: `id` — изменить этот фильтр (`PATCH`), null —
 * создать новый (`POST`).
 */
export interface SaveFilterRequest {
  id: string | null
  name: string
  visibility: SavedFilterVisibility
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
  /** Число — оценка базы (выше EXACT_COUNT_LIMIT): показывается с «≈». */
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

/**
 * Дерево фильтра → блоки окна без потерь смысла; null — дерево в два блока не укладывается
 * (группы глубже, несколько `or`): окно показывает его только для чтения.
 */
export function toBlocks(_filter: FilterGroup): FilterBlocks | null {
  throw new Error('not implemented')
}

/** Блоки окна → дерево фильтра `{ and: [...all, { or: any }] }`; пустой «ЛЮБОЕ» — без `or`. */
export function fromBlocks(_blocks: FilterBlocks): FilterGroup {
  throw new Error('not implemented')
}

interface DraftCondition extends ConditionDraft {
  kind: 'condition'
  key: number
}

interface DraftGroup {
  kind: 'group'
  key: number
  op: 'and' | 'or'
  items: DraftCondition[]
}

interface Draft {
  op: 'and' | 'or'
  items: (DraftCondition | DraftGroup)[]
}

let keys = 0
const nextKey = () => {
  keys += 1
  return keys
}

function newCondition(entity: ConditionEntity): DraftCondition {
  return { kind: 'condition', key: nextKey(), ...firstCondition(entity) }
}

function toDraftCondition(node: { field: string; op: DraftCondition['op']; value?: unknown }) {
  return {
    kind: 'condition',
    key: nextKey(),
    field: node.field,
    op: node.op,
    value: node.value,
  } as DraftCondition
}

/** Фильтр → черновик редактора: группы глубже второго уровня редактор раскрывает в условия. */
function toDraft(filter: FilterGroup): Draft {
  const flatten = (node: FilterNode): DraftCondition[] =>
    isFilterGroup(node) ? groupParts(node).items.flatMap(flatten) : [toDraftCondition(node)]
  const { op, items } = groupParts(filter)
  return {
    op,
    items: items.map((item) => {
      if (!isFilterGroup(item)) return toDraftCondition(item)
      const group = groupParts(item)
      return { kind: 'group', key: nextKey(), op: group.op, items: group.items.flatMap(flatten) }
    }),
  }
}

function fromDraft(draft: Draft): FilterGroup {
  const items: FilterNode[] = draft.items.map((item) => {
    if (item.kind === 'condition') return conditionOf(item)
    const conditions = item.items.map(conditionOf)
    return item.op === 'and' ? { and: conditions } : { or: conditions }
  })
  return draft.op === 'and' ? { and: items } : { or: items }
}

/** Число условий фильтра — для кнопки «Фільтр (N)». */
export function conditionCount(filter: FilterGroup): number {
  const count = (node: FilterNode): number =>
    isFilterGroup(node) ? groupParts(node).items.reduce((sum, item) => sum + count(item), 0) : 1
  return count(filter)
}

/** Что сейчас под условиями: ничего, форма сохранения или подтверждение удаления. */
type Step = { kind: 'edit' } | { kind: 'save'; id: string | null } | { kind: 'delete' }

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
  onSave,
  onDelete,
  columns,
  preview,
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
  onApply: (filter: FilterGroup) => void
  onClose: () => void
  /**
   * Открытый сохранённый фильтр (карандаш меню «Фільтр»): без `canEdit` — только чтение и
   * «Зберегти як новий». Нет — новый фильтр.
   */
  saved?: SavedFilterResponse | null
  /** Видимости, доступные по правам (allowedVisibilities); по умолчанию — «Тільки я». */
  visibilities?: readonly SavedFilterVisibility[]
  /** Есть — кнопки «Зберегти» и «Зберегти як новий» (меню «Фільтр»); нет — только применить. */
  onSave?: (request: SaveFilterRequest) => Promise<void>
  /** «Видалити» открытого фильтра (окончательно). */
  onDelete?: (filter: SavedFilterResponse) => Promise<void>
  /**
   * Текущие столбцы списка за редактором по порядку: есть — в окне «Зберегти» галочка
   * «Зберегти вибрані стовпці з фільтром». Нет (канбан) — галочки нет.
   */
  columns?: readonly string[]
  /**
   * Запрос «Попередній перегляд» по условиям редактора (без сохранения и без смены списка):
   * есть — кнопка под условиями. Отказ — текст под кнопкой.
   */
  preview?: (filter: FilterGroup) => Promise<FilterPreview>
  /**
   * Пользователь сессии: «Автор: <имя>» нового фильтра (имя — из вариантов `owner`). У
   * сохранённого автор — его `ownerId`.
   */
  userId?: string
}) {
  const { t } = useTranslation('filters')
  const [draft, setDraft] = useState<Draft>(() => toDraft(value))
  const [invalid, setInvalid] = useState(false)
  const [step, setStep] = useState<Step>({ kind: 'edit' })
  const [failed, setFailed] = useState<string | null>(null)
  const [shown, setShown] = useState<PreviewState>({ kind: 'none' })
  const readOnly = saved !== null && !saved.canEdit
  const context = { entity, options, customFields, fieldLabels }

  function update(change: (draft: Draft) => Draft) {
    setInvalid(false)
    // Условия изменились — прежний перегляд больше не про них.
    setShown({ kind: 'none' })
    setDraft(change)
  }

  function replaceCondition(key: number, next: ConditionDraft) {
    const apply = (item: DraftCondition): DraftCondition =>
      item.key === key ? { ...item, ...next } : item
    update((current) => ({
      ...current,
      items: current.items.map((item) =>
        item.kind === 'condition' ? apply(item) : { ...item, items: item.items.map(apply) },
      ),
    }))
  }

  function removeCondition(key: number) {
    update((current) => ({
      ...current,
      items: current.items
        .filter((item) => item.key !== key)
        .map((item) =>
          item.kind === 'group'
            ? { ...item, items: item.items.filter((c) => c.key !== key) }
            : item,
        )
        .filter((item) => item.kind === 'condition' || item.items.length > 0),
    }))
  }

  /** Дерево черновика, если его принимает parseFilter; иначе — подсказка и null. */
  function checked(): FilterGroup | null {
    const parsed = parseFilter(entity, fromDraft(draft), customFields)
    if (!parsed.ok) {
      setInvalid(true)
      return null
    }
    return parsed.filter
  }

  function apply() {
    const filter = checked()
    if (filter) onApply(filter)
  }

  function startSave(id: string | null) {
    // Фильтр без права менять сохраняется копией как есть: его условия уже проверил сервер.
    if (readOnly || checked()) {
      setFailed(null)
      setStep({ kind: 'save', id })
    }
  }

  /**
   * Столбцы запроса «Зберегти» по галочке: стоит — текущие столбцы списка; снята у изменяемого
   * фильтра со столбцами — null (снять); иначе столбцы не отправляются.
   */
  function columnsOf(saveColumns: boolean | undefined, id: string | null) {
    if (!columns || saveColumns === undefined) return {}
    if (saveColumns) return { columns: [...columns] }
    return id !== null && saved?.columns ? { columns: null } : {}
  }

  async function save({ saveColumns, ...input }: SaveFilterInput) {
    if (step.kind !== 'save' || !onSave) return
    const conditions = readOnly && saved ? saved.conditions : checked()
    if (!conditions) return
    await onSave({ id: step.id, ...input, conditions, ...columnsOf(saveColumns, step.id) })
    setStep({ kind: 'edit' })
  }

  /** «Попередній перегляд»: условия редактора (или открытого фильтра без права менять). */
  async function showPreview() {
    if (!preview) return
    const conditions = readOnly && saved ? saved.conditions : checked()
    if (!conditions) return
    setShown({ kind: 'loading' })
    try {
      setShown({ kind: 'shown', preview: await preview(conditions) })
    } catch {
      setShown({ kind: 'failed' })
    }
  }

  async function remove() {
    if (!saved || !onDelete) return
    try {
      await onDelete(saved)
      setStep({ kind: 'edit' })
    } catch {
      setFailed(t('editor.deleteFailed'))
    }
  }

  const row = (condition: DraftCondition) => (
    <ConditionRow
      key={condition.key}
      {...context}
      condition={condition}
      readOnly={readOnly}
      onChange={(next) => replaceCondition(condition.key, next)}
      onRemove={() => removeCondition(condition.key)}
    />
  )

  const matchSelect = (op: 'and' | 'or', onChange: (op: 'and' | 'or') => void) => (
    <Field label={t('editor.match')}>
      <Select
        size="sm"
        value={op}
        disabled={readOnly}
        onChange={(event) => onChange(event.target.value as 'and' | 'or')}
      >
        <option value="and">{t('editor.and')}</option>
        <option value="or">{t('editor.or')}</option>
      </Select>
    </Field>
  )

  const canSave = Boolean(onSave) && !readOnly
  // «Попередній перегляд» — ссылка слева в подвале, а не ещё одна кнопка ряда (тикет
  // crm-pipedrive-look/49); результат — в теле панели.
  const previewLink = preview && (
    <Button
      variant="quiet"
      className="ui-dialog__foot-start"
      disabled={shown.kind === 'loading'}
      onClick={() => void showPreview()}
    >
      {t('editor.preview')}
    </Button>
  )
  const footer = onSave ? (
    <>
      {previewLink}
      {saved && onDelete && saved.canEdit && (
        <Button variant="quiet" onClick={() => setStep({ kind: 'delete' })}>
          {t('editor.delete')}
        </Button>
      )}
      {saved && (
        <Button variant="secondary" onClick={() => startSave(null)}>
          {t('editor.saveAsNew')}
        </Button>
      )}
      {canSave && (
        <Button variant="secondary" onClick={() => startSave(saved?.id ?? null)}>
          {t('editor.save')}
        </Button>
      )}
      {!readOnly && (
        <Button variant="primary" onClick={apply}>
          {t('editor.apply')}
        </Button>
      )}
    </>
  ) : (
    <>
      {previewLink}
      <Button
        variant="quiet"
        onClick={() => {
          setDraft({ op: 'and', items: [] })
          onApply({ and: [] })
        }}
      >
        {t('editor.clear')}
      </Button>
      <Button variant="primary" onClick={apply}>
        {t('editor.apply')}
      </Button>
    </>
  )

  return (
    <SidePanel
      open={open}
      onClose={onClose}
      className="filter-panel"
      title={saved ? saved.name : t('editor.title')}
      footer={footer}
    >
      <div className="filter-editor">
        {readOnly && <Notice kind="status">{t('editor.readOnly')}</Notice>}
        {matchSelect(draft.op, (op) => update((current) => ({ ...current, op })))}
        {draft.items.map((item) =>
          item.kind === 'condition' ? (
            row(item)
          ) : (
            <section key={item.key} className="filter-group" aria-label={t('editor.group')}>
              {matchSelect(item.op, (op) =>
                update((current) => ({
                  ...current,
                  items: current.items.map((other) =>
                    other.key === item.key && other.kind === 'group' ? { ...other, op } : other,
                  ),
                })),
              )}
              {item.items.map(row)}
              {!readOnly && (
                <div className="filter-editor__actions">
                  <Button
                    size="sm"
                    onClick={() =>
                      update((current) => ({
                        ...current,
                        items: current.items.map((other) =>
                          other.key === item.key && other.kind === 'group'
                            ? { ...other, items: [...other.items, newCondition(entity)] }
                            : other,
                        ),
                      }))
                    }
                  >
                    {t('editor.addCondition')}
                  </Button>
                  <Button
                    size="sm"
                    variant="quiet"
                    onClick={() =>
                      update((current) => ({
                        ...current,
                        items: current.items.filter((other) => other.key !== item.key),
                      }))
                    }
                  >
                    {t('editor.removeGroup')}
                  </Button>
                </div>
              )}
            </section>
          ),
        )}
        {!readOnly && (
          <div className="filter-editor__actions">
            <Button
              size="sm"
              onClick={() =>
                update((current) => ({
                  ...current,
                  items: [...current.items, newCondition(entity)],
                }))
              }
            >
              {t('editor.addCondition')}
            </Button>
            <Button
              size="sm"
              onClick={() =>
                update((current) => ({
                  ...current,
                  items: [
                    ...current.items,
                    { kind: 'group', key: nextKey(), op: 'and', items: [newCondition(entity)] },
                  ],
                }))
              }
            >
              {t('editor.addGroup')}
            </Button>
          </div>
        )}
        {shown.kind === 'loading' && <p role="status">{t('preview.loading')}</p>}
        {shown.kind === 'failed' && <Notice kind="alert">{t('preview.failed')}</Notice>}
        {shown.kind === 'shown' && <PreviewTable entity={entity} preview={shown.preview} />}
        {invalid && <Notice kind="alert">{t('editor.invalid')}</Notice>}
        {step.kind === 'save' && (
          <SaveFilterForm
            initialName={saved?.name ?? ''}
            initialVisibility={
              step.id !== null && saved ? saved.visibility : (visibilities[0] ?? 'personal')
            }
            visibilities={visibilities}
            {...(columns ? { saveColumns: Boolean(saved?.columns) } : {})}
            onSubmit={save}
            onCancel={() => setStep({ kind: 'edit' })}
          />
        )}
        {step.kind === 'delete' && saved && (
          <section
            className="filter-editor__confirm"
            aria-label={t('editor.deleteConfirm', { name: saved.name })}
          >
            <p>{t('editor.deleteConfirm', { name: saved.name })}</p>
            <div className="filter-editor__actions">
              <Button variant="danger" size="sm" onClick={() => void remove()}>
                {t('editor.delete')}
              </Button>
              <Button variant="quiet" size="sm" onClick={() => setStep({ kind: 'edit' })}>
                {t('editor.cancel')}
              </Button>
            </div>
          </section>
        )}
        {failed && <Notice kind="alert">{failed}</Notice>}
      </div>
    </SidePanel>
  )
}

/** Первые записи «Попередній перегляд» и их число по условиям редактора. */
function PreviewTable({ entity, preview }: { entity: ConditionEntity; preview: FilterPreview }) {
  const { t } = useTranslation('filters')
  const count = t(`preview.count.${entity}`, { count: preview.count })
  return (
    <section className="filter-preview" aria-label={t('editor.preview')}>
      <p>{preview.approximate ? `≈ ${count}` : count}</p>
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
