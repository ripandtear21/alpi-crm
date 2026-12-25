import {
  type FieldDefinitionSummary,
  fieldName,
  isStageRottingDays,
  KANBAN_CARD_FIELDS_LIMIT,
  type PipelineSummary,
  STAGE_ROTTING_DAYS_MAX,
  STAGE_ROTTING_DAYS_MIN,
} from '@alpi/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  projectQueryKey,
  useCurrentProject,
} from '../../components/project-switcher/current-project.tsx'
import { StaleNotice } from '../../components/stale-notice/stale-notice.tsx'
import { loadFailed, useOfflineText } from '../../offline.ts'
import { Button } from '../../ui/button.tsx'
import {
  AddForm,
  ArchiveButton,
  moved,
  type Notice,
  NoticeLine,
  OrderButtons,
  RenameForm,
  useDirectoryErrorText,
} from './directory-controls.tsx'
import type {
  PipelineChange,
  PipelinesApi,
  SettingsPipeline,
  SettingsStage,
} from './pipelines-api.ts'
import { RequiredSystemFields } from './required-system-fields.tsx'
import { RolesApiError } from './roles-api.ts'
import { type AllowedActions, RightsFailed, useSectionRights } from './section-rights.tsx'

// Настройки → Воронки (тикет crm-deals/02): воронки проекта и их этапы — создать, переименовать,
// сменить код и отметку «воронка допродажу», переставить кнопками, отправить воронку в архив,
// удалить этап (после подтверждения; этап с открытыми сделками API не удалит). Смотреть может
// каждый с правом «сделки: смотреть», менять — право «воронки и этапы»: форм и кнопок без него
// нет (тикет crm-pipedrive-look/72), отказ API показывается сообщением. У каждой воронки — до 7 полей сделки на карточке канбана (тикеты crm-fields/07 и 10).
// У этапа — срок неактивности «Неактивна (днів)» с переключателем «вимкнено», как в Pipedrive
// (тикет crm-filters/14): по нему канбан помечает застоявшиеся сделки. Этапы — таблицей с одной
// строкой заголовков, «Видалити етап» — значком в конце строки (тикет crm-pipedrive-look/64).

export function PipelinesPage({ api }: { api: PipelinesApi }) {
  const { t } = useTranslation('settings')
  const { current } = useCurrentProject()
  if (!current) {
    return (
      <section>
        <h1>{t('pipelines.title')}</h1>
        <p>{t('pipelines.noProject')}</p>
      </section>
    )
  }
  return <PipelinesEditor key={current.id} api={api} projectId={current.id} />
}

function PipelinesEditor({ api, projectId }: { api: PipelinesApi; projectId: string }) {
  const { t } = useTranslation('settings')
  const errorText = useDirectoryErrorText()
  const queryClient = useQueryClient()
  const key = projectQueryKey(projectId, 'pipelines')
  const pipelines = useQuery({ queryKey: key, queryFn: () => api.list(projectId), retry: false })
  const dealFields = useQuery({
    queryKey: projectQueryKey(projectId, 'pipelines', 'deal-fields'),
    queryFn: () => api.dealFields(projectId),
    retry: false,
  })
  const rights = useSectionRights(projectId, api.access)
  const allowed = rights.actions('pipelines')
  const [notice, setNotice] = useState<Notice>(null)

  const change = useMutation({
    mutationFn: (action: () => Promise<unknown>) => action(),
    onSuccess: () => setNotice({ kind: 'status', text: t('directory.saved') }),
    onError: (error) => setNotice({ kind: 'alert', text: errorText(error) }),
    // И после отказа: список мог измениться в другой вкладке.
    onSettled: () => queryClient.invalidateQueries({ queryKey: key }),
  })

  if (pipelines.isPending || (rights.pending && !pipelines.isError))
    return <p>{t('pipelines.loading')}</p>
  if (loadFailed(pipelines)) {
    const denied = pipelines.error instanceof RolesApiError && pipelines.error.status === 403
    return (
      <section>
        <h1>{t('pipelines.title')}</h1>
        <p className="ui-notice" role="alert">
          {denied ? t('pipelines.noAccess') : t('roles.errors.unknown')}
        </p>
      </section>
    )
  }

  /** Выполняет изменение; true — API принял его (формы создания очищаются только тогда). */
  const run = (action: () => Promise<unknown>): Promise<boolean> => {
    setNotice(null)
    return change.mutateAsync(action).then(
      () => true,
      // Отказ уже показан сообщением (onError).
      () => false,
    )
  }
  const ids = pipelines.data.map((p) => p.id)

  return (
    <section className="directory">
      <h1>{t('pipelines.title')}</h1>
      <RightsFailed rights={rights} />
      <NoticeLine notice={notice} />
      <StaleNotice queryKey={key} />
      {pipelines.data.length === 0 && <p>{t('pipelines.empty')}</p>}
      {pipelines.data.map((pipeline, index) => (
        <PipelineCard
          key={pipeline.id}
          pipeline={pipeline}
          index={index}
          count={pipelines.data.length}
          allowed={allowed}
          pending={change.isPending}
          onMove={(delta) => run(() => api.reorder(projectId, moved(ids, index, delta)))}
          onChange={(value) => run(() => api.update(projectId, pipeline.id, value))}
          onAddStage={(name) => run(() => api.createStage(projectId, pipeline.id, name))}
          onRenameStage={(stageId, name) =>
            run(() => api.renameStage(projectId, pipeline.id, stageId, name))
          }
          onStageRotting={(stageId, days) =>
            run(() => api.setStageRotting(projectId, pipeline.id, stageId, days))
          }
          onReorderStages={(stageIds) =>
            run(() => api.reorderStages(projectId, pipeline.id, stageIds))
          }
          onDeleteStage={(stageId) => run(() => api.removeStage(projectId, pipeline.id, stageId))}
          cardFields={
            <CardFieldsForm
              api={api}
              projectId={projectId}
              pipeline={pipeline}
              fields={dealFields.data ?? []}
              editable={allowed.edit}
            />
          }
          requiredFields={
            <RequiredSystemFields
              api={api}
              projectId={projectId}
              pipeline={pipeline}
              editable={allowed.edit}
              permissions={rights.permissions}
            />
          }
        />
      ))}
      {allowed.create && (
        <CreatePipelineForm
          pending={change.isPending}
          onCreate={(input) => run(() => api.create(projectId, input))}
        />
      )}
    </section>
  )
}

function PipelineCard({
  pipeline,
  index,
  count,
  allowed,
  pending,
  onMove,
  onChange,
  onAddStage,
  onRenameStage,
  onStageRotting,
  onReorderStages,
  onDeleteStage,
  cardFields,
  requiredFields,
}: {
  pipeline: SettingsPipeline
  index: number
  count: number
  allowed: AllowedActions
  pending: boolean
  onMove: (delta: -1 | 1) => void
  onChange: (change: PipelineChange) => void
  onAddStage: (name: string) => Promise<boolean>
  onRenameStage: (stageId: string, name: string) => void
  onStageRotting: (stageId: string, rottingDays: number | null) => void
  onReorderStages: (ids: string[]) => void
  onDeleteStage: (stageId: string) => void
  /** Выбор полей карточки канбана воронки. */
  cardFields?: ReactNode
  /** Обязательные системные поля сделки (required-system-fields.tsx). */
  requiredFields?: ReactNode
}) {
  const { t } = useTranslation('settings')
  const archived = pipeline.archivedAt !== null
  const stageIds = pipeline.stages.map((s) => s.id)
  return (
    <article
      className={archived ? 'directory__card directory__card--archived' : 'directory__card'}
      aria-label={pipeline.name}
    >
      <h2>
        {pipeline.name}{' '}
        <span className="directory__mark">
          {pipeline.code}
          {pipeline.isUpsell && ` · ${t('pipelines.upsellMark')}`}
          {archived && ` · ${t('directory.archivedMark')}`}
        </span>
      </h2>
      {allowed.edit && (
        <>
          <PipelineSettings
            key={`${pipeline.name}|${pipeline.code}|${pipeline.isUpsell}`}
            pipeline={pipeline}
            pending={pending}
            onChange={onChange}
          />
          <div className="directory__row">
            <OrderButtons
              name={pipeline.name}
              index={index}
              count={count}
              pending={pending}
              onMove={onMove}
            />
            <ArchiveButton
              archived={archived}
              pending={pending}
              onChange={(value) => onChange({ archived: value })}
            />
          </div>
        </>
      )}
      {pipeline.stages.length === 0 ? (
        <p className="directory__hint">{t('pipelines.noStages')}</p>
      ) : (
        // Этапы — таблицей (тикет crm-pipedrive-look/64): подписи полей один раз в строке
        // заголовков; на узком экране таблица прокручивается вбок внутри своей обёртки.
        <div className="directory__stages">
          <table className="ui-table" aria-label={t('pipelines.stagesOf', { name: pipeline.name })}>
            <thead>
              <tr>
                <th scope="col">{t('pipelines.columns.number')}</th>
                <th scope="col">{t('pipelines.name')}</th>
                <th scope="col">{t('pipelines.rotting.days')}</th>
                {allowed.edit && <th scope="col">{t('pipelines.columns.order')}</th>}
                {allowed.delete && <th scope="col">{t('pipelines.columns.actions')}</th>}
              </tr>
            </thead>
            <tbody>
              {pipeline.stages.map((stage, stageIndex) => (
                <StageRow
                  key={`${stage.id}|${stage.name}`}
                  stage={stage}
                  index={stageIndex}
                  count={pipeline.stages.length}
                  allowed={allowed}
                  pending={pending}
                  onRename={(name) => onRenameStage(stage.id, name)}
                  onRotting={(days) => onStageRotting(stage.id, days)}
                  onMove={(delta) => onReorderStages(moved(stageIds, stageIndex, delta))}
                  onDelete={() => onDeleteStage(stage.id)}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {allowed.create && (
        <AddForm
          label={t('pipelines.newStageOf', { name: pipeline.name })}
          pending={pending}
          onAdd={onAddStage}
        />
      )}
      {cardFields}
      {requiredFields}
    </article>
  )
}

function PipelineSettings({
  pipeline,
  pending,
  onChange,
}: {
  pipeline: PipelineSummary
  pending: boolean
  onChange: (change: PipelineChange) => void
}) {
  const { t } = useTranslation('settings')
  const [name, setName] = useState(pipeline.name)
  const [code, setCode] = useState(pipeline.code)
  const [isUpsell, setIsUpsell] = useState(pipeline.isUpsell)
  return (
    <form
      className="directory__settings"
      aria-label={t('pipelines.settingsOf', { name: pipeline.name })}
      onSubmit={(event: FormEvent) => {
        event.preventDefault()
        const change: PipelineChange = {}
        if (name.trim() !== '' && name.trim() !== pipeline.name) change.name = name.trim()
        if (code.trim() !== pipeline.code) change.code = code.trim()
        if (isUpsell !== pipeline.isUpsell) change.isUpsell = isUpsell
        if (Object.keys(change).length > 0) onChange(change)
      }}
    >
      <label>
        {t('pipelines.name')}{' '}
        <input
          className="ui-input ui-input--sm"
          value={name}
          maxLength={80}
          required
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <label>
        {t('pipelines.code')}{' '}
        <input
          className="ui-input ui-input--sm"
          value={code}
          maxLength={40}
          pattern="[a-z][a-z0-9_\-]*"
          required
          onChange={(event) => setCode(event.target.value)}
        />
      </label>
      <label className="directory__check">
        <input
          type="checkbox"
          checked={isUpsell}
          onChange={(event) => setIsUpsell(event.target.checked)}
        />
        {t('pipelines.upsell')}
      </label>
      <Button size="sm" type="submit" disabled={pending}>
        {t('directory.save')}
      </Button>
    </form>
  )
}

function StageRow({
  stage,
  index,
  count,
  allowed,
  pending,
  onRename,
  onRotting,
  onMove,
  onDelete,
}: {
  stage: SettingsStage
  index: number
  count: number
  allowed: AllowedActions
  pending: boolean
  onRename: (name: string) => void
  onRotting: (rottingDays: number | null) => void
  onMove: (delta: -1 | 1) => void
  onDelete: () => void
}) {
  const { t } = useTranslation('settings')
  const [confirming, setConfirming] = useState(false)
  const remove = t('pipelines.deleteStage', { name: stage.name })
  return (
    <>
      <tr>
        <td className="directory__number">{index + 1}</td>
        <td>
          {allowed.edit ? (
            <RenameForm
              label={t('pipelines.stageName', { name: stage.name })}
              value={stage.name}
              submitLabel={t('pipelines.rename')}
              pending={pending}
              onSubmit={onRename}
            />
          ) : (
            stage.name
          )}
        </td>
        <td>
          {allowed.edit ? (
            <StageRottingForm
              key={String(stage.rottingDays)}
              stage={stage}
              pending={pending}
              onSave={onRotting}
            />
          ) : (
            (stage.rottingDays ?? t('pipelines.rotting.off'))
          )}
        </td>
        {allowed.edit && (
          <td>
            <OrderButtons
              name={stage.name}
              index={index}
              count={count}
              pending={pending}
              onMove={onMove}
            />
          </td>
        )}
        {allowed.delete && (
          <td>
            <Button
              size="sm"
              icon
              type="button"
              aria-label={remove}
              title={remove}
              aria-expanded={confirming}
              disabled={pending}
              onClick={() => setConfirming(true)}
            >
              <TrashIcon />
            </Button>
          </td>
        )}
      </tr>
      {confirming && (
        // Подтверждение — строкой под этапом, чтобы не раздвигать колонки таблицы.
        <tr className="directory__confirm">
          <td />
          <td colSpan={allowed.edit ? 4 : 3}>
            <div className="directory__row">
              <span className="directory__hint">{t('pipelines.deleteHint')}</span>
              <Button
                size="sm"
                variant="danger"
                type="button"
                disabled={pending}
                onClick={() => {
                  setConfirming(false)
                  onDelete()
                }}
              >
                {t('pipelines.confirmDelete', { name: stage.name })}
              </Button>
              <Button size="sm" type="button" onClick={() => setConfirming(false)}>
                {t('directory.cancel')}
              </Button>
            </div>
          </td>
        </tr>
      )}
    </>
  )
}

/** Значок «Видалити етап»: корзина по сетке 16 с обводкой 1.5, как значки левой панели. */
function TrashIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M2.75 4.25h10.5M6.25 4.25V2.75h3.5v1.5M4.25 4.25l.6 8.6c.05.7.6 1.15 1.25 1.15h3.8c.65 0 1.2-.45 1.25-1.15l.6-8.6M6.75 7v4.25M9.25 7v4.25" />
    </svg>
  )
}

/**
 * Срок неактивности этапа «Неактивна (днів)» (тикет crm-filters/14): число дней 1…3650 и
 * переключатель «вимкнено», как в Pipedrive. Уходит только изменившийся срок.
 */
function StageRottingForm({
  stage,
  pending,
  onSave,
}: {
  stage: SettingsStage
  pending: boolean
  onSave: (rottingDays: number | null) => void
}) {
  const { t } = useTranslation('settings')
  const [off, setOff] = useState(stage.rottingDays === null)
  const [days, setDays] = useState(stage.rottingDays === null ? '' : String(stage.rottingDays))
  return (
    <form
      className="directory__settings"
      aria-label={t('pipelines.rotting.of', { name: stage.name })}
      onSubmit={(event: FormEvent) => {
        event.preventDefault()
        const value = off ? null : Number(days)
        if (value !== null && !isStageRottingDays(value)) return
        if (value !== stage.rottingDays) onSave(value)
      }}
    >
      {/* Подпись поля — в заголовке колонки; доступное имя — своё (тикет crm-filters/38). */}
      <input
        className="ui-input ui-input--sm directory__days"
        aria-label={t('pipelines.rotting.days')}
        type="number"
        inputMode="numeric"
        min={STAGE_ROTTING_DAYS_MIN}
        max={STAGE_ROTTING_DAYS_MAX}
        step={1}
        value={days}
        disabled={off}
        required={!off}
        onChange={(event) => setDays(event.target.value)}
      />
      <label className="directory__check">
        <input type="checkbox" checked={off} onChange={(event) => setOff(event.target.checked)} />
        {t('pipelines.rotting.off')}
      </label>
      <Button size="sm" type="submit" disabled={pending}>
        {t('directory.save')}
      </Button>
    </form>
  )
}

function CreatePipelineForm({
  pending,
  onCreate,
}: {
  pending: boolean
  onCreate: (input: { name: string; code: string; isUpsell: boolean }) => Promise<boolean>
}) {
  const { t } = useTranslation('settings')
  return (
    <form
      className="directory__card directory__settings"
      aria-label={t('pipelines.new')}
      onSubmit={async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault()
        const element = event.currentTarget
        const form = new FormData(element)
        const name = String(form.get('name') ?? '').trim()
        const code = String(form.get('code') ?? '').trim()
        // Очищается только после ответа API: при отказе (код занят) введённое остаётся.
        if (
          name !== '' &&
          code !== '' &&
          (await onCreate({ name, code, isUpsell: form.get('isUpsell') === 'on' }))
        ) {
          element.reset()
        }
      }}
    >
      <h2>{t('pipelines.new')}</h2>
      <label>
        {t('pipelines.name')}{' '}
        <input className="ui-input ui-input--sm" name="name" maxLength={80} required />
      </label>
      <label>
        {t('pipelines.code')}{' '}
        <input
          className="ui-input ui-input--sm"
          name="code"
          maxLength={40}
          pattern="[a-z][a-z0-9_\-]*"
          required
        />
      </label>
      <label className="directory__check">
        <input type="checkbox" name="isUpsell" /> {t('pipelines.upsell')}
      </label>
      <p className="directory__hint">{t('pipelines.newHint')}</p>
      <Button size="sm" type="submit" variant="primary" disabled={pending}>
        {t('pipelines.create')}
      </Button>
    </form>
  )
}

/** Номера мест для полей карточки канбана: 1…7. */
const SLOT_NUMBERS = Array.from({ length: KANBAN_CARD_FIELDS_LIMIT }, (_, i) => i + 1)

/** Поле сделки показывается в воронке: не в архиве и «во всех воронках» или в этой. */
function shownInPipeline(field: FieldDefinitionSummary, pipelineId: string): boolean {
  return (
    field.archivedAt === null &&
    field.purgeRequestedAt === null &&
    (field.pipelines === 'all' || field.pipelines.includes(pipelineId))
  )
}

/**
 * Поля на карточке канбана воронки (тикет crm-fields/07): до семи полей сделки, видимых в этой
 * воронке, по порядку. Восьмое API не примет (422); поле, которое скрыто или убрано в архив,
 * с карточки пропадает само. Без права менять воронки — названия полей текстом.
 */
function CardFieldsForm({
  api,
  projectId,
  pipeline,
  fields,
  editable,
}: {
  api: PipelinesApi
  projectId: string
  pipeline: PipelineSummary
  fields: readonly FieldDefinitionSummary[]
  editable: boolean
}) {
  const { t, i18n } = useTranslation('settings')
  const queryClient = useQueryClient()
  // Сообщение живёт здесь, а не в слотах: после сохранения данные перечитываются, и слоты
  // пересоздаются с новым `key` — сообщение внутри них пропало бы вместе с ними.
  const [notice, setNotice] = useState<Notice>(null)
  const key = projectQueryKey(projectId, 'pipelines', 'card-fields', pipeline.id)
  const current = useQuery({
    queryKey: key,
    queryFn: () => api.cardFields(projectId, pipeline.id),
    retry: false,
  })
  const eligible = fields.filter((field) => shownInPipeline(field, pipeline.id))
  if (current.isPending || loadFailed(current) || eligible.length === 0) return null
  const language = i18n.language === 'ru' ? 'ru' : 'uk'
  if (!editable) {
    const names = current.data.fieldIds.flatMap((id) => {
      const field = eligible.find((item) => item.id === id)
      return field ? [fieldName(field, language)] : []
    })
    if (names.length === 0) return null
    return (
      <p className="directory__hint">
        {t('pipelines.cardFields.title')}: {names.join(', ')}
      </p>
    )
  }
  return (
    <CardFieldSlots
      key={current.data.fieldIds.join('|')}
      pipeline={pipeline}
      eligible={eligible}
      initial={current.data.fieldIds}
      language={language}
      title={t('pipelines.cardFields.title')}
      notice={notice}
      onNotice={setNotice}
      onSave={async (fieldIds) => {
        const saved = await api.setCardFields(projectId, pipeline.id, fieldIds)
        await queryClient.invalidateQueries({ queryKey: key })
        return saved
      }}
    />
  )
}

function CardFieldSlots({
  pipeline,
  eligible,
  initial,
  language,
  title,
  notice,
  onNotice: setNotice,
  onSave,
}: {
  pipeline: PipelineSummary
  eligible: readonly FieldDefinitionSummary[]
  initial: readonly string[]
  language: 'uk' | 'ru'
  title: string
  notice: Notice
  onNotice: (notice: Notice) => void
  onSave: (fieldIds: string[]) => Promise<unknown>
}) {
  const { t } = useTranslation('settings')
  const offlineText = useOfflineText()
  const [slots, setSlots] = useState<string[]>(() =>
    Array.from({ length: KANBAN_CARD_FIELDS_LIMIT }, (_, index) => initial[index] ?? ''),
  )
  const [pending, setPending] = useState(false)
  return (
    <form
      className="directory__settings"
      aria-label={`${title}: ${pipeline.name}`}
      onSubmit={(event: FormEvent) => {
        event.preventDefault()
        setNotice(null)
        setPending(true)
        const fieldIds = [...new Set(slots.filter((id) => id !== ''))]
        onSave(fieldIds)
          .then(() => setNotice({ kind: 'status', text: t('pipelines.cardFields.saved') }))
          .catch((error: unknown) => {
            const code = error instanceof RolesApiError ? error.code : ''
            setNotice({
              kind: 'alert',
              text:
                offlineText(error) ??
                t(`pipelines.cardFields.errors.${code}` as 'pipelines.cardFields.failed', {
                  defaultValue: t('pipelines.cardFields.failed'),
                  limit: KANBAN_CARD_FIELDS_LIMIT,
                }),
            })
          })
          .finally(() => setPending(false))
      }}
    >
      <fieldset>
        <legend>{title}</legend>
        <p className="directory__hint">
          {t('pipelines.cardFields.hint', { limit: KANBAN_CARD_FIELDS_LIMIT })}
        </p>
        {SLOT_NUMBERS.map((n) => (
          <label key={n}>
            {t('pipelines.cardFields.slot', { n })}{' '}
            <select
              className="ui-input ui-input--sm"
              value={slots[n - 1] ?? ''}
              onChange={(event) =>
                setSlots((current) =>
                  current.map((slot, i) => (i === n - 1 ? event.target.value : slot)),
                )
              }
            >
              <option value="">{t('pipelines.cardFields.none')}</option>
              {eligible.map((field) => (
                <option key={field.id} value={field.id}>
                  {fieldName(field, language)}
                </option>
              ))}
            </select>
          </label>
        ))}
      </fieldset>
      <Button size="sm" type="submit" disabled={pending}>
        {t('pipelines.cardFields.save')}
      </Button>
      <NoticeLine notice={notice} />
    </form>
  )
}
