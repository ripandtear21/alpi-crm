// Прогон probe на поддельном Pipedrive для тестов: probe.test.ts и probe-incomplete.test.ts.

import { type ProbeRoutes, probePipedrive, probeSummary, renderProbeReport } from '../probe.ts'
import { FAKE_TOKEN, fakePipedrive } from '../probe-fake.ts'

export const NO_ROUTES: ProbeRoutes = { list: [], skipped: [] }
const NOW = new Date('2026-12-13T09:00:00Z')

/** Ответ подделки по пути — свой: получает путь, ответ подделки и адрес, `undefined` — как есть. */
type Override = (
  path: string,
  real: () => Promise<Response>,
  url: URL,
) => Promise<Response | undefined>

export async function probeWith(
  override: Override,
  routes: ProbeRoutes = NO_ROUTES,
  maxTokens = 100_000,
) {
  const fake = fakePipedrive()
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const real = () => fake.fetch(input, init)
    const url = new URL(String(input))
    return (await override(url.pathname, real, url)) ?? real()
  }) as typeof globalThis.fetch
  /** Паузы дольше обычного промежутка между запросами, мс. */
  const waits: number[] = []
  const log: string[] = []
  const result = await probePipedrive({
    token: FAKE_TOKEN,
    maxTokens,
    now: NOW,
    routes,
    fetch,
    sleep: async (ms) => {
      if (ms >= 1000) waits.push(ms)
    },
    log: (message) => log.push(message),
  })
  const report = renderProbeReport(result)
  return { fake, result, report, summary: probeSummary(result), waits, log }
}

export const probe = (maxTokens?: number) => probeWith(async () => undefined, NO_ROUTES, maxTokens)

/** Ответ подделки с изменённым `data`. */
export async function editData(
  res: Response,
  edit: (data: Array<Record<string, unknown>>) => unknown,
) {
  const body = (await res.json()) as { data: Array<Record<string, unknown>> }
  return new Response(JSON.stringify({ ...body, data: edit(body.data) }), {
    status: res.status,
    headers: res.headers,
  })
}

/** Страница списка v1; `nextStart` — есть ещё одна. */
export const v1List = (data: unknown[], nextStart?: number) =>
  new Response(
    JSON.stringify({
      success: true,
      data,
      additional_data: {
        pagination: { more_items_in_collection: nextStart !== undefined, next_start: nextStart },
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
