import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Fragment, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { contactName } from '../../../components/contact-form/contact-form.tsx'
import type { ContactRecord, ContactsApi } from '../../../components/contact-form/contacts-api.ts'
import { useCustomFieldName } from '../../../components/merge/custom-field-name.ts'
import { useMergeErrorText } from '../../../components/merge/undo-merge.tsx'
import { contactHint } from '../../../components/phone-field/contact-hint.tsx'
import { projectQueryKey } from '../../../components/project-switcher/current-project.tsx'
import { useValueList } from '../../../components/value-lists/value-lists-api.tsx'
import { useFormat } from '../../../format/format-provider.tsx'
import { Button } from '../../../ui/button.tsx'
import { Combobox } from '../../../ui/combobox.tsx'
import { Dialog } from '../../../ui/dialog.tsx'
import { Select } from '../../../ui/field.tsx'
import { PhoneNumber } from '../../../ui/phone-number.tsx'
import { useSearchReady } from '../../../use-settled.ts'
import { dropMovedTasks } from '../../deals/$dealId/handed-over.tsx'
import {
  type DealPairChoice,
  type MergeableDeals,
  type MergePairDeal,
  type MergePreview,
  MergesApiError,
  useMergesApi,
} from './merges-api.tsx'
import { isRepeatClick, useDealPairs, useFootMessage } from './use-deal-pairs.tsx'
import '../../../components/merge/merge.css'

// «Об'єднати з…» в карточке контакта (тикет crm-intake/01; ADR 0005): найти второй контакт,
// увидеть направление — какой остаётся, какой будет скрыт (по умолчанию остаётся тот, из
// которого начали; «Поміняти місцями» меняет), предпросмотр того, что перейдёт, и — без числа — есть
// ли сделки вне доступа пользователя (они тоже перейдут). Слияние откатывается 30 дней.
//
// Тикет crm-deals/17: открытые сделки обоих в одной воронке остаются открытыми. Блок «Відкриті
// угоди в одній воронці» предлагает объединить их в том же действии: у каждой сделки скрываемого
// контакта — выбор, с какой сделкой оставшегося (тикет crm-intake/14); остаётся сначала сделка
// контакта, который остаётся, «Поміняти» — другая. Сделок, на которые у пользователя нет прав, API
// не присылает. Блок — после «Що перейде»: он бывает длинным, а прокручивается тело окна.

/** Подпись поля, которое заполнит слияние; своё поле — названием из настроек проекта. */
function useFieldLabel(projectId: string) {
  const { t } = useTranslation('contact-card')
  const format = useFormat()
  const customName = useCustomFieldName(projectId, 'contact')
  const languages = useValueList(projectId, 'contactLanguages')
  return (field: string, value: unknown): string => {
    if (field === 'lastName') return `${t('form.lastName')}: ${String(value)}`
    if (field === 'language') {
      return `${t('side.language')}: ${languages.name(String(value))}`
    }
    if (field === 'jobTitle') return `${t('form.jobTitle')}: ${String(value)}`
    if (field === 'birthday') return `${t('form.birthday')}: ${format.formatDate(String(value))}`
    if (field === 'organizationId') return t('side.organization')
    if (field === 'ownerId') return t('merge.owner')
    const custom = field.startsWith('custom.')
    const code = custom ? field.slice('custom.'.length) : field
    return (custom ? customName(code) : null) ?? t('merge.customField', { code })
  }
}

export function MergeContactDialog({
  contacts,
  projectId,
  contact,
  onClose,
  onMerged,
}: {
  contacts: ContactsApi
  projectId: string
  /** Карточка, из которой начали: по умолчанию остаётся она. */
  contact: ContactRecord
  onClose: () => void
  /** Слияние прошло: id оставшегося контакта. */
  onMerged: (survivorId: string) => void
}) {
  const { t } = useTranslation('contact-card')
  const merges = useMergesApi()
  const queryClient = useQueryClient()
  const [search, setSearch] = useState('')
  const [chosen, setChosen] = useState<ContactRecord | null>(null)
  const [swapped, setSwapped] = useState(false)
  const message = useFootMessage()
  const [sending, setSending] = useState(false)
  const text = search.trim()
  const searchReady = useSearchReady(text)

  const suggestions = useQuery({
    queryKey: projectQueryKey(projectId, 'merge', 'contact-search', text),
    queryFn: () => contacts.searchContacts(projectId, text),
    enabled: searchReady && chosen === null && text.length >= 2,
    retry: false,
  })
  const survivor = chosen && swapped ? chosen : contact
  const merged = chosen && swapped ? contact : chosen
  const preview = useQuery({
    queryKey: projectQueryKey(projectId, 'merge', 'preview', survivor.id, merged?.id ?? ''),
    queryFn: () => merges.preview(projectId, survivor.id, merged?.id ?? ''),
    enabled: merged !== null,
    retry: false,
  })
  const errorText = useMergeErrorText('contact-card')
  const previewError = preview.isError ? errorText(preview.error) : null
  const mergedId = merged?.id ?? ''
  /** Сделки, которые объединить вместе с контактами. */
  const pairs = useDealPairs({ [mergedId]: preview.data?.mergeableDeals })
  /** Другой контакт или направление: прежний выбор сделок и сообщение о нём не подходят. */
  const startOver = () => {
    pairs.reset()
    message.clear()
  }

  async function confirm() {
    if (!merged || !preview.isSuccess) return
    if (pairs.takeDropped()) {
      message.show(t('merge.errors.MERGE_DEAL_PAIR_INVALID'))
      return
    }
    message.clear()
    setSending(true)
    try {
      await merges.merge(projectId, survivor.id, merged.id, pairs.of(merged.id))
      dropMovedTasks(queryClient, projectId)
      onMerged(survivor.id)
    } catch (failure) {
      message.show(errorText(failure))
      // Сделки изменились: список в окне — заново. При обрыве сети не перечитываем: отказ
      // предпросмотра закрыл бы кнопку, и повторить слияние было бы нечем.
      if (failure instanceof MergesApiError && failure.code === 'MERGE_DEAL_PAIR_INVALID') {
        void preview.refetch().then(({ data, isSuccess }) => {
          if (isSuccess) pairs.settle({ [merged.id]: data.mergeableDeals })
        })
      }
    } finally {
      setSending(false)
    }
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('merge.title')}
      className="merge-dialog"
      footer={
        <>
          {message.node}
          <Button variant="secondary" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button
            variant="primary"
            busy={sending}
            disabled={!merged || !preview.isSuccess}
            onClick={(event) => {
              if (!isRepeatClick(event)) void confirm()
            }}
          >
            {t('merge.submit')}
          </Button>
        </>
      }
    >
      {chosen === null ? (
        <Combobox
          records
          label={t('merge.search')}
          placeholder={t('merge.searchPlaceholder')}
          value={search}
          onValueChange={setSearch}
          options={(suggestions.data ?? [])
            .filter((c) => c.id !== contact.id)
            .map((c) => ({
              id: c.id,
              label: contactName(c),
              hint: contactHint(c, text),
            }))}
          onSelect={(option) => {
            setChosen(suggestions.data?.find((c) => c.id === option.id) ?? null)
            setSwapped(false)
            startOver()
          }}
          {...(suggestions.isSuccess ? { emptyText: t('merge.nothingFound') } : {})}
        />
      ) : (
        <>
          <dl className="merge-direction" aria-label={t('merge.direction')}>
            <div className="merge-direction__side">
              <dt>{t('merge.keeps')}</dt>
              <dd>{contactName(survivor)}</dd>
            </div>
            <div className="merge-direction__side">
              <dt>{t('merge.hides')}</dt>
              <dd>{merged ? contactName(merged) : ''}</dd>
            </div>
          </dl>
          <div className="merge-direction__actions">
            <Button
              size="sm"
              onClick={() => {
                setSwapped((value) => !value)
                startOver()
              }}
            >
              {t('merge.swap')}
            </Button>
            <Button
              size="sm"
              variant="quiet"
              onClick={() => {
                setChosen(null)
                setSwapped(false)
                startOver()
              }}
            >
              {t('merge.another')}
            </Button>
          </div>
          {preview.isPending && <p role="status">{t('merge.previewLoading')}</p>}
          {previewError && (
            <div className="ui-notice" role="alert">
              {previewError}
              <Button size="sm" busy={preview.isFetching} onClick={() => void preview.refetch()}>
                {t('merge.previewRetry')}
              </Button>
            </div>
          )}
          {preview.isSuccess && (
            <>
              <PreviewDetails projectId={projectId} preview={preview.data} />
              <DealPairs
                deals={preview.data.mergeableDeals}
                chosen={pairs.of(mergedId)}
                onChange={(next) => pairs.choose(mergedId, next)}
              />
            </>
          )}
          <p className="record-card__muted">{t('merge.undoHint')}</p>
        </>
      )}
    </Dialog>
  )
}

/** Что считается числом; строка с нулём не показывается (тикет crm-pipedrive-look/81). */
const COUNT_KEYS = ['deals', 'participations', 'notes', 'files', 'tasks'] as const

function PreviewDetails({ projectId, preview }: { projectId: string; preview: MergePreview }) {
  const { t } = useTranslation('contact-card')
  const label = useFieldLabel(projectId)
  const counts = COUNT_KEYS.filter((key) => preview[key] > 0)
  const known =
    counts.length + preview.fields.length + preview.phones.length + preview.emails.length > 0 ||
    preview.duplicateMarkCleared
  const notes = (
    <>
      {preview.dealsHidden && (
        <p className="ui-notice" role="status">
          {t('merge.dealsHidden')}
        </p>
      )}
      {preview.tasksHidden && (
        <p className="ui-notice" role="status">
          {t('merge.tasksHidden')}
        </p>
      )}
      <p>{t('merge.keepsFields')}</p>
    </>
  )
  // Без единой строки — без заголовка, но и без «ничего не перейдёт»: регистрации и поля, закрытые
  // от роли, переходят, а в предпросмотре API их нет.
  if (!known) return notes
  return (
    <section className="merge-preview" aria-label={t('merge.previewTitle')}>
      <h3 className="merge-preview__title">{t('merge.previewTitle')}</h3>
      <ul className="merge-preview__list">
        {preview.fields.map((item) => (
          <li key={item.field}>{t('merge.fills', { field: label(item.field, item.value) })}</li>
        ))}
        {preview.phones.map((phone) => (
          <li key={phone}>
            <Trans
              t={t}
              i18nKey="merge.phone"
              components={{ phone: <PhoneNumber value={phone} /> }}
            />
          </li>
        ))}
        {preview.emails.map((email) => (
          <li key={email}>{t('merge.email', { email })}</li>
        ))}
        {counts.map((key) => (
          <li key={key}>{t(`merge.${key}`, { count: preview[key] })}</li>
        ))}
        {preview.duplicateMarkCleared && <li>{t('merge.duplicateCleared')}</li>}
      </ul>
      {notes}
    </section>
  )
}

/**
 * Открытые сделки обоих в одной воронке: у каждой сделки скрываемого контакта — выбор «лишити
 * окремою» (сначала) или с какой сделкой оставшегося объединить. Сделка — не больше чем в одной
 * паре: занятая в списках остальных недоступна, и там сказано почему. `taken` — сделки, которые
 * уже скрывает другое слияние того же окна. Список полный, предела нет. `chosen` — только пары,
 * сделки которых в списке есть (use-deal-pairs.tsx). Общий с экраном «Дублі» (тикет crm-intake/05).
 *
 * shortcut: каждый выбор держит все сделки оставшегося в воронке; переделать на поле с поиском,
 * если у обоих контактов станет обычным больше сотни открытых сделок в одной воронке.
 */
export function DealPairs({
  deals,
  chosen,
  taken = [],
  onChange,
}: {
  deals: MergeableDeals[]
  chosen: DealPairChoice[]
  taken?: string[]
  onChange: (chosen: DealPairChoice[]) => void
}) {
  const { t } = useTranslation('contact-card')
  const format = useFormat()
  if (deals.length === 0) return null
  /** Сумма и день создания: названия у сделок одного человека часто одинаковые. */
  const meta = (deal: MergePairDeal) =>
    t('merge.dealPairs.meta', {
      amount: format.formatMoney(deal.amount, deal.currency),
      date: format.formatDate(deal.createdAt),
    })
  const side = (deal: MergePairDeal, term: 'keeps' | 'hides') => (
    <div className="merge-pair__deal">
      <dt>{t(`merge.dealPairs.${term}`)}</dt>
      <dd>
        {deal.title}
        <span className="merge-pair__meta">{meta(deal)}</span>
      </dd>
    </div>
  )
  return (
    <section className="merge-pairs" aria-label={t('merge.dealPairs.title')}>
      <h3 className="merge-preview__title">{t('merge.dealPairs.title')}</h3>
      <p>{t('merge.dealPairs.hint')}</p>
      {deals.map(({ pipeline, survivorDeals, mergedDeals }) => {
        const name = t('merge.dealPairs.pipeline', { name: pipeline.name })
        return (
          <Fragment key={pipeline.id}>
            <h4 className="merge-pairs__pipeline">{name}</h4>
            <ul className="merge-pairs__list" aria-label={name}>
              {mergedDeals.map((deal) => {
                const own = chosen.find(
                  (choice) => choice.keepDealId === deal.id || choice.mergeDealId === deal.id,
                )
                const others = chosen.filter((choice) => choice !== own)
                const busy = new Set([...taken, ...others.flatMap(Object.values)])
                const partner = survivorDeals.find(
                  (item) => own?.keepDealId === item.id || own?.mergeDealId === item.id,
                )
                const keepsOwn = own?.keepDealId === deal.id
                const pairWith = (id: string) =>
                  keepsOwn
                    ? { keepDealId: deal.id, mergeDealId: id }
                    : { keepDealId: id, mergeDealId: deal.id }
                return (
                  <li key={deal.id} className="merge-pair">
                    <div className="merge-pair__choice">
                      <div>
                        {deal.title}
                        <span className="merge-pair__meta">{meta(deal)}</span>
                      </div>
                      <Select
                        aria-label={t('merge.dealPairs.choice', {
                          title: deal.title,
                          meta: meta(deal),
                        })}
                        value={partner?.id ?? ''}
                        onChange={(event) =>
                          onChange(
                            event.target.value === ''
                              ? others
                              : [...others, pairWith(event.target.value)],
                          )
                        }
                      >
                        <option value="">{t('merge.dealPairs.separate')}</option>
                        {survivorDeals.map((item) => (
                          <option key={item.id} value={item.id} disabled={busy.has(item.id)}>
                            {t(`merge.dealPairs.${busy.has(item.id) ? 'withBusy' : 'with'}`, {
                              title: item.title,
                              meta: meta(item),
                            })}
                          </option>
                        ))}
                      </Select>
                    </div>
                    {own && partner && (
                      <div className="merge-pair__result">
                        <dl className="merge-pair__deals">
                          {side(keepsOwn ? deal : partner, 'keeps')}
                          {side(keepsOwn ? partner : deal, 'hides')}
                        </dl>
                        <Button
                          size="sm"
                          aria-label={t('merge.dealPairs.swapLabel', {
                            a: partner.title,
                            aMeta: meta(partner),
                            b: deal.title,
                            bMeta: meta(deal),
                          })}
                          onClick={() =>
                            onChange([
                              ...others,
                              { keepDealId: own.mergeDealId, mergeDealId: own.keepDealId },
                            ])
                          }
                        >
                          {t('merge.dealPairs.swap')}
                        </Button>
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          </Fragment>
        )
      })}
    </section>
  )
}
