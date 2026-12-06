import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { projectHref } from '../../components/project-switcher/current-project.tsx'
import type { TimelineApi } from '../../components/timeline/timeline-api.ts'
import { Button, buttonClass } from '../../ui/button.tsx'
import type { DealCardApi } from './$dealId/deal-card-api.ts'
import { type CardUser, DealCardScreen } from './$dealId/deal-card-page.tsx'

// Боковая панель сделки на канбане (тикет crm-pipedrive-look/09; pipedrive-screens.md §3.1):
// справа около 75 % ширины, канбан слева виден. Внутри — тот же экран сделки, что на странице
// `/deals/<id>` (DealCardScreen). На левом краю сверху вниз: «×», «↗» (страница сделки в новой
// вкладке), «⌃» и «⌄» — соседние сделки колонки; на телефоне панель на весь экран, эти кнопки —
// строкой в шапке. Панель немодальная: канбан рядом остаётся доступен.

export interface DealPanelProps {
  /** Открытая сделка. */
  dealId: string
  projectId: string
  /** Код проекта: «Відкрити в новій вкладці» ведёт на `/p/<код>/deals/<id>`. */
  projectCode: string
  api: DealCardApi
  timeline: TimelineApi
  user: CardUser
  /** Предыдущая сделка колонки; null — это первая (кнопка недоступна). */
  onPrevious: (() => void) | null
  /** Следующая сделка колонки (с подгрузкой страницы); null — последняя (кнопка недоступна). */
  onNext: (() => void) | null
  /** «×» и Escape (если внутри панели не открыт диалог). */
  onClose: () => void
  /** Сделку изменили в панели: канбан перечитывает колонки. */
  onChange: () => void
  /** Фокус на заголовок сделки, когда она загрузится: при открытии, не при стрелках. */
  focusTitle: boolean
}

export function DealPanel({
  dealId,
  projectId,
  projectCode,
  api,
  timeline,
  user,
  onPrevious,
  onNext,
  onClose,
  onChange,
  focusTitle,
}: DealPanelProps) {
  const { t } = useTranslation('deals')
  // Escape слушается на документе: фокус может быть и в панели, и на канбане рядом. Escape,
  // который уже обработали (диалог, меню, правка названия — preventDefault), панель не закрывает.
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (document.querySelector('dialog[open]')) return
      close.current()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [])

  return (
    <section className="deal-panel" role="dialog" aria-modal="false" aria-label={t('panel.label')}>
      <div className="deal-panel__rail">
        <Button
          variant="quiet"
          icon
          aria-label={t('panel.close')}
          title={t('panel.close')}
          onClick={onClose}
        >
          <span aria-hidden="true">×</span>
        </Button>
        <a
          className={buttonClass({ variant: 'quiet', icon: true })}
          href={projectHref(projectCode, `/deals/${dealId}`)}
          target="_blank"
          rel="noopener"
          aria-label={t('panel.newTab')}
          title={t('panel.newTab')}
        >
          {/* Имя ссылки — aria-label; значок читалка не произносит. */}↗
        </a>
        <Button
          variant="quiet"
          icon
          aria-label={t('panel.previous')}
          title={t('panel.previous')}
          disabled={onPrevious === null}
          onClick={() => onPrevious?.()}
        >
          <span aria-hidden="true">⌃</span>
        </Button>
        <Button
          variant="quiet"
          icon
          aria-label={t('panel.next')}
          title={t('panel.next')}
          disabled={onNext === null}
          onClick={() => onNext?.()}
        >
          <span aria-hidden="true">⌄</span>
        </Button>
      </div>
      <div className="deal-panel__body">
        <DealCardScreen
          // Другая сделка — новый экран: свои запросы, черновики и фокус.
          key={dealId}
          api={api}
          timeline={timeline}
          projectId={projectId}
          dealId={dealId}
          user={user}
          onChange={onChange}
          focusTitle={focusTitle}
        />
      </div>
    </section>
  )
}
