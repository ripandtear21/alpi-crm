import { sql } from 'kysely'
import { expect, it } from 'vitest'
import {
  type LoadResult,
  loadFailures,
  loadReviews,
  loadSummary,
  renderLoadReport,
} from './load.ts'
import { CITY_KEY, deal, person, SOURCE_KEY } from './load-fake.ts'
import { runPoll } from './poll.ts'
import { runReconcile } from './reconcile.ts'
import { type Base, load, loadBench, openBase, syncOptions } from './testing/load-bench.ts'

// Группы полей в загрузке, повторной загрузке, опросе и ночной сверке (тикет
// crm-pipedrive-sync/34): что разложено, что в итоге, цела ли раскладка человека. Значения и ключи
// выдуманы.

loadBench()

const key = (n: number) => `d${String(n).padStart(39, '0')}`
const [FORM, SCORE, LINK, LATE, STRANGE] = [key(1), key(2), key(3), key(4), key(5)] as const

const definition = (field_code: string, field_name: string, field_type: string) => ({
  field_code,
  field_name,
  field_type,
  options: null,
  is_custom_field: true,
})

const finished = (result: LoadResult | null): LoadResult => {
  if (!result) throw new Error('загрузка не закончилась')
  return result
}

/** Группы полей по порядку: проект, запись, группа и ключи Pipedrive её полей. */
async function layout({ owner }: Base): Promise<string[]> {
  const { rows } = await sql<{ line: string }>`
    select concat_ws(' | ', p.code, g.entity, g.name_uk,
      (select string_agg(l.external_id, ', ' order by f.position) from field_definition f
        join external_link l on l.entity_type = 'field' and l.entity_id = f.id::text
        where f.group_id = g.id)) as line
    from field_group g join project p on p.id = g.project_id
    order by p.code, g.entity, g.position
  `.execute(owner)
  return rows.map((row) => row.line)
}

/** То, что администратор делает в настройках полей проекта ALPI; переименование — и в журнале. */
async function arrange({ owner }: Base) {
  await sql`
    update field_definition f set group_id = g.id
    from field_group g, external_link l
    where g.project_id = f.project_id and g.entity = f.entity and g.name_uk = 'Franch AI'
      and l.entity_type = 'field' and l.entity_id = f.id::text and l.external_id = ${LINK}
  `.execute(owner)
  await sql`
    with renamed as (
      update field_group g set name_uk = 'Мітки заявок'
      from project p where p.id = g.project_id and p.code = 'alpi' and g.name_uk = 'Метки'
      returning g.id, g.project_id
    )
    insert into audit_log (project_id, action, entity_type, entity_id, details)
    select project_id, 'field_group.updated', 'field_group', id::text,
      '{"before": {"nameUk": "Метки"}, "after": {"nameUk": "Мітки заявок"}}'::jsonb
    from renamed
  `.execute(owner)
}

it('загрузка раскладывает поля; повтор, опрос и сверка не трогают раскладку человека, новое поле получает группу', async () => {
  const values = { [CITY_KEY]: 'Київ', [FORM]: 'заявка', [SCORE]: 7, [LINK]: 'a' }
  const base = await openBase('field_groups', (state) => {
    state.deals.set(1001, deal(1, { custom_fields: values }))
    state.deals.set(1002, deal(2, { custom_fields: { [FORM]: 'заявка' } }))
    state.persons.set(901, person(901, { custom_fields: { [SOURCE_KEY]: 'x' } }))
  })
  base.fake.extra.dealFields.push(
    definition(FORM, 'Форма', 'text'),
    definition(SCORE, 'Score', 'double'),
    definition(LINK, 'URL', 'text'),
    definition(LATE, 'fbp', 'text'),
    definition(STRANGE, 'Колір авто', 'varchar'),
  )

  const first = finished(await load(base))
  const franch = ['franch | deal | Метки | '.concat(FORM)]
  expect(await layout(base)).toEqual([
    `alpi | contact | Pipedrive | ${SOURCE_KEY}`,
    `alpi | deal | Franch AI | ${SCORE}`,
    `alpi | deal | Метки | ${FORM}, ${LINK}`,
    `alpi | deal | Pipedrive | ${CITY_KEY}`,
    ...franch,
  ])
  // Итог называет поля без пары — ключами; на код выхода это не влияет, без следа ничего.
  const line = `Полей без пары в таблице групп: 2 (сделка: ${CITY_KEY}; контакт: ${SOURCE_KEY}). Новые из них — в группе «Pipedrive» (или как её переименовали); если её нет, а роли ограничены все группы, — в самой закрытой из имеющихся`
  expect(loadSummary(first)).toContain(line)
  expect(renderLoadReport(first)).toContain(`## Группы полей\n\n- ${line}.`)
  expect([...loadFailures(first), ...loadReviews(first)]).toEqual([])
  expect(first.checks.map((check) => check.missing).every((missing) => missing === 0)).toBe(true)

  await arrange(base)
  const manual = [
    `alpi | contact | Pipedrive | ${SOURCE_KEY}`,
    `alpi | deal | Franch AI | ${SCORE}, ${LINK}`,
    `alpi | deal | Мітки заявок | ${FORM}`,
    `alpi | deal | Pipedrive | ${CITY_KEY}`,
    ...franch,
  ]
  expect(await layout(base)).toEqual(manual)
  finished(await load(base))
  expect(await layout(base)).toEqual(manual)

  // В Pipedrive заполнили ещё два поля.
  base.fake.change('deals', 1001, {
    custom_fields: { ...values, [LATE]: 'fb.1', [STRANGE]: 'синій' },
    update_time: '2026-12-14T08:59:00Z',
  })
  expect((await runPoll(syncOptions(base))).status).toBe('done')
  const polled = [
    `alpi | contact | Pipedrive | ${SOURCE_KEY}`,
    `alpi | deal | Franch AI | ${SCORE}, ${LINK}`,
    `alpi | deal | Мітки заявок | ${FORM}, ${LATE}`,
    `alpi | deal | Pipedrive | ${CITY_KEY}, ${STRANGE}`,
    ...franch,
  ]
  expect(await layout(base)).toEqual(polled)
  expect((await runReconcile(syncOptions(base))).status).toBe('done')
  expect(await layout(base)).toEqual(polled)
  finished(await load(base))
  expect(await layout(base)).toEqual(polled)
})
