import type { PipelineAccess, PipelineSummary } from '@alpi/shared'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

/** Список без единой воронки: такую роль API не примет. */
export const noPipelineChosen = (access: PipelineAccess) => access !== 'all' && access.length === 0

/**
 * Раздел «Воронки» редактора роли (тикет crm-build/33): «усі воронки» или список. Список
 * начинается со всех воронок — лишние снимают. Воронку роли, которой нет среди видимых
 * пользователю, раздел не показывает и сохраняет в списке.
 */
export function RolePipelines({
  pipelines,
  access,
  isAdmin,
  readOnly,
  failed,
  onChange,
}: {
  pipelines: PipelineSummary[] | undefined
  access: PipelineAccess
  isAdmin: boolean
  readOnly: boolean
  failed: boolean
  onChange: (access: PipelineAccess) => void
}) {
  const { t } = useTranslation('settings')
  const toggle = (id: string, checked: boolean) => {
    if (access === 'all') return
    onChange(checked ? [...access, id] : access.filter((other) => other !== id))
  }
  let body: ReactNode
  if (failed) {
    body = (
      <p className="ui-notice" role="alert">
        {t('roles.pipelinesFailed')}
      </p>
    )
  } else if (!pipelines) {
    body = <p>{t('roles.loading')}</p>
  } else {
    const hidden = access !== 'all' && access.some((id) => !pipelines.some((p) => p.id === id))
    body = (
      <>
        <label className="roles__standalone">
          <input
            type="radio"
            name="role-pipelines"
            checked={access === 'all'}
            disabled={readOnly}
            onChange={() => onChange('all')}
          />{' '}
          {t('roles.pipelinesAll')}
        </label>
        <label className="roles__standalone">
          <input
            type="radio"
            name="role-pipelines"
            checked={access !== 'all'}
            disabled={readOnly || pipelines.length === 0}
            onChange={() => onChange(pipelines.map((p) => p.id))}
          />{' '}
          {t('roles.pipelinesList')}
        </label>
        {access !== 'all' && (
          <div className="roles__pipelines">
            {pipelines.map((pipeline) => (
              <label key={pipeline.id} className="roles__standalone">
                <input
                  type="checkbox"
                  checked={access.includes(pipeline.id)}
                  disabled={readOnly}
                  onChange={(event) => toggle(pipeline.id, event.target.checked)}
                />{' '}
                {pipeline.name}
                {pipeline.archivedAt !== null && ` (${t('directory.archivedMark')})`}
              </label>
            ))}
          </div>
        )}
        {hidden && <p className="roles__hint">{t('roles.pipelinesHidden')}</p>}
        {noPipelineChosen(access) && (
          <p className="ui-notice" role="alert">
            {t('roles.pipelinesRequired')}
          </p>
        )}
      </>
    )
  }
  return (
    <fieldset>
      <legend>{t('roles.pipelinesTitle')}</legend>
      <p className="roles__hint">
        {isAdmin ? t('roles.pipelinesAdmin') : t('roles.pipelinesHint')}
      </p>
      {!isAdmin && body}
    </fieldset>
  )
}
