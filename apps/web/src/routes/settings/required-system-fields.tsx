import {
  type PipelineRequiredFields,
  REQUIRABLE_SYSTEM_FIELDS,
  type RequirableSystemField,
} from '@alpi/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSystemFieldName } from '../../components/custom-fields/system-fields-form.tsx'
import { projectQueryKey } from '../../components/project-switcher/current-project.tsx'
import { loadFailed, useOfflineText } from '../../offline.ts'
import { Button } from '../../ui/button.tsx'
import { type Notice, NoticeLine } from './directory-controls.tsx'
import type { PipelinesApi, SettingsPipeline } from './pipelines-api.ts'

// Обязательные системные поля сделки в настройке воронки (тикет crm-fields/11): у каждого поля —
// «не обов'язкове», «з етапу X» или «лише при виграші». Свои поля настраиваются в «Поля». Без права
// «воронки и этапы» — строкой, какие поля обязательны. Проверяет правила сервер, при переходе.

/** Значение списка «лише при виграші»: в правиле это stageId = null. */
const WON = 'won'

export function RequiredSystemFields({
  api,
  projectId,
  pipeline,
  editable,
}: {
  api: PipelinesApi
  projectId: string
  pipeline: SettingsPipeline
  editable: boolean
}) {
  const { t } = useTranslation('settings')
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
  if (current.isPending) return null
  if (loadFailed(current)) {
    return editable ? (
      <p className="ui-notice" role="alert">
        {t('pipelines.requiredFields.loadFailed')}
      </p>
    ) : null
  }
  const { rules } = current.data
  if (!editable) {
    if (rules.length === 0) return null
    const texts = rules.map((rule) => {
      const stage = pipeline.stages.find((item) => item.id === rule.stageId)
      const from = stage
        ? t('pipelines.requiredFields.fromStage', { stage: stage.name })
        : t('pipelines.requiredFields.won')
      return `${name(rule.field)} (${from})`
    })
    return (
      <p className="directory__hint">
        {t('pipelines.requiredFields.title')}: {texts.join(', ')}
      </p>
    )
  }
  return (
    <RequiredFieldsForm
      key={JSON.stringify(rules)}
      pipeline={pipeline}
      initial={rules}
      notice={notice}
      onNotice={setNotice}
      onSave={async (next) => {
        await api.setRequiredFields(projectId, pipeline.id, next)
        await queryClient.invalidateQueries({ queryKey: key })
      }}
    />
  )
}

function RequiredFieldsForm({
  pipeline,
  initial,
  notice,
  onNotice: setNotice,
  onSave,
}: {
  pipeline: SettingsPipeline
  initial: PipelineRequiredFields['rules']
  notice: Notice
  onNotice: (notice: Notice) => void
  onSave: (rules: PipelineRequiredFields['rules']) => Promise<void>
}) {
  const { t } = useTranslation('settings')
  const name = useSystemFieldName()
  const offlineText = useOfflineText()
  // Поле → id этапа, WON или '' — не обязательно.
  const [chosen, setChosen] = useState<Partial<Record<RequirableSystemField, string>>>(() =>
    Object.fromEntries(initial.map((rule) => [rule.field, rule.stageId ?? WON])),
  )
  const [pending, setPending] = useState(false)
  return (
    <form
      className="directory__required"
      aria-label={`${t('pipelines.requiredFields.title')}: ${pipeline.name}`}
      onSubmit={(event: FormEvent) => {
        event.preventDefault()
        setNotice(null)
        setPending(true)
        onSave(
          REQUIRABLE_SYSTEM_FIELDS.flatMap((field) => {
            const from = chosen[field] ?? ''
            return from === '' ? [] : [{ field, stageId: from === WON ? null : from }]
          }),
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
        {REQUIRABLE_SYSTEM_FIELDS.map((field) => (
          <label key={field} className="directory__required-field">
            <span>{name(field)}</span>
            <select
              className="ui-input ui-input--sm"
              value={chosen[field] ?? ''}
              onChange={(event) =>
                setChosen((current) => ({ ...current, [field]: event.target.value }))
              }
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
        ))}
      </fieldset>
      <Button size="sm" type="submit" disabled={pending}>
        {t('pipelines.requiredFields.save')}
      </Button>
      <NoticeLine notice={notice} />
    </form>
  )
}
