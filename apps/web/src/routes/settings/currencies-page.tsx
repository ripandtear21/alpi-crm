import type { ProjectAccess, ProjectCurrency } from '@alpi/shared'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  CurrenciesApiError,
  type CurrencyChange,
  currenciesQueryKey,
  useCurrenciesApi,
  useCurrenciesQuery,
} from '../../components/currencies/currencies-api.tsx'
import { useCurrentProject } from '../../components/project-switcher/current-project.tsx'
import { StaleNotice } from '../../components/stale-notice/stale-notice.tsx'
import { NoAccess } from '../../layout/no-access.tsx'
import { loadFailed, useOfflineText } from '../../offline.ts'
import { Button } from '../../ui/button.tsx'
import { Skeleton } from '../../ui/feedback.tsx'
import {
  AddForm,
  ArchiveButton,
  moved,
  type Notice,
  NoticeLine,
  OrderButtons,
} from './directory-controls.tsx'
import { RightsFailed, useSectionRights } from './section-rights.tsx'

// Налаштування → Валюти (тикеты crm-build/38 и 40): список валют проекта. Добавить по коду, переставить,
// назначить валюту по умолчанию, убрать в архив и вернуть; удалить — только валюту, которую ни разу не
// использовали. Раздел — праву «доступ до налаштувань проєкту»; каждый запрос проверяет и сервер.
//
// Валюта добавляется при любом ответе НБУ. Курса нет и «НБУ не ответил» — два разных предупреждения: в
// первом случае стоит проверить код, во втором — просто подождать.

const ERROR_CODES = [
  'PERMISSION_DENIED',
  'INVALID_ORDER',
  'NOT_FOUND',
  'CURRENCY_IN_USE',
  'CURRENCY_DEFAULT',
  'CURRENCY_ARCHIVED',
  'INVALID_INPUT',
] as const

type Access = (projectId: string) => Promise<ProjectAccess>

export function CurrenciesPage({ access }: { access: Access }) {
  const { t } = useTranslation('settings')
  const { current } = useCurrentProject()
  if (!current) {
    return (
      <section>
        <h1>{t('currencies.title')}</h1>
        <p>{t('currencies.noProject')}</p>
      </section>
    )
  }
  return <CurrenciesScreen key={current.id} access={access} projectId={current.id} />
}

function CurrenciesScreen({ access, projectId }: { access: Access; projectId: string }) {
  const { t } = useTranslation('settings')
  const rights = useSectionRights(projectId, access)
  if (rights.pending) return <Skeleton />
  if (rights.permissions && !rights.has('project_settings')) return <NoAccess />
  return (
    <section className="directory">
      <h1>{t('currencies.title')}</h1>
      <p className="directory__hint">{t('currencies.hint')}</p>
      <RightsFailed rights={rights} />
      {rights.permissions && <CurrencyList projectId={projectId} />}
    </section>
  )
}

function CurrencyList({ projectId }: { projectId: string }) {
  const { t, i18n } = useTranslation('settings')
  const api = useCurrenciesApi()
  const queryClient = useQueryClient()
  const offlineText = useOfflineText()
  const titleId = useId()
  const queryKey = currenciesQueryKey(projectId)
  const currencies = useCurrenciesQuery(projectId)
  const [notice, setNotice] = useState<Notice>(null)
  const errorText = (error: unknown) => {
    const code =
      error instanceof CurrenciesApiError
        ? ERROR_CODES.find((known) => known === error.code)
        : undefined
    return code
      ? t(`currencies.errors.${code}`)
      : (offlineText(error) ?? t('currencies.errors.unknown'))
  }
  // Действие отдаёт текст об успехе. `reveal` — у добавления: его поле под списком, а сообщение над ним.
  const save = useMutation({
    mutationFn: ({ action }: { action: () => Promise<string>; reveal: boolean }) => action(),
    onMutate: () => setNotice(null),
    onSuccess: (text, { reveal }) => setNotice({ kind: 'status', text, reveal }),
    onError: (error, { reveal }) => setNotice({ kind: 'alert', text: errorText(error), reveal }),
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  })
  const change = (action: () => Promise<unknown>) =>
    save.mutate({
      reveal: false,
      action: async () => {
        await action()
        return t('directory.saved')
      },
    })
  const add = async (input: string) => {
    const { currency, outcome, rate } = await api.add(projectId, input.toUpperCase())
    const { code } = currency
    const text = t(`currencies.outcome.${outcome}`, { code })
    return rate === 'published' ? text : `${text} ${t(`currencies.rate.${rate}`, { code })}`
  }

  const names = new Intl.DisplayNames([i18n.language], { type: 'currency' })
  const failed = loadFailed(currencies)
  const rows = failed ? undefined : currencies.data
  const codes = rows?.map(({ code }) => code) ?? []
  const suggestions = Intl.supportedValuesOf('currency')
    .filter((code) => !codes.includes(code))
    .map((code) => ({ value: code, label: names.of(code) ?? code }))
  return (
    <section className="directory__card" aria-labelledby={titleId}>
      <h2 id={titleId}>{t('currencies.list')}</h2>
      <NoticeLine notice={notice} />
      <StaleNotice queryKey={queryKey} />
      {currencies.isPending && <Skeleton />}
      {failed && (
        <p className="ui-notice" role="alert">
          {t('currencies.failed')}
        </p>
      )}
      {rows && (
        <ol className="directory__list" aria-labelledby={titleId}>
          {rows.map((currency, index) => (
            <CurrencyRow
              key={currency.code}
              currency={currency}
              name={names.of(currency.code) ?? currency.code}
              index={index}
              count={rows.length}
              pending={save.isPending}
              onChange={(next) => change(() => api.update(projectId, currency.code, next))}
              onMove={(delta) => change(() => api.reorder(projectId, moved(codes, index, delta)))}
              onRemove={() => change(() => api.remove(projectId, currency.code))}
            />
          ))}
        </ol>
      )}
      {rows && (
        <AddForm
          label={t('currencies.add')}
          pending={save.isPending}
          suggestions={suggestions}
          onAdd={(input) =>
            save.mutateAsync({ reveal: true, action: () => add(input) }).then(
              () => true,
              () => false,
            )
          }
        />
      )}
    </section>
  )
}

function CurrencyRow({
  currency: { code, isDefault, archivedAt, used },
  name,
  index,
  count,
  pending,
  onChange,
  onMove,
  onRemove,
}: {
  currency: ProjectCurrency
  name: string
  index: number
  count: number
  pending: boolean
  onChange: (change: CurrencyChange) => void
  onMove: (delta: -1 | 1) => void
  onRemove: () => void
}) {
  const { t } = useTranslation('settings')
  const archived = archivedAt !== null
  return (
    <li className={archived ? 'directory__card--archived' : undefined}>
      {/* У неизвестного `Intl` кода названия нет: тогда один код. */}
      <span>{name === code ? code : `${code} — ${name}`}</span>
      {isDefault && <span className="directory__mark">{t('currencies.defaultMark')}</span>}
      {archived && <span className="directory__mark">{t('directory.archivedMark')}</span>}
      <OrderButtons name={code} index={index} count={count} pending={pending} onMove={onMove} />
      {!isDefault && !archived && (
        <Button
          size="sm"
          type="button"
          aria-label={t('currencies.makeDefaultOf', { code })}
          disabled={pending}
          onClick={() => onChange({ isDefault: true })}
        >
          {t('currencies.makeDefault')}
        </Button>
      )}
      {/* Валюту по умолчанию не убрать, пока не назначат другую: об этом говорит подсказка сверху. */}
      {!isDefault && (
        <ArchiveButton
          archived={archived}
          pending={pending}
          onChange={(next) => onChange({ archived: next })}
        />
      )}
      {!isDefault && !used && (
        <Button
          size="sm"
          type="button"
          variant="danger"
          aria-label={t('currencies.deleteOf', { code })}
          disabled={pending}
          onClick={onRemove}
        >
          {t('currencies.delete')}
        </Button>
      )}
    </li>
  )
}
