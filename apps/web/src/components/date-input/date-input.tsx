import { calendarDayProblem } from '@alpi/shared'
import type { ComponentPropsWithRef, SyntheticEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { Input } from '../../ui/field.tsx'

// Поле даты или времени, которое отличает недописанное значение от пустого (тикет
// crm-pipedrive-look/87). Стёртую или ещё не введённую часть («15.__.2026») браузер отдаёт пустой
// строкой, как и очищенное поле: разницу видно только по validity.badInput. Недописанное поле
// отдаёт наружу UNFINISHED — проверка значения его отклоняет, а не сохраняет «пусто».

/** Черновик недописанной даты или времени: ни пустое, ни годное значение. */
export const UNFINISHED = 'unfinished'

type DateType = 'date' | 'time' | 'datetime-local'

/** Значение без признака недописанного: для показа и расчётов. */
export const finishedOnly = (value: string): string => (value === UNFINISHED ? '' : value)

export function DateInput({
  type,
  value,
  onValue,
  onBlur,
  ...props
}: Omit<ComponentPropsWithRef<typeof Input>, 'type' | 'value' | 'onChange'> & {
  type: DateType
  value: string
  /** Введённое: значение поля, '' — поле пустое, UNFINISHED — недописано. */
  onValue: (value: string) => void
}) {
  const read = (input: HTMLInputElement) =>
    onValue(input.validity.badInput ? UNFINISHED : input.value)
  // Пока значение поля не меняется ('' → ''), браузер событий ввода не шлёт: часть даты,
  // набранная в пустом поле, видна только по клавишам и уходу фокуса. Значение, которое поле
  // показать не может, так не стирается: смотрим лишь на переход «дописано — недописано».
  const sync = ({ currentTarget }: SyntheticEvent<HTMLInputElement>) => {
    if (currentTarget.validity.badInput !== (value === UNFINISHED)) read(currentTarget)
  }
  return (
    <Input
      {...props}
      type={type}
      // У недописанного поля value — тоже '': React его не трогает, и введённое остаётся.
      value={finishedOnly(value)}
      onChange={(event) => read(event.currentTarget)}
      onKeyDown={sync}
      onKeyUp={sync}
      onBlur={(event) => {
        sync(event)
        onBlur?.(event)
      }}
    />
  )
}

/**
 * Текст ошибки введённой даты или времени — те же, что у своих полей: недописана или год вне
 * границ. Пустое и прежнее значение записи (`previous`) — не ошибка.
 */
export function useDateProblem(): (
  type: DateType,
  value: string,
  previous?: string | null,
) => string | null {
  const { t } = useTranslation('custom-fields')
  return (type, value, previous) => {
    if (value === '' || value === previous) return null
    if (type === 'time') return value === UNFINISHED ? t('problems.format_time') : null
    // У «даты и времени» год проверяется по дню: «20265-12-23T09:30» Date не читает вовсе.
    const problem = calendarDayProblem(value.split('T')[0])
    if (problem === null) return null
    if (problem === 'year') return t('problems.year')
    return t(type === 'date' ? 'problems.format_date' : 'problems.format_datetime')
  }
}

/** Текст ошибки, если в `root` есть недописанное поле даты или времени; иначе null. */
export function useUnfinishedText(): (root: HTMLElement | null) => string | null {
  const problem = useDateProblem()
  return (root) => {
    const input = [...(root?.querySelectorAll('input') ?? [])].find(
      ({ type, validity }) => (type === 'date' || type === 'time') && validity.badInput,
    )
    return input ? problem(input.type as DateType, UNFINISHED) : null
  }
}
