import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { contactName } from '../../../components/contact-form/contact-form.tsx'
import type { ContactRecord, ContactsApi } from '../../../components/contact-form/contacts-api.ts'
import { useCustomFieldName } from '../../../components/merge/custom-field-name.ts'
import { useMergeErrorText } from '../../../components/merge/undo-merge.tsx'
import { projectQueryKey } from '../../../components/project-switcher/current-project.tsx'
import { useFormat } from '../../../format/format-provider.tsx'
import { Button } from '../../../ui/button.tsx'
import { Checkbox } from '../../../ui/checkbox.tsx'
import { Combobox } from '../../../ui/combobox.tsx'
import { Dialog } from '../../../ui/dialog.tsx'
import { PhoneNumber } from '../../../ui/phone-number.tsx'
import { dropMovedTasks } from '../../deals/$dealId/handed-over.tsx'
import {
  type DealPairChoice,
  type DealPairPreview,
  type MergePairDeal,
  type MergePreview,
  useMergesApi,
} from './merges-api.tsx'
import '../../../components/merge/merge.css'

// «Об'єднати з…» в карточке контакта (тикет crm-intake/01; ADR 0005): найти второй контакт,
// увидеть направление — какой остаётся, какой будет скрыт (по умолчанию остаётся тот, из
// которого начали; «Поміняти місцями» меняет), предпросмотр того, что перейдёт, и число сделок
// вне доступа пользователя (они тоже перейдут). Слияние откатывается 30 дней.
//
// Тикет crm-deals/17: открытые сделки обоих в одной воронке остаются открытыми. Блок «Відкриті
// угоди в одній воронці» предлагает объединить пару в том же действии: флажок, какая сделка
// остаётся (сначала — сделка контакта, который остаётся), «Поміняти». Пар, на которые у
// пользователя нет прав, API не присылает.

/** Подпись поля, которое заполнит слияние; своё поле — названием из настроек проекта. */
function useFieldLabel(projectId: string) {
  const { t } = useTranslation('contact-card')
  const customName = useCustomFieldName(projectId, 'contact')
  return (field: string, value: unknown): string => {
    if (field === 'lastName') return `${t('form.lastName')}: ${String(value)}`
    if (field === 'language') {
      return `${t('side.language')}: ${t(`languages.${String(value)}`, { defaultValue: String(value) })}`
    }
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
  /** Сделки, которые объединить вместе с контактами. */
  const [dealPairs, setDealPairs] = useState<DealPairChoice[]>([])
  const [error, setError] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const text = search.trim()

  const suggestions = useQuery({
    queryKey: projectQueryKey(projectId, 'merge', 'contact-search', text),
    queryFn: () => contacts.searchContacts(projectId, text),
    enabled: chosen === null && text.length >= 2,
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

  async function confirm() {
    if (!merged) return
    setError(null)
    setSending(true)
    try {
      await merges.merge(projectId, survivor.id, merged.id, dealPairs)
      dropMovedTasks(queryClient, projectId)
      onMerged(survivor.id)
    } catch (failure) {
      setError(errorText(failure))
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
          <Button variant="secondary" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button
            variant="primary"
            busy={sending}
            disabled={!merged || !preview.isSuccess}
            onClick={() => void confirm()}
          >
            {t('merge.submit')}
          </Button>
        </>
      }
    >
      {chosen === null ? (
        <Combobox
          label={t('merge.search')}
          placeholder={t('merge.searchPlaceholder')}
          value={search}
          onValueChange={setSearch}
          options={(suggestions.data ?? [])
            .filter((c) => c.id !== contact.id)
            .map((c) => ({
              id: c.id,
              label: contactName(c),
              ...(c.phones[0] ? { hint: <PhoneNumber value={c.phones[0]} /> } : {}),
            }))}
          onSelect={(option) => {
            setChosen(suggestions.data?.find((c) => c.id === option.id) ?? null)
            setSwapped(false)
            setDealPairs([])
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
                setDealPairs([])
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
                setDealPairs([])
              }}
            >
              {t('merge.another')}
            </Button>
          </div>
          {preview.isPending && <p role="status">{t('merge.previewLoading')}</p>}
          {previewError && (
            <p className="ui-notice" role="alert">
              {previewError}
            </p>
          )}
          {preview.isSuccess && (
            <>
              <DealPairs
                pairs={preview.data.dealPairs}
                chosen={dealPairs}
                onChange={setDealPairs}
              />
              <PreviewDetails projectId={projectId} preview={preview.data} />
            </>
          )}
          <p className="record-card__muted">{t('merge.undoHint')}</p>
        </>
      )}
      {error && (
        <p className="ui-notice" role="alert">
          {error}
        </p>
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
      {preview.dealsOutOfScope > 0 && (
        <p className="ui-notice" role="status">
          {t('merge.outOfScope', { count: preview.dealsOutOfScope })}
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

/** Выбор, который касается хотя бы одной сделки пары. */
const touches = (choice: DealPairChoice, pair: DealPairPreview) =>
  [pair.survivorDeal.id, pair.mergedDeal.id].some(
    (id) => id === choice.keepDealId || id === choice.mergeDealId,
  )

/**
 * Открытые сделки обоих в одной воронке: каждую пару можно объединить вместе с контактами, без
 * этого обе остаются открытыми. Сделка — не больше чем в одной паре: остальные её пары
 * недоступны. `taken` — сделки, которые уже скрывает другое слияние того же окна. Общий с
 * экраном «Дублі» (тикет crm-intake/05).
 */
export function DealPairs({
  pairs,
  chosen,
  taken = [],
  onChange,
}: {
  pairs: DealPairPreview[]
  chosen: DealPairChoice[]
  taken?: string[]
  onChange: (chosen: DealPairChoice[]) => void
}) {
  const { t } = useTranslation('contact-card')
  const format = useFormat()
  if (pairs.length === 0) return null
  /** Сделки, которые скроет выбор — в этой паре, в другой или в другом слиянии окна. */
  const hidden = [...taken, ...chosen.map((choice) => choice.mergeDealId)]
  const deal = (item: MergePairDeal, term: 'stays' | 'keeps') => (
    <div className="merge-pair__deal">
      <dt>{t(`merge.dealPairs.${hidden.includes(item.id) ? 'hides' : term}`)}</dt>
      <dd>
        {item.title}
        <span className="merge-pair__amount">{format.formatMoney(item.amount, item.currency)}</span>
      </dd>
    </div>
  )
  return (
    <section className="merge-pairs" aria-label={t('merge.dealPairs.title')}>
      <h3 className="merge-preview__title">{t('merge.dealPairs.title')}</h3>
      <p>{t('merge.dealPairs.hint')}</p>
      <ul className="merge-pairs__list">
        {pairs.map((pair) => {
          const { survivorDeal, mergedDeal } = pair
          const others = chosen.filter((choice) => !touches(choice, pair))
          const touching = chosen.filter((choice) => touches(choice, pair))
          const own = touching.find(
            (choice) =>
              [choice.keepDealId, choice.mergeDealId].includes(survivorDeal.id) &&
              [choice.keepDealId, choice.mergeDealId].includes(mergedDeal.id),
          )
          const busy =
            !own &&
            (touching.length > 0 ||
              taken.includes(survivorDeal.id) ||
              taken.includes(mergedDeal.id))
          const [first, second] =
            own?.keepDealId === mergedDeal.id
              ? [mergedDeal, survivorDeal]
              : [survivorDeal, mergedDeal]
          const names = { a: survivorDeal.title, b: mergedDeal.title }
          return (
            <li key={`${survivorDeal.id}:${mergedDeal.id}`} className="merge-pair">
              <p className="merge-pair__pipeline">
                {t('merge.dealPairs.pipeline', { name: pair.pipeline.name })}
              </p>
              <dl className="merge-pair__deals">
                {deal(first, own ? 'keeps' : 'stays')}
                {deal(second, 'stays')}
              </dl>
              <div className="merge-pair__actions">
                <Checkbox
                  label={t('merge.dealPairs.merge')}
                  aria-label={t('merge.dealPairs.mergeLabel', names)}
                  checked={own !== undefined}
                  disabled={busy}
                  onChange={(event) =>
                    onChange(
                      event.target.checked
                        ? [...chosen, { keepDealId: survivorDeal.id, mergeDealId: mergedDeal.id }]
                        : others,
                    )
                  }
                />
                {own && (
                  <Button
                    size="sm"
                    aria-label={t('merge.dealPairs.swapLabel', names)}
                    onClick={() =>
                      onChange([
                        ...others,
                        { keepDealId: own.mergeDealId, mergeDealId: own.keepDealId },
                      ])
                    }
                  >
                    {t('merge.dealPairs.swap')}
                  </Button>
                )}
              </div>
              {busy && <p className="merge-pair__busy">{t('merge.dealPairs.busy')}</p>}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
