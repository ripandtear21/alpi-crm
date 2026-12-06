import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import './view-switcher.css'

// Переключатель видов сделок «Воронка / Список» (тикет crm-pipedrive-look/11), как кнопки-иконки
// слева на панели Pipedrive (docs/research/pipedrive-screens.md §2.1). Виды — ссылки: переход
// меняет адрес, выбранный вид отмечен aria-current. Канбан подключает его этим тикетом, список —
// тикетом 12. Прогноза и архива нет (спецификация эпика, «Канбан и боковая панель»).

export type View = 'pipeline' | 'list'

const VIEWS: readonly View[] = ['pipeline', 'list']

export interface ViewSwitcherProps {
  /** Вид на экране: его ссылка подсвечена и отмечена `aria-current="page"`. */
  current: View
  /** Адрес каждого вида — с выбором экрана (воронка, фильтр), чтобы вид сменился без потерь. */
  hrefs: Record<View, string>
}

export function ViewSwitcher({ current, hrefs }: ViewSwitcherProps) {
  const { t } = useTranslation('deals')
  return (
    <nav className="ui-segmented view-switcher" aria-label={t('views.label')}>
      {VIEWS.map((view) => (
        // Имя — скрытым текстом, а не aria-label: иначе поиск поля по подписи «Воронка»
        // (Playwright getByLabel в e2e) находил бы и ссылку рядом с выбором воронки.
        <a
          key={view}
          href={hrefs[view]}
          title={t(`views.${view}`)}
          aria-current={view === current ? 'page' : undefined}
        >
          {view === 'pipeline' ? <PipelineIcon /> : <ListIcon />}
          <span className="visually-hidden">{t(`views.${view}`)}</span>
        </a>
      ))}
    </nav>
  )
}

/** Иконка по правилам дизайн-системы (сетка 16, обводка 1.5, цвет текста), как в layout/nav-icons.tsx. */
function ViewIcon({ children }: { children: ReactNode }) {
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
      {children}
    </svg>
  )
}

/** «Воронка»: три колонки канбана разной высоты. */
function PipelineIcon() {
  return (
    <ViewIcon>
      <path d="M3 2.75v10.5M8 2.75v7M13 2.75v4.5" />
    </ViewIcon>
  )
}

/** «Список»: строки таблицы с маркерами. */
function ListIcon() {
  return (
    <ViewIcon>
      <path d="M5.75 4h7.5M5.75 8h7.5M5.75 12h7.5M2.75 4h.01M2.75 8h.01M2.75 12h.01" />
    </ViewIcon>
  )
}
