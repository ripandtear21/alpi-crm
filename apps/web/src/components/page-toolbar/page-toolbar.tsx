import type { ComponentPropsWithRef, ReactNode } from 'react'
import { cx } from '../../ui/cx.ts'
import './page-toolbar.css'

// Панель раздела над доской или таблицей, как в Pipedrive (тикет crm-pipedrive-look/50;
// docs/research/pipedrive-screens.md §2.1): строки на одной оси, в каждой слоты «слева» и
// «справа»; кнопки, выборы и поля строки — одной высоты 36 px и одного радиуса; у тихих кнопок
// (ссылок) нет горизонтального отступа, поэтому края строк совпадают с краями доски. Канбан — этим
// тикетом, списки — тикетом 51, задачи — тикетом 52.

export interface PageToolbarProps {
  /** Строки панели — `ToolbarRow`, сверху вниз. */
  children: ReactNode
  className?: string | undefined
}

export function PageToolbar({ children, className }: PageToolbarProps) {
  return <div className={cx('page-toolbar', className)}>{children}</div>
}

export interface ToolbarRowProps {
  /** Слева: прижато к левому краю. */
  start?: ReactNode
  /** Справа: прижато к правому краю, на узком экране переносится под «слева». */
  end?: ReactNode
}

export function ToolbarRow({ start, end }: ToolbarRowProps) {
  return (
    <div className="page-toolbar__row">
      {start != null && <div className="page-toolbar__start">{start}</div>}
      {end != null && <div className="page-toolbar__end">{end}</div>}
    </div>
  )
}

/**
 * Классы кнопки создания («+ Угода», «+ Людина», «+ Організація», «+ Задача») — и для кнопки, и
 * для ссылки. Зелёная, как в Pipedrive, а не главная лавандовая кнопка дизайн-системы (решение
 * владельца 2026-12-06, spec эпика crm-pipedrive-look); цвет — токены --create* (styles/tokens.css).
 */
export function createButtonClass(className?: string) {
  return cx('ui-button', 'page-toolbar__create', className)
}

/** Кнопка создания записи раздела. */
export function CreateButton({
  className,
  type = 'button',
  ...props
}: ComponentPropsWithRef<'button'>) {
  return <button type={type} className={createButtonClass(className)} {...props} />
}
