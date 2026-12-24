import { useTranslation } from 'react-i18next'
import { useFormat } from '../../format/format-provider.tsx'

// Счётчик у предела заметки (тикет crm-deals/24): заметка записи — длина HTML после очистки, как её
// считает API, заметка задачи — длина текста. Пока до предела далеко, счётчика нет.

/** С какой доли предела счётчик виден. */
const NEAR = 0.9

/** Подпись под полем: счётчик у предела (`hint`) или отказ за ним (`error`). */
export function useLengthLimit(
  length: number,
  limit: number,
  kind: 'html' | 'text',
): { hint?: string; error?: string } {
  const { t } = useTranslation('timeline')
  const { formatNumber } = useFormat()
  if (length < limit * NEAR) return {}
  const values = {
    n: formatNumber(length),
    max: formatNumber(limit),
    over: formatNumber(length - limit),
  }
  return length > limit
    ? { error: t(`editor.tooLong.${kind}`, values) }
    : { hint: t(`editor.length.${kind}`, values) }
}
