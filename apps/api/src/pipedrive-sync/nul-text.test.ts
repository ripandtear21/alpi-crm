import { sql } from 'kysely'
import { expect, it } from 'vitest'
import { failedRecords } from './load.ts'
import { CITY_KEY } from './load-fake.ts'
import { runPoll } from './poll.ts'
import {
  type Base,
  load,
  loadBench,
  openBase,
  type State,
  syncOptions,
} from './testing/load-bench.ts'

// Символ с кодом 0 в тексте из Pipedrive (тикет crm-build/43): PostgreSQL его не хранит, и запись
// с ним раньше не попадала в CRM (22021). Теперь символ убирается, а запись и остальной текст
// остаются. Данные выдуманные.

loadBench()

const set = (items: Map<number, Record<string, unknown>>, id: number, extra: object) =>
  items.set(id, { ...items.get(id), ...extra })

function withNul(state: State) {
  set(state.organizations, 801, { name: 'ТОВ\u0000 Вигадка' })
  set(state.persons, 901, { first_name: 'Осо\u0000ба' })
  set(state.deals, 1001, { title: 'Уго\u0000да', custom_fields: { [CITY_KEY]: 'Ки\u0000їв' } })
  set(state.activities, 3001, { subject: 'Зада\u0000ча' })
  set(state.notes, 4002, { content: '<p>Нотат\u0000ка</p>' })
}

/** Значение `column` копии записи Pipedrive `id`. */
async function copied(base: Base, type: string, id: number, column: string): Promise<unknown> {
  const { rows } = await sql<{ value: unknown }>`
    select r.${sql.ref(column)} as value
    from ${sql.table(type)} r join external_link l on l.entity_id = r.id::text
    where l.entity_type = ${type} and l.external_id = ${String(id)}
  `.execute(base.owner)
  return rows[0]?.value
}

it('загрузка и опрос: записи не теряются, символа в них нет', async () => {
  const base = await openBase('nul_text', withNul)
  const result = await load(base)
  if (!result) throw new Error('загрузка не закончилась')

  expect(failedRecords(result)).toEqual([])
  expect(await copied(base, 'organization', 801, 'name')).toBe('ТОВ Вигадка')
  expect(await copied(base, 'contact', 901, 'first_name')).toBe('Особа')
  expect(await copied(base, 'deal', 1001, 'title')).toBe('Угода')
  expect(Object.values((await copied(base, 'deal', 1001, 'custom')) as object)).toContain('Київ')
  expect(await copied(base, 'task', 3001, 'subject')).toBe('Задача')
  expect(await copied(base, 'note', 4002, 'text')).toContain('Нотатка')

  const later = '2026-01-10T10:00:00Z'
  base.fake.change('persons', 902, { first_name: 'Но\u0000ва', update_time: later })
  expect((await runPoll(syncOptions(base))).status).toBe('done')
  expect(await copied(base, 'contact', 902, 'first_name')).toBe('Нова')
})
