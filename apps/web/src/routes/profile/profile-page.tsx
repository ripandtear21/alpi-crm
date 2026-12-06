import {
  DATE_FORMATS,
  DEFAULT_DATE_FORMAT,
  DEFAULT_TIME_FORMAT,
  TIME_FORMATS,
  type UserPreferencesUpdate,
} from '@alpi/shared'
import { Link } from '@tanstack/react-router'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useFormat, usePreferences, useSavePreferences } from '../../format/format-provider.tsx'
import { DEFAULT_LANGUAGE, isLanguage, LANGUAGES } from '../../i18n/index.ts'
import { Notice } from '../../ui/feedback.tsx'
import { Field, Select } from '../../ui/field.tsx'
import { readThemeChoice, storeThemeChoice, THEME_CHOICES } from './theme-choice.ts'
import './profile.css'

// Страница «Особисті налаштування» (тикет crm-pipedrive-look/06; spec.md, «Профиль и личные
// настройки»): имя и email только для чтения, язык, формат дат и чисел, формат времени, тема,
// ссылки на смену пароля и настройку 2FA. Изменение сохраняется сразу (`PUT /api/me/preferences`)
// и применяется без перезагрузки; тема — в этом браузере (layout/theme.ts).

export interface ProfileUser {
  name: string
  email: string
}

/** Пример под форматами — дата, время и сумма из spec.md («Личные настройки: формат…»). */
const EXAMPLE_DATE = '2026-12-04'
const EXAMPLE_TIME = '15:13'
const EXAMPLE_AMOUNT = 1234.56

export function ProfilePage({ user }: { user: ProfileUser }) {
  const { t, i18n } = useTranslation('profile')
  const format = useFormat()
  const preferences = usePreferences()
  const savePreferences = useSavePreferences()
  const [failed, setFailed] = useState(false)
  const [theme, setTheme] = useState(readThemeChoice)

  const language = isLanguage(i18n.resolvedLanguage) ? i18n.resolvedLanguage : DEFAULT_LANGUAGE
  const dateFormat = preferences.dateFormat ?? DEFAULT_DATE_FORMAT
  const timeFormat = preferences.timeFormat ?? DEFAULT_TIME_FORMAT

  async function save(change: UserPreferencesUpdate) {
    setFailed(!(await savePreferences(change)))
  }

  return (
    <section className="profile-page">
      <h1>{t('title')}</h1>

      <section className="profile-page__panel" aria-labelledby="profile-account">
        <h2 id="profile-account">{t('account.title')}</h2>
        <dl className="profile-page__account">
          <dt>{t('account.name')}</dt>
          <dd>{user.name}</dd>
          <dt>{t('account.email')}</dt>
          <dd>{user.email}</dd>
        </dl>
      </section>

      <section className="profile-page__panel" aria-labelledby="profile-preferences">
        <h2 id="profile-preferences">{t('preferences.title')}</h2>
        <p className="profile-page__hint">{t('preferences.hint')}</p>
        <Field label={t('language.label')}>
          <Select
            value={language}
            onChange={(event) => {
              const next = event.target.value
              if (!isLanguage(next)) return
              void i18n.changeLanguage(next)
              void save({ language: next })
            }}
          >
            {LANGUAGES.map((option) => (
              <option key={option} value={option} lang={option}>
                {t(`language.${option}`)}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label={t('dateFormat.label')}
          hint={t('example', {
            value: `${format.formatDate(EXAMPLE_DATE)}, ${format.formatMoney(EXAMPLE_AMOUNT, 'EUR')}`,
          })}
        >
          <Select
            value={dateFormat}
            onChange={(event) => {
              const next = DATE_FORMATS.find((option) => option === event.target.value)
              if (next) void save({ dateFormat: next })
            }}
          >
            {DATE_FORMATS.map((option) => (
              <option key={option} value={option}>
                {t(`dateFormat.${option}`)}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label={t('timeFormat.label')}
          hint={t('example', { value: format.formatTime(EXAMPLE_TIME) })}
        >
          <Select
            value={timeFormat}
            onChange={(event) => {
              const next = TIME_FORMATS.find((option) => option === event.target.value)
              if (next) void save({ timeFormat: next })
            }}
          >
            {TIME_FORMATS.map((option) => (
              <option key={option} value={option}>
                {t(`timeFormat.${option}`)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t('theme.label')} hint={t('theme.hint')}>
          <Select
            value={theme}
            onChange={(event) => {
              const next = THEME_CHOICES.find((option) => option === event.target.value)
              if (!next) return
              storeThemeChoice(next)
              setTheme(next)
            }}
          >
            {THEME_CHOICES.map((option) => (
              <option key={option} value={option}>
                {t(`theme.${option}`)}
              </option>
            ))}
          </Select>
        </Field>
        {failed && <Notice kind="alert">{t('saveFailed')}</Notice>}
      </section>

      <section className="profile-page__panel" aria-labelledby="profile-security">
        <h2 id="profile-security">{t('security.title')}</h2>
        <ul className="profile-page__links">
          <li>
            <Link to="/change-password">{t('security.changePassword')}</Link>
          </li>
          <li>
            <Link to="/two-factor-setup">{t('security.twoFactor')}</Link>
          </li>
        </ul>
      </section>
    </section>
  )
}
