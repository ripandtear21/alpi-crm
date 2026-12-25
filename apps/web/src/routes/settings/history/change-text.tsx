import {
  type FieldEntity,
  formatPhone,
  type UndoPreviewField,
  type ValueListKey,
} from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { fieldsQueryKey } from '../../../components/custom-fields/custom-field-groups.tsx'
import { useCustomFieldsApi } from '../../../components/custom-fields/custom-fields-api.tsx'
import { projectQueryKey } from '../../../components/project-switcher/current-project.tsx'
import { rawValue } from '../../../components/timeline/raw-value.ts'
import { useValueList } from '../../../components/value-lists/value-lists-api.tsx'
import { useFormat, useProjectFormat, useZones } from '../../../format/format-provider.tsx'
import { useZoneText } from '../../../format/zone-mark.tsx'
import { ownClock, typedInstant } from '../../../format/zones.ts'
import { formatCustomValue } from '../../deals/list/custom-values.ts'
import { useHistoryApi } from './history-api.tsx'

// «Було — стане» в предпросмотре отмены изменений ключа API (тикеты crm-history/15, 16). Значения
// приходят как в ответах API; показываются так же, как на экранах записи: телефоны, даты и числа — в
// формате проекта, id организации, ответственного, варианта списка — названием. Название, которого
// смотрящему не дали, — нейтральный текст, а не id.

export const CUSTOM = 'custom.'

/** Дата задачи и её время — отдельные поля: где искать вторую половину. */
const TIMES_OF = { startDate: ['startTime'], endDate: ['endTime', 'startTime'] }
const DATE_OF = { startTime: 'startDate', endTime: 'endDate' }

type Side = 'from' | 'to'
type FieldChange = Pick<UndoPreviewField, 'field'> & Partial<Pick<UndoPreviewField, 'change'>>

interface ChangeProps {
  projectId: string
  item: Pick<UndoPreviewField, 'entityType' | 'change'> & { field: string | null }
  /** Строки той же записи: дата задачи для подписи её времени и наоборот. */
  record: readonly FieldChange[]
  /** Имя участника по id. */
  name: (id: string | null) => string | null
}

interface Values {
  from: unknown
  to: unknown
}

const isEmpty = (value: unknown) =>
  value === null || value === undefined || value === '' || (Array.isArray(value) && !value.length)

/** Пробелы номера — неразрывные: номер не переносится посередине (как ui/phone-number.tsx). */
const phone = (value: unknown) => formatPhone(String(value)).replaceAll(' ', ' ')

/** «було — стане»; `change` null — значений смотрящему не показывают. */
export function ChangeText({ projectId, item, record, name }: ChangeProps) {
  const { t } = useTranslation(['history', 'timeline', 'deal-card', 'settings'])
  const format = useFormat()
  const projectFormat = useProjectFormat()
  const zoneText = useZoneText()
  const zones = useZones()
  // Выигрыш, проигрыш и время задачи — часами проекта, с подписью (тикет crm-build/35): дата задачи
  // приходит отдельным полем, а если она не менялась — не приходит вовсе. Сдвиг летом и зимой
  // разный, поэтому без даты (`at` — null) подпись словами.
  const inProject = (value: string, at: Date | null) => {
    if (at !== null) return `${value} ${zoneText('project', at)}`.trimEnd()
    return ownClock(zones) ? t('dialog.projectTime', { value }) : value
  }
  const half = (name: string, side: Side) => {
    const value = record.find((row) => row.field === name)?.change?.[side]
    return typeof value === 'string' ? value : ''
  }
  const { change } = item
  const field = item.field ?? ''
  if (change === null) return t('dialog.changeHidden')
  if (field.startsWith(CUSTOM)) {
    return (
      <CustomChange
        projectId={projectId}
        entity={item.entityType as FieldEntity}
        code={field.slice(CUSTOM.length)}
        change={change}
        name={name}
      />
    )
  }
  // Имени контакта предпросмотр не присылает: «інший контакт», а не id (тикет crm-deals/20).
  if (field === 'primaryContactId')
    return <Change change={change} text={() => t('timeline:values.contact')} />
  if (field === 'organizationId')
    return <OrganizationChange projectId={projectId} change={change} />
  if (field === 'result' || field === 'language') {
    const list = field === 'result' ? 'taskResults' : 'contactLanguages'
    return <ListChange projectId={projectId} change={change} list={list} />
  }
  const text = (value: unknown, side: Side): string => {
    // Имён участников предпросмотр не присылает: сколько их и какие у них роли.
    if (field === 'participants' && Array.isArray(value)) {
      const roles = value.flatMap((p: { role: string | null }) => (p.role ? [`«${p.role}»`] : []))
      const total = t('dialog.participants', { total: value.length })
      return roles.length === 0 ? total : `${total} (${roles.join(', ')})`
    }
    if (Array.isArray(value)) {
      return value.map((key) => (field === 'phones' ? phone(key) : String(key))).join(', ')
    }
    if (typeof value === 'number') return format.formatNumber(value, { maximumFractionDigits: 2 })
    if (field === 'expectedCloseDate' || field === 'birthday')
      return format.formatDate(String(value))
    if (field === 'startDate' || field === 'endDate') {
      const date = format.formatDate(String(value))
      const time = TIMES_OF[field].map((name) => half(name, side)).find((found) => found !== '')
      // Времени нет или в предпросмотре его не видно: день задачи на день — у всех один.
      return time ? inProject(date, typedInstant(`${value}T${time}`, zones.project)) : date
    }
    if (field === 'startTime' || field === 'endTime') {
      const at = typedInstant(`${half(DATE_OF[field], side)}T${value}`, zones.project)
      return inProject(format.formatTime(String(value)), at)
    }
    if (field === 'wonAt' || field === 'lostAt')
      return inProject(projectFormat.formatDateTime(String(value)), new Date(String(value)))
    if (['createdAt', 'doneAt', 'archivedAt'].includes(field))
      return format.formatDateTime(String(value))
    // Название причины проигрыша предпросмотр не присылает.
    if (field === 'lostReasonId') return t('timeline:values.lostReason')
    if (field === 'status')
      return t(`deal-card:status.${value}` as 'deal-card:status.open', {
        defaultValue: String(value),
      })
    if (field === 'color')
      return t(`settings:labels.colors.${value}` as 'settings:labels.colors.green', {
        defaultValue: String(value),
      })
    if (field === 'ownerId') return name(String(value)) ?? t('dialog.laterWho.unknown')
    return `«${String(value)}»`
  }
  return <Change change={change} text={text} />
}

function Change({
  change,
  text,
}: {
  change: Values
  text: (value: unknown, side: Side) => string
}) {
  const { t } = useTranslation('history')
  const shown = (side: Side) =>
    isEmpty(change[side]) ? t('dialog.emptyValue') : text(change[side], side)
  return t('dialog.change', { from: shown('from'), to: shown('to') })
}

/** Результат задачи и язык контакта — названиями из справочника проекта (тикет crm-tasks/19). */
function ListChange({
  projectId,
  change,
  list,
}: {
  projectId: string
  change: Values
  list: ValueListKey
}) {
  const values = useValueList(projectId, list)
  return <Change change={change} text={(code) => `«${values.name(String(code))}»`} />
}

/** Организации сделки — названиями; закрытая, удалённая или в корзине — «інша організація». */
function OrganizationChange({ projectId, change }: { projectId: string; change: Values }) {
  const { t } = useTranslation('timeline')
  const names = {
    from: useOrganizationName(projectId, change.from),
    to: useOrganizationName(projectId, change.to),
  }
  return (
    <Change
      change={change}
      text={(id) => {
        const { pending, name } = id === change.from ? names.from : names.to
        if (pending) return '…'
        return name === null ? t('values.organization') : `«${name}»`
      }}
    />
  )
}

function useOrganizationName(projectId: string, id: unknown) {
  const api = useHistoryApi()
  const known = typeof id === 'string'
  const organization = useQuery({
    queryKey: projectQueryKey(projectId, 'undo-organization', id),
    queryFn: () => api.organization(projectId, String(id)),
    enabled: known,
    retry: false,
  })
  return {
    pending: known && organization.isPending,
    name: organization.isSuccess ? organization.data.name : null,
  }
}

/** Своё поле — по его описанию из настроек (тот же запрос, что у названия поля в строке). */
function CustomChange({
  projectId,
  entity,
  code,
  change,
  name,
}: {
  projectId: string
  entity: FieldEntity
  code: string
  change: Values
  name: (id: string | null) => string | null
}) {
  const { t, i18n } = useTranslation(['history', 'timeline', 'deal-card'])
  const api = useCustomFieldsApi()
  const formatter = useFormat()
  const fields = useQuery({
    queryKey: fieldsQueryKey(projectId, entity),
    queryFn: () => api.fields(projectId, entity),
    retry: false,
  })
  const field = fields.data?.find((item) => item.code === code)
  const text = (value: unknown): string => {
    if (fields.isPending) return '…'
    if (!field) return rawValue(value)
    const users = new Map(
      typeof value === 'string' ? [[value, name(value) ?? t('dialog.laterWho.unknown')]] : [],
    )
    const shown = formatCustomValue(field, value, {
      language: i18n.language,
      formatter,
      users,
      yes: t('timeline:values.yes'),
      no: t('timeline:values.no'),
    })
    if (shown === '') return t('deal-card:changes.unknown')
    return shown === value ? `«${shown}»` : shown
  }
  return <Change change={change} text={text} />
}
