// Отчёт переноса фильтров Pipedrive (тикет crm-filters/09) в Markdown: числа, причины и таблица
// «id Pipedrive → id CRM» для `filter_id` в сценариях n8n. Итог строки отмечает совпадение со
// стартовым фильтром проекта (тикет crm-filters/29). Строка «сопоставлено по ссылке синхронизации»
// — сколько условий нашли поле, вариант или пользователя по ссылке Pipedrive (тикет
// crm-pipedrive-sync/10). Без email и имён: пользователь — id
// CRM. JSON отчёта — сам ImportReport.

import type { ImportReport, ReportRow, RowStatus } from './import.ts'
import { SKIP_REASONS, type SkipReason } from './map.ts'

export const REASON_LABELS: Readonly<Record<SkipReason, string>> = {
  no_user: 'нет пользователя',
  no_field: 'нет поля',
  no_option: 'нет варианта',
  unknown_operator: 'неизвестный оператор',
  not_in_crm: 'нет в CRM',
  entity_not_migrated: 'сущность не переносится',
  both_projects: 'воронки обоих проектов',
  other_project: 'фильтр другого проекта',
  too_many_conditions: 'больше 50 условий',
  unknown_visibility: 'видимость не переносится',
  bad_value: 'значение не той формы',
  invalid_filter: 'дерево условий не принято',
}

const STATUS_LABELS: Readonly<Record<RowStatus, string>> = {
  created: 'создан',
  updated: 'обновлён',
  would_create: 'будет создан',
  would_update: 'будет обновлён',
  skipped: 'не переносится',
}

/** Подпись итога строки: статус и, если есть, отметка о стартовом фильтре (тикет 29). */
function outcome(row: ReportRow): string {
  const status = STATUS_LABELS[row.status]
  if (row.starter === 'matched') return `совпал со стартовым фильтром — ${status}`
  if (row.starter === 'same_name') return `то же название, что у стартового — ${status} отдельно`
  return status
}

/** Текст ячейки таблицы Markdown: без «|» и переводов строки. */
function cell(text: string): string {
  return text.replace(/[|\r\n]+/g, ' ').trim()
}

function selectionLine(report: ImportReport): string {
  const selection = report.selection as { usedWithinDays?: number; only?: number[] } | undefined
  const counts = Object.entries(report.selectedByType)
    .map(([type, n]) => `${type} — ${n}`)
    .join(', ')
  if (selection && Array.isArray(selection.only)) {
    return `Выгрузка по списку id (${selection.only.length}): ${counts}.`
  }
  const days = selection?.usedWithinDays ?? '?'
  return `Выбрано при выгрузке по правилу «использован за ${days} дней» (last_used_time): ${counts}.`
}

/** Текст отчёта Markdown. */
export function renderReport(report: ImportReport): string {
  const lines: string[] = []
  const mode = report.apply ? 'перенос (--apply)' : 'пробный прогон — в базе ничего не изменено'
  lines.push(`# Перенос фильтров Pipedrive в проект ${report.project.code}`, '')
  lines.push(`- Режим: ${mode}.`)
  lines.push(`- Выгрузка от ${report.exportedAt}.`)
  lines.push(`- ${selectionLine(report)}`)
  lines.push(`- Фильтров в этом прогоне: ${report.considered}.`)
  lines.push(
    `- ${report.apply ? 'Перенесено' : 'Будет перенесено'} в проект ${report.project.code}: ${report.transferred}.`,
  )
  lines.push(`- Не переносится: ${report.skipped}.`)
  lines.push(`- Сопоставлено по ссылке синхронизации: ${report.linkedConditions} условий.`, '')

  lines.push('## Почему не переносится', '')
  const reasons = SKIP_REASONS.filter((r) => (report.byReason[r] ?? 0) > 0)
  if (reasons.length === 0) lines.push('Все фильтры прогона переносятся.')
  else {
    lines.push('| Причина | Фильтров |', '|---|---|')
    for (const reason of reasons) {
      lines.push(`| ${REASON_LABELS[reason]} | ${report.byReason[reason]} |`)
    }
  }
  lines.push('')

  lines.push('## id Pipedrive → id CRM', '')
  lines.push('Для `filter_id` в сценариях n8n.', '')
  lines.push(
    '| id Pipedrive | id CRM | Название | Сущность | Видимость | Владелец (id CRM) | Итог |',
  )
  lines.push('|---|---|---|---|---|---|---|')
  for (const row of report.rows.filter((r) => r.status !== 'skipped')) {
    lines.push(
      `| ${row.pipedriveId} | ${row.crmId ?? '—'} | ${cell(row.name)} | ${row.type} | ${row.visibility ?? '—'} | ${row.ownerId ?? '—'} | ${outcome(row)} |`,
    )
  }
  lines.push('')

  lines.push('## Не перенесённые', '')
  const skipped = report.rows.filter((r) => r.status === 'skipped')
  if (skipped.length === 0) lines.push('Нет.')
  for (const row of skipped) lines.push(...skippedLines(row))
  return `${lines.join('\n')}\n`
}

function skippedLines(row: ReportRow): string[] {
  const owner = row.ownerId ? `владелец ${row.ownerId}` : 'владелец не найден в проекте'
  const lines = [`- **${row.pipedriveId}** «${cell(row.name)}» (${row.type}, ${owner}):`]
  for (const problem of row.problems) {
    lines.push(`  - ${REASON_LABELS[problem.reason]}: ${cell(problem.detail)}`)
  }
  return lines
}
