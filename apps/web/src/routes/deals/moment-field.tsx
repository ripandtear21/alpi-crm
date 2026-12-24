import { type RefObject, useRef, useState } from 'react'
import { DateInput, useDateProblem } from '../../components/date-input/date-input.tsx'
import { useFormat } from '../../format/format-provider.tsx'
import { Field } from '../../ui/field.tsx'

// Поле «дата и время» окон сделки: выигрыш, проигрыш, создание (тикет crm-deals/28). Время — в
// часовом поясе проекта (format/format.ts, toLocalInput), в API уходит момент.

export interface MomentField {
  value: string
  onValue: (value: string) => void
  error: string | undefined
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
export function useMomentField(): MomentField {
  const format = useFormat()
  const dateProblem = useDateProblem()
  const [initial] = useState(() => format.toLocalInput(new Date()))
  const [value, setValue] = useState(initial)
  const [error, setError] = useState<string>()
  const input = useRef<HTMLInputElement>(null)
  return {
    input,
    value,
    error,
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
    <Field label={label} error={field.error}>
      <DateInput
        ref={field.input}
        type="datetime-local"
        value={field.value}
        onValue={field.onValue}
      />
    </Field>
  )
}
