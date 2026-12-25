import {
  type AuditEntry,
  can,
  closedWithout,
  isProjectAuditAction,
  isRequirableSystemField,
  MERGE_UNDO_DAYS,
  PROJECT_AUDIT_ACTIONS,
  type ProjectAuditAction,
  type RequirableSystemField,
  type RolePermissions,
} from '@alpi/shared'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSystemFieldName } from '../../components/custom-fields/system-fields-form.tsx'
import {
  projectQueryKey,
  useCurrentProject,
} from '../../components/project-switcher/current-project.tsx'
import { useFormat } from '../../format/format-provider.tsx'
import { type AuditApi, AuditApiError } from './audit-api.ts'
import './audit.css'
import './settings.css'
import { Button } from '../../ui/button.tsx'
import { UndoMergeDialog } from '../contacts/merge/undo-merge.tsx'
import { UndoDealMergeDialog } from '../deals/$dealId/merge/undo-deal-merge.tsx'
import { useSectionRights } from './section-rights.tsx'

// Настройки → журнал: опасные действия в текущем проекте, новые сверху, с фильтром по
// действию и пользователю; следующая страница — кнопкой «Показати ще». Право — «доступ до
// налаштувань проєкту» (у шаблонов — только администратор); без него API отвечает 403.
// У слияния контактов (тикет crm-intake/01) и сделок (тикет crm-intake/02) — «Скасувати
// об'єднання» 30 дней: можно ли его ещё откатить, решает API (уже откачено, позднее слияние —
// отказ с объяснением).

/** Слияние из записи журнала, которое откатывают. */
interface UndoableMerge {
  type: 'contact' | 'deal'
  id: string
}

/**
 * Слияние из записи журнала, которое ещё может откатиться (срок — MERGE_UNDO_DAYS, общий с API);
 * null — нет.
 */
function undoableMerge(entry: AuditEntry<ProjectAuditAction>, now: number): UndoableMerge | null {
  const type =
    entry.action === 'contact.merged' ? 'contact' : entry.action === 'deal.merged' ? 'deal' : null
  if (type === null) return null
  const mergeId = entry.details.mergeId
  if (typeof mergeId !== 'string') return null
  const age = now - Date.parse(entry.occurredAt)
  return age < MERGE_UNDO_DAYS * 24 * 60 * 60 * 1000 ? { type, id: mergeId } : null
}

/** «Скасувати об'єднання» у записи журнала о слиянии контактов или сделок; нет слияния — ничего. */
function UndoMergeButton({
  merge,
  onUndo,
}: {
  merge: UndoableMerge | null
  onUndo: (merge: UndoableMerge) => void
}) {
  const { t } = useTranslation('audit')
  if (merge === null) return null
  return (
    <>
      {' '}
      <Button size="sm" type="button" onClick={() => onUndo(merge)}>
        {t('undoMerge')}
      </Button>
    </>
  )
}

export function AuditPage({ api }: { api: AuditApi }) {
  const { t } = useTranslation('audit')
  const { current } = useCurrentProject()
  if (!current) {
    return (
      <section>
        <h1>{t('title')}</h1>
        <p>{t('noProject')}</p>
      </section>
    )
  }
  // key: при смене проекта фильтры начинаются заново.
  return <AuditLog key={current.id} api={api} projectId={current.id} />
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function part(details: Record<string, unknown>, key: 'before' | 'after') {
  const value = details[key]
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

/** Что именно изменилось — одной строкой. `permissions` — права читающего; null — ещё не пришли. */
function useSummary(permissions: RolePermissions | null) {
  const { t } = useTranslation('audit')
  // Имена массовых операций — те же, что на экране «Історія змін».
  const { t: tHistory } = useTranslation('history')
  const systemFieldName = useSystemFieldName()
  const format = useFormat()
  /** Дата «с …» из подробностей — по личным настройкам формата; не дата — как есть. */
  const sinceText = (value: unknown): string => {
    const since = Date.parse(text(value))
    return Number.isNaN(since) ? text(value) : format.formatDateTime(since)
  }
  const count = (value: unknown) => (typeof value === 'number' ? value : '')
  /** Называть ли обязательное поле: закрытое для роли — нет, как в настройке воронки. */
  const named = (field: RequirableSystemField): boolean => {
    const resource = closedWithout(field)
    return resource === null || (permissions !== null && can(permissions, resource, 'view'))
  }
  /** Имя записи в кавычках; читающему она не видна или удалена — id. */
  const nameOf = (entry: AuditEntry<ProjectAuditAction>, id: string): string => {
    const title = entry.titles?.[id]
    return title === undefined ? id : `«${title}»`
  }
  return (entry: AuditEntry<ProjectAuditAction>): string => {
    const before = part(entry.details, 'before')
    const after = part(entry.details, 'after')
    switch (entry.action) {
      case 'member.role_changed':
        return t('summary.roleChanged', {
          user: entry.entityName ?? entry.entityId ?? '',
          before: text(before.roleName),
          after: text(after.roleName),
        })
      case 'role.created':
        return text(after.name)
      case 'role.deleted':
        return text(before.name)
      case 'role.updated': {
        const changes: string[] = []
        if ('name' in after) {
          changes.push(t('summary.renamed', { before: text(before.name), after: text(after.name) }))
        }
        if ('permissions' in after) changes.push(t('summary.permissionsChanged'))
        return changes.join('; ')
      }
      case 'member.added':
      case 'member.created':
      case 'member.enabled':
      case 'member.password_issued':
      case 'member.sign_in_reset':
        return entry.entityName ?? entry.entityId ?? ''
      // Вёл команды — они остались без тимлида (тикет crm-build/28). `ledTeam` — записи до
      // crm-build/30, когда команда у человека была одна.
      case 'member.disabled': {
        const user = entry.entityName ?? entry.entityId ?? ''
        const { ledTeam, ledTeams } = entry.details
        const names = (Array.isArray(ledTeams) ? ledTeams : [ledTeam]).flatMap(
          (team: { name?: unknown } | undefined) => text(team?.name) || [],
        )
        if (names.length === 0) return user
        return names.length === 1
          ? t('summary.leadDisabled', { user, team: names[0] })
          : t('summary.leadsDisabled', { user, teams: names.join(', ') })
      }
      case 'member.renamed':
        return t('summary.renamed', { before: text(before.name), after: text(after.name) })
      case 'member.email_changed':
        return t('summary.emailChanged', {
          user: entry.entityName ?? entry.entityId ?? '',
          before: text(before.email),
          after: text(after.email),
        })
      case 'member.team_added':
        return t('summary.teamAdded', {
          user: entry.entityName ?? entry.entityId ?? '',
          team: text(after.teamName),
        })
      case 'member.team_removed':
        return t('summary.teamRemoved', {
          user: entry.entityName ?? entry.entityId ?? '',
          team: text(before.teamName),
        })
      // Записи до crm-build/30: команда у человека была одна, теперь её добавляют и убирают.
      case 'member.team_changed':
        return t('summary.teamChanged', {
          user: entry.entityName ?? entry.entityId ?? '',
          before: text(before.teamName) || t('summary.noTeam'),
          after: text(after.teamName) || t('summary.noTeam'),
        })
      case 'team.created':
        return t('summary.teamCreated', { team: text(after.name), lead: text(after.leadName) })
      case 'team.updated':
        return t('summary.renamed', { before: text(before.name), after: text(after.name) })
      case 'team.deleted':
        return text(before.name)
      case 'contact.purged':
      case 'organization.purged':
      case 'deal.purged':
        return entry.entityId ?? ''
      // Тикет crm-intake/01: слияние контактов и его откат — оставшийся и слитый.
      case 'contact.merged':
      case 'contact.unmerged':
        return t(entry.action === 'contact.merged' ? 'summary.merged' : 'summary.unmerged', {
          merged: nameOf(entry, text(entry.details.mergedContactId)),
          survivor: nameOf(entry, entry.entityId ?? ''),
        })
      // Тикет crm-intake/02: слияние сделок и его откат — оставшаяся и слитая.
      case 'deal.merged':
      case 'deal.unmerged':
        return t(entry.action === 'deal.merged' ? 'summary.dealMerged' : 'summary.dealUnmerged', {
          merged: nameOf(entry, text(entry.details.mergedDealId)),
          survivor: nameOf(entry, entry.entityId ?? ''),
        })
      // Тикет crm-deals/12: выгрузка списка в CSV.
      case 'export.downloaded':
        return t(`summary.list.${text(entry.details.list) as 'deals'}`, {
          defaultValue: t('summary.list.other'),
        })
      case 'team.lead_assigned':
        return t('summary.leadAssigned', {
          team: text(entry.details.team),
          before: text(before.leadName) || t('summary.noLead'),
          after: text(after.leadName),
        })
      case 'bulk.started':
        return tHistory(`actions.${text(entry.details.action) as 'deals.trash'}`, {
          defaultValue: t('summary.bulkOther'),
        })
      // Тикет crm-deals/02: воронки, этапы и причины проигрыша.
      case 'pipeline.created':
      case 'lost_reason_group.created':
      // Тикет crm-tasks/02: типы задач.
      case 'task_type.created':
      // Тикет crm-pipedrive-look/41: метки сделок.
      case 'deal_label.created':
        return text(after.name)
      case 'deal_label.deleted':
        return t('summary.labelDeleted', {
          name: text(before.name),
          count: typeof entry.details.dealCount === 'number' ? entry.details.dealCount : 0,
        })
      // Тикет crm-tasks/19: результаты задач и языки контакта; названия на двух языках — через дробь.
      case 'task_result.created':
      case 'task_result.deleted':
      case 'contact_language.created':
      case 'contact_language.deleted':
      // Тикет crm-build/38: валюты проекта — кодом.
      case 'currency.created':
      case 'currency.deleted':
        return text(entry.details.name)
      case 'currency.updated': {
        const changes: string[] = []
        if ('default' in after) {
          const [from, to] = [text(before.default), text(after.default)]
          changes.push(t('summary.currencyDefault', { before: from, after: to }))
        }
        if ('archived' in after) {
          const state = after.archived === true ? t('summary.archived') : t('summary.restored')
          changes.push(`${text(entry.details.name)}: ${state}`)
        }
        return changes.join('; ')
      }
      case 'task_result.updated':
      case 'contact_language.updated': {
        const names = (side: Record<string, unknown>) =>
          [text(side.nameUk) || text(entry.details.name), text(side.nameRu)]
            .filter((name) => name !== '')
            .join(' / ')
        const changes: string[] = []
        if ('nameUk' in after || 'nameRu' in after) {
          changes.push(t('summary.renamed', { before: names(before), after: names(after) }))
        }
        if ('archived' in after) {
          changes.push(after.archived === true ? t('summary.archived') : t('summary.restored'))
        }
        return 'archived' in after && changes.length === 1
          ? `${text(entry.details.name)}: ${changes[0]}`
          : changes.join('; ')
      }
      case 'stage.created':
        return t('summary.inside', { parent: text(entry.details.pipeline), name: text(after.name) })
      case 'lost_reason.created':
        return t('summary.inside', { parent: text(entry.details.group), name: text(after.name) })
      case 'stage.deleted':
        return t('summary.inside', {
          parent: text(entry.details.pipeline),
          name: text(before.name),
        })
      case 'pipeline.updated':
      case 'stage.updated':
      case 'lost_reason_group.updated':
      case 'lost_reason.updated':
      case 'task_type.updated':
      case 'deal_label.updated': {
        const changes: string[] = []
        if ('name' in after) {
          changes.push(t('summary.renamed', { before: text(before.name), after: text(after.name) }))
        }
        if ('icon' in after) {
          changes.push(
            t('summary.iconChanged', { before: text(before.icon), after: text(after.icon) }),
          )
        }
        if ('color' in after) {
          changes.push(
            t('summary.colorChanged', { before: text(before.color), after: text(after.color) }),
          )
        }
        if ('code' in after) {
          changes.push(
            t('summary.codeChanged', { before: text(before.code), after: text(after.code) }),
          )
        }
        if ('isUpsell' in after) {
          changes.push(after.isUpsell === true ? t('summary.upsellOn') : t('summary.upsellOff'))
        }
        if ('archived' in after) {
          changes.push(after.archived === true ? t('summary.archived') : t('summary.restored'))
        }
        // Обязательные системные поля сделки в воронке (тикет crm-fields/11).
        if (Array.isArray(after.requiredFields)) {
          const system = after.requiredFields
            .map((rule: { field?: unknown } | null) => rule?.field)
            .filter(isRequirableSystemField)
          const fields = system.filter(named).map(systemFieldName)
          const closed = system.length - fields.length
          if (closed > 0) fields.push(t('summary.requiredClosedFields', { count: closed }))
          // Свои поля контакта и организации (тикет crm-fields/12) в журнале — без названий.
          const own = after.requiredFields.filter(
            (rule: { fieldId?: unknown } | null) => typeof rule?.fieldId === 'string',
          ).length
          if (own > 0) fields.push(t('summary.requiredOwnFields', { count: own }))
          changes.push(
            fields.length > 0
              ? t('summary.requiredFields', { fields: fields.join(', ') })
              : t('summary.requiredFieldsNone'),
          )
        }
        const name = text(entry.details.name)
        return name !== '' && !('name' in after)
          ? `${name}: ${changes.join('; ')}`
          : changes.join('; ')
      }
      case 'pipeline.reordered':
      case 'lost_reason_group.reordered':
      case 'task_type.reordered':
      case 'deal_label.reordered':
      case 'task_result.reordered':
      case 'contact_language.reordered':
      case 'currency.reordered':
        return t('summary.reordered')
      // Тикет crm-pipedrive-look/02: закрепление заметки — чья заметка.
      case 'note.pinned':
      case 'note.unpinned': {
        const id = nameOf(entry, text(entry.details.recordId))
        if (entry.details.recordType === 'contact') return t('summary.noteOfContact', { id })
        if (entry.details.recordType === 'organization') {
          return t('summary.noteOfOrganization', { id })
        }
        return t('summary.noteOfDeal', { id })
      }
      case 'stage.reordered':
        return `${text(entry.details.pipeline)}: ${t('summary.reordered')}`
      case 'lost_reason.reordered':
        return `${text(entry.details.group)}: ${t('summary.reordered')}`
      // Тикет crm-deals/25: настройки проекта — пока одна, «Вимагати причину програшу».
      case 'project.settings_updated':
        return t(
          after.lostReasonRequired === true
            ? 'summary.lostReasonRequired'
            : 'summary.lostReasonOptional',
        )
      case 'project.preset_applied':
        return t('summary.presetApplied', { preset: text(entry.details.preset) })
      // Тикет crm-fields/01: конструктор полей; в подробностях — название (и код) поля.
      case 'field_group.reordered':
      case 'field.reordered':
        return t('summary.reordered')
      case 'field_group.created':
      case 'field_group.updated':
      case 'field_group.deleted':
      case 'field.created':
      case 'field.updated':
      case 'field.archived':
      case 'field.restored':
      case 'field.deleted':
      case 'field.purge_requested':
      case 'field.purged':
      case 'field_option.created':
      case 'field_option.updated':
      case 'field_option.reordered': {
        const code = text(entry.details.code)
        return code === '' ? text(entry.details.name) : `${text(entry.details.name)} (${code})`
      }
      // Тикет crm-api/01: ключи API; изменение по ключу — метод и путь запроса.
      case 'api_key.created':
      case 'api_key.reissued':
      case 'api_key.revoked':
        return text(entry.details.name)
      case 'api_key.request':
        return `${text(entry.details.method)} ${text(entry.details.path)}`
      // Тикет crm-api/06: адреса событий — адрес (секрета в подробностях нет).
      case 'webhook_endpoint.created':
      case 'webhook_endpoint.deleted':
      case 'webhook_endpoint.secret_rotated':
      case 'webhook_endpoint.enabled':
      case 'webhook_endpoint.disabled':
        return text(entry.details.url)
      case 'webhook_endpoint.updated':
        return text(after.url)
      // Тикет crm-intake/03: источники регистраций — название (ключа в подробностях нет).
      case 'intake_source.created':
      case 'intake_source.key_reissued':
      case 'intake_source.disabled':
      case 'intake_source.enabled':
        return text(entry.details.name)
      // Тикеты crm-intake/13 и 16: куда теперь идёт регистрация источника; остальное — общими словами.
      case 'intake_source.updated':
        if (after.dealMode === before.dealMode) {
          return t('summary.sourceSettings', { name: text(after.name) })
        }
        return t(`summary.sourceDeal.${text(after.dealMode)}`, {
          name: text(after.name),
          defaultValue: text(after.name),
        })
      // Тикет crm-api/09: «догнать события с даты» — адрес, дата и сколько событий поставлено.
      case 'webhook_endpoint.caught_up':
        return t('summary.caughtUp', {
          url: text(entry.details.url),
          since: sinceText(entry.details.since),
          n: typeof entry.details.queued === 'number' ? entry.details.queued : '',
        })
      // Тикет crm-intake/06: «провести заново» входящие с даты — запуск и итог по исходам.
      case 'inbound.replay_started':
        return t('summary.replayStarted', { since: sinceText(entry.details.since) })
      case 'inbound.replay_finished':
        return t('summary.replayFinished', {
          since: sinceText(entry.details.since),
          accepted: count(entry.details.accepted),
          repeats: count(entry.details.repeats),
          errors: count(entry.details.errors),
          // Тикет crm-intake/08: просмотры вебинара без регистрации; в записях до 08 поля нет — 0.
          unmatched: count(entry.details.unmatched ?? 0),
        })
      // Тикет crm-history/03: откат операции — запуск и итог; краткое описание — экраны отката.
      case 'history.undo_started':
      case 'history.undone':
        return ''
      // Тикет crm-filters/04: сохранённые фильтры — название; у изменения — «было → стало».
      case 'saved_filter.created':
        return text(after.name)
      case 'saved_filter.deleted':
        return text(before.name)
      // Тикет crm-pipedrive-sync/42: у прежней копии какой сделки оставалось созданное в CRM.
      case 'pipedrive_issue.closed':
        return entry.details.pipedriveId === null
          ? t('summary.issueClosedNoNumber')
          : t('summary.issueClosed', { id: text(entry.details.pipedriveId) })
      case 'saved_filter.updated':
        return 'name' in after
          ? t('summary.renamed', { before: text(before.name), after: text(after.name) })
          : text(entry.details.name)
    }
  }
}

function AuditLog({ api, projectId }: { api: AuditApi; projectId: string }) {
  const { t } = useTranslation('audit')
  const summary = useSummary(useSectionRights(projectId, api.access).permissions)
  const [action, setAction] = useState<ProjectAuditAction | ''>('')
  const [actor, setActor] = useState('')
  const [undoing, setUndoing] = useState<UndoableMerge | null>(null)
  const filter = { ...(action ? { action } : {}), ...(actor ? { actor } : {}) }

  const actors = useQuery({
    queryKey: projectQueryKey(projectId, 'audit', 'actors'),
    queryFn: () => api.actors(projectId),
    retry: false,
  })
  const log = useInfiniteQuery({
    queryKey: projectQueryKey(projectId, 'audit', filter),
    queryFn: ({ pageParam }) =>
      api.page(projectId, { ...filter, ...(pageParam ? { cursor: pageParam } : {}) }),
    initialPageParam: '',
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: false,
  })

  const format = useFormat()
  const now = Date.now()

  if (log.isError) {
    const denied = log.error instanceof AuditApiError && log.error.status === 403
    return (
      <section>
        <h1>{t('title')}</h1>
        <p className="ui-notice" role="alert">
          {denied ? t('noAccess') : t('error')}
        </p>
      </section>
    )
  }

  const entries = log.data?.pages.flatMap((page) => page.items) ?? []

  return (
    <section className="audit">
      <h1>{t('title')}</h1>
      <form className="audit__filters" aria-label={t('filtersLabel')}>
        <label>
          {t('filter.action')}
          <select
            className="ui-select ui-select--sm"
            value={action}
            onChange={(e) => setAction(isProjectAuditAction(e.target.value) ? e.target.value : '')}
          >
            <option value="">{t('filter.anyAction')}</option>
            {PROJECT_AUDIT_ACTIONS.map((code) => (
              <option key={code} value={code}>
                {t(`actions.${code}`)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t('filter.actor')}
          <select
            className="ui-select ui-select--sm"
            value={actor}
            onChange={(e) => setActor(e.target.value)}
          >
            <option value="">{t('filter.anyActor')}</option>
            {(actors.data ?? []).map((a) => (
              <option key={a.id} value={a.id}>
                {a.name} ({a.email})
              </option>
            ))}
          </select>
        </label>
      </form>

      {log.isPending ? (
        <p>{t('loading')}</p>
      ) : entries.length === 0 ? (
        <p>{t('empty')}</p>
      ) : (
        <div className="ui-table-wrap">
          <table className="ui-table audit__table">
            <caption>{t('tableCaption')}</caption>
            <thead>
              <tr>
                <th scope="col">{t('column.time')}</th>
                <th scope="col">{t('column.actor')}</th>
                <th scope="col">{t('column.action')}</th>
                <th scope="col">{t('column.details')}</th>
                <th scope="col">{t('column.ip')}</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => (
                <tr key={entry.id}>
                  <td>
                    <time dateTime={entry.occurredAt}>
                      {format.formatDateTime(entry.occurredAt, { seconds: true })}
                    </time>
                  </td>
                  <td>
                    {entry.actor
                      ? entry.actor.name
                      : entry.apiKey
                        ? t('apiKeyActor', { name: entry.apiKey.name })
                        : t('system')}
                  </td>
                  <td>{t(`actions.${entry.action}`)}</td>
                  <td>
                    {summary(entry)}
                    <UndoMergeButton merge={undoableMerge(entry, now)} onUndo={setUndoing} />
                  </td>
                  <td>{entry.ip ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {undoing?.type === 'contact' && (
        <UndoMergeDialog
          projectId={projectId}
          mergeId={undoing.id}
          mergedName={null}
          onClose={() => setUndoing(null)}
          onUndone={() => void log.refetch()}
        />
      )}
      {undoing?.type === 'deal' && (
        <UndoDealMergeDialog
          projectId={projectId}
          mergeId={undoing.id}
          mergedTitle={null}
          onClose={() => setUndoing(null)}
          onUndone={() => void log.refetch()}
        />
      )}
      {log.hasNextPage && (
        <Button
          size="sm"
          type="button"
          onClick={() => log.fetchNextPage()}
          disabled={log.isFetchingNextPage}
        >
          {t('more')}
        </Button>
      )}
    </section>
  )
}
