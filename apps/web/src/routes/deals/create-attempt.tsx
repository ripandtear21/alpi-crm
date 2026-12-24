import { useTranslation } from 'react-i18next'
import { projectHref, useProjectCode } from '../../components/project-switcher/current-project.tsx'
import { useCreateAttempt } from '../../create-attempt.ts'

// Создание сделки без случайной второй (тикет crm-deals/17): «Нова угода» и допродажа шлют
// `Idempotency-Key`, правила — в ../../create-attempt.ts. Сделку создала прошлая попытка с другими
// полями — окно показывает ссылку на неё, а следующее нажатие создаёт ещё одну.

/** Сделку создала прошлая попытка, ответ на которую не дошёл; новые поля в неё не попали. */
export class DealAlreadyCreatedError extends Error {
  readonly deal: { id: string; title: string }

  constructor(deal: { id: string; title: string }) {
    super('Сделку создала прошлая попытка')
    this.name = 'DealAlreadyCreatedError'
    this.deal = deal
  }
}

const dealAlreadyCreated = (created: { id: string }, input: { title: string }) =>
  new DealAlreadyCreatedError({ id: created.id, title: input.title })

/** Попытка окна сделки: живёт, пока окно открыто. */
export const useDealAttempt = <I extends { title: string }, R extends { id: string }>() =>
  useCreateAttempt<I, R>(dealAlreadyCreated)

/** Сделку создала прошлая попытка — ссылка на неё и что делать дальше. */
export function DealAlreadyCreated({ deal }: { deal: { id: string; title: string } }) {
  const { t } = useTranslation('deals')
  const code = useProjectCode()
  return (
    <p className="ui-notice" role="alert">
      <span>
        {t('alreadyCreated.title')}{' '}
        <a href={projectHref(code, `/deals/${deal.id}`)} target="_blank" rel="noopener noreferrer">
          {deal.title}
        </a>
        . {t('alreadyCreated.hint')}
      </span>
    </p>
  )
}
