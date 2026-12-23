import { createContext, type ReactNode, use, useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { ModalLayerProvider, useModalRegion } from './modal-region.ts'

type Tone = 'info' | 'error'
type ToastItem = { id: number; text: string; tone: Tone }
type ShowToast = (text: string, options?: { tone?: Tone }) => void

/** Сколько уведомление видно, если его не закрыли раньше и не держат под указателем или фокусом. */
export const TOAST_DURATION_MS = 5000

const ToastContext = createContext<ShowToast | null>(null)

/**
 * Область уведомлений внизу слева: одна на приложение, вежливая live-область.
 *
 * Пока открыт модальный диалог, область живёт внутри самого верхнего из них (modal-region.ts),
 * а чтобы её не обрезала прокрутка диалога, она выводится в верхний слой браузера как
 * popover="manual".
 *
 * Узел области один на всё время жизни провайдера: React рисует уведомления в него порталом,
 * а между страницей и диалогами его переносим мы. Область, вставленная на страницу сразу
 * с текстом, читалкой не объявляется — объявляется то, что добавили в уже стоящую.
 */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const [region] = useState(createRegion)
  const addLayer = useModalRegion(region, putInTopLayer)
  const nextId = useRef(0)

  const dismiss = useCallback((id: number) => {
    setToasts((list) => list.filter((toast) => toast.id !== id))
  }, [])

  const show = useCallback<ShowToast>((text, options) => {
    nextId.current += 1
    const id = nextId.current
    setToasts((list) => [...list, { id, text, tone: options?.tone ?? 'info' }])
  }, [])

  return (
    <ToastContext value={show}>
      <ModalLayerProvider value={addLayer}>
        {children}
        {/* После children: в коммите, где диалог закрывается, область уходит из него раньше,
            чем в неё добавится уведомление. */}
        {createPortal(
          toasts.map((toast) => <Toast key={toast.id} toast={toast} onDismiss={dismiss} />),
          region,
        )}
      </ModalLayerProvider>
    </ToastContext>
  )
}

function createRegion(): HTMLDivElement {
  const region = document.createElement('div')
  region.className = 'ui-toasts'
  region.setAttribute('popover', 'manual')
  region.setAttribute('aria-live', 'polite')
  region.setAttribute('aria-relevant', 'additions')
  return region
}

function putInTopLayer(region: HTMLElement, host: HTMLElement) {
  if (region.parentNode !== host) host.appendChild(region)
  // Перенос закрывает popover; показанный заново, он встаёт над только что открытым диалогом.
  if (typeof region.showPopover !== 'function') return
  try {
    if (!region.matches(':popover-open')) region.showPopover()
  } catch {
    // Браузер без popover: область остаётся обычным блоком с position: fixed.
  }
}

/**
 * Одно уведомление со своим таймером. Пока над ним указатель или внутри фокус, таймер стоит;
 * после — отсчёт начинается заново. Закрыли раньше — таймер снимается вместе с уведомлением.
 */
function Toast({ toast, onDismiss }: { toast: ToastItem; onDismiss: (id: number) => void }) {
  const { t } = useTranslation()
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const paused = hovered || focused

  useEffect(() => {
    if (paused) return
    const timer = window.setTimeout(() => onDismiss(toast.id), TOAST_DURATION_MS)
    return () => window.clearTimeout(timer)
  }, [paused, onDismiss, toast.id])

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: указатель и фокус только держат таймер, действия у уведомления нет — оно у кнопки «Закрыть»
    <div
      className="ui-toast"
      data-tone={toast.tone}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false)
      }}
    >
      <span className="ui-toast__text">{toast.text}</span>
      <button
        type="button"
        className="ui-button ui-button--quiet ui-button--sm"
        aria-label={t('ui.closeToast')}
        title={t('ui.closeToast')}
        onClick={() => onDismiss(toast.id)}
      >
        <span aria-hidden="true">✕</span>
      </button>
    </div>
  )
}

/** Показать уведомление: toast('Сохранено') или toast('Не сохранилось', { tone: 'error' }). */
export function useToast(): ShowToast {
  const show = use(ToastContext)
  if (!show) throw new Error('useToast вызван вне ToastProvider')
  return show
}
