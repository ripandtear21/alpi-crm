import type { ReactNode } from 'react'
import { Button } from '../../ui/button.tsx'
import './create-toolbar.css'

// Кнопка создания записи в шапке списка контактов или организаций (тикет
// crm-pipedrive-look/20): зелёная «+ Людина» / «+ Організація» и сообщение о созданной записи со
// ссылкой на её карточку, как в Pipedrive. Без права создавать кнопки нет (`label` — null).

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
      {/* Область стоит всегда: читалка объявляет текст, добавленный в уже стоящую. */}
      <p className="create-toolbar__created" role="status">
        {created}
      </p>
      {label !== null && (
        <Button variant="primary" size="sm" onClick={onCreate}>
          {label}
        </Button>
      )}
    </div>
  )
}
