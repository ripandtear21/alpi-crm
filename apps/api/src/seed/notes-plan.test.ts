import { MAX_NOTE_LENGTH, noteToPlainText, sanitizeNoteHtml } from '@alpi/shared'
import { describe, expect, it } from 'vitest'
import { addNotes, SEED_NOTE_MARKS } from './notes-plan.ts'
import { buildSeedPlan } from './plan.ts'

// План заметок и владельцев контактов и организаций pnpm seed (тикет crm-pipedrive-look/38):
// без базы — что notes-plan.ts и owners-plan.ts кладут в план проекта. Запись и --reset
// проверяет notes-store.test.ts.

const NOW = new Date('2026-12-01T09:00:00Z')
const MANAGER = 'manager-02'

describe('план заметок seed', () => {
  const plan = buildSeedPlan({ scale: 0.05, now: NOW })
  const alpi = plan.projects.find((p) => p.code === 'alpi')
  const franch = plan.projects.find((p) => p.code === 'franch')
  if (!alpi || !franch) throw new Error('нет проектов плана')
  const deals = new Map(alpi.deals.map((d) => [d.key, d]))

  it('в ALPI пять заметок на пяти открытых сделках воронки ALPI менеджера сценария; автор — он', () => {
    const { notes } = alpi.notes
    expect(notes).toHaveLength(5)
    expect(new Set(notes.map((n) => n.key)).size).toBe(5)
    expect(new Set(notes.map((n) => n.dealKey)).size).toBe(5)
    for (const note of notes) {
      expect(note.key).toMatch(/^note-/)
      expect(note.authorKey).toBe(MANAGER)
      const deal = deals.get(note.dealKey)
      expect(deal, note.dealKey).toMatchObject({
        status: 'open',
        ownerKey: MANAGER,
        pipelineCode: 'alpi',
        archived: false,
      })
      expect(note.createdAt.getTime()).toBeLessThan(NOW.getTime())
    }
  })

  it('закреплённая, с форматированием (жирный, список, ссылка), с картинкой, с таблицей и длинная; HTML — белого списка', () => {
    const { notes } = alpi.notes
    const byMark = (mark: string) => notes.find((n) => noteToPlainText(n.html).includes(mark))
    const pinned = byMark(SEED_NOTE_MARKS.pinned)
    const formatted = byMark(SEED_NOTE_MARKS.formatted)
    const image = byMark(SEED_NOTE_MARKS.image)
    expect(notes.filter((n) => n.pinned)).toEqual([pinned])
    expect(formatted?.html).toMatch(/<b>.+<\/b>/)
    expect(formatted?.html).toMatch(/<ul><li>.+<\/li><li>.+<\/li><\/ul>/)
    expect(formatted?.html).toMatch(/<a href="https:\/\/[^"]+">.+<\/a>/)
    expect(notes.filter((n) => n.image !== null)).toEqual([image])
    expect(image?.image?.name).toMatch(/\.png$/)
    const table = byMark(SEED_NOTE_MARKS.table)
    expect(table?.html.match(/<tr>/g)).toHaveLength(4)
    const long = byMark(SEED_NOTE_MARKS.long)
    expect(long?.html.length).toBeGreaterThan(20_000)
    expect(long?.html.length).toBeLessThanOrEqual(MAX_NOTE_LENGTH)
    for (const note of notes) expect(sanitizeNoteHtml(note.html)).toBe(note.html)
  })

  it('закрытая, архивная, чужая сделка и сделка из операций seed заметку не получают', () => {
    const project = structuredClone(alpi)
    const [won, archived, other] = project.notes.notes.map((n) => n.dealKey)
    for (const deal of project.deals) {
      if (deal.key === won) deal.status = 'won'
      if (deal.key === archived) deal.archived = true
      if (deal.key === other) deal.ownerKey = 'manager-03'
    }
    addNotes(project, { authorKey: MANAGER, now: NOW })
    const taken = project.notes.notes.map((n) => n.dealKey)
    expect(taken).toHaveLength(5)
    expect(taken.filter((key) => key === won || key === archived || key === other)).toEqual([])

    const [busy] = taken
    project.history.operations.push({
      key: 'op-test',
      action: 'deals.archive',
      initiatorKey: MANAGER,
      dealKeys: busy ? [busy] : [],
      params: { kind: 'none' },
      ageDays: 0,
      edits: [],
      undo: false,
    })
    addNotes(project, { authorKey: MANAGER, now: NOW })
    expect(project.notes.notes.map((n) => n.dealKey)).not.toContain(busy)
  })

  it('план тот же при том же зерне; во «Франче» заметок нет', () => {
    const again = buildSeedPlan({ scale: 0.05, now: NOW }).projects.find((p) => p.code === 'alpi')
    expect(again?.notes).toEqual(alpi.notes)
    expect(franch.notes.notes).toEqual([])
  })
})

describe('план владельцев контактов и организаций seed', () => {
  const plan = buildSeedPlan({ scale: 0.05, now: NOW })

  it('владелец контакта — ответственный его первой сделки с ответственным; без таких сделок — нет', () => {
    for (const project of plan.projects) {
      const firstOwner = new Map<string, string>()
      for (const deal of project.deals) {
        const { contactKey, ownerKey } = deal
        if (contactKey !== null && ownerKey !== null && !firstOwner.has(contactKey)) {
          firstOwner.set(contactKey, ownerKey)
        }
      }
      for (const contact of project.contacts) {
        expect(contact.ownerKey ?? null, contact.key).toBe(firstOwner.get(contact.key) ?? null)
      }
      expect(project.contacts.filter((c) => c.ownerKey).length, project.code).toBeGreaterThan(0)
    }
  })

  it('у менеджера сценария есть свои контакты в ALPI и организации во «Франче» (в ALPI организаций нет)', () => {
    const of = (code: string) => plan.projects.find((p) => p.code === code)
    expect(of('alpi')?.contacts.filter((c) => c.ownerKey === MANAGER).length).toBeGreaterThan(1)
    expect(
      of('franch')?.organizations.filter((o) => o.ownerKey === MANAGER).length,
    ).toBeGreaterThan(0)
  })

  it('владелец организации — владелец её первого контакта с владельцем; без такого — нет', () => {
    for (const project of plan.projects) {
      const firstOwner = new Map<string, string>()
      for (const contact of project.contacts) {
        if (
          contact.organizationKey &&
          contact.ownerKey &&
          !firstOwner.has(contact.organizationKey)
        ) {
          firstOwner.set(contact.organizationKey, contact.ownerKey)
        }
      }
      for (const organization of project.organizations) {
        expect(organization.ownerKey ?? null, organization.key).toBe(
          firstOwner.get(organization.key) ?? null,
        )
      }
    }
  })
})
