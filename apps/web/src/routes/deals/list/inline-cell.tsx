import type { FieldDefinitionSummary, PipelineSummary, ProjectAccess } from '@alpi/shared'
import type { ReactNode } from 'react'
import type { FieldDraft } from '../../../components/custom-fields/field-values.ts'
import type { DealRow, ListOwner, ListsApi, RelatedFieldDefinition } from './lists-api.ts'

// Правка значения прямо в ячейке списка сделок (тикет crm-pipedrive-look/17, как таблица
// Pipedrive — pipedrive-screens.md §2.4): при наведении и фокусе на ячейку изменяемого поля —
// рамка акцентного цвета и карандаш; нажатие на ячейку или Enter на карандаше открывает редактор
// поля в ячейке; Enter или уход фокуса сохраняет, Escape отменяет. Редакторы — те же, что в
// карточке сделки. Без права менять сделку, контакт, организацию или группу поля карандаша нет.

/** Редактор поля в ячейке: черновик из значения строки, поле ввода и сохранение. */
export interface CellEditor {
  /** Черновик при открытии — значение строки. */
  initial: FieldDraft
  /** Поле ввода в ячейке; черновик держит InlineCell. */
  input: (draft: FieldDraft, set: (draft: FieldDraft) => void) => ReactNode
  /**
   * Сохранить черновик (не равный `initial`). Отказ — исключение: ячейка закрывается с прежним
   * значением, текст отказа — в live-области списка (`onFailed`).
   */
  save: (draft: FieldDraft) => Promise<void>
}

/** Черновик не прошёл проверку: текст для live-области. */
export class CellInvalid extends Error {}

/** Ячейка с правкой на месте: значение `children`, карандаш и редактор `editor`. */
export function InlineCell(_props: {
  /** Подпись поля — имя редактора и кнопки «Змінити «…»». */
  label: string
  editor: CellEditor
  /** Отказ сохранения: значение вернулось, текст — в live-область списка. */
  onFailed: (error: unknown) => void
  children: ReactNode
}): ReactNode {
  throw new Error('not implemented')
}

/** Правка ячеек списка сделок: ячейка колонки и окно «Заповніть поля…» смены этапа. */
export interface DealInlineEdit {
  /** Ячейка колонки `key`: значение с правкой, если поле правится этой ролью, иначе как есть. */
  cell: (key: string, row: DealRow, shown: ReactNode) => ReactNode
  /** Окно обязательных полей этапа; null — закрыто. */
  dialog: ReactNode
}

export function useDealInlineEdit(_options: {
  /** Только список сделок: у контактов и организаций — своя правка (тикет 18). */
  enabled: boolean
  api: ListsApi
  projectId: string
  /** Права роли; нет — ещё не загружены, ничего не правится. */
  access: ProjectAccess | undefined
  /** Свои поля сделки, видимые роли. */
  fields: readonly FieldDefinitionSummary[]
  /** Свои поля основного контакта и организации — колонки тикета 16. */
  relatedFields: readonly (RelatedFieldDefinition & { via: 'contact' | 'organization' })[]
  pipelines: readonly PipelineSummary[]
  /** Кому можно передать сделку (`/deals/owners`); они же — участники для поля «користувач». */
  owners: readonly ListOwner[]
  /** Подпись колонки — подпись редактора. */
  columnLabel: (key: string) => string
  /** Текст отказа — в live-область списка. */
  onFailed: (text: string) => void
}): DealInlineEdit {
  throw new Error('not implemented')
}
