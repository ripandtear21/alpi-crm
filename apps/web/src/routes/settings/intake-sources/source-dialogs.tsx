import {
  type CurrencyCode,
  can,
  fieldGroupAccess,
  INTAKE_DEAL_MODES,
  INTAKE_DEAL_TARGETS,
  INTAKE_FIELD_KEYS,
  type IntakeDealMode,
  type IntakeDealTarget,
  type IntakeSourceField,
  type IntakeSourceFieldInput,
  type IntakeSourceSummary,
  type IntakeSourceUpdateInput,
  isIntakeDealTarget,
  MAX_INTAKE_FIELD_KEY_LENGTH,
  MAX_INTAKE_SOURCE_FIELDS,
  MAX_INTAKE_SOURCE_NAME_LENGTH,
  mapsIntakeTarget,
  type RolePermissions,
} from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { type FormEvent, type ReactNode, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  CurrencySelect,
  useDefaultCurrency,
} from '../../../components/currencies/currencies-api.tsx'
import { projectQueryKey } from '../../../components/project-switcher/current-project.tsx'
import { Button } from '../../../ui/button.tsx'
import { Dialog } from '../../../ui/dialog.tsx'
import { Field, Input, Select } from '../../../ui/field.tsx'
import { useLocalName } from '../fields/fields-data.ts'
import type { IntakeSourcesApi } from './intake-sources-api.ts'
import { useErrorText } from './intake-sources-format.ts'

// Окна настройки источника (тикет crm-intake/16): название, воронка, этап и куда идёт регистрация —
// в одном окне, соответствия «ключ заявки → поле сделки» — в другом. Отказ API остаётся в окне вместе
// с введённым.

type Submit = (input: IntakeSourceUpdateInput) => Promise<void>

/** Куда идёт регистрация: в открытую сделку клиента или всегда в новую. */
export function DealModeField({
  value,
  onChange,
}: {
  value: IntakeDealMode
  onChange: (value: IntakeDealMode) => void
}) {
  const { t } = useTranslation('intake-sources')
  return (
    <Field label={t('dealMode.label')} hint={t(`dealMode.hint.${value}`)}>
      <Select value={value} onChange={(event) => onChange(event.target.value as IntakeDealMode)}>
        {INTAKE_DEAL_MODES.map((mode) => (
          <option key={mode} value={mode}>
            {t(`dealMode.${mode}`)}
          </option>
        ))}
      </Select>
    </Field>
  )
}

/** Окно с формой: кнопки внизу, отказ API — над полями. `input` null — форма не заполнена. */
export function FormDialog<T extends object>({
  title,
  submitLabel,
  pending,
  onClose,
  onSubmit,
  input,
  children,
}: {
  title: string
  /** Подпись кнопки; не передана — «Зберегти». */
  submitLabel?: string
  pending: boolean
  onClose: () => void
  onSubmit: (input: T) => Promise<void>
  input: () => T | null
  children: ReactNode
}) {
  const { t } = useTranslation('intake-sources')
  const errorText = useErrorText()
  const formId = useId()
  const [error, setError] = useState<string | null>(null)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const change = input()
    if (change === null) return
    setError(null)
    if (Object.keys(change).length === 0) {
      onClose()
      return
    }
    try {
      await onSubmit(change)
    } catch (failure) {
      setError(errorText(failure))
    }
  }
  return (
    <Dialog
      open
      onClose={onClose}
      title={title}
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>
            {t('form.cancel')}
          </Button>
          <Button type="submit" form={formId} variant="primary" busy={pending}>
            {submitLabel ?? t('settings.submit')}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="intake-sources__form"
        aria-label={title}
        onSubmit={submit}
        noValidate
      >
        {error && (
          <p className="ui-notice" role="alert">
            {error}
          </p>
        )}
        {children}
      </form>
    </Dialog>
  )
}

/** Название, воронка, этап новой сделки и куда идёт регистрация. В API уходит только изменённое. */
export function SettingsDialog({
  api,
  projectId,
  source,
  pending,
  onClose,
  onSubmit,
}: {
  api: IntakeSourcesApi
  projectId: string
  source: IntakeSourceSummary
  pending: boolean
  onClose: () => void
  onSubmit: Submit
}) {
  const { t } = useTranslation('intake-sources')
  const pipelines = useQuery({
    queryKey: projectQueryKey(projectId, 'pipelines'),
    queryFn: () => api.pipelines(projectId),
    retry: false,
  })
  const current = { pipelineId: source.pipeline.id, stageId: source.stage?.id ?? null }
  const [name, setName] = useState(source.name)
  const [pipelineId, setPipelineId] = useState(current.pipelineId)
  const [stageId, setStageId] = useState(current.stageId)
  const [dealMode, setDealMode] = useState(source.dealMode)
  const [missing, setMissing] = useState(false)

  const list = pipelines.data ?? []
  const own = list.find((pipeline) => pipeline.id === current.pipelineId)
  // Другую воронку — только действующую; своя показывается и из архива, и пока список не пришёл.
  const choices = [
    ...(own?.archivedAt === null
      ? []
      : [
          {
            id: current.pipelineId,
            name: own
              ? t('settings.archivedPipeline', { name: source.pipeline.name })
              : source.pipeline.name,
          },
        ]),
    ...list.filter((pipeline) => pipeline.archivedAt === null),
  ]
  const stages = list.find((pipeline) => pipeline.id === pipelineId)?.stages ?? []
  const lost = source.stage && pipelineId === current.pipelineId ? source.stage : null
  const noStages = stages.length === 0 && pipelines.isSuccess

  const input = (): IntakeSourceUpdateInput | null => {
    if (name.trim() === '') {
      setMissing(true)
      return null
    }
    const moved = pipelineId !== current.pipelineId || stageId !== current.stageId
    return {
      ...(name.trim() === source.name ? {} : { name: name.trim() }),
      ...(moved ? { pipelineId, stageId } : {}),
      ...(dealMode === source.dealMode ? {} : { dealMode }),
    }
  }

  return (
    <FormDialog
      title={t('settings.title', { name: source.name })}
      pending={pending}
      onClose={onClose}
      onSubmit={onSubmit}
      input={input}
    >
      <Field
        label={t('form.name')}
        error={missing && name.trim() === '' ? t('form.required') : undefined}
      >
        <Input
          value={name}
          maxLength={MAX_INTAKE_SOURCE_NAME_LENGTH}
          onChange={(event) => setName(event.target.value)}
        />
      </Field>
      <Field label={t('form.pipeline')} hint={t('settings.pipelineHint')}>
        <Select
          value={pipelineId}
          onChange={(event) => {
            setPipelineId(event.target.value)
            setStageId(event.target.value === current.pipelineId ? current.stageId : null)
          }}
        >
          {choices.map((pipeline) => (
            <option key={pipeline.id} value={pipeline.id}>
              {pipeline.name}
            </option>
          ))}
        </Select>
      </Field>
      <Field
        label={t('stage.label')}
        hint={
          lost?.deleted && stageId === lost.id
            ? t('stage.deletedHint')
            : noStages
              ? t('stage.none')
              : undefined
        }
      >
        <Select
          value={stageId ?? ''}
          onChange={(event) => setStageId(event.target.value === '' ? null : event.target.value)}
        >
          <option value="">{t('stage.first')}</option>
          {lost && !stages.some((stage) => stage.id === lost.id) && (
            <option value={lost.id}>
              {lost.deleted ? t('stage.deleted', { name: lost.name }) : lost.name}
            </option>
          )}
          {stages.map((stage) => (
            <option key={stage.id} value={stage.id}>
              {stage.name}
            </option>
          ))}
        </Select>
      </Field>
      <DealModeField value={dealMode} onChange={setDealMode} />
      {pipelines.isError && (
        <p className="ui-notice" role="alert">
          {t('settings.pipelinesFailed')}
        </p>
      )}
    </FormDialog>
  )
}

/** Строка окна соответствий: `saved` — прежнее соответствие, пока его не меняли. */
interface Row {
  uid: number
  saved: IntakeSourceField | null
  key: string
  /** Куда писать: поле самой сделки (`amount`), id пользовательского поля или '' — не выбрано. */
  to: string
  /**
   * Валюта числа, в котором она не названа, — для каждого поля, которое в строке выбирали (`to`): у
   * другого поля она своя. Нет или '' — не выбрана: у суммы это валюта проекта по умолчанию.
   */
  currencies: Readonly<Record<string, CurrencyCode>>
}

const targetOf = (to: string): IntakeDealTarget | null => (isIntakeDealTarget(to) ? to : null)

const mappingInput = ({ saved, key, to }: Row, currency: CurrencyCode): IntakeSourceFieldInput => {
  if (saved) return { id: saved.id }
  const target = targetOf(to)
  if (target === null) return { key, fieldId: to, ...(currency && { currency }) }
  return target === 'amount' ? { key, target, currency } : { key, target }
}

/**
 * Соответствия «ключ заявки → поле сделки». Нетронутая строка уходит в API по id: так сохраняются и
 * соответствие с полем, которого роль не видит, и неработающее. Неработающему поле выбирают заново.
 * Поля самой сделки — сумма, дата закрытия, метки, организация (тикет crm-intake/18) — в том же
 * выборе, первыми.
 */
export function FieldsDialog({
  api,
  projectId,
  permissions,
  source,
  pending,
  onClose,
  onSubmit,
}: {
  api: IntakeSourcesApi
  projectId: string
  permissions: RolePermissions
  source: IntakeSourceSummary
  pending: boolean
  onClose: () => void
  onSubmit: Submit
}) {
  const { t } = useTranslation('intake-sources')
  const fieldName = useLocalName()
  const listId = useId()
  const fields = useQuery({
    queryKey: [...projectQueryKey(projectId, 'intake-sources'), 'deal-fields'],
    queryFn: () => api.dealFields(projectId),
    retry: false,
  })
  const keys = useQuery({
    queryKey: [...projectQueryKey(projectId, 'intake-sources'), source.id, 'keys'],
    queryFn: () => api.keys(projectId, source.id),
    retry: false,
  })
  const defaultCurrency = useDefaultCurrency(projectId)
  const nextUid = useRef(source.fields.length)
  const [rows, setRows] = useState<Row[]>(() =>
    source.fields.map((saved, uid) => ({
      uid,
      saved,
      key: saved.key,
      to: saved.problem === null ? (saved.target ?? saved.field?.id ?? '') : '',
      currencies: { [saved.target ?? saved.field?.id ?? '']: saved.currency ?? '' },
    })),
  )
  const [missing, setMissing] = useState(false)
  // Туда, куда роль сама не пишет, API направить значение тоже не даст.
  const targets = INTAKE_DEAL_TARGETS.filter((target) => mapsIntakeTarget(permissions, target))
  const choices = (fields.data ?? [])
    // Поле, которое роль сама менять не может, API не примет.
    .filter(
      (f) =>
        can(permissions, 'deals', 'edit') &&
        fieldGroupAccess(permissions, { id: f.groupId, entity: f.entity }) === 'edit',
    )
    .map((field) => ({ field, name: fieldName(field) }))
    .sort((a, b) => a.name.localeCompare(b.name))
  // Ключи этого источника — первыми, дальше постоянные поля заявки.
  const hints = [...new Set([...(keys.data ?? []), ...INTAKE_FIELD_KEYS])]

  const edit = (uid: number, change: Partial<Pick<Row, 'key' | 'to' | 'currencies'>>) =>
    setRows(rows.map((row) => (row.uid === uid ? { ...row, saved: null, ...change } : row)))
  // Списка полей ещё нет или роль поле не меняет — тип берётся из самого соответствия.
  const isMoney = (id: string) => {
    const listed = choices.find(({ field }) => field.id === id)?.field
    const mapped = source.fields.find(({ field }) => field?.id === id)?.field
    return (listed ?? mapped)?.type === 'money'
  }
  const currencyOf = (row: Row) => {
    const picked = row.currencies[row.to] ?? ''
    if (row.to === 'amount') return picked || defaultCurrency
    return isMoney(row.to) ? picked : ''
  }
  const input = (): IntakeSourceUpdateInput | null => {
    if (rows.some((row) => !row.saved && (row.key.trim() === '' || row.to === ''))) {
      setMissing(true)
      return null
    }
    // Список валют ещё не пришёл: какая из них по умолчанию, неизвестно.
    if (rows.some((row) => !row.saved && row.to === 'amount' && currencyOf(row) === '')) return null
    const same =
      rows.length === source.fields.length &&
      rows.every((row, i) => row.saved !== null && row.saved.id === source.fields[i]?.id)
    if (same) return {}
    return {
      fieldsBefore: source.fields.map((field) => field.id),
      fields: rows.map((row) => mappingInput(row, currencyOf(row))),
    }
  }

  return (
    <FormDialog
      title={t('fields.title', { name: source.name })}
      pending={pending}
      onClose={onClose}
      onSubmit={onSubmit}
      input={input}
    >
      <p className="directory__hint">{t('fields.hint')}</p>
      {fields.isError && (
        <p className="ui-notice" role="alert">
          {t('fields.loadFailed')}
        </p>
      )}
      {rows.length === 0 && <p>{t('fields.empty')}</p>}
      <datalist id={listId}>
        {hints.map((key) => (
          <option key={key} value={key} />
        ))}
      </datalist>
      {rows.length > 0 && (
        <ul className="intake-sources__mappings">
          {rows.map((row, i) => {
            const { saved } = row
            const target = targetOf(row.to)
            const chosen = choices.find(({ field }) => field.id === row.to)?.field
            const elsewhere =
              chosen && chosen.pipelines !== 'all' && !chosen.pipelines.includes(source.pipeline.id)
            // Поле соответствия роль сама не меняет: ключ к нему API тоже не примет.
            const locked =
              saved?.problem === null &&
              (target ? !targets.includes(target) : fields.isSuccess && !chosen)
            const broken = saved?.problem
              ? t(`fields.problem.${saved.problem}`, {
                  name: saved.field ? fieldName(saved.field) : '',
                })
              : undefined
            return (
              <li key={row.uid} aria-label={t('fields.row', { n: i + 1 })}>
                <Field
                  label={t('fields.key')}
                  error={missing && row.key.trim() === '' ? t('form.required') : undefined}
                >
                  <Input
                    value={row.key}
                    list={listId}
                    readOnly={saved?.hidden || locked}
                    maxLength={MAX_INTAKE_FIELD_KEY_LENGTH}
                    autoCapitalize="off"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => edit(row.uid, { key: event.target.value })}
                  />
                </Field>
                {saved?.hidden ? (
                  <p className="intake-sources__mapping-hidden">{t('fields.hidden')}</p>
                ) : (
                  <div className="intake-sources__mapping-target">
                    <Field
                      label={t('fields.field')}
                      hint={
                        target
                          ? t(`fields.targetHint.${target}`)
                          : elsewhere
                            ? t('fields.otherPipeline')
                            : undefined
                      }
                      error={
                        broken ??
                        (missing && !saved && row.to === '' ? t('form.required') : undefined)
                      }
                    >
                      <Select
                        value={row.to}
                        onChange={(event) => edit(row.uid, { to: event.target.value })}
                      >
                        <option value="">{t('fields.choose')}</option>
                        {/* Поле есть в соответствии, но списка ещё нет или роль его не меняет. */}
                        {!chosen && saved?.field && saved.problem === null && (
                          <option value={saved.field.id}>{fieldName(saved.field)}</option>
                        )}
                        {target && !targets.includes(target) && (
                          <option value={target}>{t(`fields.target.${target}`)}</option>
                        )}
                        {targets.length > 0 && (
                          <optgroup label={t('fields.dealGroup')}>
                            {targets.map((item) => (
                              <option key={item} value={item}>
                                {t(`fields.target.${item}`)}
                              </option>
                            ))}
                          </optgroup>
                        )}
                        {choices.length > 0 && (
                          <optgroup label={t('fields.customGroup')}>
                            {choices.map(({ field, name }) => (
                              <option key={field.id} value={field.id}>
                                {name}
                              </option>
                            ))}
                          </optgroup>
                        )}
                      </Select>
                    </Field>
                    {(target === 'amount' || isMoney(row.to)) && (
                      <Field
                        label={t('fields.currency')}
                        hint={t(target ? 'fields.currencyHint' : 'fields.currencyOptionalHint')}
                      >
                        <CurrencySelect
                          projectId={projectId}
                          current={saved?.currency}
                          value={currencyOf(row)}
                          {...(target ? {} : { emptyLabel: t('fields.currencyNone') })}
                          disabled={locked}
                          onChange={(event) =>
                            edit(row.uid, {
                              currencies: { ...row.currencies, [row.to]: event.target.value },
                            })
                          }
                        />
                      </Field>
                    )}
                  </div>
                )}
                <Button
                  variant="quiet"
                  aria-label={t('fields.removeKey', { key: row.key })}
                  onClick={() => setRows(rows.filter((item) => item.uid !== row.uid))}
                >
                  {t('fields.remove')}
                </Button>
              </li>
            )
          })}
        </ul>
      )}
      <div className="directory__row">
        <Button
          disabled={rows.length >= MAX_INTAKE_SOURCE_FIELDS}
          onClick={() => {
            const uid = nextUid.current++
            setRows([...rows, { uid, saved: null, key: '', to: '', currencies: {} }])
          }}
        >
          {t('fields.add')}
        </Button>
      </div>
    </FormDialog>
  )
}
