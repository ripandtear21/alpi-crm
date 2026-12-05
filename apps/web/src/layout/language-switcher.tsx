import { useTranslation } from 'react-i18next'
import { useSavePreferences } from '../format/format-provider.tsx'
import { LANGUAGES } from '../i18n/index.ts'

// Переключатель языка. В каркасе выбор уходит в личные настройки (`PUT /api/me/preferences`,
// тикет crm-pipedrive-look/04) и переживает вход с другого браузера; на экранах входа настроек
// ещё нет — язык меняется только в этом браузере.
export function LanguageSwitcher() {
  const { t, i18n } = useTranslation()
  const savePreferences = useSavePreferences()

  return (
    <fieldset className="ui-segmented language-switcher">
      <legend className="visually-hidden">{t('language.label')}</legend>
      {LANGUAGES.map((language) => (
        <button
          key={language}
          type="button"
          lang={language}
          title={t(`language.${language}`)}
          aria-label={t(`language.${language}`)}
          aria-pressed={i18n.resolvedLanguage === language}
          onClick={() => {
            void i18n.changeLanguage(language)
            savePreferences({ language })
          }}
        >
          {language.toUpperCase()}
        </button>
      ))}
    </fieldset>
  )
}
