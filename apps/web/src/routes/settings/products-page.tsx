import {
  MAX_PRODUCT_NAME_LENGTH,
  type ProductPrices,
  type ProductSummary,
  type ProjectCurrency,
} from '@alpi/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { FormEvent } from 'react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  currenciesQueryKey,
  useCurrenciesQuery,
} from '../../components/currencies/currencies-api.tsx'
import {
  projectQueryKey,
  useCurrentProject,
} from '../../components/project-switcher/current-project.tsx'
import { StaleNotice } from '../../components/stale-notice/stale-notice.tsx'
import { useFormat } from '../../format/format-provider.tsx'
import { loadFailed, useOfflineText } from '../../offline.ts'
import { Button } from '../../ui/button.tsx'
import { ArchiveButton, type Notice, NoticeLine } from './directory-controls.tsx'
import type { ProductChange, ProductInput, ProductsApi } from './products-api.ts'
import { RolesApiError } from './roles-api.ts'
import { RightsFailed, useSectionRights } from './section-rights.tsx'

// Настройки → Товари (тикет crm-deals/06): каталог проекта — название и цены в действующих валютах
// проекта (тикет crm-build/39; любая может быть пустой), создать, изменить, отправить в архив и
// вернуть. Цена в архивной валюте — текстом: новую в ней не поставить. Товары не удаляются:
// архивный не добавляется в новые строки сделок, но остаётся в старых. Смотреть — право «товари:
// бачити», менять — «створювати» и «змінювати»: без них — названия и цены текстом.

export function ProductsPage({ api }: { api: ProductsApi }) {
  const { t } = useTranslation('settings')
  const { current } = useCurrentProject()
  if (!current) {
    return (
      <section>
        <h1>{t('products.title')}</h1>
        <p>{t('products.noProject')}</p>
      </section>
    )
  }
  return <ProductsEditor key={current.id} api={api} projectId={current.id} />
}

function useProductErrorText() {
  const { t } = useTranslation('settings')
  const offlineText = useOfflineText()
  return (error: unknown) => {
    const offline = offlineText(error)
    if (offline) return offline
    const code = error instanceof RolesApiError ? error.code : ''
    return t(`products.errors.${code}`, { defaultValue: t('roles.errors.unknown') })
  }
}

function ProductsEditor({ api, projectId }: { api: ProductsApi; projectId: string }) {
  const { t } = useTranslation('settings')
  const errorText = useProductErrorText()
  const queryClient = useQueryClient()
  const key = projectQueryKey(projectId, 'products')
  const products = useQuery({
    queryKey: key,
    queryFn: () => api.list(projectId),
    retry: false,
  })
  const currencies = useCurrenciesQuery(projectId)
  const rights = useSectionRights(projectId, api.access)
  const allowed = rights.actions('products')
  const [notice, setNotice] = useState<Notice>(null)

  const change = useMutation({
    mutationFn: (action: () => Promise<unknown>) => action(),
    onSuccess: () => setNotice({ kind: 'status', text: t('directory.saved') }),
    onError: (error) => {
      setNotice({ kind: 'alert', text: errorText(error) })
      // Валюту могли убрать в архив, пока экран был открыт.
      queryClient.invalidateQueries({ queryKey: currenciesQueryKey(projectId) })
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: key }),
  })

  if (products.isPending || ((rights.pending || currencies.isPending) && !products.isError))
    return <p>{t('products.loading')}</p>
  if (loadFailed(products)) {
    const denied = products.error instanceof RolesApiError && products.error.status === 403
    return (
      <section>
        <h1>{t('products.title')}</h1>
        <p className="ui-notice" role="alert">
          {denied ? t('products.noAccess') : t('roles.errors.unknown')}
        </p>
      </section>
    )
  }

  /** Выполняет изменение; true — API принял его (форма создания очищается только тогда). */
  const run = (action: () => Promise<unknown>): Promise<boolean> => {
    setNotice(null)
    return change.mutateAsync(action).then(
      () => true,
      // Отказ уже показан сообщением (onError).
      () => false,
    )
  }
  const update = (id: string, value: ProductChange) => run(() => api.update(projectId, id, value))

  return (
    <section className="directory">
      <h1>{t('products.title')}</h1>
      <p className="directory__hint">{t('products.hint')}</p>
      <RightsFailed rights={rights} />
      <NoticeLine notice={notice} />
      <StaleNotice queryKey={key} />
      {currencies.data === undefined && (
        <p className="ui-notice" role="alert">
          {t('currencies.failed')}
        </p>
      )}
      {products.data.length === 0 && <p>{t('products.empty')}</p>}
      {products.data.map((product) => (
        <ProductCard
          // Новое название или цены с сервера — поля формы заново.
          key={`${product.id}|${product.name}|${JSON.stringify(product.prices)}`}
          product={product}
          currencies={currencies.data}
          editable={allowed.edit}
          pending={change.isPending}
          onChange={(value) => update(product.id, value)}
        />
      ))}
      {allowed.create && (
        <article className="directory__card">
          <h2>{t('products.new')}</h2>
          <ProductForm
            label={t('products.new')}
            currencies={currencies.data}
            submitLabel={t('products.create')}
            pending={change.isPending}
            onSubmit={(input) => run(() => api.create(projectId, input))}
            resetOnSuccess
          />
        </article>
      )}
    </section>
  )
}

/** Валюты проекта с архивными; undefined — не загрузились: полей цен в форме нет, цены не меняются. */
type Currencies = readonly ProjectCurrency[] | undefined

const codesOf = (currencies: Currencies, archived: boolean) =>
  (currencies ?? [])
    .filter(({ archivedAt }) => (archivedAt !== null) === archived)
    .map(({ code }) => code)

function ProductCard({
  product,
  currencies,
  editable,
  pending,
  onChange,
}: {
  product: ProductSummary
  currencies: Currencies
  editable: boolean
  pending: boolean
  onChange: (change: ProductChange) => Promise<boolean>
}) {
  const { t } = useTranslation('settings')
  const archived = product.archivedAt !== null
  return (
    <article
      className={archived ? 'directory__card directory__card--archived' : 'directory__card'}
      aria-label={product.name}
    >
      <h2>
        {product.name}
        {archived && <span className="directory__mark"> · {t('directory.archivedMark')}</span>}
      </h2>
      {editable ? (
        <>
          <ProductForm
            label={t('products.editOf', { name: product.name })}
            product={product}
            currencies={currencies}
            submitLabel={t('directory.save')}
            pending={pending}
            onSubmit={onChange}
          />
          <Prices
            prices={product.prices}
            codes={codesOf(currencies, true)}
            label={t('products.archivedPrices')}
          />
          <div className="directory__row">
            <ArchiveButton
              archived={archived}
              pending={pending}
              onChange={(value) => onChange({ archived: value })}
            />
          </div>
        </>
      ) : (
        <Prices
          prices={product.prices}
          codes={currencies?.map(({ code }) => code) ?? Object.keys(product.prices)}
        />
      )}
    </article>
  )
}

/** Цены в валютах `codes` текстом; валюты без цены не показываются. */
function Prices({
  prices,
  codes,
  label,
}: {
  prices: ProductPrices
  codes: readonly string[]
  label?: string
}) {
  const format = useFormat()
  const texts = codes.flatMap((currency) => {
    const price = prices[currency] ?? null
    return price === null ? [] : [format.formatMoney(price, currency)]
  })
  if (texts.length === 0) return null
  return (
    <p>
      {label !== undefined && `${label}: `}
      {texts.join(' · ')}
    </p>
  )
}

/** Цена из поля: пусто — цены нет (null); иначе число (поле type="number" не пропустит текст). */
function readPrice(value: FormDataEntryValue | null): number | null {
  const text = String(value ?? '').trim()
  return text === '' ? null : Number(text)
}

function ProductForm({
  label,
  product,
  currencies,
  submitLabel,
  pending,
  onSubmit,
  resetOnSuccess = false,
}: {
  label: string
  product?: ProductSummary
  currencies: Currencies
  submitLabel: string
  pending: boolean
  onSubmit: (input: ProductInput) => Promise<boolean>
  resetOnSuccess?: boolean
}) {
  const { t } = useTranslation('settings')
  const codes = codesOf(currencies, false)
  return (
    <form
      className="directory__settings"
      aria-label={label}
      onSubmit={async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault()
        const element = event.currentTarget
        const data = new FormData(element)
        const name = String(data.get('name') ?? '').trim()
        if (name === '') return
        // Только валюты из полей: цены в остальных не меняются.
        const prices = Object.fromEntries(
          codes.map((currency) => [currency, readPrice(data.get(currency))]),
        )
        // Очищается только после ответа API: при отказе введённое остаётся.
        if ((await onSubmit({ name, prices })) && resetOnSuccess) element.reset()
      }}
    >
      <label>
        {t('products.name')}{' '}
        <input
          className="ui-input ui-input--sm"
          name="name"
          defaultValue={product?.name}
          maxLength={MAX_PRODUCT_NAME_LENGTH}
          required
        />
      </label>
      {codes.map((currency) => (
        <label key={currency}>
          {t('products.price', { currency })}{' '}
          <input
            className="ui-input ui-input--sm"
            name={currency}
            type="number"
            inputMode="decimal"
            min={0}
            // Не 0.01: в happy-dom (тесты) проверка шага двоичными дробями отвергает и 12.5.
            // Копейки (не больше двух знаков) проверяет API — ответ INVALID_PRODUCT.
            step="any"
            defaultValue={product?.prices[currency] ?? ''}
          />
        </label>
      ))}
      <Button
        size="sm"
        type="submit"
        variant={resetOnSuccess ? 'primary' : 'secondary'}
        disabled={pending}
      >
        {submitLabel}
      </Button>
    </form>
  )
}
