import {
  type ApiKeySummary,
  type ApiKeyWithSecret,
  instantOf,
  MAX_API_KEY_NAME_LENGTH,
  type RoleSummary,
  SCOPED_RESOURCES,
  UNDO_WINDOW_DAYS,
  type UndoPreview,
  type UndoReportItem,
} from '@alpi/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { DateInput, useDateProblem } from '../../components/date-input/date-input.tsx'
import {
  projectQueryKey,
  useCurrentProject,
} from '../../components/project-switcher/current-project.tsx'
import { StaleNotice } from '../../components/stale-notice/stale-notice.tsx'
import { useFormat, useProjectFormat, useZones } from '../../format/format-provider.tsx'
import { useZoneHint, useZoneText } from '../../format/zone-mark.tsx'
import { typedInstant } from '../../format/zones.ts'
import { loadFailed, useOfflineText } from '../../offline.ts'
import { Button } from '../../ui/button.tsx'
import { Dialog } from '../../ui/dialog.tsx'
import { Field, Input, Select } from '../../ui/field.tsx'
import type { ApiKeysApi, KeyUndoPeriod } from './api-keys-api.ts'
import { type Notice, NoticeLine } from './directory-controls.tsx'
import { HistoryApiError, MERGE_SECTION_ENTITY } from './history/history-api.tsx'
import { UndoDialog } from './history/undo-dialog.tsx'
import { RolesApiError } from './roles-api.ts'
import { useRoleName } from './roles-page.tsx'
import { RightsFailed, useSectionRights } from './section-rights.tsx'
import './api-keys.css'

// Налаштування → Ключі API (тикет crm-api/01): ключи доступа внешней автоматизации к проекту.
// Список (название, роль, первые символы секрета, кто и когда создал, срок, последний запрос,
// отозван ли); создание — название, роль и срок по желанию; секрет показывается один раз в
// окне с кнопкой «скопіювати»; перевыпуск и отзыв — с подтверждением. Секрет живёт только в
// состоянии окна и пропадает, когда окно закрыли. Создать, перевыпустить и отозвать — своё действие
// права «інтеграції» и ещё «користувачі та ролі: змінювати»: ключ выдаёт роль. Без них — только список.
// «Скасувати зміни за період…» (тикет crm-history/09) — у каждого ключа, и у отозванного, только
// администратору проекта: окно периода «з — по» (начало не раньше UNDO_WINDOW_DAYS дней назад, по
// умолчанию — последний час) делает предпросмотр, дальше — общее окно отката тикета 07 с
// разделом слияний ключа в отчёте.

export function ApiKeysPage({ api }: { api: ApiKeysApi }) {
  const { t } = useTranslation('settings')
  const { current } = useCurrentProject()
  if (!current) {
    return (
      <section>
        <h1>{t('apiKeys.title')}</h1>
        <p>{t('apiKeys.noProject')}</p>
      </section>
    )
  }
  return <ApiKeysEditor key={current.id} api={api} projectId={current.id} />
}

export function useApiKeyErrorText() {
  const { t } = useTranslation('settings')
  const offlineText = useOfflineText()
  return (error: unknown) => {
    const offline = offlineText(error)
    if (offline) return offline
    const code = error instanceof RolesApiError ? error.code : ''
    return t(`apiKeys.errors.${code}`, {
      defaultValue: t(`roles.errors.${code}`, { defaultValue: t('roles.errors.unknown') }),
    })
  }
}

/** Охват роли не «все» хотя бы для одной части системы: ключ увидит только общую очередь. */
function narrowScope(role: RoleSummary): boolean {
  if (role.isAdmin) return false
  return SCOPED_RESOURCES.some((resource) => {
    const scope = role.permissions.scopes[resource]
    return scope.read !== 'all' || scope.write !== 'all'
  })
}

/** Подтверждение перевыпуска или отзыва ключа. */
type Confirm = { action: 'reissue' | 'revoke'; key: ApiKeySummary } | null

function ApiKeysEditor({ api, projectId }: { api: ApiKeysApi; projectId: string }) {
  const { t } = useTranslation('settings')
  const errorText = useApiKeyErrorText()
  const queryClient = useQueryClient()
  const key = projectQueryKey(projectId, 'api-keys')
  const keys = useQuery({ queryKey: key, queryFn: () => api.list(projectId), retry: false })
  const rights = useSectionRights(projectId, api.access)
  const grantsRole = rights.can('users_roles', 'edit')
  const integrations = rights.actions('integrations')
  const [notice, setNotice] = useState<Notice>(null)
  const [creating, setCreating] = useState(false)
  const [confirm, setConfirm] = useState<Confirm>(null)
  const [issued, setIssued] = useState<ApiKeyWithSecret | null>(null)
  const [undoing, setUndoing] = useState<ApiKeySummary | null>(null)
  // Кнопку отката видит только администратор; отказ или ошибка проверки — кнопки нет.
  const admin = useQuery({
    queryKey: projectQueryKey(projectId, 'api-keys-admin'),
    queryFn: () => api.isAdmin(projectId),
    retry: false,
  })

  const change = useMutation({
    mutationFn: (action: () => Promise<unknown>) => action(),
    onError: (error) => setNotice({ kind: 'alert', text: errorText(error) }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: key }),
  })

  /** Выполняет изменение; ответ API или null, если отказ (он уже показан сообщением). */
  const run = <T,>(action: () => Promise<T>): Promise<T | null> => {
    setNotice(null)
    return change.mutateAsync(action).then(
      (value) => value as T,
      () => null,
    )
  }

  if (keys.isPending || (rights.pending && !keys.isError)) return <p>{t('apiKeys.loading')}</p>
  if (loadFailed(keys)) {
    const denied = keys.error instanceof RolesApiError && keys.error.status === 403
    return (
      <section>
        <h1>{t('apiKeys.title')}</h1>
        <p className="ui-notice" role="alert">
          {denied ? t('apiKeys.noAccess') : t('roles.errors.unknown')}
        </p>
      </section>
    )
  }

  const confirmAction = async () => {
    if (!confirm) return
    const { action, key: target } = confirm
    setConfirm(null)
    if (action === 'reissue') {
      const result = await run(() => api.reissue(projectId, target.id))
      if (result) setIssued(result)
    } else if (await run(() => api.revoke(projectId, target.id))) {
      setNotice({ kind: 'status', text: t('apiKeys.revoked', { name: target.name }) })
    }
  }

  return (
    <section className="directory api-keys">
      <h1>{t('apiKeys.title')}</h1>
      <p className="directory__hint">{t('apiKeys.hint')}</p>
      <RightsFailed rights={rights} />
      <NoticeLine notice={notice} />
      <StaleNotice queryKey={key} />
      {grantsRole && integrations.create && (
        <div className="directory__row">
          <Button variant="primary" onClick={() => setCreating(true)}>
            {t('apiKeys.create')}
          </Button>
        </div>
      )}
      {keys.data.length === 0 && <p>{t('apiKeys.empty')}</p>}
      {keys.data.map((item) => (
        <ApiKeyCard
          key={item.id}
          apiKey={item}
          pending={change.isPending}
          {...(grantsRole && integrations.edit
            ? { onReissue: () => setConfirm({ action: 'reissue', key: item }) }
            : {})}
          {...(grantsRole && integrations.delete
            ? { onRevoke: () => setConfirm({ action: 'revoke', key: item }) }
            : {})}
          {...(admin.data === true ? { onUndo: () => setUndoing(item) } : {})}
        />
      ))}
      {undoing && (
        <KeyUndo
          api={api}
          projectId={projectId}
          apiKey={undoing}
          onClose={() => setUndoing(null)}
        />
      )}
      {creating && (
        <CreateDialog
          api={api}
          projectId={projectId}
          pending={change.isPending}
          onClose={() => setCreating(false)}
          onSubmit={async (input) => {
            const result = await run(() => api.create(projectId, input))
            if (result) {
              setCreating(false)
              setIssued(result)
            }
          }}
        />
      )}
      {confirm && (
        <ConfirmKeyDialog
          action={confirm.action}
          name={confirm.key.name}
          busy={change.isPending}
          onClose={() => setConfirm(null)}
          onConfirm={() => void confirmAction()}
        />
      )}
      {issued && <SecretDialog issued={issued} onClose={() => setIssued(null)} />}
    </section>
  )
}

/** Подтверждение перевыпуска или отзыва; отзыв — и в окне ключей сотрудника (member-keys.tsx). */
export function ConfirmKeyDialog({
  action,
  name,
  busy,
  onClose,
  onConfirm,
}: {
  action: 'reissue' | 'revoke'
  name: string
  busy: boolean
  onClose: () => void
  onConfirm: () => void
}) {
  const { t } = useTranslation('settings')
  return (
    <Dialog
      open
      onClose={onClose}
      title={t(`apiKeys.confirm.${action}.title`, { name })}
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>
            {t('apiKeys.cancel')}
          </Button>
          <Button variant="danger" busy={busy} onClick={onConfirm}>
            {t(`apiKeys.confirm.${action}.submit`)}
          </Button>
        </>
      }
    >
      <p>{t(`apiKeys.confirm.${action}.text`)}</p>
    </Dialog>
  )
}

function ApiKeyCard({
  apiKey,
  pending,
  onReissue,
  onRevoke,
  onUndo,
}: {
  apiKey: ApiKeySummary
  pending: boolean
  /** Перевыпуск и отзыв; нет — кнопки нет (нет права). */
  onReissue?: () => void
  onRevoke?: () => void
  /** Откат изменений ключа за период; нет — кнопки нет (не администратор). */
  onUndo?: () => void
}) {
  const { t } = useTranslation('settings')
  const roleName = useRoleName()
  const format = useFormat()
  const when = (value: string | null, none: string) => (value ? format.formatDateTime(value) : none)
  const revoked = apiKey.revokedAt !== null
  const expired =
    !revoked && apiKey.expiresAt !== null && Date.parse(apiKey.expiresAt) <= Date.now()
  return (
    <article
      className={revoked ? 'directory__card directory__card--archived' : 'directory__card'}
      aria-label={apiKey.name}
    >
      <h2>
        {apiKey.name}
        {revoked && <span className="directory__mark"> · {t('apiKeys.revokedMark')}</span>}
        {expired && <span className="directory__mark"> · {t('apiKeys.expiredMark')}</span>}
      </h2>
      <dl className="api-keys__facts">
        <dt>{t('apiKeys.role')}</dt>
        <dd>{apiKey.role ? roleName(apiKey.role) : t('apiKeys.noRole')}</dd>
        <dt>{t('apiKeys.secret')}</dt>
        <dd>
          <code>{apiKey.secretPrefix}…</code>
        </dd>
        <dt>{t('apiKeys.created')}</dt>
        <dd>
          {t('apiKeys.createdBy', {
            name: apiKey.createdBy.name,
            date: format.formatDateTime(apiKey.createdAt),
          })}
        </dd>
        <dt>{t('apiKeys.expires')}</dt>
        <dd>{when(apiKey.expiresAt, t('apiKeys.noExpiry'))}</dd>
        <dt>{t('apiKeys.lastUsed')}</dt>
        <dd>{when(apiKey.lastUsedAt, t('apiKeys.neverUsed'))}</dd>
        {revoked && (
          <>
            <dt>{t('apiKeys.revokedAt')}</dt>
            <dd>{when(apiKey.revokedAt, '')}</dd>
          </>
        )}
      </dl>
      {((!revoked && (onReissue || onRevoke)) || onUndo) && (
        <div className="directory__row">
          {!revoked && onReissue && (
            <Button size="sm" disabled={pending} onClick={onReissue}>
              {t('apiKeys.reissue')}
            </Button>
          )}
          {!revoked && onRevoke && (
            <Button size="sm" variant="danger" disabled={pending} onClick={onRevoke}>
              {t('apiKeys.revoke')}
            </Button>
          )}
          {onUndo && (
            <Button size="sm" onClick={onUndo}>
              {t('apiKeys.undo.action')}
            </Button>
          )}
        </div>
      )}
    </article>
  )
}

function CreateDialog({
  api,
  projectId,
  pending,
  onClose,
  onSubmit,
}: {
  api: ApiKeysApi
  projectId: string
  pending: boolean
  onClose: () => void
  onSubmit: (input: { name: string; roleId: string; expiresAt: string | null }) => Promise<void>
}) {
  const { t } = useTranslation('settings')
  const roleName = useRoleName()
  const roles = useQuery({
    queryKey: projectQueryKey(projectId, 'roles'),
    queryFn: () => api.roles(projectId),
    retry: false,
  })
  const [name, setName] = useState('')
  const [roleId, setRoleId] = useState('')
  const [expires, setExpires] = useState('')
  const [missing, setMissing] = useState(false)
  const role = roles.data?.find((r) => r.id === roleId)
  // Недописанный срок — ошибка, а не «безстроково».
  const expiresProblem = useDateProblem()('date', expires)
  // Пояс — с которым окно открылось: сменили его в другой вкладке — срок не сдвигается.
  const [{ viewer }] = useState(useZones())

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (name.trim() === '' || !role || expiresProblem) {
      setMissing(true)
      return
    }
    // Дата без времени — ключ действует до конца этого дня часами смотрящего: ими же показан срок.
    const lastSecond = { date: expires, time: '23:59:59' }
    const expiresAt = expires === '' ? null : instantOf(lastSecond, viewer).toISOString()
    await onSubmit({ name: name.trim(), roleId: role.id, expiresAt })
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('apiKeys.new')}
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>
            {t('apiKeys.cancel')}
          </Button>
          <Button type="submit" form="api-key-create" variant="primary" busy={pending}>
            {t('apiKeys.createSubmit')}
          </Button>
        </>
      }
    >
      <form
        id="api-key-create"
        className="api-keys__form"
        aria-label={t('apiKeys.new')}
        onSubmit={submit}
        noValidate
      >
        <Field
          label={t('apiKeys.name')}
          error={missing && name.trim() === '' ? t('apiKeys.required') : undefined}
        >
          <Input
            value={name}
            maxLength={MAX_API_KEY_NAME_LENGTH}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Field
          label={t('apiKeys.role')}
          error={missing && !role ? t('apiKeys.required') : undefined}
          hint={t('apiKeys.roleHint')}
        >
          <Select value={roleId} onChange={(event) => setRoleId(event.target.value)}>
            <option value="">{t('apiKeys.chooseRole')}</option>
            {roles.data?.map((item) => (
              <option key={item.id} value={item.id}>
                {roleName(item)}
              </option>
            ))}
          </Select>
        </Field>
        {role && narrowScope(role) && (
          <p className="ui-notice" role="status">
            {t('apiKeys.narrowScope')}
          </p>
        )}
        <Field
          label={t('apiKeys.expiresOptional')}
          error={(missing && expiresProblem) || undefined}
        >
          <DateInput type="date" value={expires} onValue={setExpires} />
        </Field>
      </form>
    </Dialog>
  )
}

function SecretDialog({ issued, onClose }: { issued: ApiKeyWithSecret; onClose: () => void }) {
  const { t } = useTranslation('settings')
  const [copied, setCopied] = useState<'done' | 'failed' | null>(null)
  const copy = async () => {
    try {
      if (!navigator.clipboard) throw new Error('Буфер обмена недоступен')
      await navigator.clipboard.writeText(issued.secret)
      setCopied('done')
    } catch {
      setCopied('failed')
    }
  }
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('apiKeys.secretTitle', { name: issued.key.name })}
      footer={
        <Button variant="primary" onClick={onClose}>
          {t('apiKeys.done')}
        </Button>
      }
    >
      <div className="api-keys__form">
        <p className="ui-notice" role="alert">
          {t('apiKeys.secretOnce')}
        </p>
        <Field label={t('apiKeys.secret')}>
          <Input
            readOnly
            value={issued.secret}
            className="api-keys__secret"
            onFocus={(event) => event.currentTarget.select()}
          />
        </Field>
        <div className="directory__row">
          <Button onClick={() => void copy()}>{t('apiKeys.copy')}</Button>
          {copied && (
            <span role="status">
              {copied === 'done' ? t('apiKeys.copied') : t('apiKeys.copyFailed')}
            </span>
          )}
        </div>
      </div>
    </Dialog>
  )
}

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

/** Самое раннее начало периода: UNDO_WINDOW_DAYS дней назад, вверх до минуты (поле — минуты). */
const earliestStart = (now: number) =>
  Math.ceil((now - UNDO_WINDOW_DAYS * DAY_MS) / MINUTE_MS) * MINUTE_MS

/** Предпросмотр выбранного периода: с ним открывается общее окно отката. */
interface KeyUndoReady {
  period: KeyUndoPeriod
  counts: UndoPreview
}

/**
 * Откат изменений ключа за период: окно «з — по» с предпросмотром, затем общее окно отката
 * (тикет 07) — его предпросмотр уже посчитан, дальше подтверждение, прогресс и отчёт. Отказ
 * предпросмотра (за период нечего откатывать, период слишком большой, не администратор)
 * показывается в окне периода текстами экрана ключей: период можно поправить. Период — часами
 * проекта, с подписью (тикет crm-build/35).
 */
function KeyUndo({
  api,
  projectId,
  apiKey,
  onClose,
}: {
  api: ApiKeysApi
  projectId: string
  apiKey: ApiKeySummary
  onClose: () => void
}) {
  const { t } = useTranslation('settings')
  const format = useProjectFormat()
  const zoneText = useZoneText()
  const when = (iso: string) =>
    `${format.formatDateTime(iso)} ${zoneText('project', new Date(iso))}`.trimEnd()
  const [ready, setReady] = useState<KeyUndoReady | null>(null)
  if (!ready) {
    return (
      <PeriodDialog
        api={api}
        projectId={projectId}
        apiKey={apiKey}
        onClose={onClose}
        onPreview={setReady}
      />
    )
  }
  return (
    <UndoDialog
      projectId={projectId}
      title={t('apiKeys.undo.reportTitle', {
        name: apiKey.name,
        from: when(ready.period.from),
        to: when(ready.period.to),
      })}
      onClose={onClose}
      actions={{
        preview: async () => ready.counts,
        start: () => api.undoStart(projectId, apiKey.id, ready.period),
      }}
      reportSection={(items) => (
        <KeyMerges
          api={api}
          projectId={projectId}
          items={items.filter((item) => item.entityType === MERGE_SECTION_ENTITY)}
        />
      )}
    />
  )
}

/** Ошибка окна периода: у поля (проверка на экране) или под полями (отказ предпросмотра). */
type PeriodError = { field: 'from' | 'to' | null; text: string }

function PeriodDialog({
  api,
  projectId,
  apiKey,
  onClose,
  onPreview,
}: {
  api: ApiKeysApi
  projectId: string
  apiKey: ApiKeySummary
  onClose: () => void
  onPreview: (ready: KeyUndoReady) => void
}) {
  const { t } = useTranslation('settings')
  const offlineText = useOfflineText()
  const [opened] = useState(() => Date.now())
  const { toLocalInput, fromLocalInput } = useProjectFormat()
  const { project } = useZones()
  const zoneHint = useZoneHint()
  const hintAt = (value: string) => zoneHint('project', typedInstant(value, project))
  const [from, setFrom] = useState(() => toLocalInput(opened - HOUR_MS))
  const [to, setTo] = useState(() => toLocalInput(Math.ceil(opened / MINUTE_MS) * MINUTE_MS))
  const [error, setError] = useState<PeriodError | null>(null)
  const [pending, setPending] = useState(false)
  const dateProblem = useDateProblem()

  /** Период по полям или ошибка. Срок 30 дней считается на момент нажатия, а не открытия. */
  function period(): KeyUndoPeriod | PeriodError {
    for (const [field, value] of Object.entries({ from, to }) as ['from' | 'to', string][]) {
      const text = value === '' ? t('apiKeys.undo.required') : dateProblem('datetime-local', value)
      if (text) return { field, text }
    }
    const start = Date.parse(fromLocalInput(from))
    const end = Date.parse(fromLocalInput(to))
    if (start < earliestStart(Date.now())) {
      return { field: 'from', text: t('apiKeys.undo.tooEarly', { days: UNDO_WINDOW_DAYS }) }
    }
    if (!(start < end)) return { field: 'to', text: t('apiKeys.undo.reversed') }
    return { from: new Date(start).toISOString(), to: new Date(end).toISOString() }
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    const chosen = period()
    if ('text' in chosen) {
      setError(chosen)
      return
    }
    setError(null)
    setPending(true)
    try {
      onPreview({ period: chosen, counts: await api.undoPreview(projectId, apiKey.id, chosen) })
    } catch (failure) {
      const code = failure instanceof HistoryApiError ? failure.code : ''
      setError({
        field: null,
        text:
          offlineText(failure) ??
          t(`apiKeys.undo.errors.${code}`, {
            days: UNDO_WINDOW_DAYS,
            defaultValue: t('apiKeys.undo.errors.unknown'),
          }),
      })
      setPending(false)
    }
  }

  const title = t('apiKeys.undo.title', { name: apiKey.name })
  return (
    <Dialog
      open
      onClose={onClose}
      title={title}
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>
            {t('apiKeys.undo.close')}
          </Button>
          <Button type="submit" form="api-key-undo" variant="primary" busy={pending}>
            {t('apiKeys.undo.preview')}
          </Button>
        </>
      }
    >
      <form
        id="api-key-undo"
        className="api-keys__form"
        aria-label={title}
        onSubmit={(event) => void submit(event)}
        noValidate
      >
        <p className="directory__hint">{t('apiKeys.undo.hint', { days: UNDO_WINDOW_DAYS })}</p>
        <div className="api-keys__period">
          <Field
            label={t('apiKeys.undo.from')}
            hint={hintAt(from)}
            error={error?.field === 'from' ? error.text : undefined}
          >
            <DateInput
              type="datetime-local"
              value={from}
              min={toLocalInput(earliestStart(opened))}
              onValue={setFrom}
            />
          </Field>
          <Field
            label={t('apiKeys.undo.to')}
            hint={hintAt(to)}
            error={error?.field === 'to' ? error.text : undefined}
          >
            <DateInput type="datetime-local" value={to} onValue={setTo} />
          </Field>
        </div>
        {error?.field === null && (
          <p className="ui-notice" role="alert">
            {error.text}
          </p>
        )}
      </form>
    </Dialog>
  )
}

/**
 * Раздел слияний отчёта: слияния, которые ключ сделал за период, общий откат не разъединяет
 * (пункт 12) — у каждого «Скасувати об'єднання» (общий `POST /v1/merges/:id/undo`) после
 * подтверждения. Вид слитых записей строка отчёта не передаёт, поэтому ссылки на карточку нет —
 * только начала id слияния и оставшейся записи. Пусто — раздела нет.
 */
function KeyMerges({
  api,
  projectId,
  items,
}: {
  api: ApiKeysApi
  projectId: string
  items: UndoReportItem[]
}) {
  const { t } = useTranslation('settings')
  if (items.length === 0) return null
  return (
    <section aria-label={t('apiKeys.undo.merges.title')}>
      <h3 className="undo-dialog__subtitle">{t('apiKeys.undo.merges.title')}</h3>
      <p className="undo-dialog__hint">{t('apiKeys.undo.merges.hint')}</p>
      <ul className="api-keys__merges">
        {items.map((item) => (
          <KeyMerge key={item.entityId} api={api} projectId={projectId} item={item} />
        ))}
      </ul>
    </section>
  )
}

function KeyMerge({
  api,
  projectId,
  item,
}: {
  api: ApiKeysApi
  projectId: string
  item: UndoReportItem
}) {
  const { t } = useTranslation('settings')
  const offlineText = useOfflineText()
  const [state, setState] = useState<'idle' | 'confirm' | 'sending' | 'done'>('idle')
  const [error, setError] = useState<string | null>(null)

  async function undo() {
    setState('sending')
    setError(null)
    try {
      await api.undoMerge(projectId, item.entityId)
      setState('done')
    } catch (failure) {
      const code = failure instanceof RolesApiError ? failure.code : ''
      setError(
        offlineText(failure) ??
          t(`apiKeys.undo.merges.errors.${code}`, {
            defaultValue: t('apiKeys.undo.merges.errors.unknown'),
          }),
      )
      setState('idle')
    }
  }

  return (
    <li className="api-keys__merge">
      <span>
        {t('apiKeys.undo.merges.item', {
          id: item.entityId.slice(0, 8),
          survivor: (item.mergedIntoId ?? '').slice(0, 8),
        })}
      </span>
      {state === 'done' && <span role="status">{t('apiKeys.undo.merges.done')}</span>}
      {state === 'idle' && (
        <Button size="sm" onClick={() => setState('confirm')}>
          {t('apiKeys.undo.merges.action')}
        </Button>
      )}
      {(state === 'confirm' || state === 'sending') && (
        <span className="api-keys__merge-confirm">
          <span>{t('apiKeys.undo.merges.confirm')}</span>
          <Button size="sm" variant="danger" busy={state === 'sending'} onClick={() => void undo()}>
            {t('apiKeys.undo.merges.yes')}
          </Button>
          <Button
            size="sm"
            variant="quiet"
            disabled={state === 'sending'}
            onClick={() => setState('idle')}
          >
            {t('apiKeys.undo.merges.no')}
          </Button>
        </span>
      )}
      {error && (
        <span className="api-keys__merge-error" role="alert">
          {error}
        </span>
      )}
    </li>
  )
}
