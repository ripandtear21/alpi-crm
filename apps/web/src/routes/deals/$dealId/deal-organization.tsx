import { can } from '@alpi/shared'
import type { UseQueryResult } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import {
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import {
  RecordLookupProvider,
  RecordPicker,
} from '../../../components/filter-menu/record-picker.tsx'
import { useContactsApi } from '../../../components/organization-form/contacts-api-context.tsx'
import { useProjectCode } from '../../../components/project-switcher/current-project.tsx'
import { Button } from '../../../ui/button.tsx'
import { DealCardApiError, type OrganizationCard } from './deal-card-api.ts'
import type { DealCardModel } from './deal-card-page.tsx'
import { ActionError } from './deal-errors.tsx'
import '../../../components/filter-menu/filter-menu.css'
import './deal-organization.css'

// Организация сделки в карточке (тикет crm-pipedrive-look/71): выбрать, сменить и снять в
// «Підсумку» и «Заповніть». Поиск — RecordPicker, как в ячейке списка сделок
// (routes/deals/list/inline-cell.tsx), запрос тот же: изменение сделки с одним `organizationId`.
// Сохраняют и отменяют кнопки, как у соседних полей карточки. Организация контакта не меняется:
// у сделки и контакта они независимы. Правка — с правом менять сделку и видеть организации.

/**
 * Правка организации одной строки: доступна ли, открыта ли. Закрытая правка возвращает фокус на
 * карандаш; если строка ушла (заполненное поле «Заповніть»), возвращать некуда.
 */
export function useOrganizationEdit(card: DealCardModel) {
  const canEdit = card.rights.edit && can(card.permissions, 'organizations', 'view')
  const [open, setOpen] = useState(false)
  const pencilRef = useRef<HTMLButtonElement>(null)
  const refocus = useRef(false)
  useEffect(() => {
    if (open || !refocus.current) return
    refocus.current = false
    pencilRef.current?.focus()
  }, [open])
  return {
    canEdit,
    open: open && canEdit,
    pencilRef,
    start: () => setOpen(true),
    close: () => {
      refocus.current = true
      setOpen(false)
    },
  }
}

/** Поиск организации, выбранная с «×» и «Зберегти» / «Скасувати». */
export function OrganizationForm({ card, onClose }: { card: DealCardModel; onClose: () => void }) {
  const { t } = useTranslation('deal-card')
  const { api, projectId, deal } = card
  const contactsApi = useContactsApi()
  // Организация на момент открытия: если её тем временем сменил коллега, «Зберегти» без своего
  // выбора не вернёт прежнюю.
  const [opened] = useState(deal.organizationId)
  const [chosen, setChosen] = useState(opened)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const formRef = useRef<HTMLFormElement>(null)
  const lookup = useMemo(
    () => ({
      searchRecords: async (project: string, _kind: string, text: string) =>
        (await contactsApi.searchOrganizations(project, text)).map(({ id, name }) => ({
          id,
          label: name,
        })),
      recordLabel: async (project: string, _kind: string, id: string) =>
        (await api.organization(project, id)).name,
    }),
    [api, contactsApi],
  )

  const searchInput = () => formRef.current?.querySelector('input') ?? null
  useEffect(() => {
    formRef.current?.querySelector('input')?.focus()
  }, [])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (saving) return
    // Текст набран, а организация не выбрана: сохранять нечего, текст остаётся в поле.
    const input = searchInput()
    if (input && input.value.trim() !== '') {
      input.focus()
      return
    }
    if (chosen === opened) {
      onClose()
      return
    }
    // Кнопка «Зберегти» на время запроса недоступна и теряет фокус — он остаётся в форме, иначе
    // Escape закрыл бы панель сделки на канбане.
    input?.focus()
    setSaving(true)
    setError(null)
    const failure = await card.act(() => api.update(projectId, deal.id, { organizationId: chosen }))
    setSaving(false)
    if (failure === null) {
      onClose()
      return
    }
    setError(failure)
    // Сделку успели удалить или слить с другой: карточка перечитывается и показывает это сама.
    if (failure instanceof DealCardApiError && failure.code === 'DEAL_NOT_FOUND') card.refresh()
  }

  // Запрос уже ушёл: отмена не остановила бы его, а отказ никто не увидел бы.
  const cancel = () => {
    if (!saving) onClose()
  }

  // Открытый список закрывается своим Escape и отмечает его; следующий закрывает правку, а не
  // панель сделки на канбане (deal-panel.tsx пропускает обработанный).
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return
    event.preventDefault()
    cancel()
  }

  const label = t('fields.organizationId')
  return (
    <form
      ref={formRef}
      className="deal-organization__form"
      aria-label={label}
      aria-busy={saving || undefined}
      noValidate
      onSubmit={submit}
      onKeyDown={onKeyDown}
    >
      <RecordLookupProvider api={lookup} projectId={projectId}>
        <RecordPicker
          kind="organization"
          value={chosen ?? ''}
          multiple={false}
          disabled={false}
          onChange={(value) => {
            if (saving) return
            setError(null)
            setChosen(typeof value === 'string' ? value : null)
            // Кнопка «×» исчезает вместе с фокусом — он остаётся в форме.
            if (value === undefined) searchInput()?.focus()
          }}
        />
      </RecordLookupProvider>
      <span className="deal-organization__actions">
        <Button type="submit" size="sm" variant="primary" busy={saving}>
          {t('save')}
        </Button>
        <Button size="sm" variant="quiet" disabled={saving} onClick={cancel}>
          {t('cancel')}
        </Button>
      </span>
      <ActionError error={error} />
    </form>
  )
}

/** Строка «Організація» в «Підсумку»: ссылка на карточку организации и карандаш. */
export function SummaryOrganization({
  card,
  organization,
}: {
  card: DealCardModel
  /** Запрос организации сделки (DealSidebar): нет доступа или удалена — отказ. */
  organization: Pick<UseQueryResult<OrganizationCard>, 'data' | 'isError'>
}) {
  const { t } = useTranslation('deal-card')
  const code = useProjectCode()
  const edit = useOrganizationEdit(card)
  if (edit.open) return <OrganizationForm card={card} onClose={edit.close} />

  const { organizationId } = card.deal
  const editLabel = t('details.edit', { field: t('fields.organizationId') })
  if (organizationId === null) {
    const empty = <span className="deal-card__empty">{t('summary.empty')}</span>
    return edit.canEdit ? (
      <button
        ref={edit.pencilRef}
        type="button"
        className="deal-card__value"
        aria-label={editLabel}
        onClick={edit.start}
      >
        {empty}
      </button>
    ) : (
      empty
    )
  }

  let shown: ReactNode = '…'
  if (organization.isError) {
    shown = <span className="deal-card__empty">{t('organization.hidden')}</span>
  } else if (organization.data) {
    shown = (
      <Link to="/p/$code/organizations/$organizationId" params={{ code, organizationId }}>
        {organization.data.name}
      </Link>
    )
  }
  return (
    <span className="deal-organization">
      {shown}
      {edit.canEdit && (
        <button
          ref={edit.pencilRef}
          type="button"
          className="deal-card__fill-edit deal-organization__edit"
          aria-label={editLabel}
          onClick={edit.start}
        >
          <span aria-hidden="true">✎</span>
        </button>
      )}
    </span>
  )
}
