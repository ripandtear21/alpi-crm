import { type FilterGroup, parseFilter } from '@alpi/shared'
import { describe, expect, it } from 'vitest'
import {
  ALPI_IDS,
  alpiTarget,
  F,
  FRANCH_IDS,
  franchTarget,
  PD_USERS,
  pipedriveExport,
} from './fixtures.ts'
import { type MapResult, mapFilter, type SkipReason } from './map.ts'
import { type PdSource, readSource } from './source.ts'
import type { TargetCatalog } from './target.ts'

// Сопоставление фильтров Pipedrive с языком фильтров CRM (тикет crm-filters/09) на выдуманной
// выгрузке (fixtures.ts): поля справки владельца, группы «И»/«ИЛИ», «Застояні», история этапов,
// поля контакта и задачи; проект по воронкам; видимость и владелец по email; причины отказа.

const source: PdSource = readSource(pipedriveExport())

function mapOne(id: number, target: TargetCatalog): MapResult {
  const filter = source.filters.find((f) => f.id === id)
  if (!filter) throw new Error(`в выгрузке нет фильтра ${id}`)
  return mapFilter(filter, source, target)
}

function mapped(result: MapResult) {
  if (!result.ok) throw new Error(`фильтр не перенесён: ${JSON.stringify(result.problems)}`)
  return result
}

const reasons = (result: MapResult): SkipReason[] =>
  result.ok ? [] : result.problems.map((p) => p.reason)

describe('сопоставление условий', () => {
  it('фильтр со всеми полями справки владельца переносится тем же деревом: «И» и группа «ИЛИ»', () => {
    const id = ALPI_IDS
    const expected: FilterGroup = {
      and: [
        { field: 'owner', op: 'eq', value: 'u-olena' },
        { field: 'stage', op: 'eq', value: id.stageWebinar },
        { field: 'registration.registeredAt', op: 'gte', value: { relative: 'last_week' } },
        { field: 'createdAt', op: 'lt', value: { relative: 'months_ago', n: 3 } },
        { field: `custom.${id.pervynnyiDotyk}`, op: 'eq', value: id.option4 },
        { field: `custom.${id.viddil}`, op: 'eq', value: id.viddil1 },
        { field: 'registration.utmMedium', op: 'contains', value: 'cpc' },
        { field: 'status', op: 'eq', value: 'open' },
        { field: 'pipeline', op: 'eq', value: id.pipeline },
        { field: 'lostReason', op: 'eq', value: id.lostReason },
        { field: 'product', op: 'eq', value: id.product },
        { field: 'registration.pageUrl', op: 'starts_with', value: 'https://alpi' },
        // 1 листопада — полночь в поясе проекта (Europe/Kyiv, UTC+2).
        { field: 'wonAt', op: 'gte', value: '2026-10-31T22:00:00.000Z' },
        { field: 'title', op: 'contains', value: 'вебінар' },
        { field: 'registration.form', op: 'eq', value: 'Анкета' },
        { field: 'amount', op: 'gt', value: 1000 },
        { field: `custom.${id.sql}`, op: 'eq', value: id.sql3 },
        {
          or: [
            { field: 'registration.utmSource', op: 'eq', value: 'facebook' },
            { field: 'registration.utmSource', op: 'eq', value: 'instagram' },
          ],
        },
      ],
    }
    const result = mapped(mapOne(F.allFields, alpiTarget()))
    expect(result.entity).toBe('deals')
    expect(result.filter).toEqual(expected)
    // Дерево — то, что примет API: parseFilter возвращает его без изменений.
    const custom = alpiTarget().customFields.map((f) => ({
      id: f.id,
      code: f.code,
      type: f.type,
      ...(f.entity === 'deal' ? {} : { via: f.entity }),
    }))
    expect(parseFilter('deals', result.filter, custom)).toEqual({ ok: true, filter: expected })
  })

  it('«Застояні»: час оновлення раніше часу неактивності → relative rotting', () => {
    const result = mapped(mapOne(F.rotting, alpiTarget()))
    expect(result.filter).toEqual({
      and: [{ field: 'updatedAt', op: 'lt', value: { relative: 'rotting' } }],
    })
  })

  it('«етап — був», поле контакта, дата выполнения задачи и «увійшов на етап» переносятся', () => {
    const result = mapped(mapOne(F.related, alpiTarget()))
    expect(result.filter).toEqual({
      and: [
        { field: 'stage', op: 'was', value: ALPI_IDS.stagePaid },
        { field: `contact.custom.${ALPI_IDS.telegram}`, op: 'not_empty' },
        { field: 'task.doneAt', op: 'gte', value: { relative: 'this_month' } },
        // «Срок» задачи Pipedrive (due_date) — начало задачи CRM; 10 грудня — полночь Києва.
        { field: 'task.startDate', op: 'lt', value: '2026-12-09T22:00:00.000Z' },
        {
          field: 'stageEntered',
          op: 'eq',
          value: { stage: ALPI_IDS.stageNew, at: { relative: 'this_week' } },
        },
      ],
    })
  })
})

describe('проект фильтра', () => {
  it('этап «Франча» — в «Франч», не в ALPI', () => {
    const franch = mapped(mapOne(F.franchStage, franchTarget()))
    expect(franch.filter).toEqual({
      and: [{ field: 'stage', op: 'eq', value: FRANCH_IDS.stageMeeting }],
    })
    expect(reasons(mapOne(F.franchStage, alpiTarget()))).toEqual(['other_project'])
  })

  it('воронка ALPI — в ALPI, не во «Франч»', () => {
    expect(mapped(mapOne(F.alpiPipeline, alpiTarget())).filter).toEqual({
      and: [{ field: 'pipeline', op: 'eq', value: ALPI_IDS.pipeline }],
    })
    expect(reasons(mapOne(F.alpiPipeline, franchTarget()))).toEqual(['other_project'])
  })

  it('воронки обоих проектов — в отчёт в обоих', () => {
    expect(reasons(mapOne(F.bothPipelines, alpiTarget()))).toEqual(['both_projects'])
    expect(reasons(mapOne(F.bothPipelines, franchTarget()))).toEqual(['both_projects'])
  })

  it('общий без воронки — в оба проекта', () => {
    expect(mapOne(F.generalNoPipeline, alpiTarget()).ok).toBe(true)
    expect(mapOne(F.generalNoPipeline, franchTarget()).ok).toBe(true)
  })

  it('личный без воронки — только в проект владельца', () => {
    expect(mapped(mapOne(F.petroPersonal, franchTarget())).ownerId).toBe('u-petro')
    expect(reasons(mapOne(F.petroPersonal, alpiTarget()))).toEqual(['no_user'])
  })
})

describe('видимость и владелец', () => {
  it('личный фильтр — своему пользователю, найденному по email', () => {
    const result = mapped(mapOne(F.related, alpiTarget()))
    expect(result.visibility).toBe('personal')
    // Олена — второй участник проекта: владелец ищется по email, а не берётся первый.
    expect(result.ownerId).toBe('u-olena')
  })

  it('общий фильтр — проекту', () => {
    const result = mapped(mapOne(F.allFields, alpiTarget()))
    expect(result.visibility).toBe('project')
    expect(result.ownerId).toBe('u-olena')
  })

  it('личный фильтр пользователя, которого нет в проекте, не создаётся', () => {
    const result = mapOne(F.gonePersonal, alpiTarget())
    expect(result.ok).toBe(false)
    expect(reasons(result)).toEqual(['no_user'])
    expect(result.ok ? 'ok' : result.ownerId).toBeNull()
  })
})

describe('причины отказа', () => {
  it('несопоставленные поле, вариант, оператор и поле «нет в CRM» — по причине на условие', () => {
    const result = mapOne(F.unmapped, alpiTarget())
    expect(reasons(result)).toEqual(['no_field', 'no_option', 'unknown_operator', 'not_in_crm'])
    // Код оператора назван: по нему дополняют таблицу codes.ts.
    expect(result.ok ? '' : result.problems[2]?.detail).toContain('SOUNDS LIKE')
    expect(result.ok ? '' : result.problems[3]?.detail).toContain('письма')
  })

  it('пользовательское поле в фильтре «Франча» — «нет поля»: у «Франча» полей нет', () => {
    expect(reasons(mapOne(F.franchCustom, franchTarget()))).toEqual(['no_field'])
  })

  it('фильтр задач — «сущность не переносится» до тикета 17', () => {
    const result = mapOne(F.activity, alpiTarget())
    expect(reasons(result)).toEqual(['entity_not_migrated'])
    expect(result.ok ? '' : result.problems[0]?.detail).toContain('тикет 17')
  })

  it('больше 50 условий — в отчёт', () => {
    const many = {
      ...(source.filters.find((f) => f.id === F.generalNoPipeline) as PdSource['filters'][number]),
      conditions: {
        glue: 'and',
        conditions: [
          {
            glue: 'and',
            conditions: Array.from({ length: 51 }, () => ({
              object: 'deal',
              field_id: '9',
              operator: '=',
              value: 'x',
              extra_value: null,
            })),
          },
        ],
      },
    }
    expect(reasons(mapFilter(many, source, alpiTarget()))).toEqual(['too_many_conditions'])
  })

  it('в причинах нет email и имён пользователей Pipedrive', () => {
    const text = JSON.stringify(
      source.filters.flatMap((f) => [
        mapFilter(f, source, alpiTarget()),
        mapFilter(f, source, franchTarget()),
      ]),
    )
    for (const user of PD_USERS) {
      expect(text).not.toContain(user.email)
      expect(text).not.toContain(user.name)
    }
  })
})
