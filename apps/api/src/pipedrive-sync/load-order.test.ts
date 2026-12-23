import { describe, expect, it } from 'vitest'
import { type LoadResult, loadFailures } from './load.ts'
import { lead } from './sync-fake.ts'
import {
  type Base,
  load,
  loadBench,
  openBase,
  type Raw,
  reject,
  type State,
  stopAt,
} from './testing/load-bench.ts'
import { openIssueLines, recordSets } from './testing/record-sets.ts'

// Порядок записи первичной загрузки (тикет crm-pipedrive-sync/31): причина ошибки ушла между
// обрывом и продолжением — и в CRM те же сделки, задачи и заметки с теми же связями, что у
// загрузки, где этой ошибки не было и которая не прерывалась. Перебор всех точек обрыва —
// load-crash-*.test.ts; здесь каждая причина — своим тестом.

const LEADS = ['5f1d2c3b-0a1b-4c2d-8e3f-000000000001', '5f1d2c3b-0a1b-4c2d-8e3f-000000000002']

loadBench()

/** Записи CRM, проблемы и строки команды об ошибках после законченной загрузки. */
async function outcome(base: Base, result: LoadResult | null) {
  if (!result) throw new Error('загрузка не закончилась')
  return {
    records: await recordSets(base.owner),
    issues: (await openIssueLines(base.owner)).filter((line) => !line.includes(' NEW_USER')),
    failures: loadFailures(result),
  }
}

/**
 * Одна выгрузка — две загрузки: без обрыва и ошибок, и с ошибкой записи `failing` и обрывом перед
 * `stop`, причина которых к продолжению ушла.
 */
async function bothWays(
  name: string,
  change: (state: State) => void,
  failing: [string, number],
  stop: [string, number | string],
) {
  const whole = await openBase(`${name}_whole`, change)
  const expected = await outcome(whole, await load(whole))
  const torn = await openBase(`${name}_torn`, change)
  const heal = await reject(torn, ...failing)
  const goOn = await stopAt(torn, ...stop)
  expect(await load(torn), 'обрыва не было').toBeNull()
  await goOn()
  await heal()
  return { expected, actual: await outcome(torn, await load(torn)) }
}

const edit = (map: Map<number, Raw>, id: number, extra: Raw) =>
  map.set(id, { ...map.get(id), id, ...extra })

describe('обрыв не меняет того, что записано и с чем связано', () => {
  it('сделка, которая ждала контакт, пишется раньше лида этого контакта', async () => {
    const { expected, actual } = await bothWays(
      'lead_deal',
      (state) => {
        for (const [i, id] of LEADS.entries()) {
          state.leads.set(id, lead(id, { person_id: i === 0 ? 932 : 905 }))
        }
      },
      ['contact', 905],
      ['lead', LEADS[0] ?? ''],
    )
    expect(expected.records.join('\n')).toMatch(/deal 1005 \| open/)
    expect(actual).toEqual(expected)
  })

  it('записи ответственного, который записался только после обрыва, дописываются', async () => {
    const { expected, actual } = await bothWays(
      'late_owner',
      (state) => {
        state.users.push({
          id: 605,
          name: 'Пізній',
          email: 'user605@example.test',
          active_flag: true,
        })
        edit(state.organizations as Map<number, Raw>, 804, { owner_id: 605 })
        edit(state.persons, 909, { owner_id: 605 })
        edit(state.deals, 1011, { owner_id: 605 })
        edit(state.activities, 3012, { owner_id: 605 })
        edit(state.notes, 4007, { user_id: 605 })
      },
      ['user', 605],
      ['note', 4013],
    )
    for (const id of ['deal 1009', 'deal 1011', 'task 3012', 'note 4007']) {
      expect(expected.records.join('\n')).toContain(id)
    }
    expect(actual).toEqual(expected)
  })

  // Организация и контакт — в одном проекте; в разных заметку переносит туда же, а копия на
  // организации уходит в корзину (как у любой перенесённой заметки).
  it('заметка контакта не остаётся на организации, когда контакт записался после обрыва', async () => {
    const { expected, actual } = await bothWays(
      'late_contact',
      (state) => {
        edit(state.notes, 4011, { person_id: 911, org_id: 801 })
      },
      ['contact', 911],
      ['note', 4013],
    )
    expect(expected.records).toContain('alpi | note 4011 | контакт: contact 911')
    expect(actual).toEqual(expected)
  })
})
