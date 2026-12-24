import { can } from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { type KeyboardEvent, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ContactFormDialog, contactName } from '../../../components/contact-form/contact-form.tsx'
import { useCreateWindow } from '../../../components/create-window/create-window.tsx'
import { useContactsApi } from '../../../components/organization-form/contacts-api-context.tsx'
import { projectQueryKey } from '../../../components/project-switcher/current-project.tsx'
import { Button } from '../../../ui/button.tsx'
import { Combobox, type ComboboxOption } from '../../../ui/combobox.tsx'
import { Dialog } from '../../../ui/dialog.tsx'
import { useSearchReady } from '../../../use-settled.ts'
import type { DealCardModel } from './deal-card-page.tsx'
import { ActionError } from './deal-errors.tsx'

// Основной контакт сделки (тикет crm-deals/21): поставить, заменить и убрать в блоке «Контакт»
// карточки. Контакт находят поиском или создают тем же окном, что в списке контактов. Сделка без
// контакта — обычная: блок говорит об этом и предлагает его добавить.

/** Контакт создан, а в сделку ещё не попал: повтор только ставит его, второго не создаёт. */
interface Created {
  id: string
  name: string
}

/** Поиск контакта для сделки, «Новий контакт» и «Скасувати»; `onDone` — поставлен или отмена. */
export function ContactPicker({
  card,
  search,
  onDone,
}: {
  card: DealCardModel
  search: (query: string) => Promise<ComboboxOption[]>
  onDone: () => void
}) {
  const { t } = useTranslation('deal-card')
  const { api, projectId, deal, permissions } = card
  const contactsApi = useContactsApi()
  const { show, own } = useCreateWindow()
  const [query, setQuery] = useState('')
  const [error, setError] = useState<unknown>(null)
  const [created, setCreated] = useState<Created | null>(null)
  // Отказ был: «Додати до угоди» остаётся и на время повтора, иначе кнопка ушла бы вместе с фокусом.
  const [refused, setRefused] = useState(false)
  const [saving, setSaving] = useState(false)
  const text = query.trim()
  const searchReady = useSearchReady(text)
  const found = useQuery({
    queryKey: projectQueryKey(projectId, 'contacts', 'search', 'primary', text),
    queryFn: () => search(text),
    enabled: searchReady && text !== '',
    retry: false,
  })
  const boxRef = useRef<HTMLDivElement>(null)

  // Пункт меню и нажатая кнопка фокус не удерживают — он в поле поиска.
  useEffect(() => {
    boxRef.current?.querySelector('input')?.focus()
  }, [])

  const attach = async (contactId: string) => {
    if (saving) return
    setSaving(true)
    setError(null)
    const failure = await card.act(() =>
      api.update(projectId, deal.id, { primaryContactId: contactId }),
    )
    setSaving(false)
    if (failure === null) onDone()
    else {
      setError(failure)
      setRefused(true)
    }
  }

  const create = () => {
    if (saving) return
    show(
      <ContactFormDialog
        api={contactsApi}
        projectId={projectId}
        contact={null}
        permissions={permissions}
        canCreateOrganization={can(permissions, 'organizations', 'create')}
        onClose={() => show(null)}
        onSaved={(contact) => {
          show(null)
          setCreated({ id: contact.id, name: contactName(contact) })
          void attach(contact.id)
        }}
      />,
    )
  }
  // Запрос уже ушёл: отмена не остановила бы его, а отказ никто не увидел бы. Кнопки при этом не
  // отключаются: отключённая теряет фокус.
  const cancel = () => {
    if (!saving) onDone()
  }

  // Открытый список закрывается своим Escape и отмечает его; следующий закрывает поиск, а не
  // панель сделки на канбане (как в deal-organization.tsx).
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return
    event.preventDefault()
    cancel()
  }

  return (
    <>
      {/* biome-ignore lint/a11y/useSemanticElements: группа поиска и кнопок, не поле формы */}
      <div
        ref={boxRef}
        role="group"
        className="deal-card__contact-change"
        aria-label={t(deal.primaryContactId === null ? 'contact.add' : 'contact.change')}
        aria-busy={saving || undefined}
        onKeyDown={onKeyDown}
      >
        <Combobox
          records
          label={t('contact.search')}
          value={query}
          onValueChange={setQuery}
          options={(found.data ?? []).filter((option) => option.id !== deal.primaryContactId)}
          {...(found.isSuccess ? { emptyText: t('participants.notFound') } : {})}
          onSelect={(option) => void attach(option.id)}
        />
        {can(permissions, 'contacts', 'create') && (
          <Button size="sm" variant="quiet" onClick={create}>
            {t('contact.new')}
          </Button>
        )}
        <Button size="sm" variant="quiet" onClick={cancel}>
          {t('cancel')}
        </Button>
      </div>
      <ActionError error={error} />
      {created && refused && (
        <p className="deal-card__stub">
          {t('contact.createdNotAdded', { name: created.name })}{' '}
          <Button size="sm" onClick={() => void attach(created.id)}>
            {t('contact.addCreated')}
          </Button>
        </p>
      )}
      {own}
    </>
  )
}

/** Сделка без контакта: «Контакту немає» и, если роли можно (`canAdd`), «Додати контакт». */
export function NoContact({
  card,
  search,
  canAdd,
  adding,
  onAdd,
  onDone,
}: {
  card: DealCardModel
  search: (query: string) => Promise<ComboboxOption[]>
  canAdd: boolean
  /** Открыт поиск контакта. */
  adding: boolean
  onAdd: () => void
  onDone: () => void
}) {
  const { t } = useTranslation('deal-card')
  return (
    <div className="deal-card__no-contact">
      <p className="deal-card__stub">{t('contact.none')}</p>
      {adding ? (
        <ContactPicker card={card} search={search} onDone={onDone} />
      ) : (
        canAdd && (
          <Button size="sm" className="deal-card__contact-add" onClick={onAdd}>
            {t('contact.add')}
          </Button>
        )
      )}
    </div>
  )
}

/** «Прибрати контакт з угоди?»: сам контакт остаётся в CRM. */
export function DetachContactDialog({
  card,
  name,
  onClose,
  onDetached,
}: {
  card: DealCardModel
  name: string
  onClose: () => void
  onDetached: () => void
}) {
  const { t } = useTranslation('deal-card')
  const [error, setError] = useState<unknown>(null)
  const confirm = async () => {
    setError(null)
    const failure = await card.act(() =>
      card.api.update(card.projectId, card.deal.id, { primaryContactId: null }),
    )
    if (failure === null) onDetached()
    else setError(failure)
  }
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('contact.detachTitle')}
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button variant="danger" busy={card.busy} onClick={() => void confirm()}>
            {t('contact.detachSubmit')}
          </Button>
        </>
      }
    >
      <p>{t('contact.detachText', { name })}</p>
      <ActionError error={error} />
    </Dialog>
  )
}
