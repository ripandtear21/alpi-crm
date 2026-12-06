import type { PipelineSummary } from '@alpi/shared'
import { describe, expect, it } from 'vitest'
import { TEAMS_OPTION_KEY } from './filter-editor.tsx'
import {
  dealFilterOptions,
  lostReasonItems,
  relatedFilterOptions,
  taskFilterOptions,
} from './filter-options.ts'

// Варианты значений фильтра сделок (тикет crm-filters/07): этапы всех воронок — и у «Етап —
// був», и у «Увійшов на етап»; товары, команды, типы задач; люди — у всех полей-пользователей.

const PIPELINES: PipelineSummary[] = [
  {
    id: 'p1',
    code: 'alpi',
    name: 'ALPI',
    position: 1,
    isUpsell: false,
    archivedAt: null,
    stages: [{ id: 's1', pipelineId: 'p1', name: 'Новий лід', position: 1 }],
  },
  {
    id: 'p2',
    code: 'upsell',
    name: 'Допродаж',
    position: 2,
    isUpsell: true,
    archivedAt: null,
    stages: [{ id: 's2', pipelineId: 'p2', name: 'Пропозиція', position: 1 }],
  },
]

describe('варианты значений фильтра сделок', () => {
  it('этапы всех воронок, товары, команды, типы задач и люди у всех полей-пользователей', () => {
    const people = [{ id: 'user-2', name: 'Остап Тестовий' }]
    const options = dealFilterOptions(PIPELINES, people, {
      teams: [{ id: 't1', name: 'Франч' }],
      products: [{ id: 'pr1', name: 'Курс' }],
      taskTypes: [{ id: 'tt1', name: 'Дзвінок' }],
    })
    const stages = [
      { value: 's1', label: 'ALPI — Новий лід' },
      { value: 's2', label: 'Допродаж — Пропозиція' },
    ]
    expect(options.stage).toEqual(stages)
    expect(options.stageEntered).toEqual(stages)
    expect(options.product).toEqual([{ value: 'pr1', label: 'Курс' }])
    expect(options['task.type']).toEqual([{ value: 'tt1', label: 'Дзвінок' }])
    expect(options[TEAMS_OPTION_KEY]).toEqual([{ value: 't1', label: 'Франч' }])
    const person = [{ value: 'user-2', label: 'Остап Тестовий' }]
    for (const field of [
      'owner',
      'createdBy',
      'task.owner',
      'task.createdBy',
      'contact.createdBy',
      'organization.createdBy',
    ]) {
      expect(options[field]).toEqual(person)
    }
  })

  it('связанные записи контактов и организаций (crm-filters/22): поля сделки, задачи, товар, люди', () => {
    const people = [{ id: 'user-2', name: 'Остап Тестовий' }]
    const options = relatedFilterOptions(PIPELINES, people, {
      teams: [{ id: 't1', name: 'Франч' }],
      products: [{ id: 'pr1', name: 'Курс' }],
      taskTypes: [{ id: 'tt1', name: 'Дзвінок' }],
    })
    const stages = [
      { value: 's1', label: 'ALPI — Новий лід' },
      { value: 's2', label: 'Допродаж — Пропозиція' },
    ]
    expect(options['deal.pipeline']).toEqual([
      { value: 'p1', label: 'ALPI' },
      { value: 'p2', label: 'Допродаж' },
    ])
    expect(options['deal.stage']).toEqual(stages)
    // «Угода: етап — був» и «Угода: увійшов на етап» берут этапы из общих ключей строки условия.
    expect(options.stage).toEqual(stages)
    expect(options.stageEntered).toEqual(stages)
    expect(options.product).toEqual([{ value: 'pr1', label: 'Курс' }])
    expect(options['task.type']).toEqual([{ value: 'tt1', label: 'Дзвінок' }])
    expect(options[TEAMS_OPTION_KEY]).toEqual([{ value: 't1', label: 'Франч' }])
    const person = [{ value: 'user-2', label: 'Остап Тестовий' }]
    for (const field of [
      'createdBy',
      'deal.owner',
      'deal.createdBy',
      'task.owner',
      'task.createdBy',
      'contact.createdBy',
      'organization.createdBy',
    ]) {
      expect(options[field], field).toEqual(person)
    }
  })

  it('без справочников — как раньше: воронки, этапы, ответственные', () => {
    const options = dealFilterOptions(PIPELINES, [])
    expect(options.pipeline).toEqual([
      { value: 'p1', label: 'ALPI' },
      { value: 'p2', label: 'Допродаж' },
    ])
    expect(options.product).toBeUndefined()
    expect(options[TEAMS_OPTION_KEY]).toBeUndefined()
  })

  it('причины проигрыша (crm-filters/32): у сделок — `lostReason`, у связанных — `deal.lostReason`; товар сделки задачи', () => {
    const lostReasons = lostReasonItems([
      {
        id: 'g1',
        name: 'Якість ліда',
        position: 1,
        archivedAt: null,
        reasons: [
          { id: 'r1', groupId: 'g1', name: 'Дорого', position: 1, archivedAt: null },
          { id: 'r2', groupId: 'g1', name: 'Застаріла', position: 2, archivedAt: '2026-11-01' },
        ],
      },
    ])
    const reasons = [
      { value: 'r1', label: 'Дорого' },
      { value: 'r2', label: 'Застаріла' },
    ]
    expect(dealFilterOptions(PIPELINES, [], { lostReasons }).lostReason).toEqual(reasons)
    expect(relatedFilterOptions(PIPELINES, [], { lostReasons })['deal.lostReason']).toEqual(reasons)
    const tasks = taskFilterOptions(PIPELINES, [], {
      lostReasons,
      products: [{ id: 'c1', name: 'Курс' }],
    })
    expect(tasks['deal.lostReason']).toEqual(reasons)
    expect(tasks['deal.product']).toEqual([{ value: 'c1', label: 'Курс' }])
  })
})

describe('люди у условия «Власник» (тикет crm-pipedrive-look/46)', () => {
  const people = [{ id: 'user-2', name: 'Остап Тестовий' }]
  const person = [{ value: 'user-2', label: 'Остап Тестовий' }]

  it('контакты и организации: свой «Власник» и «Власник» связанной записи', () => {
    const options = relatedFilterOptions(PIPELINES, people)
    for (const field of ['owner', 'contact.owner', 'organization.owner']) {
      expect(options[field], field).toEqual(person)
    }
  })

  it('сделки и задачи: «Контакт: Власник», «Організація: Власник»', () => {
    const lists = [dealFilterOptions(PIPELINES, people), taskFilterOptions(PIPELINES, people)]
    for (const options of lists) {
      expect(options['contact.owner']).toEqual(person)
      expect(options['organization.owner']).toEqual(person)
    }
  })
})

describe('метки у условия «Мітки» (тикет crm-pipedrive-look/27)', () => {
  const labels = [
    { id: 'l1', name: 'Гаряча', color: 'red' as const, position: 1 },
    { id: 'l2', name: 'VIP', color: 'purple' as const, position: 2 },
  ]
  const chips = [
    { value: 'l1', label: 'Гаряча', color: 'red' },
    { value: 'l2', label: 'VIP', color: 'purple' },
  ]

  it('сделки — `labels`, контакты, организации и задачи — `deal.labels`, с цветом метки', () => {
    expect(dealFilterOptions(PIPELINES, [], { labels }).labels).toEqual(chips)
    expect(relatedFilterOptions(PIPELINES, [], { labels })['deal.labels']).toEqual(chips)
    expect(taskFilterOptions(PIPELINES, [], { labels })['deal.labels']).toEqual(chips)
  })

  it('без справочника меток варианта нет', () => {
    expect(dealFilterOptions(PIPELINES, []).labels).toBeUndefined()
    expect(relatedFilterOptions(PIPELINES, [])['deal.labels']).toBeUndefined()
  })
})
