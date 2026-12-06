import type { TimelineApi } from '../../components/timeline/timeline-api.ts'
import type { DealCardApi } from './$dealId/deal-card-api.ts'
import type { CardUser } from './$dealId/deal-card-page.tsx'

// Боковая панель сделки на канбане (тикет crm-pipedrive-look/09; pipedrive-screens.md §3.1).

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

export function DealPanel(_props: DealPanelProps): never {
  throw new Error('not implemented')
}
