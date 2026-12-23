import {
  type UseQueryResult,
  useInfiniteQuery,
  useQueries,
  useQueryClient,
} from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Fragment, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useCurrentProject } from '../../components/project-switcher/current-project.tsx'
import { useFormat } from '../../format/format-provider.tsx'
import { duplicatesQueryKey, useDuplicateCounts } from '../../layout/duplicates-counter.tsx'
import { NoAccess } from '../../layout/no-access.tsx'
import { useOfflineText } from '../../offline.ts'
import { useReadFailureText } from '../../query-timeout.ts'
import { Badge } from '../../ui/badge.tsx'
import { Button } from '../../ui/button.tsx'
import { Dialog } from '../../ui/dialog.tsx'
import { EmptyState, Notice, Skeleton } from '../../ui/feedback.tsx'
import { PhoneNumber } from '../../ui/phone-number.tsx'
import { Tabs } from '../../ui/tabs.tsx'
import { DealPairs, swapDealPair } from '../contacts/merge/merge-dialog.tsx'
import type { DealPairPreview } from '../contacts/merge/merges-api.tsx'
import { dropMovedTasks } from '../deals/$dealId/handed-over.tsx'
import {
  type DuplicateContact,
  type DuplicateDeal,
  type DuplicateGroup,
  type DuplicatePair,
  type DuplicatesApi,
  DuplicatesApiError,
  type DuplicateType,
  type MergePreview,
} from './duplicates-api.ts'
import './duplicates.css'

// Экран «Дублі» (тикет crm-intake/05; пункт 33): группы похожих контактов и сделок, которые
// нашёл надсмотрщик. У группы — причины, записи и пары. «Об'єднати»: выбор остающейся записи,
// предпросмотр каждого слияния (`…/merge/preview`) и подтверждение; группа из нескольких
// записей — последовательные слияния в выбранную, каждое со своим откатом (решено без
// владельца — подтвердить). Конфликтующие сделки контактов (тикет crm-intake/04) — блоком окна
// слияния карточки контакта: какая сделка остаётся, «Поміняти» (`keep_deal_ids`); пара без права
// на сделки — объяснение, и «Об'єднати» недоступна. Отказ сервера в предпросмотре или слиянии
// показывается как пришёл. «Не дубль» и «Об'єднати» — в строке своей пары (тикет
// crm-pipedrive-look/64): «Об'єднати» пары сливает только её две записи; у группы из трёх и
// больше записей остаётся «Об'єднати всі (N)» — слияние всей группы.
// Вкладки — только разделы, на которые у пользователя есть «змінювати» (счётчик в шапке).

type GroupRecord = DuplicateContact | DuplicateDeal

const isContact = (record: GroupRecord): record is DuplicateContact => 'firstName' in record

const recordName = (record: GroupRecord) =>
  isContact(record) ? [record.firstName, record.lastName].filter(Boolean).join(' ') : record.title

function useErrorText() {
  const { t } = useTranslation('duplicates')
  const failureText = useReadFailureText()
  const offlineText = useOfflineText()
  return (error: unknown) => {
    const offline = offlineText(error)
    if (offline) return offline
    const code = error instanceof DuplicatesApiError ? error.code : ''
    return failureText(error, t(`errors.${code}`, { defaultValue: t('errors.unknown', { code }) }))
  }
}

export function DuplicatesPage({ api }: { api: DuplicatesApi }) {
  const { current } = useCurrentProject()
  if (!current) return <NoAccess />
  return <DuplicatesScreen key={current.id} api={api} projectId={current.id} code={current.code} />
}

function DuplicatesScreen({
  api,
  projectId,
  code,
}: {
  api: DuplicatesApi
  projectId: string
  code: string
}) {
  const { t } = useTranslation('duplicates')
  const counts = useDuplicateCounts(api)
  if (counts.isPending) return <Skeleton lines={5} />
  if (!counts.data) return <NoAccess />
  const data = counts.data
  const types = (['contact', 'deal'] as const).filter((type) => data[type] !== null)
  const list = (type: DuplicateType) => (
    <GroupList api={api} projectId={projectId} code={code} type={type} />
  )
  return (
    <section className="duplicates">
      <h1>{t('title')}</h1>
      <p className="duplicates__intro">{t('intro')}</p>
      {types.length === 1 && types[0] ? (
        list(types[0])
      ) : (
        <Tabs
          label={t('tabs.label')}
          tabs={types.map((type) => ({
            id: type,
            label: t(`tabs.${type}`, { count: data[type] ?? 0 }),
            content: list(type),
          }))}
        />
      )}
    </section>
  )
}

function GroupList({
  api,
  projectId,
  code,
  type,
}: {
  api: DuplicatesApi
  projectId: string
  code: string
  type: DuplicateType
}) {
  const { t } = useTranslation('duplicates')
  const errorText = useErrorText()
  const queryClient = useQueryClient()
  // Окно объединения — здесь, а не в карточке группы: после слияния группа уходит из списка,
  // а окно с откатом каждого слияния остаётся открытым (с той группой, какой она была).
  const [merging, setMerging] = useState<DuplicateGroup | null>(null)
  const groups = useInfiniteQuery({
    queryKey: [...duplicatesQueryKey(projectId), 'groups', type],
    queryFn: ({ pageParam }) => api.groups(projectId, type, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor,
    retry: false,
  })
  if (groups.isPending) return <Skeleton lines={4} />
  if (groups.isError) return <Notice kind="alert">{errorText(groups.error)}</Notice>
  const all = groups.data.pages.flatMap((page) => page.data)
  const dialog = merging && (
    <MergeDialog
      api={api}
      projectId={projectId}
      group={merging}
      onClose={() => {
        setMerging(null)
        void queryClient.invalidateQueries({ queryKey: duplicatesQueryKey(projectId) })
      }}
    />
  )
  // Окно — на одном месте дерева и при пустом списке: иначе React пересоздал бы его.
  if (all.length === 0) {
    return (
      <>
        {dialog}
        <EmptyState title={t(`empty.${type}`)} />
      </>
    )
  }
  return (
    <>
      {dialog}
      <div className="duplicates__list">
        {all.map((group) => (
          <GroupCard
            key={group.id}
            api={api}
            projectId={projectId}
            code={code}
            group={group}
            onMerge={setMerging}
          />
        ))}
        {groups.hasNextPage && (
          <Button busy={groups.isFetchingNextPage} onClick={() => groups.fetchNextPage()}>
            {t('more')}
          </Button>
        )}
      </div>
    </>
  )
}

const hasKeys = (record: DuplicateContact) => record.phones.length + record.emails.length > 0

/** Телефоны и email контакта через « · »; номер внутри не переносится (тикет crm-build/19). */
function RecordKeys({ record }: { record: DuplicateContact }) {
  return [...record.phones, ...record.emails].map((key, index) => (
    <Fragment key={key}>
      {index > 0 && ' · '}
      {index < record.phones.length ? <PhoneNumber value={key} raw /> : key}
    </Fragment>
  ))
}

function RecordLine({ record, code }: { record: GroupRecord; code: string }) {
  const { t } = useTranslation('duplicates')
  if (isContact(record)) {
    return (
      <>
        <Link to="/p/$code/contacts/$contactId" params={{ code, contactId: record.id }}>
          {recordName(record)}
        </Link>
        <span className="duplicates__meta">
          {hasKeys(record) ? <RecordKeys record={record} /> : t('record.noKeys')}
        </span>
      </>
    )
  }
  return (
    <>
      <Link to="/p/$code/deals/$dealId" params={{ code, dealId: record.id }}>
        {record.title}
      </Link>
      {record.archived && <Badge>{t('record.archived')}</Badge>}
      <span className="duplicates__meta">
        {[
          `${record.pipelineName} · ${record.stageName}`,
          record.contactName ?? t('record.contactHidden'),
          `${record.amount} ${record.currency}`,
          record.ownerName ?? t('record.noOwner'),
        ].join(' · ')}
      </span>
    </>
  )
}

/** Группа для окна объединения одной пары: только две её записи и её причины. */
function pairGroup(group: DuplicateGroup, pair: DuplicatePair): DuplicateGroup {
  const ids = [pair.aId, pair.bId]
  return {
    ...group,
    recordIds: ids,
    reasons: pair.reasons,
    pairs: [pair],
    records: group.records.filter((record) => ids.includes(record.id)),
  }
}

function GroupCard({
  api,
  projectId,
  code,
  group,
  onMerge,
}: {
  api: DuplicatesApi
  projectId: string
  code: string
  group: DuplicateGroup
  /** Открыть окно объединения: для пары — группа из её двух записей, для всей группы — она. */
  onMerge: (target: DuplicateGroup) => void
}) {
  const { t } = useTranslation('duplicates')
  const errorText = useErrorText()
  const queryClient = useQueryClient()
  const [busyPair, setBusyPair] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const byId = new Map(group.records.map((record) => [record.id, record]))
  const name = (id: string) => {
    const record = byId.get(id)
    return record ? recordName(record) : id
  }

  async function notDuplicate(pair: DuplicatePair) {
    setBusyPair(`${pair.aId}:${pair.bId}`)
    setError(null)
    try {
      await api.notDuplicate(projectId, group.type, pair.aId, pair.bId)
      await queryClient.invalidateQueries({ queryKey: duplicatesQueryKey(projectId) })
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusyPair(null)
    }
  }

  return (
    <article
      className="duplicates__group"
      aria-label={t('group.label', { count: group.records.length })}
    >
      <div className="duplicates__reasons">
        {group.reasons.map((reason) => (
          <Badge key={reason} tone="ask">
            {t(`reasons.${reason}`)}
          </Badge>
        ))}
      </div>
      <ul className="duplicates__records">
        {group.records.map((record) => (
          <li key={record.id}>
            <RecordLine record={record} code={code} />
          </li>
        ))}
      </ul>
      <ul className="duplicates__pairs" aria-label={t('group.pairs')}>
        {group.pairs.map((pair) => {
          const names = { a: name(pair.aId), b: name(pair.bId) }
          return (
            <li key={`${pair.aId}:${pair.bId}`}>
              <span>
                {t('group.pair', names)}{' '}
                <span className="duplicates__meta">
                  {pair.reasons.map((reason) => t(`reasons.${reason}`)).join(', ')}
                </span>
              </span>
              {/* Обе кнопки — в строке своей пары, рядом с её названием (тикет
                  crm-pipedrive-look/64): видно, к какой паре они относятся. */}
              <span className="duplicates__actions">
                <Button
                  size="sm"
                  variant="quiet"
                  busy={busyPair === `${pair.aId}:${pair.bId}`}
                  onClick={() => notDuplicate(pair)}
                  aria-label={t('group.notDuplicateLabel', names)}
                >
                  {t('group.notDuplicate')}
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() => onMerge(pairGroup(group, pair))}
                  aria-label={t('group.mergeLabel', names)}
                >
                  {t('group.merge')}
                </Button>
              </span>
            </li>
          )
        })}
      </ul>
      {error && <Notice kind="alert">{error}</Notice>}
      {group.records.length > 2 && (
        // Слияние всех записей группы сразу — отдельной кнопкой группы, не пары.
        <div className="duplicates__actions">
          <Button onClick={() => onMerge(group)}>
            {t('group.mergeAll', { count: group.records.length })}
          </Button>
        </div>
      )}
    </article>
  )
}

/** Числа и списки предпросмотра, которые показывает окно (поле ответа → ключ перевода). */
const PREVIEW_ITEMS = [
  'fields',
  'phones',
  'emails',
  'deals',
  'participations',
  'products',
  'participants',
  'notes',
  'files',
  'tasks',
] as const

function previewCount(preview: MergePreview, key: string): number {
  const value = preview[key]
  if (Array.isArray(value)) return value.length
  return typeof value === 'number' ? value : 0
}

/** Пары конфликтующих сделок в предпросмотре слияния контактов; у сделок их нет. */
function dealPairsOf(preview: MergePreview | undefined): DealPairPreview[] {
  return Array.isArray(preview?.dealPairs) ? (preview.dealPairs as DealPairPreview[]) : []
}

function PreviewOf({
  merged,
  preview,
  onSwap,
}: {
  merged: GroupRecord
  preview: UseQueryResult<MergePreview>
  /** «Поміняти» на паре конфликтующих сделок. */
  onSwap: (pair: DealPairPreview) => void
}) {
  const { t } = useTranslation('duplicates')
  const errorText = useErrorText()
  return (
    <li>
      <strong>{t('merge.from', { name: recordName(merged) })}</strong>
      {preview.isPending && <Skeleton lines={1} />}
      {preview.isError && <Notice kind="alert">{errorText(preview.error)}</Notice>}
      {preview.data && (
        <>
          <DealPairs pairs={dealPairsOf(preview.data)} onSwap={onSwap} />
          <ul className="duplicates__preview">
            {PREVIEW_ITEMS.filter((key) => previewCount(preview.data, key) > 0).map((key) => (
              <li key={key}>{t(`preview.${key}`, { count: previewCount(preview.data, key) })}</li>
            ))}
            {preview.data.tasksHidden === true && <li>{t('preview.tasksHidden')}</li>}
            {preview.data.tasksHidden !== true &&
              PREVIEW_ITEMS.every((key) => previewCount(preview.data, key) === 0) && (
                <li>{t('preview.nothing')}</li>
              )}
          </ul>
        </>
      )}
    </li>
  )
}

/** Слияние, сделанное в окне: можно откатить, пока окно открыто (дальше — карточка записи). */
interface DoneMerge {
  mergedId: string
  mergeId: string
  undone: boolean
}

function MergeDialog({
  api,
  projectId,
  group,
  onClose,
}: {
  api: DuplicatesApi
  projectId: string
  group: DuplicateGroup
  onClose: () => void
}) {
  const { t } = useTranslation('duplicates')
  const format = useFormat()
  const errorText = useErrorText()
  const queryClient = useQueryClient()
  // По умолчанию остаётся самая старая запись: у неё обычно история и сделки.
  const oldest = [...group.records].sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))[0]
  const [survivorId, setSurvivorId] = useState(oldest?.id ?? '')
  /** Для каждой сливаемой записи — сделки пар, которые остаются вместо сделки оставшегося. */
  const [keep, setKeep] = useState<Record<string, string[]>>({})
  const [done, setDone] = useState<DoneMerge[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const others = group.records.filter((record) => record.id !== survivorId)
  const keepOf = (id: string) => keep[id] ?? []
  const started = done.length > 0
  const previews = useQueries({
    queries: others.map((record) => ({
      queryKey: [
        ...duplicatesQueryKey(projectId),
        'preview',
        group.type,
        survivorId,
        record.id,
        keepOf(record.id),
      ],
      queryFn: () => api.preview(projectId, group.type, survivorId, record.id, keepOf(record.id)),
      // После первого слияния предпросмотр не показывается, а о слитой паре API ответил бы 404.
      enabled: !started,
      retry: false,
    })),
  })
  // Пара конфликтующих сделок без права на них: слияние ответило бы 403 MERGE_DEAL_FORBIDDEN.
  const forbidden = previews.some((preview) =>
    dealPairsOf(preview.data).some((pair) => pair.forbidden),
  )
  const name = (id: string) => {
    const record = group.records.find((r) => r.id === id)
    return record ? recordName(record) : id
  }
  const root = duplicatesQueryKey(projectId)
  /** Группы и счётчик заново; `previews: false` — без предпросмотров этого окна. */
  const refresh = ({ previews }: { previews: boolean }) =>
    queryClient.invalidateQueries({
      queryKey: root,
      predicate: ({ queryKey }) => previews || queryKey[root.length] !== 'preview',
    })

  async function confirm() {
    setBusy(true)
    setError(null)
    let merged = false
    try {
      // По одному: каждое слияние — своё действие со своим откатом.
      for (const record of others) {
        if (done.some((merge) => merge.mergedId === record.id && !merge.undone)) continue
        const { mergeId } = await api.merge(
          projectId,
          group.type,
          survivorId,
          record.id,
          keepOf(record.id),
        )
        merged = true
        setDone((list) => [...list, { mergedId: record.id, mergeId, undone: false }])
      }
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
      if (merged) dropMovedTasks(queryClient, projectId)
      // Здесь `started` ещё прежний: окно перерисуется позже, и `enabled` слитую пару не удержит.
      await refresh({ previews: !merged })
    }
  }

  async function undo(merge: DoneMerge) {
    setBusy(true)
    setError(null)
    try {
      await api.undo(projectId, merge.mergeId)
      dropMovedTasks(queryClient, projectId)
      setDone((list) =>
        list.map((item) => (item.mergeId === merge.mergeId ? { ...item, undone: true } : item)),
      )
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
      await refresh({ previews: false })
    }
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('merge.title')}
      className="duplicates__dialog"
      footer={
        started ? (
          <Button onClick={onClose}>{t('merge.close')}</Button>
        ) : (
          <>
            <Button onClick={onClose}>{t('merge.cancel')}</Button>
            <Button variant="primary" busy={busy} disabled={forbidden} onClick={confirm}>
              {t('merge.confirm', { count: others.length })}
            </Button>
          </>
        )
      }
    >
      {!started && (
        <>
          <fieldset className="duplicates__keep">
            <legend>{t('merge.keep')}</legend>
            {group.records.map((record) => (
              <label key={record.id}>
                <input
                  type="radio"
                  name={`survivor-${group.id}`}
                  checked={record.id === survivorId}
                  onChange={() => {
                    setSurvivorId(record.id)
                    setKeep({})
                  }}
                />
                <span>
                  {recordName(record)}{' '}
                  <span className="duplicates__meta">
                    {t('merge.created', {
                      date: format.formatDate(record.createdAt),
                    })}
                    {isContact(record) && hasKeys(record) && (
                      <>
                        {' · '}
                        <RecordKeys record={record} />
                      </>
                    )}
                  </span>
                </span>
              </label>
            ))}
          </fieldset>
          <p>{t('merge.hint', { name: name(survivorId) })}</p>
          <ul className="duplicates__previews">
            {others.map((record, index) => (
              <PreviewOf
                key={`${survivorId}:${record.id}`}
                merged={record}
                preview={previews[index] as UseQueryResult<MergePreview>}
                onSwap={(pair) =>
                  setKeep((value) => ({
                    ...value,
                    [record.id]: swapDealPair(value[record.id] ?? [], pair),
                  }))
                }
              />
            ))}
          </ul>
        </>
      )}
      {started && (
        <ul className="duplicates__done">
          {done.map((merge) => (
            <li key={merge.mergeId}>
              <span>
                {t(merge.undone ? 'merge.undone' : 'merge.merged', {
                  name: name(merge.mergedId),
                  survivor: name(survivorId),
                })}
              </span>
              {!merge.undone && (
                <Button size="sm" busy={busy} onClick={() => undo(merge)}>
                  {t('merge.undo')}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {error && <Notice kind="alert">{error}</Notice>}
    </Dialog>
  )
}
