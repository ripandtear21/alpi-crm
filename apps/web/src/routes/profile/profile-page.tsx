import { useTranslation } from 'react-i18next'

// Страница «Особисті налаштування» (тикет crm-pipedrive-look/06; spec.md, «Профиль и личные
// настройки»): имя и email только для чтения, язык, формат дат и чисел, формат времени, тема,
// ссылки на смену пароля и настройку 2FA. Изменение сохраняется сразу и применяется без
// перезагрузки.

export interface ProfileUser {
  name: string
  email: string
}

export function ProfilePage(_props: { user: ProfileUser }) {
  const { t } = useTranslation('profile')
  return (
    <section>
      <h1>{t('title')}</h1>
    </section>
  )
}
