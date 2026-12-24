import {
  ACTIONS,
  can,
  DEAL_LABEL_COLORS,
  type DealLabelColor,
  type DealLabelSummary,
  MAX_DEAL_LABEL_NAME_LENGTH,
  type ProjectAccess,
  type RolePermissions,
} from '@alpi/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useDealLabelErrorText } from '../../components/deal-labels/deal-label-errors.ts'
import {
  DealLabelsApiError,
  dealLabelsQueryKey,
  useDealLabels,
  useDealLabelsApi,
} from '../../components/deal-labels/deal-labels-api.tsx'
import { LabelChip } from '../../components/deal-labels/label-chip.tsx'
import { useLabelSearch } from '../../components/deal-labels/label-search.ts'
import {
  projectQueryKey,
  useCurrentProject,
} from '../../components/project-switcher/current-project.tsx'
import { StaleNotice } from '../../components/stale-notice/stale-notice.tsx'
import { NoAccess } from '../../layout/no-access.tsx'
import { loadFailed } from '../../offline.ts'
import { Button } from '../../ui/button.tsx'
import { Dialog } from '../../ui/dialog.tsx'
import { Skeleton } from '../../ui/feedback.tsx'
import { Input, Select } from '../../ui/field.tsx'
import { moved, type Notice, NoticeLine, OrderButtons } from './directory-controls.tsx'
import './labels.css'

// Налаштування → Мітки (тикет crm-pipedrive-look/25): справочник меток сделок проекта на
// клиенте тикета 01 (`/v1/deal-labels`). Список по порядку, строка в один ряд, как у «Причин
// програшу»: цветная точка и поле названия (без права правки — точка с названием);
// порядок — перетаскиванием строки или кнопками «Вище / Нижче» с клавиатуры; добавление,
// переименование и смена цвета. Удаление настоящее, не в архив: метка снимается со всех сделок,
// поэтому — с подтверждением, а после — сколько сделок её потеряли.
// В справочнике до 1000 меток (тикет crm-fields/10): у длинного — поиск по названию, а строки
// рисуются по ROWS_STEP штук. Пока идёт поиск, порядок не меняется: соседи по списку — не соседи
// по справочнику.
// Экран и пункт меню — по праву «воронки» (`pipelines`), как запросы изменения справочника;
// без него — «немає доступу». Кнопки — по действиям: создать, изменить, удалить. Каждое
// действие проверяет и сервер.

/**
 * Экран открывается по праву «воронки» — любому действию, которое меняет справочник; сам список
 * сервер отдаёт по праву «сделки: смотреть».
 */
export function labelsSettingsAllowed(permissions: RolePermissions): boolean {
  return (
    can(permissions, 'deals', 'view') &&
    ACTIONS.some((action) => action !== 'view' && can(permissions, 'pipelines', action))
  )
}

export function LabelsPage({ access }: { access: (projectId: string) => Promise<ProjectAccess> }) {
  const { t } = useTranslation('settings')
  const { current } = useCurrentProject()
  if (!current) {
    return (
      <section>
        <h1>{t('labels.title')}</h1>
        <p>{t('labels.noProject')}</p>
      </section>
    )
  }
  return <LabelsScreen key={current.id} access={access} projectId={current.id} />
}

function LabelsScreen({
  access,
  projectId,
}: {
  access: (projectId: string) => Promise<ProjectAccess>
  projectId: string
}) {
  const { t } = useTranslation('settings')
  const rights = useQuery({
    queryKey: projectQueryKey(projectId, 'access'),
    queryFn: () => access(projectId),
    retry: false,
  })
  if (rights.isPending) {
    return (
      <section>
        <h1>{t('labels.title')}</h1>
        <Skeleton />
      </section>
    )
  }
  const permissions = rights.data?.permissions
  if (!permissions || !labelsSettingsAllowed(permissions)) return <NoAccess />
  return <LabelsEditor projectId={projectId} permissions={permissions} />
}

/** Отказ «такое название уже есть» — его показывает поле названия, а не строка сообщения. */
function nameTaken(error: unknown): boolean {
  return error instanceof DealLabelsApiError && error.code === 'LABEL_NAME_TAKEN'
}

/** Порядок `ids`, где `id` перенесён на место `target`. */
function placed(ids: readonly string[], id: string, target: number): string[] {
  const rest = ids.filter((other) => other !== id)
  rest.splice(target, 0, id)
  return rest
}

type Result = { ok: true } | { ok: false; error: unknown }

/** Сколько строк справочника рисуется сразу и добавляет кнопка «Показати ще». */
const ROWS_STEP = 100

const labelName = (label: DealLabelSummary) => label.name

function LabelsEditor({
  projectId,
  permissions,
}: {
  projectId: string
  permissions: RolePermissions
}) {
  const { t } = useTranslation('settings')
  const { t: tl } = useTranslation('deal-labels')
  const api = useDealLabelsApi()
  const errorText = useDealLabelErrorText()
  const queryClient = useQueryClient()
  const labels = useDealLabels(projectId)
  const [notice, setNotice] = useState<Notice>(null)
  const [dragged, setDragged] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<DealLabelSummary | null>(null)
  const [limit, setLimit] = useState(ROWS_STEP)
  const search = useLabelSearch(labels.data ?? [], labelName)
  const allowed = {
    create: can(permissions, 'pipelines', 'create'),
    edit: can(permissions, 'pipelines', 'edit'),
    delete: can(permissions, 'pipelines', 'delete'),
  }

  const change = useMutation({
    mutationFn: (action: () => Promise<unknown>) => action(),
    // Справочник читают канбан, карточки и фильтры: сброс кэша обновит и их.
    // Успех ждёт новый список, отказ — нет: без связи его запрос повторяется несколько секунд, и
    // сообщение об отказе появилось бы только потом.
    onSettled: (_value, error) => {
      const reread = queryClient.invalidateQueries({ queryKey: dealLabelsQueryKey(projectId) })
      return error ? undefined : reread
    },
  })

  /**
   * Выполняет изменение. Успех — сообщение `success` (по умолчанию «Збережено.»); отказ
   * «название занято» возвращается вызвавшей форме — она покажет его у поля, остальные
   * отказы — строкой сообщения.
   */
  const run = async <T,>(
    action: () => Promise<T>,
    success: (value: T) => string = () => t('directory.saved'),
  ): Promise<Result> => {
    setNotice(null)
    try {
      const value = (await change.mutateAsync(action)) as T
      setNotice({ kind: 'status', text: success(value) })
      return { ok: true }
    } catch (error) {
      if (!nameTaken(error)) setNotice({ kind: 'alert', text: errorText(error) })
      return { ok: false, error }
    }
  }

  if (labels.isPending) {
    return (
      <section>
        <h1>{t('labels.title')}</h1>
        <Skeleton label={t('labels.loading')} />
      </section>
    )
  }
  if (loadFailed(labels)) {
    return (
      <section>
        <h1>{t('labels.title')}</h1>
        <p className="ui-notice" role="alert">
          {t('labels.failed')}
        </p>
      </section>
    )
  }

  const ids = labels.data.map((label) => label.id)
  const positions = new Map(ids.map((id, index) => [id, index]))
  const rows = search.found.slice(0, limit)
  const canOrder = allowed.edit && !search.searching
  const reorder = (order: string[]) => {
    if (order.join() !== ids.join()) void run(() => api.reorder(projectId, order))
  }
  const remove = (label: DealLabelSummary) => {
    setDeleting(null)
    void run(
      () => api.remove(projectId, label.id),
      ({ dealCount }) =>
        dealCount === 0
          ? t('labels.deletedNoDeals', { name: label.name })
          : t('labels.deleted', { name: label.name, count: dealCount }),
    )
  }

  return (
    <section className="directory">
      <h1>{t('labels.title')}</h1>
      <p className="directory__hint">{t('labels.hint')}</p>
      <NoticeLine notice={notice} />
      <StaleNotice queryKey={dealLabelsQueryKey(projectId)} />
      {/* Список и строка «Нова мітка» — в одной карточке и на одной сетке колонок (labels.css):
          поле новой метки той же ширины, что поля строк (тикет crm-pipedrive-look/64). */}
      <div className="directory__card labels__card">
        {labels.data.length === 0 && <p>{t('labels.empty')}</p>}
        {search.offered && (
          <Input
            type="search"
            size="sm"
            className="labels__search"
            value={search.query}
            onChange={(event) => {
              search.setQuery(event.currentTarget.value)
              setLimit(ROWS_STEP)
            }}
            aria-label={tl('picker.search')}
            placeholder={tl('picker.search')}
          />
        )}
        {labels.data.length > 0 && search.found.length === 0 && <p>{tl('picker.nothingFound')}</p>}
        {rows.length > 0 && (
          <ol className="directory__list labels__list" aria-label={t('labels.listLabel')}>
            {rows.map((label) => {
              const index = positions.get(label.id) ?? 0
              return (
                <li
                  key={`${label.id}|${label.name}|${label.color}`}
                  aria-label={label.name}
                  // Номер строки — место в справочнике, а не среди найденных.
                  style={{ counterSet: `item ${index + 1}` }}
                  draggable={canOrder}
                  onDragStart={(event) => {
                    event.dataTransfer?.setData('text/plain', label.id)
                    setDragged(label.id)
                  }}
                  onDragOver={(event) => event.preventDefault()}
                  onDrop={(event) => {
                    event.preventDefault()
                    const id = dragged ?? event.dataTransfer?.getData('text/plain') ?? null
                    setDragged(null)
                    if (canOrder && id && ids.includes(id)) reorder(placed(ids, id, index))
                  }}
                  onDragEnd={() => setDragged(null)}
                >
                  {allowed.edit ? (
                    // Название уже в поле правки — рядом только цвет, без второго названия.
                    <span
                      className={`labels__dot deal-label-chip__dot deal-label--${label.color}`}
                      aria-hidden="true"
                    />
                  ) : (
                    <LabelChip label={label} variant="dot" />
                  )}
                  <LabelForm
                    label={label}
                    editable={allowed.edit}
                    pending={change.isPending}
                    run={run}
                    onSave={(value) => api.update(projectId, label.id, value)}
                  />
                  {canOrder && (
                    <OrderButtons
                      name={label.name}
                      index={index}
                      count={labels.data.length}
                      // На время запроса кнопки не отключаются: отключённая теряет фокус, и
                      // двигать метку с клавиатуры дальше было бы нечем.
                      pending={false}
                      onMove={(delta) => {
                        if (change.isPending) return
                        // Последняя показанная строка уходит за предел: без этого она пропала бы
                        // с экрана вместе с фокусом кнопки.
                        if (index + delta >= limit) setLimit((current) => current + ROWS_STEP)
                        reorder(moved(ids, index, delta))
                      }}
                    />
                  )}
                  {allowed.delete && (
                    <Button
                      size="sm"
                      type="button"
                      variant="danger"
                      className="labels__delete"
                      aria-label={t('labels.deleteOf', { name: label.name })}
                      disabled={change.isPending}
                      onClick={() => setDeleting(label)}
                    >
                      {t('labels.delete')}
                    </Button>
                  )}
                </li>
              )
            })}
          </ol>
        )}
        {search.found.length > rows.length && (
          <Button
            size="sm"
            type="button"
            className="labels__more"
            onClick={() => setLimit((current) => current + ROWS_STEP)}
          >
            {t('labels.showMore', { n: Math.min(ROWS_STEP, search.found.length - rows.length) })}
          </Button>
        )}
        {allowed.create && (
          <CreateForm
            pending={change.isPending}
            run={run}
            onCreate={(draft) => api.create(projectId, draft)}
          />
        )}
      </div>
      <Dialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        title={t('labels.deleteTitle', { name: deleting?.name ?? '' })}
        footer={
          <>
            <Button type="button" onClick={() => setDeleting(null)}>
              {t('directory.cancel')}
            </Button>
            <Button
              type="button"
              variant="danger"
              onClick={() => {
                if (deleting) remove(deleting)
              }}
            >
              {t('labels.delete')}
            </Button>
          </>
        }
      >
        <p>{t('labels.deleteWarning')}</p>
      </Dialog>
    </section>
  )
}

/** Выбор цвета из восьми ключей справочника. */
function ColorSelect({
  label,
  value,
  disabled,
  onChange,
}: {
  /** Доступное имя списка: подписи над полями у строк нет. */
  label: string
  value: DealLabelColor
  disabled?: boolean
  onChange: (color: DealLabelColor) => void
}) {
  const { t } = useTranslation('settings')
  return (
    <Select
      size="sm"
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={(event) => {
        const color = DEAL_LABEL_COLORS.find((key) => key === event.target.value)
        if (color) onChange(color)
      }}
    >
      {DEAL_LABEL_COLORS.map((color) => (
        <option key={color} value={color}>
          {t(`labels.colors.${color}`)}
        </option>
      ))}
    </Select>
  )
}

type Run = <T>(action: () => Promise<T>) => Promise<Result>

/** Строка метки: название с кнопкой «Перейменувати» и цвет, который сохраняется сразу. */
function LabelForm({
  label,
  editable,
  pending,
  run,
  onSave,
}: {
  label: DealLabelSummary
  editable: boolean
  pending: boolean
  run: Run
  onSave: (change: { name?: string; color?: DealLabelColor }) => Promise<unknown>
}) {
  const { t } = useTranslation('settings')
  const errorText = useDealLabelErrorText()
  const errorId = useId()
  const [name, setName] = useState(label.name)
  const [error, setError] = useState<string | null>(null)
  const save = async (value: { name?: string; color?: DealLabelColor }) => {
    setError(null)
    const result = await run(() => onSave(value))
    if (!result.ok && nameTaken(result.error)) setError(errorText(result.error))
  }
  if (!editable) return null
  return (
    <form
      className="directory__rename labels__rename"
      onSubmit={(event: FormEvent) => {
        event.preventDefault()
        const trimmed = name.trim()
        if (trimmed !== '' && trimmed !== label.name) void save({ name: trimmed })
      }}
    >
      <Input
        size="sm"
        aria-label={t('labels.nameOf', { name: label.name })}
        aria-describedby={error ? errorId : undefined}
        aria-invalid={error ? true : undefined}
        value={name}
        maxLength={MAX_DEAL_LABEL_NAME_LENGTH}
        required
        onChange={(event) => setName(event.target.value)}
      />
      <ColorSelect
        label={t('labels.colorOf', { name: label.name })}
        value={label.color}
        disabled={pending}
        onChange={(color) => void save({ color })}
      />
      <Button size="sm" type="submit" disabled={pending}>
        {t('labels.rename')}
      </Button>
      {error && (
        <span id={errorId} className="ui-field__error labels__error" role="alert">
          {error}
        </span>
      )}
    </form>
  )
}

function CreateForm({
  pending,
  run,
  onCreate,
}: {
  pending: boolean
  run: Run
  onCreate: (draft: { name: string; color: DealLabelColor }) => Promise<unknown>
}) {
  const { t } = useTranslation('settings')
  const errorText = useDealLabelErrorText()
  const [name, setName] = useState('')
  const [color, setColor] = useState<DealLabelColor>(DEAL_LABEL_COLORS[0])
  const [error, setError] = useState<string | null>(null)
  const errorId = useId()
  return (
    <form
      className="labels__new"
      aria-label={t('labels.new')}
      onSubmit={async (event: FormEvent) => {
        event.preventDefault()
        const trimmed = name.trim()
        if (trimmed === '') return
        setError(null)
        const result = await run(() => onCreate({ name: trimmed, color }))
        // Очищается только после ответа API: при отказе введённое остаётся.
        if (result.ok) setName('')
        else if (nameTaken(result.error)) setError(errorText(result.error))
      }}
    >
      {/* Колонки строки метки: номер (здесь «+»), точка выбранного цвета, поле, цвет, кнопка.
          Видимая подпись — заглушка «Нова мітка», имена полей — свои. */}
      <span className="labels__plus" aria-hidden="true">
        +
      </span>
      <span
        className={`labels__dot deal-label-chip__dot deal-label--${color}`}
        aria-hidden="true"
      />
      <Input
        size="sm"
        aria-label={t('labels.name')}
        aria-describedby={error ? errorId : undefined}
        aria-invalid={error ? true : undefined}
        placeholder={t('labels.new')}
        value={name}
        maxLength={MAX_DEAL_LABEL_NAME_LENGTH}
        required
        onChange={(event) => setName(event.target.value)}
      />
      <ColorSelect label={t('labels.color')} value={color} onChange={setColor} />
      <Button size="sm" type="submit" variant="primary" disabled={pending}>
        {t('labels.create')}
      </Button>
      {error && (
        <span id={errorId} className="ui-field__error labels__error" role="alert">
          {error}
        </span>
      )}
    </form>
  )
}
