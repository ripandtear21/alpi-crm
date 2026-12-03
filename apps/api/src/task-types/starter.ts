import type { Database } from '@alpi/db'
import type { TaskTypeIcon } from '@alpi/shared'
import type { Kysely } from 'kysely'

// Стартовые типы задач (тикет crm-tasks/02; .scratch/crm-tasks/spec.md, «Стартовые типы задач»):
// решение владельца 2026-12-02 — активные типы нашего Pipedrive без тестового «1». Названия —
// ровно как в Pipedrive, эмодзи — часть названия; порядок — как в списке владельца; значок —
// ключ icon_key Pipedrive. Набор получает каждый новый проект (projects/projects.ts); проекты,
// созданные до тикета, — миграцией 0037_task_type_starter (там свой снимок этого списка).

export const STARTER_TASK_TYPES: readonly { name: string; icon: TaskTypeIcon }[] = [
  { name: 'КОНСУЛЬТАЦІЯ', icon: 'bell' },
  { name: 'Новий лід Ефір', icon: 'meeting' },
  { name: 'Дожим', icon: 'tool' },
  { name: 'Очікую оплату', icon: 'finish' },
  { name: 'Доплата', icon: 'suitcase' },
  { name: 'Мессенджер', icon: 'bubble' },
  { name: "Зв'язатися", icon: 'call' },
  { name: 'Дізнатись рішення', icon: 'call' },
  { name: 'Передзвонити', icon: 'call' },
  { name: 'Звонок 📞', icon: 'call' },
  { name: 'Фоллоу-ап ⬆️', icon: 'linegraph' },
  { name: '1-я Встреча 👫', icon: 'meeting' },
  { name: '2-я Встреча 👫', icon: 'meeting' },
  { name: 'Повторная встреча 🔄', icon: 'meeting' },
  { name: 'Встреча не состоялась ❌', icon: 'meeting' },
  { name: 'Встреча ✅', icon: 'meeting' },
  { name: 'Задача', icon: 'task' },
  { name: 'Входящий звонок', icon: 'call' },
  { name: 'Пропущенный звонок', icon: 'call' },
  { name: 'Исходящий звонок', icon: 'call' },
  { name: 'Допродаж, переглянув повторно ефір', icon: 'linegraph' },
  { name: 'Повторно на вебі', icon: 'call' },
]

/**
 * Вставляет стартовый набор в проект `projectId` с порядком 1, 2, 3… `db` — транзакция в
 * контексте этого проекта (app.project_id): иначе вставку отклонит политика RLS.
 */
export async function insertStarterTaskTypes(
  db: Kysely<Database>,
  projectId: string,
): Promise<void> {
  await db
    .insertInto('task_type')
    .values(
      STARTER_TASK_TYPES.map((type, index) => ({
        project_id: projectId,
        name: type.name,
        icon: type.icon,
        sort: index + 1,
      })),
    )
    .execute()
}
