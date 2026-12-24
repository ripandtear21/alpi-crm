import { BULK_JOB_FAILURES, BULK_RECORD_CODES } from '@alpi/shared'
import { describe, expect, it } from 'vitest'
import { resources } from '../../../i18n/resources.ts'
import { TASK_BULK_ACTIONS } from '../../tasks/tasks-bulk.tsx'
import { BULK_ACTIONS } from './bulk-dialog.tsx'

// Тексты массовых действий (тикет crm-tasks/17): у каждой причины отказа и у каждого действия — свой
// текст на обоих языках. Читаются сами файлы переводов: через i18next пропущенный русский текст
// подменился бы украинским, и пропуска не было бы видно.

describe.each(['uk', 'ru'] as const)('тексты массовых действий, %s', (language) => {
  const { lists, history } = resources[language]

  it('у каждой причины отказа — свой текст, а не код', () => {
    const texts: Record<string, string> = lists.bulk.errors
    expect(Object.keys(texts).sort()).toEqual([...BULK_RECORD_CODES].sort())
    for (const [code, text] of Object.entries(texts)) expect(text, code).toMatch(/[а-яіїєґ]{3}/i)
  })

  it('у каждой причины остановки — свой текст', () => {
    expect(Object.keys(history.dialog.failures).sort()).toEqual([...BULK_JOB_FAILURES].sort())
  })

  it('у каждого действия — название в окне и в истории', () => {
    for (const action of [...BULK_ACTIONS, ...TASK_BULK_ACTIONS]) {
      expect(lists.bulk.actions, action).toHaveProperty([action])
      expect(history.actions, action).toHaveProperty([action])
    }
  })
})
