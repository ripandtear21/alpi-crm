import { type KyselyPlugin, PostgresQueryCompiler, type RootOperationNode } from 'kysely'

// Только для тестов: команды SQL, которые база выполнила, — текст и параметры, по порядку.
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
  // transformQuery видит и подзапросы, transformResult — только выполненную команду целиком.
  const compiled = new Map<string, SqlCommand>()
  let commands: SqlCommand[] = []
  const plugin: KyselyPlugin = {
    transformQuery({ node, queryId }): RootOperationNode {
      const { sql, parameters } = compiler.compileQuery(node, queryId)
      compiled.set(queryId.queryId, { sql, parameters })
      return node
    },
    async transformResult({ queryId, result }) {
      const command = compiled.get(queryId.queryId)
      if (command) commands.push(command)
      return result
    },
  }
  return {
    plugin,
    /** Команды, выполненные за время `run`. */
    async during(run: () => Promise<unknown>): Promise<SqlCommand[]> {
      commands = []
      await run()
      return commands
    },
  }
}
