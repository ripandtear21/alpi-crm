import type { ReactNode } from 'react'
import { CreateButton } from '../page-toolbar/page-toolbar.tsx'
import './create-toolbar.css'

// Кнопка создания записи на панели списка сделок, контактов или организаций (тикеты
// crm-pipedrive-look/20, 51): зелёная «+ Угода» / «+ Людина» / «+ Організація» — вариант кнопки
// создания панели (тикет 50) — и сообщение о созданной записи со ссылкой на её карточку, как в
// Pipedrive. Без права создавать кнопки нет (`label` — null).

export function CreateToolbar({
  label,
  onCreate,
  created,
}: {
  /** Подпись кнопки; null — у роли нет права создавать, кнопки нет. */
  label: string | null
  onCreate: () => void
  /** Сообщение о только что созданной записи; null — сообщения нет. */
  created: ReactNode
}) {
  return (
    <div className="create-toolbar">
      {label !== null && <CreateButton onClick={onCreate}>{label}</CreateButton>}
      {/* Область стоит всегда: читалка объявляет текст, добавленный в уже стоящую. */}
      <p className="create-toolbar__created" role="status">
        {created}
      </p>
    </div>
  )
}
