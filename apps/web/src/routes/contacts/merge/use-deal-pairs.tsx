import { type MouseEvent, useState } from 'react'
import { Notice } from '../../../ui/feedback.tsx'
import type { DealPairChoice, MergeableDeals, MergePairDeal } from './merges-api.tsx'

// Пары сделок и сообщение у кнопок — общие для окон слияния в карточке контакта и на экране
// «Дублі» (тикет crm-intake/14). Список сделок перечитывается, пока окно открыто: пара с закрытой
// или переданной сделкой снимается. Пока человеку об этом не сказано, слияние не отправляется.

/** Пары по скрываемым контактам: id контакта → его пары. */
type PairsByContact = Record<string, DealPairChoice[]>
/** Списки сделок из предпросмотров: id скрываемого контакта → сделки. */
type DealsByContact = Record<string, MergeableDeals[] | undefined>

/** Пары, обе сделки которых есть в списке `deals`. */
function currentPairs(deals: MergeableDeals[], chosen: DealPairChoice[]): DealPairChoice[] {
  const has = (list: MergePairDeal[], id: string) => list.some((deal) => deal.id === id)
  return chosen.filter(({ keepDealId, mergeDealId }) =>
    deals.some(
      ({ survivorDeals, mergedDeals }) =>
        (has(survivorDeals, keepDealId) && has(mergedDeals, mergeDealId)) ||
        (has(survivorDeals, mergeDealId) && has(mergedDeals, keepDealId)),
    ),
  )
}

const allCurrent = (deals: DealsByContact, chosen: PairsByContact): PairsByContact =>
  Object.fromEntries(
    Object.entries(chosen).map(([id, pairs]) => [id, currentPairs(deals[id] ?? [], pairs)]),
  )

export function useDealPairs(deals: DealsByContact) {
  const [chosen, setChosen] = useState<PairsByContact>({})
  /** Пара снялась, человеку не сказано, а в `chosen` её уже нет: после неё меняли другую. */
  const [lost, setLost] = useState(false)
  const current = allCurrent(deals, chosen)
  const dropped =
    lost || Object.entries(chosen).some(([id, pairs]) => pairs.length > (current[id]?.length ?? 0))

  return {
    /** Пары контакта `id`, которые можно показать и отправить. */
    of: (id: string): DealPairChoice[] => current[id] ?? [],
    /** Сделки, которые скроют слияния остальных контактов: в паре контакта `id` их уже нет. */
    takenFor: (id: string): string[] =>
      Object.entries(current)
        .filter(([other]) => other !== id)
        .flatMap(([, pairs]) => pairs.map((pair) => pair.mergeDealId)),
    /** Новый выбор контакта `id`; пары остальных со сделкой, которую он скрывает, снимаются. */
    choose(id: string, pairs: DealPairChoice[]) {
      const hidden = pairs.map((pair) => pair.mergeDealId)
      const free = ({ keepDealId, mergeDealId }: DealPairChoice) =>
        !hidden.includes(keepDealId) && !hidden.includes(mergeDealId)
      setLost(dropped)
      setChosen({
        ...Object.fromEntries(
          Object.entries(current).map(([other, list]) => [other, list.filter(free)]),
        ),
        [id]: pairs,
      })
    },
    reset() {
      setLost(false)
      setChosen({})
    },
    /**
     * Снялась ли пара, о которой ещё не сказано. `true` — вызывающий говорит об этом и ничего не
     * отправляет; выбор запомнен без неё, следующее нажатие отправит его.
     */
    takeDropped(): boolean {
      if (!dropped) return false
      setLost(false)
      setChosen(current)
      return true
    },
    /**
     * Сервер отказал из-за пары, об этом уже сказано, список `fresh` перечитан: повтор уходит без
     * снятой пары сразу. Выбор за это время изменили — его решает следующее нажатие.
     */
    settle(fresh: DealsByContact) {
      setChosen((value) => (value === chosen ? allCurrent(fresh, chosen) : value))
    },
  }
}

/**
 * Сообщение у кнопок окна — для подвала: он виден при любой прокрутке списка. Каждый показ — новый
 * элемент: иначе программа чтения с экрана промолчит о том же тексте во второй раз.
 */
export function useFootMessage() {
  const [message, setMessage] = useState<{ text: string; shown: number } | null>(null)
  return {
    show: (text: string) => setMessage((last) => ({ text, shown: (last?.shown ?? 0) + 1 })),
    clear: () => setMessage(null),
    node: message && (
      <div key={message.shown} className="merge-message">
        <Notice kind="alert">{message.text}</Notice>
      </div>
    ),
  }
}

/** Второй щелчок двойного: сообщение, показанное первым, прочесть ещё не успели. */
export const isRepeatClick = (event: MouseEvent) => event.detail > 1
