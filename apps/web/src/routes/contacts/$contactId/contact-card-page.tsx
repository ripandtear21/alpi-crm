import { can } from '@alpi/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { contactName } from '../../../components/contact-form/contact-form.tsx'
import {
  type ContactRecord,
  type ContactRemoval,
  type ContactsApi,
  ContactsApiError,
  type DealsChoice,
} from '../../../components/contact-form/contacts-api.ts'
import { RecordDealsList } from '../../../components/contact-form/record-deals.tsx'
import { recordRights } from '../../../components/contact-form/record-rights.ts'
import { CopyLinkButton } from '../../../components/copy-link/copy-link-button.tsx'
import {
  CreateWindowHost,
  useCreateWindow,
} from '../../../components/create-window/create-window.tsx'
import { useDescribeCustomChange } from '../../../components/custom-fields/custom-change.tsx'
import {
  FilledOnlyToggle,
  useFilledOnly,
} from '../../../components/custom-fields/custom-field-groups.tsx'
import {
  fromPipedriveQueryKey,
  useUnaccepted,
} from '../../../components/from-pipedrive/from-pipedrive-api.tsx'
import { UnacceptedList } from '../../../components/from-pipedrive/unaccepted-list.tsx'
import {
  projectQueryKey,
  useCurrentProject,
  useProjectCode,
} from '../../../components/project-switcher/current-project.tsx'
import { OwnerField, RecordFields } from '../../../components/record-fields/record-fields.tsx'
import { Focus } from '../../../components/timeline/focus.tsx'
import { Timeline, timelineQueryKey } from '../../../components/timeline/timeline.tsx'
import type { TimelineApi } from '../../../components/timeline/timeline-api.ts'
import { NoAccess } from '../../../layout/no-access.tsx'
import { useOfflineText } from '../../../offline.ts'
import { Badge } from '../../../ui/badge.tsx'
import { Button } from '../../../ui/button.tsx'
import { Dialog } from '../../../ui/dialog.tsx'
import { Skeleton } from '../../../ui/feedback.tsx'
import { Menu, type MenuItem } from '../../../ui/menu.tsx'
import {
  Registrations,
  registrationsQueryKey,
} from '../../deals/$dealId/registrations/registrations.tsx'
import type { DealsApi } from '../../deals/deals-api.ts'
import { NewDealWindow } from '../../deals/new-deal-dialog.tsx'
import { MergeContactDialog } from '../merge/merge-dialog.tsx'
import { ContactMerges, MergedContactNotice } from '../merge/undo-merge.tsx'
import { useDescribeOrganizationChange } from './contact-changes.tsx'
import '../../../components/contact-form/record-card.css'

// Карточка контакта (тикет crm-deals/14; spec.md MVP, раздел 5.2): шапка с именем, пометкой
// «можливий дубль» и действиями; слева — телефоны (основной первым, в международном виде),
// email, язык общения, организация, группы пользовательских полей (тикет crm-fields/06) и сделки
// контакта (основной или участник, с воронкой, этапом и статусом, кнопка «+ Угода»); справа —
// лента (тикет 07) с заметками и файлами.
//
// Поля контакта правятся на месте, как в сделке (тикет crm-pipedrive-look/30,
// components/record-fields): окна «Змінити» на карточке нет.
//
// Контакт меняется только действием пользователя (ADR 0003). Контакт вне охвата, удалённый и
// несуществующий — один экран «немає доступу» без его данных: API отвечает на всё это 404.
//
// Шапка (тикет crm-pipedrive-look/56), как в Pipedrive: «Власник: имя ▾» с правкой на месте, одна
// главная кнопка «+ Угода», «Скопіювати посилання» и меню «⋯» с «Об'єднати з…» и «Видалити».
//
// Слияние (тикет crm-intake/01): «Об'єднати з…» в меню «⋯» шапки, слияния в этот контакт за 30 дней с
// «Скасувати об'єднання» слева; слитый контакт (404 CONTACT_MERGED) — страница «Контакт
// об'єднано з X» со ссылкой на оставшийся и кнопкой отката.

export interface CardUser {
  id: string
  name: string
}

export function ContactCardPage({
  api,
  deals,
  timeline,
  contactId,
  user,
}: {
  api: ContactsApi
  /** Клиент канбана: форма «+ Угода» (тикет 11). */
  deals: DealsApi
  timeline: TimelineApi
  contactId: string
  user: CardUser
}) {
  const { current } = useCurrentProject()
  if (!current) return <NoAccess />
  return (
    <CreateWindowHost key={`${current.id}|${contactId}`}>
      <ContactCardScreen
        api={api}
        deals={deals}
        timeline={timeline}
        projectId={current.id}
        contactId={contactId}
        user={user}
      />
    </CreateWindowHost>
  )
}

type OpenDialog = 'remove' | 'merge' | null

function ContactCardScreen({
  api,
  deals,
  timeline,
  projectId,
  contactId,
  user,
}: {
  api: ContactsApi
  deals: DealsApi
  timeline: TimelineApi
  projectId: string
  contactId: string
  user: CardUser
}) {
  const { t } = useTranslation('contact-card')
  const { t: tDeal } = useTranslation('deal-card')
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const code = useProjectCode()
  const [dialog, setDialog] = useState<OpenDialog>(null)
  const { show: showWindow } = useCreateWindow()
  // «Тільки заповнені» своих полей — в заголовке раздела, как в блоках сделки (тикет
  // crm-pipedrive-look/54).
  const [filledOnly, setFilledOnly] = useFilledOnly()
  const contactKey = projectQueryKey(projectId, 'contact', contactId)
  const dealsKey = projectQueryKey(projectId, 'contact-deals', contactId)
  const contact = useQuery({
    queryKey: contactKey,
    queryFn: () => api.contact(projectId, contactId),
    retry: false,
  })
  const access = useQuery({
    queryKey: projectQueryKey(projectId, 'access'),
    queryFn: () => api.access(projectId),
    retry: false,
  })
  const pipelines = useQuery({
    queryKey: projectQueryKey(projectId, 'pipelines'),
    queryFn: () => api.pipelines(projectId),
    retry: false,
  })
  const contactDeals = useQuery({
    queryKey: dealsKey,
    queryFn: () => api.contactDeals(projectId, contactId),
    enabled: contact.isSuccess,
    retry: false,
  })
  const describeCustom = useDescribeCustomChange(projectId, 'contact', access.data?.permissions)
  const describeOrganization = useDescribeOrganizationChange({
    api,
    projectId,
    permissions: access.data?.permissions,
  })

  const refreshAll = () => {
    for (const key of [
      contactKey,
      dealsKey,
      projectQueryKey(projectId, 'contact-merges', contactId),
      // Слияние и его откат переносят регистрации между контактами (тикет crm-intake/09).
      registrationsQueryKey(projectId, { kind: 'contact', id: contactId }),
      // И непринятые значения Pipedrive слитого контакта.
      fromPipedriveQueryKey(projectId, 'contacts', contactId),
    ]) {
      void queryClient.invalidateQueries({ queryKey: key })
    }
    void queryClient.invalidateQueries({
      queryKey: timelineQueryKey(projectId, 'contacts', contactId),
    })
  }

  if (contact.isError) {
    const status = contact.error instanceof ContactsApiError ? contact.error.status : 0
    if (contact.error instanceof ContactsApiError && contact.error.code === 'CONTACT_MERGED') {
      return (
        <MergedContactNotice
          contacts={api}
          projectId={projectId}
          details={contact.error.details}
          canUndo={access.data ? recordRights(access.data).contactEdit : false}
          onUndone={refreshAll}
        />
      )
    }
    if (status === 404 || status === 403) return <NoAccess />
    return (
      <p className="ui-notice" role="alert">
        {t('errors.unknown')}
      </p>
    )
  }
  if (access.isError) {
    return (
      <p className="ui-notice" role="alert">
        {t('errors.unknown')}
      </p>
    )
  }
  if (contact.isPending || access.isPending) {
    return <Skeleton lines={5} label={t('loading')} />
  }

  const record = contact.data
  const rights = recordRights(access.data)
  const name = contactName(record)
  const activePipelines = (pipelines.data ?? []).filter((p) => p.archivedAt === null)
  const [firstPipeline] = activePipelines
  const newDeal = firstPipeline && (
    <NewDealWindow
      api={deals}
      projectId={projectId}
      pipelines={activePipelines}
      pipelineId={firstPipeline.id}
      ownersQuery={{
        queryKey: projectQueryKey(projectId, 'deals', 'owners'),
        queryFn: () => deals.owners(projectId),
      }}
      userId={user.id}
      contact={{
        id: record.id,
        firstName: record.firstName,
        lastName: record.lastName,
        phones: record.phones,
      }}
      onClose={() => showWindow(null)}
      onCreated={() => {
        showWindow(null)
        void queryClient.invalidateQueries({ queryKey: dealsKey })
      }}
    />
  )
  const refreshTimeline = () =>
    queryClient.invalidateQueries({ queryKey: timelineQueryKey(projectId, 'contacts', contactId) })
  // «Об'єднати» и «Видалити» — в меню «⋯», как в Pipedrive (тикет crm-pipedrive-look/56).
  const more: MenuItem[] = []
  if (rights.contactEdit) {
    more.push({ id: 'merge', label: t('actions.merge'), onSelect: () => setDialog('merge') })
  }
  if (rights.contactDelete) {
    more.push({
      id: 'remove',
      label: t('actions.remove'),
      danger: true,
      onSelect: () => setDialog('remove'),
    })
  }

  return (
    <article className="record-card" aria-label={name}>
      <header className="record-card__head">
        <div className="record-card__title-wrap">
          <h1 className="record-card__title">{name}</h1>
          {record.possibleDuplicate && (
            <span title={t('duplicateHint')}>
              <Badge tone="ask">{t('duplicate')}</Badge>
            </span>
          )}
        </div>
        <div className="record-card__actions">
          <OwnerField
            projectId={projectId}
            entity="contact"
            permissions={access.data.permissions}
            ownerId={record.ownerId ?? null}
            user={{ userId: user.id, name: user.name, disabled: false }}
            canEdit={rights.contactEdit}
            save={async (ownerId) => {
              const saved = await api.updateContact(projectId, record.id, { ownerId })
              queryClient.setQueryData(contactKey, saved)
              // Новый владелец меняет и видимость (тикет crm-deals/30): контакт мог закрыться.
              void queryClient.invalidateQueries({ queryKey: contactKey })
              void refreshTimeline()
            }}
          />
          {rights.dealCreate && newDeal && (
            <Button variant="primary" size="sm" onClick={() => showWindow(newDeal)}>
              {t('actions.newDeal')}
            </Button>
          )}
          <CopyLinkButton />
          {more.length > 0 && (
            <Menu
              label={t('actions.more')}
              icon={<span aria-hidden="true">⋯</span>}
              items={more}
              size="sm"
              align="end"
            />
          )}
        </div>
      </header>
      <div className="record-card__body">
        <aside className="record-card__side" aria-label={t('side.label')}>
          <section className="record-card__block" aria-labelledby="contact-details">
            <div className="record-card__block-head">
              <h2 id="contact-details" className="record-card__block-title">
                {t('side.details')}
              </h2>
              <FilledOnlyToggle on={filledOnly} onChange={setFilledOnly} />
            </div>
            <RecordFields
              api={api}
              projectId={projectId}
              contact={record}
              user={{ userId: user.id, name: user.name, disabled: false }}
              permissions={access.data.permissions}
              filledOnly={filledOnly}
              onSaved={(saved) => {
                queryClient.setQueryData(contactKey, saved)
                void refreshTimeline()
              }}
            />
          </section>
          <section className="record-card__block" aria-labelledby="contact-deals">
            <h2 id="contact-deals" className="record-card__block-head">
              {t('deals.title')}
            </h2>
            <RecordDealsList
              deals={contactDeals.data}
              pipelines={pipelines.data ?? []}
              contactId={record.id}
              failed={contactDeals.isError}
            />
            {/* Владелец видит контакт без чужих сделок, задач и заявок (тикет crm-deals/30):
                карточка говорит, что они есть, без чисел и названий. */}
            {record.hasHiddenRecords && <p className="record-card__stub">{t('hiddenRecords')}</p>}
          </section>
          {/* Регистрации по всем сделкам контакта (тикет crm-intake/09): видны тому, кто видит
              сделки. */}
          {can(access.data.permissions, 'deals', 'view') && (
            <section className="record-card__block" aria-labelledby="contact-registrations">
              <h2 id="contact-registrations" className="record-card__block-head">
                {tDeal('registrations.title')}
              </h2>
              <Registrations projectId={projectId} owner={{ kind: 'contact', id: record.id }} />
            </section>
          )}
          <ContactMerges
            projectId={projectId}
            contactId={record.id}
            canUndo={rights.contactEdit}
            onUndone={refreshAll}
          />
          <FromPipedrive projectId={projectId} contact={record} />
        </aside>
        <div className="record-card__main">
          <Timeline
            api={timeline}
            projectId={projectId}
            entity="contacts"
            id={contactId}
            currentUserId={user.id}
            currentUserName={user.name}
            permissions={access.data.permissions}
            canWrite={rights.contactEdit}
            canDeleteOthers={rights.contactDelete}
            describeChange={(change) => describeCustom(change) ?? describeOrganization(change)}
            focus={
              <Focus
                api={timeline}
                projectId={projectId}
                entity="contacts"
                id={contactId}
                currentUserId={user.id}
                permissions={access.data.permissions}
              />
            }
          />
        </div>
      </div>
      {dialog === 'remove' && (
        <RemoveContactDialog
          api={api}
          projectId={projectId}
          contact={record}
          onClose={() => setDialog(null)}
          onRemoved={() => {
            queryClient.removeQueries({ queryKey: contactKey })
            void navigate({ to: '/p/$code/contacts', params: { code } })
          }}
        />
      )}
      {dialog === 'merge' && (
        <MergeContactDialog
          contacts={api}
          projectId={projectId}
          contact={record}
          onClose={() => setDialog(null)}
          onMerged={(survivorId) => {
            setDialog(null)
            if (survivorId === record.id) {
              refreshAll()
            } else {
              queryClient.removeQueries({ queryKey: contactKey })
              void navigate({
                to: '/p/$code/contacts/$contactId',
                params: { code, contactId: survivorId },
              })
            }
          }}
        />
      )}
    </article>
  )
}

/** Сделки и варианты из отказа 409 CONTACT_HAS_DEALS. */
function readAsked(details: Record<string, unknown>): Pick<ContactRemoval, 'deals' | 'choices'> {
  const list = Array.isArray(details.deals) ? details.deals : []
  const choices = Array.isArray(details.choices) ? details.choices : []
  return {
    deals: list.flatMap((item: unknown) => {
      const { id, title } = (item ?? {}) as Record<string, unknown>
      return typeof id === 'string' && typeof title === 'string' ? [{ id, title }] : []
    }),
    choices: (['keep', 'trash'] as const).filter((choice) => choices.includes(choice)),
  }
}

/**
 * Данные персоны Pipedrive, которым в CRM нет поля (тикет crm-deals/23), и значения, которые CRM не приняла
 * (тикет crm-pipedrive-sync/45): только показ. Метки контакта — нейтральные плашки: с цветными метками
 * сделок они не связаны.
 */
function FromPipedrive({ projectId, contact }: { projectId: string; contact: ContactRecord }) {
  const { t } = useTranslation('contact-card')
  const { t: tBlock } = useTranslation('from-pipedrive')
  const left = useUnaccepted(projectId, 'contacts', contact.id)
  const info = contact.fromPipedrive
  if (!info && left.none) return null
  return (
    <section className="record-card__block" aria-labelledby="contact-from-pipedrive">
      <h2 id="contact-from-pipedrive" className="record-card__block-head">
        {tBlock('title')}
      </h2>
      {info && (
        <dl className="record-card__rows">
          {info.labels.length > 0 && (
            <div className="record-card__row">
              <dt>{t('fromPipedrive.labels')}</dt>
              <dd className="record-card__badges">
                {info.labels.map((label) => (
                  <Badge key={label}>{label}</Badge>
                ))}
              </dd>
            </div>
          )}
          {info.messengers.map(({ label, value }) => (
            <div key={`${label}:${value}`} className="record-card__row">
              <dt>{label ?? t('fromPipedrive.messenger')}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
      <UnacceptedList of={left} />
    </section>
  )
}

/**
 * Удаление контакта в корзину (тикет crm-deals/21). Что станет со сделками, где он основной,
 * выбирает пользователь: остаются без контакта (по умолчанию) или уходят в корзину вместе с ним;
 * варианта, на который у роли нет права, в окне нет. Список сделок, варианты и число заявок — от
 * сервера при открытии окна. Удаление со сделками подтверждает ровно показанный список: он сменился —
 * 409 CONTACT_HAS_DEALS с новым, его надо подтвердить ещё раз.
 */
function RemoveContactDialog({
  api,
  projectId,
  contact,
  onClose,
  onRemoved,
}: {
  api: ContactsApi
  projectId: string
  contact: ContactRecord
  onClose: () => void
  onRemoved: () => void
}) {
  const { t } = useTranslation('contact-card')
  const offlineText = useOfflineText()
  const queryClient = useQueryClient()
  const groupName = useId()
  const removalKey = projectQueryKey(projectId, 'contact-removal', contact.id)
  // gcTime 0: окно открыли снова — спрашиваем заново, а не показываем прежний список. В открытом
  // окне список сам не меняется (staleTime): новый приходит отказом 409, с пояснением.
  const removal = useQuery({
    queryKey: removalKey,
    queryFn: () => api.contactRemoval(projectId, contact.id),
    retry: false,
    gcTime: 0,
    staleTime: Number.POSITIVE_INFINITY,
  })
  const [picked, setPicked] = useState<DealsChoice>('keep')
  const [changed, setChanged] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const errorText = (failure: unknown) => {
    const code = failure instanceof ContactsApiError ? failure.code : ''
    return offlineText(failure) ?? t(`errors.${code}`, { defaultValue: t('errors.unknown') })
  }

  const { deals, choices, registrations, registrationsHidden } = removal.data ?? {
    deals: [],
    choices: [],
    registrations: 0,
    registrationsHidden: false,
  }
  // Выбранное недоступно — единственный доступный вариант.
  const choice = choices.includes(picked) ? picked : choices[0]
  const withDeals = deals.length > 0 && choice === 'trash'

  async function confirm() {
    setError(null)
    setSending(true)
    try {
      await api.removeContact(
        projectId,
        contact.id,
        deals.length === 0
          ? null
          : withDeals
            ? { deals: 'trash', confirm: deals.map((deal) => deal.id) }
            : { deals: 'keep' },
      )
      onRemoved()
    } catch (failure) {
      if (failure instanceof ContactsApiError && failure.code === 'CONTACT_HAS_DEALS') {
        const asked = readAsked(failure.details)
        queryClient.setQueryData<ContactRemoval>(
          removalKey,
          (current) => current && { ...current, ...asked },
        )
        setChanged(true)
      } else setError(errorText(failure))
    } finally {
      setSending(false)
    }
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('remove.title')}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button
            variant="danger"
            busy={sending}
            disabled={!removal.isSuccess}
            onClick={() => void confirm()}
          >
            {withDeals ? t('remove.submitWithDeals') : t('remove.submit')}
          </Button>
        </>
      }
    >
      <p>{t('remove.text', { name: contactName(contact) })}</p>
      {removal.isPending && <Skeleton lines={2} label={t('loading')} />}
      {removal.isError && (
        <p className="ui-notice" role="alert">
          {errorText(removal.error)}
        </p>
      )}
      {deals.length > 0 && (
        <>
          <fieldset className="record-card__choice">
            <legend>{t('remove.deals', { count: deals.length })}</legend>
            {choices.map((item) => (
              <label key={item} className="ui-check">
                <input
                  type="radio"
                  name={groupName}
                  checked={item === choice}
                  onChange={() => setPicked(item)}
                />
                <span>{t(`remove.choices.${item}`)}</span>
              </label>
            ))}
          </fieldset>
          <ul className="record-card__deps" aria-label={t('remove.dealsList')}>
            {deals.map((deal) => (
              <li key={deal.id}>{deal.title}</li>
            ))}
          </ul>
        </>
      )}
      {registrations > 0 && <p>{t('remove.registrations', { count: registrations })}</p>}
      {registrationsHidden && <p>{t('remove.registrationsHidden')}</p>}
      {changed && (
        <p className="ui-notice" role="status">
          {t('remove.changed')}
        </p>
      )}
      {error && (
        <p className="ui-notice" role="alert">
          {error}
        </p>
      )}
    </Dialog>
  )
}
