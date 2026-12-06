import { describe, expect, it } from 'vitest'
import {
  DEFAULT_LIST_COLUMNS,
  FILTER_FIELDS,
  LIST_COLUMNS,
  parseColumns,
  parseFilter,
  parseSort,
  SORTABLE_COLUMNS,
} from './index.ts'

// Владелец контакта и организации (тикет crm-pipedrive-look/46): условие «Власник» с операторами
// поля «пользователь» (как у ответственного сделки, вместе с «я» и «порожньо»), колонка
// «Власник» списка организаций — в конце колонок по умолчанию, сортируется и выгружается.
// SQL условия и колонки — apps/api/src/contacts/owner.test.ts.

const USER = 'Xq7tR2mK9vLp4sWb'
const TEAM = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b'

describe('условие «Власник» у контактов и организаций', () => {
  for (const entity of ['contacts', 'organizations'] as const) {
    it(`${entity}: поле-пользователь, может быть пустым`, () => {
      expect((FILTER_FIELDS[entity] as Record<string, unknown>).owner).toEqual({
        type: 'user',
        nullable: true,
      })
    })

    it(`${entity}: «я», «будь-який з», «належить команді», «порожньо» разбираются`, () => {
      const filter = {
        or: [
          { field: 'owner', op: 'eq', value: 'me' },
          { field: 'owner', op: 'in', value: ['me', USER] },
          { field: 'owner', op: 'in_team', value: TEAM },
          { field: 'owner', op: 'empty' },
        ],
      }
      expect(parseFilter(entity, filter)).toEqual({ ok: true, filter })
    })

    it(`${entity}: значение не пользователь — отказ`, () => {
      const parsed = parseFilter(entity, { and: [{ field: 'owner', op: 'eq', value: 7 }] })
      expect(parsed.ok).toBe(false)
    })
  }

  it('у сделок — владелец основного контакта и организации сделки', () => {
    const fields = FILTER_FIELDS.deals as Record<string, unknown>
    expect(fields['contact.owner']).toEqual({ type: 'user', nullable: true })
    expect(fields['organization.owner']).toEqual({ type: 'user', nullable: true })
  })
})

describe('колонка «Власник» списка организаций', () => {
  it('есть среди колонок и в конце колонок по умолчанию', () => {
    expect(LIST_COLUMNS.organizations).toContain('owner')
    expect(DEFAULT_LIST_COLUMNS.organizations.at(-1)).toBe('owner')
  })

  it('сортируется по имени в обе стороны', () => {
    expect(SORTABLE_COLUMNS.organizations).toContain('owner')
    expect(parseSort('organizations', 'owner:asc')).toEqual({ column: 'owner', direction: 'asc' })
    expect(parseSort('organizations', 'owner:desc')).toEqual({
      column: 'owner',
      direction: 'desc',
    })
  })

  it('выгружается: columns=name,owner', () => {
    expect(parseColumns('organizations', ['name', 'owner'])).toEqual({
      ok: true,
      columns: ['name', 'owner'],
    })
  })
})
