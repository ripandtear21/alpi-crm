// Раскладка блоков задач по дорожкам в колонке дня (тикет crm-tasks/10, доработка): задачи,
// которые пересекаются по времени, стоят рядом и делят ширину колонки, а не лежат друг на
// друге — иначе нижнюю нельзя ни открыть, ни перетащить. Группа — задачи, связанные цепочкой
// пересечений; все блоки группы одной ширины: 1 / (число дорожек группы).

/** Блок на сетке: начало и конец в минутах от начала суток (конец — как его рисуют). */
export interface TimedBlock {
  id: string
  start: number
  end: number
}

/** Место блока: дорожка с нуля и число дорожек его группы. */
export interface BlockLane {
  lane: number
  lanes: number
}

export function blockLanes(blocks: readonly TimedBlock[]): Map<string, BlockLane> {
  const sorted = [...blocks].sort((a, b) => a.start - b.start || b.end - a.end)
  const result = new Map<string, BlockLane>()
  let group: { id: string; lane: number }[] = []
  /** Где кончается последний блок каждой дорожки текущей группы. */
  let laneEnds: number[] = []
  let groupEnd = Number.NEGATIVE_INFINITY

  const closeGroup = () => {
    for (const { id, lane } of group) result.set(id, { lane, lanes: laneEnds.length })
    group = []
    laneEnds = []
  }

  for (const block of sorted) {
    // Блок начинается после конца всей группы — группа закрыта, ширина её блоков известна.
    if (block.start >= groupEnd) closeGroup()
    let lane = laneEnds.findIndex((end) => end <= block.start)
    if (lane === -1) {
      lane = laneEnds.length
      laneEnds.push(block.end)
    } else {
      laneEnds[lane] = block.end
    }
    group.push({ id: block.id, lane })
    groupEnd = group.length === 1 ? block.end : Math.max(groupEnd, block.end)
  }
  closeGroup()
  return result
}
