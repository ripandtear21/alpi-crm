import './column-panel.css'

// Значок записи перед названием колонки поля контакта или организации в списке сделок (тикет
// crm-pipedrive-look/16, pipedrive-screens.md §2.4): человек — поле основного контакта, здание —
// поле организации сделки. Значок только для глаз: запись называет подпись колонки
// («Телефон (Контакт)»).

/** Чья запись у колонки: основной контакт или организация сделки. */
export type ColumnRecord = 'contact' | 'organization'

export function RecordIcon({ record }: { record: ColumnRecord }) {
  return (
    <svg
      className="record-icon"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      data-record={record}
    >
      {record === 'contact' ? (
        <>
          <circle cx="8" cy="5.25" r="2.75" />
          <path d="M2.75 14c.6-2.9 2.7-4.5 5.25-4.5s4.65 1.6 5.25 4.5" />
        </>
      ) : (
        <>
          <path d="M3.25 14.25v-11.5h6.5v11.5M9.75 6.25h3v8M1.75 14.25h12.5" />
          <path d="M5.5 5.25h1.5M5.5 8h1.5M5.5 10.75h1.5" />
        </>
      )}
    </svg>
  )
}
