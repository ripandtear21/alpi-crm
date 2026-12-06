import { DEAL_LABEL_COLORS, MAX_DEAL_LABEL_NAME_LENGTH } from '@alpi/shared'
import { describe, expect, it, vi } from 'vitest'
import { buildSeedPlan } from './plan.ts'

// План меток сделок pnpm seed (тикет crm-pipedrive-look/43): без базы — что labels-plan.ts
// кладёт в план проекта. Запись и --reset проверяет apps/api/src/cli/seed.test.ts.

const NOW = new Date('2026-12-01T09:00:00Z')

describe('план меток seed', () => {
  const plan = buildSeedPlan({ scale: 0.1, now: NOW })

  it('в каждом проекте 4–5 выдуманных меток с разными названиями и цветами из справочника цветов', () => {
    for (const project of plan.projects) {
      const { labels } = project.labels
      expect(labels.length, project.code).toBeGreaterThanOrEqual(4)
      expect(labels.length, project.code).toBeLessThanOrEqual(5)
      expect(new Set(labels.map((l) => l.key)).size).toBe(labels.length)
      expect(new Set(labels.map((l) => l.name.toLowerCase())).size).toBe(labels.length)
      for (const label of labels) {
        expect(label.key).toMatch(/^label-/)
        expect(label.name).toBe(label.name.trim())
        expect(label.name.length).toBeGreaterThan(0)
        expect(label.name.length).toBeLessThanOrEqual(MAX_DEAL_LABEL_NAME_LENGTH)
        expect(DEAL_LABEL_COLORS).toContain(label.color)
      }
    }
  })

  it('метки — у части сделок плана своего проекта, одна-две на сделку, без повторов; каждая метка где-то стоит', () => {
    for (const project of plan.projects) {
      const dealKeys = new Set(project.deals.map((d) => d.key))
      const labelKeys = project.labels.labels.map((l) => l.key)
      const deals = project.labels.deals
      expect(new Set(deals.map((d) => d.dealKey)).size).toBe(deals.length)
      expect(deals.filter((d) => !dealKeys.has(d.dealKey))).toEqual([])
      expect(deals.length, project.code).toBeGreaterThan(project.deals.length / 10)
      expect(deals.length, project.code).toBeLessThan(project.deals.length / 2)
      for (const deal of deals) {
        expect(deal.labelKeys.length).toBeGreaterThanOrEqual(1)
        expect(deal.labelKeys.length).toBeLessThanOrEqual(2)
        expect(new Set(deal.labelKeys).size).toBe(deal.labelKeys.length)
        // Порядок — как в справочнике.
        const positions = deal.labelKeys.map((key) => labelKeys.indexOf(key))
        expect(positions.every((p) => p >= 0)).toBe(true)
        expect(positions).toEqual([...positions].sort((a, b) => a - b))
      }
      const used = new Set(deals.flatMap((d) => d.labelKeys))
      expect(labelKeys.filter((key) => !used.has(key))).toEqual([])
    }
  })

  it('то же зерно — те же метки на тех же сделках', () => {
    const again = buildSeedPlan({ scale: 0.1, now: NOW })
    expect(again.projects.map((p) => p.labels)).toEqual(plan.projects.map((p) => p.labels))
  })

  it('остальной план метки не сдвигают: без меток — те же люди, сделки, приём, история, задачи и фильтры', async () => {
    // План той же сборки, где addLabels ничего не делает: всё, кроме меток, должно совпасть.
    vi.resetModules()
    vi.doMock('./labels-plan.ts', async (importOriginal) => ({
      ...(await importOriginal<typeof import('./labels-plan.ts')>()),
      addLabels: () => {},
    }))
    try {
      const { buildSeedPlan: withoutLabels } = await import('./plan.ts')
      const bare = withoutLabels({ scale: 0.1, now: NOW })
      expect(bare.projects.every((p) => p.labels.labels.length === 0)).toBe(true)
      const rest = (p: (typeof plan.projects)[number]) => ({ ...p, labels: null })
      expect(plan.projects.map(rest)).toEqual(bare.projects.map(rest))
      expect(plan.users).toEqual(bare.users)
    } finally {
      vi.doUnmock('./labels-plan.ts')
      vi.resetModules()
    }
  })
})
