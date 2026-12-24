import { type KyselyPlugin, PostgresQueryCompiler, type RootOperationNode } from 'kysely'

// Только для тестов: команды SQL, которые приложение отправило базе, — текст и параметры, по порядку.
//
//   const recorder = recordSql()
//   const app = createApp({ auth: h.auth, db: h.appDb.withPlugin(recorder.plugin) })
//   const commands = await recorder.during(() => user.call(app, 'GET', '/v1/tasks', { project }))

export interface SqlCommand {
  sql: string
  parameters: readonly unknown[]
}

export function recordSql() {
  const compiler = new PostgresQueryCompiler()
  let commands: SqlCommand[] = []
  const plugin: KyselyPlugin = {
    transformQuery({ node, queryId }): RootOperationNode {
      const { sql, parameters } = compiler.compileQuery(node, queryId)
      commands.push({ sql, parameters })
      return node
    },
    async transformResult({ result }) {
      return result
    },
  }
  return {
    plugin,
    /** Команды, отправленные за время `run`. */
    async during(run: () => Promise<unknown>): Promise<SqlCommand[]> {
      commands = []
      await run()
      return commands
    },
  }
}
