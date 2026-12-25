import {
  can,
  closedWithout,
  fieldName,
  isContactFillField,
  isOrganizationFillField,
  type PipelineRequiredFields,
  REQUIRABLE_SYSTEM_FIELDS,
  type RequirableSystemField,
  type RequiredRecord,
  type RolePermissions,
} from '@alpi/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useFieldLocale } from '../../components/custom-fields/field-editor.tsx'
import { useSystemFieldName } from '../../components/custom-fields/system-fields-form.tsx'
import { projectQueryKey } from '../../components/project-switcher/current-project.tsx'
import { loadFailed, useOfflineText } from '../../offline.ts'
import { Button } from '../../ui/button.tsx'
import { type Notice, NoticeLine } from './directory-controls.tsx'
import type { PipelinesApi, RecordRuleInput, SettingsPipeline } from './pipelines-api.ts'

// Обязательные поля сделки в настройке воронки (тикеты crm-fields/11 и 12): системные поля, метки,
// участники, поля основного контакта и организации, свои их поля тоже. У каждого — «не обов'язкове», «з
// етапу X» или «лише при виграші». Свои поля сделки настраиваются в «Поля». Без права «воронки и этапы»
// — строкой, какие поля обязательны. Поля, закрытые для роли, не показаны: сказано только, сколько на них
// требований. Проверяет правила сервер, при переходе.

/** Значение списка «лише при виграші»: в правиле это stageId = null. */
const WON = 'won'

/** Своё поле контакта или организации в списке настройки. */
type OwnField = Omit<PipelineRequiredFields['custom'][number], 'stageId'>

export function RequiredSystemFields({
  api,
  projectId,
  pipeline,
  editable,
  permissions,
}: {
  api: PipelinesApi
  projectId: string
  pipeline: SettingsPipeline
  editable: boolean
  /** Права роли: полей закрытых для неё разделов в списке нет; null — ответа ещё нет. */
  permissions: RolePermissions | null
}) {
  const { t } = useTranslation('settings')
  const { t: tFields } = useTranslation('custom-fields')
  const locale = useFieldLocale()
  const name = useSystemFieldName()
  const queryClient = useQueryClient()
  // Сообщение живёт здесь: после сохранения форма пересоздаётся с новым `key`.
  const [notice, setNotice] = useState<Notice>(null)
  const key = projectQueryKey(projectId, 'pipelines', 'required-fields', pipeline.id)
  const current = useQuery({
    queryKey: key,
    queryFn: () => api.requiredFields(projectId, pipeline.id),
    retry: false,
  })
  const sees = (resource: 'contacts' | 'organizations' | null) =>
    resource === null || (permissions !== null && can(permissions, resource, 'view'))
  const contactFields = useQuery({
    queryKey: projectQueryKey(projectId, 'pipelines', 'record-fields', 'contact'),
    queryFn: () => api.recordFields(projectId, 'contact'),
    enabled: editable && sees('contacts'),
    retry: false,
  })
  const organizationFields = useQuery({
    queryKey: projectQueryKey(projectId, 'pipelines', 'record-fields', 'organization'),
    queryFn: () => api.recordFields(projectId, 'organization'),
    enabled: editable && sees('organizations'),
    retry: false,
  })
  if (current.isPending || contactFields.isLoading || organizationFields.isLoading) return null
  if (loadFailed(current)) {
    return editable ? (
      <p className="ui-notice" role="alert">
        {t('pipelines.requiredFields.loadFailed')}
      </p>
    ) : null
  }
  const { rules, custom, hiddenStages } = current.data
  const hidden =
    hiddenStages.length > 0
      ? t('pipelines.requiredFields.hidden', { count: hiddenStages.length })
      : null
  if (!editable) {
    if (rules.length + custom.length === 0 && hidden === null) return null
    const from = (stageId: string | null) => {
      const stage = pipeline.stages.find((item) => item.id === stageId)
      return stage
        ? t('pipelines.requiredFields.fromStage', { stage: stage.name })
        : t('pipelines.requiredFields.won')
    }
    const texts = [
      ...rules.map((rule) => `${name(rule.field)} (${from(rule.stageId)})`),
      ...custom.map((rule) => {
        const label = tFields(`fill.record.${rule.entity}`, { field: fieldName(rule, locale) })
        return `${label} (${from(rule.stageId)})`
      }),
    ]
    return (
      <p className="directory__hint">
        {texts.length > 0 && `${t('pipelines.requiredFields.title')}: ${texts.join(', ')}`}
        {texts.length > 0 && hidden !== null && '. '}
        {hidden}
      </p>
    )
  }
  // Список полей не пришёл — их правила остаются, как есть: форма их не показывает и не отправляет.
  const ownFailed = loadFailed(contactFields) || loadFailed(organizationFields)
  const own: OwnField[] = [
    ...(contactFields.data ?? []).map((field) => ({ entity: 'contact' as const, field })),
    ...(organizationFields.data ?? []).map((field) => ({ entity: 'organization' as const, field })),
  ]
    .filter(({ field }) => field.archivedAt === null && field.purgeRequestedAt === null)
    .map(({ entity, field: { id, code, nameUk, nameRu } }) => ({
      fieldId: id,
      entity,
      code,
      nameUk,
      nameRu,
    }))
  // Правило на поле, которого в прочитанном списке ещё нет, форма тоже показывает: иначе сохранение
  // его сняло бы.
  const added = custom.filter((rule) => !own.some((field) => field.fieldId === rule.fieldId))
  return (
    <RequiredFieldsForm
      key={JSON.stringify([rules, custom])}
      pipeline={pipeline}
      initial={current.data}
      fields={REQUIRABLE_SYSTEM_FIELDS.filter((field) => sees(closedWithout(field)))}
      own={ownFailed ? null : [...own, ...added]}
      hidden={hidden}
      notice={notice}
      onNotice={setNotice}
      onSave={async (nextRules, nextCustom) => {
        await api.setRequiredFields(projectId, pipeline.id, nextRules, nextCustom)
        await queryClient.invalidateQueries({ queryKey: key })
      }}
    />
  )
}

/** Чьё это поле: заголовок части списка. */
const ownerOf = (field: RequirableSystemField): 'deal' | RequiredRecord => {
  if (field === 'contactPhone' || field === 'contactEmail' || isContactFillField(field)) {
    return 'contact'
  }
  return isOrganizationFillField(field) ? 'organization' : 'deal'
}

function RequiredFieldsForm({
  pipeline,
  initial,
  fields,
  own,
  hidden,
  notice,
  onNotice: setNotice,
  onSave,
}: {
  pipeline: SettingsPipeline
  initial: PipelineRequiredFields
  fields: readonly RequirableSystemField[]
  /** Свои поля контакта и организации; null — список не прочитан. */
  own: readonly OwnField[] | null
  /** Строка о требованиях на поля, закрытые для роли. */
  hidden: string | null
  notice: Notice
  onNotice: (notice: Notice) => void
  onSave: (
    rules: PipelineRequiredFields['rules'],
    custom: RecordRuleInput[] | undefined,
  ) => Promise<void>
}) {
  const { t } = useTranslation('settings')
  const locale = useFieldLocale()
  const name = useSystemFieldName()
  const offlineText = useOfflineText()
  // Код системного поля или id своего → id этапа, WON или '' — не обязательно.
  const [chosen, setChosen] = useState<Record<string, string>>(() =>
    Object.fromEntries([
      ...initial.rules.map((rule) => [rule.field, rule.stageId ?? WON]),
      ...initial.custom.map((rule) => [rule.fieldId, rule.stageId ?? WON]),
    ]),
  )
  const [pending, setPending] = useState(false)
  /** Правило поля `key`: пустой список — не обязательно. */
  const from = (key: string): { stageId: string | null }[] => {
    const value = chosen[key] ?? ''
    return value === '' ? [] : [{ stageId: value === WON ? null : value }]
  }
  const row = (key: string, label: string) => (
    <label key={key} className="directory__required-field">
      <span>{label}</span>
      <select
        className="ui-input ui-input--sm"
        value={chosen[key] ?? ''}
        onChange={(event) => setChosen((current) => ({ ...current, [key]: event.target.value }))}
      >
        <option value="">{t('pipelines.requiredFields.none')}</option>
        {pipeline.stages.map((stage) => (
          <option key={stage.id} value={stage.id}>
            {t('pipelines.requiredFields.fromStage', { stage: stage.name })}
          </option>
        ))}
        <option value={WON}>{t('pipelines.requiredFields.won')}</option>
      </select>
    </label>
  )
  const groups = (['deal', 'contact', 'organization'] as const).map((entity) => ({
    entity,
    rows: [
      ...fields
        .filter((field) => ownerOf(field) === entity)
        .map((field) => row(field, name(field))),
      ...(own ?? [])
        .filter((field) => field.entity === entity)
        .map((field) => row(field.fieldId, fieldName(field, locale))),
    ],
  }))
  return (
    <form
      className="directory__required"
      aria-label={`${t('pipelines.requiredFields.title')}: ${pipeline.name}`}
      onSubmit={(event: FormEvent) => {
        event.preventDefault()
        setNotice(null)
        setPending(true)
        onSave(
          fields.flatMap((field) => from(field).map((rule) => ({ field, ...rule }))),
          own?.flatMap(({ fieldId }) => from(fieldId).map((rule) => ({ fieldId, ...rule }))),
        )
          .then(() => setNotice({ kind: 'status', text: t('pipelines.requiredFields.saved') }))
          .catch((error: unknown) =>
            setNotice({
              kind: 'alert',
              text: offlineText(error) ?? t('pipelines.requiredFields.failed'),
            }),
          )
          .finally(() => setPending(false))
      }}
    >
      <fieldset>
        <legend>{t('pipelines.requiredFields.title')}</legend>
        <p className="directory__hint">{t('pipelines.requiredFields.hint')}</p>
        {groups.map(
          ({ entity, rows }) =>
            rows.length > 0 && (
              <fieldset key={entity} className="directory__required-group">
                <legend>{t(`pipelines.requiredFields.of.${entity}`)}</legend>
                {rows}
              </fieldset>
            ),
        )}
        {own === null && (
          <p className="ui-notice" role="alert">
            {t('pipelines.requiredFields.ownFailed')}
          </p>
        )}
        {hidden !== null && <p className="directory__hint">{hidden}</p>}
      </fieldset>
      <Button size="sm" type="submit" disabled={pending}>
        {t('pipelines.requiredFields.save')}
      </Button>
      <NoticeLine notice={notice} />
    </form>
  )
}
