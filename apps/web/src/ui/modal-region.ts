import { createContext, use, useCallback, useLayoutEffect, useRef } from 'react'

/** Принять области в открытый модальный диалог; вернёт функцию, которая отпускает их. */
export type AddModalLayer = (layer: HTMLElement) => () => void

const ModalLayerContext = createContext<AddModalLayer | null>(null)
export const ModalLayerProvider = ModalLayerContext.Provider

/**
 * Область, которая работает и поверх открытых окон: уведомления (toast.tsx) и полоса «сессия не
 * читается» (layout/session-notice.tsx).
 *
 * Модальный диалог делает недоступным всё, что не лежит внутри него, — и для мыши, и для
 * читалки, даже если поверх нарисовано. Поэтому, пока диалог открыт, область живёт внутри
 * самого верхнего из них: диалоги сообщают о себе через useModalLayer.
 *
 * `put` ставит область в диалог или, без диалогов, в <body>; функция постоянная. Областей может
 * быть несколько, каждая под своим провайдером: диалог сообщает о себе ближайшему, а тот —
 * внешнему. Вернёт то, что нужно отдать в ModalLayerProvider.
 */
export function useModalRegion(
  region: HTMLElement,
  put: (region: HTMLElement, host: HTMLElement) => void,
): AddModalLayer {
  const outer = useModalLayer()
  // Открытые модальные диалоги снизу вверх. Не состояние: область переносится сразу, в том же
  // коммите React, где закрывается диалог, а не после следующей отрисовки.
  const layers = useRef<HTMLElement[]>([])
  // Куда область возвращается без диалогов; null — провайдер снят, переносить некуда.
  const home = useRef<HTMLElement | null>(null)

  const place = useCallback(() => {
    const host = layers.current.at(-1) ?? home.current
    if (host) put(region, host)
  }, [region, put])

  useLayoutEffect(() => {
    home.current = document.body
    place()
    return () => {
      home.current = null
      region.remove()
    }
  }, [region, place])

  return useCallback<AddModalLayer>(
    (layer) => {
      layers.current = [...layers.current, layer]
      place()
      const releaseOuter = outer?.(layer)
      // Повторный вызов ничего не меняет: диалог отпускает область и до удаления, и после.
      return () => {
        layers.current = layers.current.filter((item) => item !== layer)
        place()
        releaseOuter?.()
      }
    },
    [place, outer],
  )
}

/** Для модальных диалогов: принять области к себе, пока открыт. Вне провайдеров — null. */
export function useModalLayer(): AddModalLayer | null {
  return use(ModalLayerContext)
}
