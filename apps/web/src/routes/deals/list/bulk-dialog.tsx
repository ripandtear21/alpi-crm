import type { FilterGroup, RolePermissions } from '@alpi/shared'
import { can, hasStandalone } from '@alpi/shared'
import type { ComponentType } from 'react'
import {
  projectHref,
  useProjectCode,
} from '../../../components/project-switcher/current-project.tsx'
import {
  AmountForm,
  type BulkFormProps,
  type BulkSources,
  CloseDateForm,
  FieldForm,
  LabelForm,
  LoseForm,
  MoveForm,
  OwnerForm,
  PlainForm,
  StageForm,
  TaskTemplateForm,
  WinForm,
} from './bulk-forms.tsx'
import { type BulkApi, BulkWindow } from './bulk-window.tsx'

// Массова дія над вибраними угодами або над усім результатом фільтра (тикет crm-deals/12). Вікно,
// прогрес, підсумок і скасування — bulk-window.tsx; тут дії з угодами, їхні форми та права. Кнопки
// дій без права приховані; перевіряє кожен запит усе одно сервер.

/** Дії в порядку списку та форми їхніх даних. */
const FORMS = {
  'deals.archive': PlainForm,
  'deals.unarchive': PlainForm,
  'deals.assign': OwnerForm,
  'deals.stage': StageForm,
  'deals.move': MoveForm,
  'deals.win': WinForm,
  'deals.lose': LoseForm,
  'deals.reopen': PlainForm,
  'deals.label_add': LabelForm,
  'deals.label_remove': LabelForm,
  'deals.field': FieldForm,
  'deals.amount': AmountForm,
  'deals.close_date': CloseDateForm,
  'deals.task': TaskTemplateForm,
  'deals.trash': PlainForm,
} satisfies Record<string, ComponentType<BulkFormProps>>

export type BulkActionCode = keyof typeof FORMS
export const BULK_ACTIONS = Object.keys(FORMS) as BulkActionCode[]

/** Дії, доступні правам: «масові операції» плюс право самої дії. */
export function allowedBulkActions(permissions: RolePermissions): BulkActionCode[] {
  if (!hasStandalone(permissions, 'bulk_operations')) return []
  return BULK_ACTIONS.filter((action) => {
    if (action === 'deals.trash') return can(permissions, 'deals', 'delete')
    if (action === 'deals.task') return can(permissions, 'tasks', 'create')
    if (action === 'deals.assign') {
      return can(permissions, 'deals', 'edit') && hasStandalone(permissions, 'transfer_deals')
    }
    return can(permissions, 'deals', 'edit')
  })
}

export function BulkDialog({
  api,
  projectId,
  selection,
  total,
  actions,
  sources,
  onClose,
  onFinished,
}: {
  api: BulkApi
  projectId: string
  selection: { ids: string[] } | { filter: FilterGroup }
  /** Скільки записів вибрано, текстом: за фільтром — лічильник списку («10 000+»). */
  total: string
  actions: BulkActionCode[]
  sources: BulkSources
  onClose: (launched: boolean) => void
  onFinished: () => void
}) {
  const code = useProjectCode()
  return (
    <BulkWindow
      api={api}
      projectId={projectId}
      selection={selection}
      total={total}
      actions={actions}
      forms={FORMS}
      sources={sources}
      recordHref={(id) => projectHref(code, `/deals/${id}`)}
      onClose={onClose}
      onFinished={onFinished}
    />
  )
}
