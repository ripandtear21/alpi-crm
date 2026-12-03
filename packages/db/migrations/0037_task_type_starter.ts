import { type Kysely, sql } from 'kysely'

// Стартовые типы задач в проектах, созданных до тикета crm-tasks/02 (.scratch/crm-tasks/spec.md,
// «Стартовые типы задач»): разовая вставка в каждый проект, где типов ещё нет — ни действующих,
// ни архивных. Проект, где типы уже есть, не трогается. Новые проекты получают набор при
// создании (apps/api/src/projects/projects.ts).
//
// Снимок набора на момент миграции — не импорт из apps/api/src/task-types/starter.ts: старая
// миграция не должна меняться вместе с кодом. Названия — ровно как у владельца, эмодзи — часть
// названия; порядок (sort) — 1, 2, 3…; значок — ключ icon_key Pipedrive.

const STARTER: [name: string, icon: string][] = [
  ['КОНСУЛЬТАЦІЯ', 'bell'],
  ['Новий лід Ефір', 'meeting'],
  ['Дожим', 'tool'],
  ['Очікую оплату', 'finish'],
  ['Доплата', 'suitcase'],
  ['Мессенджер', 'bubble'],
  ["Зв'язатися", 'call'],
  ['Дізнатись рішення', 'call'],
  ['Передзвонити', 'call'],
  ['Звонок 📞', 'call'],
  ['Фоллоу-ап ⬆️', 'linegraph'],
  ['1-я Встреча 👫', 'meeting'],
  ['2-я Встреча 👫', 'meeting'],
  ['Повторная встреча 🔄', 'meeting'],
  ['Встреча не состоялась ❌', 'meeting'],
  ['Встреча ✅', 'meeting'],
  ['Задача', 'task'],
  ['Входящий звонок', 'call'],
  ['Пропущенный звонок', 'call'],
  ['Исходящий звонок', 'call'],
  ['Допродаж, переглянув повторно ефір', 'linegraph'],
  ['Повторно на вебі', 'call'],
]

export async function up(db: Kysely<unknown>): Promise<void> {
  const names = STARTER.map(([name]) => name)
  const icons = STARTER.map(([, icon]) => icon)
  // Мигратор — владелец таблиц: политики RLS на него не действуют, вставка идёт во все проекты.
  await sql`
    insert into task_type (project_id, name, icon, sort)
    select p.id, s.name, s.icon, s.ord
    from project p
    cross join unnest(${names}::text[], ${icons}::text[]) with ordinality as s (name, icon, ord)
    where not exists (select from task_type t where t.project_id = p.id)
    order by p.id, s.ord
  `.execute(db)
}

/**
 * Откат типы не удаляет: после миграции их могли переименовать, переставить или поставить в
 * задачи. Таблицу целиком убирает откат 0036_tasks; повторный up набор не дублирует.
 */
export async function down(_db: Kysely<unknown>): Promise<void> {}
