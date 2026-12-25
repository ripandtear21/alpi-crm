import {
  can,
  type LostReasonGroupSummary,
  type PipelineSummary,
  type RolePermissions,
} from '@alpi/shared'
import { notifyManager, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { CreateWindowHost } from '../../../components/create-window/create-window.tsx'
import { useDescribeCustomChange } from '../../../components/custom-fields/custom-change.tsx'
import type { FieldMember } from '../../../components/custom-fields/field-editor.tsx'
import {
  useAllMembers,
  useDealOwners,
  useOwnerName,
  useTransferOwners,
} from '../../../components/custom-fields/project-members.ts'
import { fromPipedriveQueryKey } from '../../../components/from-pipedrive/from-pipedrive-api.tsx'
import {
  projectQueryKey,
  useCurrentProject,
} from '../../../components/project-switcher/current-project.tsx'
import { Focus } from '../../../components/timeline/focus.tsx'
import { Timeline, timelineQueryKey } from '../../../components/timeline/timeline.tsx'
import type { TimelineApi } from '../../../components/timeline/timeline-api.ts'
import { NoAccess } from '../../../layout/no-access.tsx'
import { Skeleton } from '../../../ui/feedback.tsx'
import { useOwnerWarning } from '../owner-warning.ts'
import {
  type ContactCard,
  type DealCard,
  type DealCardApi,
  DealCardApiError,
} from './deal-card-api.ts'
import { currenciesAt, useDescribeChange, withMergedMark } from './deal-changes.tsx'
import { DealHeader } from './deal-header.tsx'
import { type DealRights, dealRights } from './deal-rights.ts'
import { DealSidebar } from './deal-sidebar.tsx'
import { dropDealCache, dropMovedTasks, HandedOverNotice } from './handed-over.tsx'
import { MergedDealNotice } from './merge/undo-deal-merge.tsx'
import { registrationsQueryKey } from './registrations/registrations.tsx'
import './deal-card.css'

// Карточка сделки (тикет crm-deals/13; spec.md MVP, раздел 5.2): раскладка Pipedrive в стиле
// Actum — шапка на всю ширину (название, ответственный, статусы, путь этапов, воронка), слева
// колонка полей и блоков, справа панель ввода, «Фокус» и «Історія».
//
// Сделка — отдельным запросом `GET /v1/deals/:id`, контакт, организация, воронки, причины и
// товары — своими (ответ карточки одним запросом не делали: решение в результате тикета).
// Карточка меняет сделку только действием пользователя (ADR 0003); ответ действия — новая
// сделка — сразу встаёт в кэш, лента перечитывается.
//
// Сделка вне охвата, удалённая и несуществующая — один экран «немає доступу» без её данных:
// API отвечает на всё это одинаковым 404. Сделка, слитая с другой (тикет crm-intake/02), —
// экран «Угоду об'єднано з Y» со ссылкой на оставшуюся и откатом (ответ 404 DEAL_MERGED).

export interface CardUser {
  id: string
  name: string
}

/** Всё, что нужно частям карточки: сделка, права, справочники и действия. */
export interface DealCardModel {
  api: DealCardApi
  projectId: string
  deal: DealCard
  rights: DealRights
  /** Права роли в проекте: доступ к группам пользовательских полей (тикет crm-fields/06). */
  permissions: RolePermissions
  user: CardUser
  /** Основной контакт; null — его нет, загружается или вне доступа (`contactHidden`). */
  contact: ContactCard | null
  contactHidden: boolean
  pipelines: PipelineSummary[]
  reasons: LostReasonGroupSummary[]
  /**
   * Люди для имён и поля «користувач»: все участники, а без права «користувачі і ролі» — те же,
   * что в `owners`; null — список недоступен.
   */
  members: FieldMember[] | null
  /**
   * Кому можно передать сделку — как в ячейке списка сделок: свою — всем действующим участникам,
   * остальные — людям в охвате; null — список недоступен.
   */
  owners: { id: string; name: string }[] | null
  /** Имя ответственного или нейтральная подпись. */
  ownerName: (ownerId: string | null) => string
  /**
   * Действие со сделкой. Ответ — сделка (кладётся в кэш) или ничего (сделка перечитывается).
   * Возвращает отказ API или null.
   */
  act: (action: () => Promise<DealCard | undefined>) => Promise<unknown>
  /**
   * Сменить ответственного (`null` — в общую очередь); `name` — его имя. Сделка ушла из охвата —
   * вместо карточки сообщение (handed-over.tsx). Возвращает отказ API или null, как `act`.
   */
  transfer: (ownerId: string | null, name: string) => Promise<unknown>
  /** Сделка из ответа правки пользовательского поля: в кэш, лента перечитывается. */
  replace: (changed: DealCard) => void
  /** Перечитать сделку и ленту: после слияния и отката. */
  refresh: () => void
  busy: boolean
}

export function DealCardPage({
  api,
  timeline,
  dealId,
  user,
}: {
  api: DealCardApi
  timeline: TimelineApi
  dealId: string
  user: CardUser
}) {
  const { current } = useCurrentProject()
  if (!current) return <NoAccess />
  return (
    <CreateWindowHost key={`${current.id}|${dealId}`}>
      <DealCardScreen
        api={api}
        timeline={timeline}
        projectId={current.id}
        dealId={dealId}
        user={user}
      />
    </CreateWindowHost>
  )
}

/** Сделку слили с другой: 404 с кодом DEAL_MERGED. */
const isMerged = (error: unknown) =>
  error instanceof DealCardApiError && error.status === 404 && error.code === 'DEAL_MERGED'

/** Сделки нет: удалена, вне охвата или не существовала. */
const isMissing = (error: unknown) =>
  error instanceof DealCardApiError && error.status === 404 && !isMerged(error)

/** Экран сделки без маршрута: страница `/deals/<id>` и боковая панель канбана (тикет crm-pipedrive-look/09). */
export interface DealCardScreenProps {
  api: DealCardApi
  timeline: TimelineApi
  projectId: string
  dealId: string
  user: CardUser
  /**
   * Сделку изменили действием пользователя (этап, статус, поля, слияние): панель канбана
   * перечитывает колонки. Страница сделки его не передаёт.
   */
  onChange?: () => void
  /** Когда сделка загрузится — фокус на её заголовок (открытие панели канбана). */
  focusTitle?: boolean
}

export function DealCardScreen({
  api,
  timeline,
  projectId,
  dealId,
  user,
  onChange,
  focusTitle = false,
}: DealCardScreenProps) {
  const { t } = useTranslation('deal-card')
  const queryClient = useQueryClient()
  const article = useRef<HTMLElement>(null)
  const focused = useRef(false)
  // Фокус на заголовок, когда карточка показана (панель канбана): один раз. Заголовок — h1 шапки
  // (deal-header.tsx); фокус программный, поэтому tabIndex -1, в порядок Tab он не попадает.
  useEffect(() => {
    if (!focusTitle || focused.current) return
    const heading = article.current?.querySelector('h1')
    if (!heading) return
    focused.current = true
    heading.tabIndex = -1
    heading.focus()
  })
  const dealKey = projectQueryKey(projectId, 'deal', dealId)
  /**
   * Кому передали сделку. `gone` — она ушла из охвата (перечитывание ответило 404); нет — на
   * перечитывание ответа не было, это покажет следующее: `reads` — сколько раз сделка к тому
   * времени менялась в кэше. null — не передавали или она видна.
   */
  const [handed, setHanded] = useState<{ to: string; gone: boolean; reads: number } | null>(null)
  const warnOwner = useOwnerWarning()
  const dealReads = () => queryClient.getQueryState(dealKey)?.dataUpdateCount ?? 0
  const deal = useQuery({
    queryKey: dealKey,
    queryFn: () => api.deal(projectId, dealId),
    enabled: !handed?.gone,
    retry: false,
  })
  // null — сделка без контакта (тикет crm-deals/20): спрашивать нечего.
  const primaryContactId = deal.data?.primaryContactId ?? null
  const contact = useQuery({
    queryKey: projectQueryKey(projectId, 'contact', primaryContactId),
    queryFn: () => api.contact(projectId, primaryContactId ?? ''),
    enabled: primaryContactId !== null,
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
  const reasons = useQuery({
    queryKey: projectQueryKey(projectId, 'lost-reasons'),
    queryFn: () => api.lostReasons(projectId),
    retry: false,
  })
  // Люди (тикет crm-pipedrive-look/68): кому передать сделку — `/v1/deals/owners`, как у ячейки
  // «Відповідальний» списка; имена — оттуда же, а с правом «користувачі і ролі» — из всех
  // участников. Ответственного нет ни там, ни там (отключён) — имя из строки списка сделок.
  const allMembers = useAllMembers(api, projectId, access.data?.permissions)
  const owners = useDealOwners(api, projectId)
  const rights = access.data && deal.data ? dealRights(access.data, deal.data) : null
  const anyone = useTransferOwners(api, projectId, rights?.transferToAnyone ?? false)
  const members = allMembers.members ?? owners.members
  const listedOwnerName = useOwnerName({
    projectId,
    entity: 'deals',
    ownerId: deal.data?.ownerId ?? null,
    userId: user.id,
    known: { members, settled: allMembers.settled && owners.settled },
    load: (ownerId) => api.ownerName(projectId, ownerId),
  })

  const action = useMutation({
    mutationFn: (run: () => Promise<DealCard | undefined>) => run(),
    // Правка закончена, когда карточка показывает новую сделку: иначе закрытая форма на миг
    // показала бы прежнее значение. Ответ без сделки (снят участник, строка товара) — новая сделка
    // перечитывается; о новых данных кэш сообщает карточке не сразу, а через notifyManager.
    onSuccess: async (changed) => {
      if (changed) queryClient.setQueryData(dealKey, changed)
      const reread = changed ? undefined : queryClient.invalidateQueries({ queryKey: dealKey })
      onChange?.()
      await reread
      await new Promise<void>((done) => notifyManager.schedule(done))
    },
    // Ленту правка не ждёт: без связи её запросы повторяются несколько секунд, и всё это время не
    // было бы ни отказа, ни отмены.
    onSettled: () => {
      void queryClient.invalidateQueries({
        queryKey: timelineQueryKey(projectId, 'deals', dealId),
      })
    },
  })
  const describeCustom = useDescribeCustomChange(projectId, 'deal', access.data?.permissions)
  const describeChange = useDescribeChange({
    pipelines: pipelines.data ?? [],
    reasons: reasons.data ?? [],
    ownerName: (ownerId) => ownerName(ownerId),
    loadProducts: () => api.products(projectId),
    records: { api, projectId, permissions: access.data?.permissions },
  })

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: dealKey })
    void queryClient.invalidateQueries({ queryKey: timelineQueryKey(projectId, 'deals', dealId) })
    // Слияние и его откат переносят регистрации между сделками (тикет crm-intake/09).
    void queryClient.invalidateQueries({
      queryKey: registrationsQueryKey(projectId, { kind: 'deal', id: dealId }),
    })
    // Блок «Из Pipedrive» показывает и непринятое слитой сделки (тикет crm-pipedrive-sync/45).
    void queryClient.invalidateQueries({
      queryKey: fromPipedriveQueryKey(projectId, 'deals', dealId),
    })
    onChange?.()
  }

  function ownerName(ownerId: string | null): string {
    if (ownerId === null) return t('owner.queue')
    if (ownerId === user.id) return user.name
    return (
      members?.find((member) => member.userId === ownerId)?.name ??
      (ownerId === deal.data?.ownerId ? listedOwnerName : null) ??
      t('owner.hidden')
    )
  }

  // Уход показало следующее чтение: прежние данные из кэша убираются и тогда. Эффект — после всех
  // запросов экрана: запрос, чей эффект идёт позже, тут же загрузил бы убранный контакт снова.
  // Сделку успели прочитать — после передачи она видна, и такой 404 уже не о передаче.
  const goneLater =
    handed !== null && !handed.gone && isMissing(deal.error) && handed.reads === dealReads()
  useEffect(() => {
    if (!goneLater) return
    setHanded((last) => last && { ...last, gone: true })
    dropDealCache(queryClient, projectId, dealId)
  }, [goneLater, queryClient, projectId, dealId])

  if (handed && (handed.gone || goneLater)) return <HandedOverNotice name={handed.to} />
  if (deal.isError) {
    const failure = deal.error instanceof DealCardApiError ? deal.error : null
    if (isMerged(failure)) {
      return (
        <MergedDealNotice
          api={api}
          projectId={projectId}
          details={failure?.details ?? {}}
          canUndo={access.data ? can(access.data.permissions, 'deals', 'edit') : false}
          onUndone={refresh}
        />
      )
    }
    if (failure?.status === 404 || failure?.status === 403) return <NoAccess />
    return (
      <p className="ui-notice" role="alert">
        {t('errors.unknown')}
      </p>
    )
  }
  if (access.isError || pipelines.isError) {
    return (
      <p className="ui-notice" role="alert">
        {t('errors.unknown')}
      </p>
    )
  }
  if (deal.isPending || access.isPending || pipelines.isPending || !rights) {
    return <Skeleton lines={5} label={t('loading')} />
  }

  const act = (run: () => Promise<DealCard | undefined>): Promise<unknown> =>
    action.mutateAsync(run).then(
      () => null,
      (error: unknown) => error,
    )

  async function transfer(ownerId: string | null, name: string) {
    let gone = false
    let unread = false
    const failure = await act(async () => {
      const changed = await api.update(projectId, dealId, { ownerId })
      warnOwner(changed, name)
      // Видна ли ещё сделка, знает сервер: состава команд у клиента нет.
      try {
        await api.deal(projectId, dealId)
        setHanded(null)
      } catch (error) {
        gone = isMissing(error)
        unread = !gone && !isMerged(error)
        setHanded(gone ? { to: name, gone, reads: 0 } : null)
        // Сделку тут же слили: сообщение о слиянии покажет перечитывание (ответ без сделки).
        if (isMerged(error)) return undefined
      }
      return changed
    })
    if (failure === null) dropMovedTasks(queryClient, projectId)
    if (gone) dropDealCache(queryClient, projectId, dealId)
    // После правки: новую сделку в кэш кладёт она сама, это ещё не чтение.
    if (unread) setHanded({ to: name, gone: false, reads: dealReads() })
    return failure
  }

  const model: DealCardModel = {
    api,
    projectId,
    deal: deal.data,
    rights,
    permissions: access.data.permissions,
    user,
    contact: contact.data ?? null,
    contactHidden: contact.isError,
    pipelines: pipelines.data,
    reasons: reasons.data ?? [],
    members,
    owners: anyone ?? owners.members?.map(({ userId, name }) => ({ id: userId, name })) ?? null,
    ownerName,
    act,
    transfer,
    replace: (changed) => {
      queryClient.setQueryData(dealKey, changed)
      onChange?.()
      void queryClient.invalidateQueries({
        queryKey: timelineQueryKey(projectId, 'deals', dealId),
      })
    },
    refresh,
    busy: action.isPending,
  }

  return (
    <article ref={article} className="deal-card" aria-label={deal.data.title}>
      <DealHeader card={model} />
      {/* Номер сделки в Pipedrive (тикет crm-pipedrive-sync/03): только если он есть. */}
      {typeof deal.data.pipedriveId === 'number' && (
        <p className="deal-card__row3">
          {t('pipedriveNumber', { number: String(deal.data.pipedriveId) })}
        </p>
      )}
      <div className="deal-card__body">
        <DealSidebar card={model} />
        <div className="deal-card__main">
          <Timeline
            api={timeline}
            projectId={projectId}
            entity="deals"
            id={dealId}
            currentUserId={user.id}
            canWrite={model.rights.edit}
            canDeleteOthers={model.rights.remove}
            describeChange={(change, item, items) =>
              withMergedMark(
                change,
                describeCustom(change) ??
                  describeChange(change, currenciesAt(item, items, deal.data.currency)),
              )
            }
            focus={
              <Focus
                api={timeline}
                projectId={projectId}
                entity="deals"
                id={dealId}
                currentUserId={user.id}
                permissions={access.data.permissions}
              />
            }
          />
        </div>
      </div>
    </article>
  )
}
