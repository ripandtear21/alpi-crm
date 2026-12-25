import { type RefObject, useRef, useState } from 'react'
import { DateInput, useDateProblem } from '../../components/date-input/date-input.tsx'
import { useFormat, useProjectFormat, useZones } from '../../format/format-provider.tsx'
import { useZoneHint } from '../../format/zone-mark.tsx'
import { typedInstant } from '../../format/zones.ts'
import { Field } from '../../ui/field.tsx'

// Поле «дата и время» окон сделки: выигрыш, проигрыш, создание (тикет crm-deals/28). Выигрыш и
// проигрыш — часами проекта: день продажи у всех один; создание — часами смотрящего (тикет
// crm-build/35). В API уходит момент.

export interface MomentField {
  value: string
  onValue: (value: string) => void
  error: string | undefined
  /** Чей это пояс; часы человека и проекта совпадают — подсказки нет. */
  hint: string | undefined
  input: RefObject<HTMLInputElement | null>
  /**
   * Введённое: момент ISO; '' — «сейчас» (дату ставит API); null — ошибка: она уже у поля, фокус в
   * нём, свёрнутый раздел с полем раскрыт.
   */
  read: () => string | null
}

/**
 * Состояние поля. В нём стоит «сейчас» с точностью до минуты; нетронутое или очищенное значит
 * «сейчас» на момент отправки, а не открытия окна.
 */
export function useMomentField(whose: 'viewer' | 'project'): MomentField {
  const viewer = useFormat()
  const project = useProjectFormat()
  // Пояс — с которым окно открылось: сменили его в другой вкладке — введённое не сдвигается.
  const [format] = useState(whose === 'project' ? project : viewer)
  const [zones] = useState(useZones())
  const zoneHint = useZoneHint(zones)
  const dateProblem = useDateProblem()
  const [initial] = useState(() => format.toLocalInput(new Date()))
  const [value, setValue] = useState(initial)
  const [error, setError] = useState<string>()
  const input = useRef<HTMLInputElement>(null)
  return {
    input,
    value,
    error,
    hint: zoneHint(whose, typedInstant(value, zones[whose])),
    onValue: (next) => {
      setValue(next)
      setError(undefined)
    },
    read: () => {
      if (value === '' || value === initial) return ''
      const problem = dateProblem('datetime-local', value)
      if (problem === null) return format.fromLocalInput(value)
      setError(problem)
      const section = input.current?.closest('details')
      if (section) section.open = true
      input.current?.focus()
      return null
    },
  }
}

export function MomentInput({ label, field }: { label: string; field: MomentField }) {
  return (
    <Field label={label} hint={field.hint} error={field.error}>
      <DateInput
        ref={field.input}
        type="datetime-local"
        value={field.value}
        onValue={field.onValue}
      />
    </Field>
  )
}
