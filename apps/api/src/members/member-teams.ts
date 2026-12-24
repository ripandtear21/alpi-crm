import type { Database } from '@alpi/db'
import { type Kysely, sql } from 'kysely'

// Команды участника (тикет crm-build/30): состав записан в одном месте — team_member
// (packages/db/migrations/0082_several_teams.ts). Порядок команд человека — когда добавили, затем
// id: от запроса к запросу не меняется, и первая из них — `teamId` прежних внешних сервисов.

/** id команд участника — строки project_member под именем `member`. Не в команде — пустой массив. */
export const teamIdsOf = (member: string) => sql<string[]>`array(
  select tm.team_id::text from team_member tm
  where tm.project_id = ${sql.ref(`${member}.project_id`)}
    and tm.user_id = ${sql.ref(`${member}.user_id`)}
  order by tm.joined_at, tm.team_id
)`

/** Команды участника `userId` в текущем проекте, в том же порядке. */
export const memberTeams = (db: Kysely<Database>, userId: string) =>
  db
    .selectFrom('team_member as tm')
    .innerJoin('team', 'team.id', 'tm.team_id')
    .select(['team.id', 'team.name'])
    .where('tm.user_id', '=', userId)
    .orderBy('tm.joined_at')
    .orderBy('tm.team_id')
    .execute()
