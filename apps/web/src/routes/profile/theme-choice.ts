import type { Theme } from '../../layout/theme.ts'

// Выбор темы на странице «Особисті налаштування» (тикет crm-pipedrive-look/06): светлая, тёмная
// или как в системе. Живёт в localStorage браузера (layout/theme.ts); «как в системе» — выбора
// нет, тема идёт за системой.

export const THEME_CHOICES = ['light', 'dark', 'system'] as const
export type ThemeChoice = Theme | 'system'

/** Что выбрал пользователь в этом браузере; ничего — `system`. */
export function readThemeChoice(): ThemeChoice {
  throw new Error('not implemented')
}

/** Запомнить выбор и сразу поставить тему на <html>; `system` — забыть выбор. */
export function storeThemeChoice(_choice: ThemeChoice): void {
  throw new Error('not implemented')
}
