import { randomUUID } from 'node:crypto'
import {
  fullPermissions,
  type IntakeSourceWithKey,
  type PipelineAccess,
  ROLE_TEMPLATES,
  type RolePermissions,
} from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import { MEMBER_TRANSFER_ACTION, transferMemberRecords } from '../members/transfer-records.ts'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
  type Target,
} from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { DEAL_BULK_REGISTRY } from './bulk.ts'

// Доступ роли к воронкам (тикет crm-build/33) по всем маршрутам API на настоящем PostgreSQL.
//
// В проекте две воронки: открытая роли и закрытая. В закрытой — сделки с приметами: название,
// сумма, id, воронка, этап, тексты заметки и файла. Каждый маршрут приложения либо в списке
// `CHECKED` — с запросами, которые могли бы выдать скрытую сделку, — либо в `NO_DEALS`: сделок и
// воронок в нём нет. Нового маршрута нет ни в одном списке — тест красный.
//
// Проверяются двое: роль со всеми правами и охватом «все», но одной воронкой, и менеджер, который
// сам ответственный за скрытые сделки. Примет нет ни в одном ответе; числа проверяет второй проход:
// в закрытую воронку добавляются ещё сделки, и ответы не меняются ни на знак. У чтений оба прохода — в
// одном проекте, у действий — в двух одинаковых: действие второй раз в том же проекте отвечает иначе.
// Имена, названия и номера — выдуманные.

/** Название с приметой: по ней же ищут поиск и фильтры. */
const SECRET = 'Таємниця'
const SECRET_AMOUNT = 7_654_321

/** Маршруты без сделок и воронок: вход, люди, роли, справочники без ссылок на сделки. */
const NO_DEALS = new Set([
  'GET /health',
  'GET /v1/openapi.json',
  'GET /v1/docs',
  'GET /auth/*',
  'POST /auth/*',
  'GET /me',
  'GET /me/preferences',
  'PUT /me/preferences',
  'GET /projects',
  'POST /projects',
  'GET /system-audit',
  // Приём источника: ролью не ограничен, отвечает источнику по его ключу.
  'POST /intake/registrations',
  'POST /intake/webinar-views',
  'GET /project',
  'PUT /project/settings',
  // Роли: список воронок роли виден тому, кто меняет роли (roles/roles.test.ts).
  'GET /project/access',
  'GET /roles',
  'POST /roles',
  'PUT /roles/:id',
  'DELETE /roles/:id',
  'POST /members',
  'POST /members/new',
  'PUT /members/:userId/role',
  'PUT /members/:userId/team',
  'POST /members/:userId/teams',
  'PUT /members/:userId/accepts-new-deals',
  'POST /members/:userId/disable',
  'POST /members/:userId/enable',
  'POST /members/:userId/temporary-password',
  'POST /members/:userId/reset-sign-in',
  'PATCH /members/me',
  'PATCH /members/:userId',
  'GET /teams',
  'POST /teams',
  'PUT /teams/:id',
  'DELETE /teams/:id',
  'GET /audit/actors',
  'POST /v1/filters',
  'PATCH /v1/filters/:id',
  'DELETE /v1/filters/:id',
  'PUT /v1/filters/:id/favorite',
  'DELETE /v1/filters/:id/favorite',
  'PUT /v1/filters/:id/pin',
  'DELETE /v1/filters/:id/pin',
  'GET /v1/filter-favorites',
  'PUT /v1/filter-favorites/all',
  'DELETE /v1/filter-favorites/all',
  'PUT /v1/filter-favorites/users/:userId',
  'DELETE /v1/filter-favorites/users/:userId',
  'PUT /v1/filter-favorites/teams/:teamId',
  'DELETE /v1/filter-favorites/teams/:teamId',
  'PUT /v1/filter-pins/order',
  'GET /v1/lost-reasons',
  'POST /v1/lost-reasons',
  'PUT /v1/lost-reasons/:id',
  'POST /v1/lost-reasons/groups',
  'PUT /v1/lost-reasons/groups/order',
  'PUT /v1/lost-reasons/groups/:id',
  'PUT /v1/lost-reasons/groups/:id/order',
  'POST /v1/deal-labels',
  'PATCH /v1/deal-labels/:id',
  'PUT /v1/deal-labels/order',
  'GET /v1/task-types',
  'POST /v1/task-types',
  'PUT /v1/task-types/order',
  'PATCH /v1/task-types/:id',
  'GET /v1/task-results',
  'POST /v1/task-results',
  'PUT /v1/task-results/order',
  'PUT /v1/task-results/:id',
  'DELETE /v1/task-results/:id',
  'GET /v1/contact-languages',
  'POST /v1/contact-languages',
  'PUT /v1/contact-languages/order',
  'PUT /v1/contact-languages/:id',
  'DELETE /v1/contact-languages/:id',
  'GET /v1/currencies',
  'POST /v1/currencies',
  'PUT /v1/currencies/order',
  'PUT /v1/currencies/:code',
  'DELETE /v1/currencies/:code',
  'GET /v1/notifications/settings',
  'PUT /v1/notifications/settings',
  'POST /v1/products',
  'PUT /v1/products/:id',
  'GET /v1/users',
  'GET /v1/teams',
  'GET /v1/field-groups',
  'POST /v1/field-groups',
  'PUT /v1/field-groups/order',
  'PUT /v1/field-groups/:id',
  'DELETE /v1/field-groups/:id',
  'POST /v1/fields/:id/options',
  'PUT /v1/fields/:id/options/:optionId',
  'PUT /v1/fields/:id/options/order',
  'PUT /v1/fields/order',
  'POST /v1/fields/:id/archive',
  'POST /v1/fields/:id/restore',
  'DELETE /v1/fields/:id',
  'GET /v1/api-keys',
  'POST /v1/api-keys',
  'POST /v1/api-keys/:id/reissue',
  'POST /v1/api-keys/:id/revoke',
  'GET /v1/webhook-endpoints/event-types',
  'GET /v1/webhook-endpoints/alerts',
  'POST /v1/webhook-endpoints',
  'PATCH /v1/webhook-endpoints/:id',
  'DELETE /v1/webhook-endpoints/:id',
  'POST /v1/webhook-endpoints/:id/enable',
  'POST /v1/webhook-endpoints/:id/disable',
  'POST /v1/webhook-endpoints/:id/rotate-secret',
  'POST /v1/webhook-endpoints/:id/deliveries/:deliveryId/retry',
  'POST /v1/webhook-endpoints/:id/retry-failed',
  'POST /v1/webhook-endpoints/:id/catch-up',
  // Проведение заново входящих и состояние синхронизации — администратору проекта (все воронки).
  'GET /v1/inbound/replay',
  'POST /v1/inbound/replay',
  'GET /v1/pipedrive-sync/status',
  'GET /v1/pipedrive-sync/issues',
  'POST /v1/pipedrive-sync/issues/:id/close',
  // Заметки контакта и организации: сделок в ответе нет, доступ — по самой записи.
  ...['contacts', 'organizations'].flatMap((records) => [
    `GET /v1/${records}/:id/notes`,
    `POST /v1/${records}/:id/notes`,
    `GET /v1/${records}/:id/notes/:noteId`,
    `PATCH /v1/${records}/:id/notes/:noteId`,
    `PUT /v1/${records}/:id/notes/:noteId`,
    `DELETE /v1/${records}/:id/notes/:noteId`,
    `GET /v1/${records}/:id/notes/:noteId/history`,
    `POST /v1/${records}/:id/notes/:noteId/restore`,
    `DELETE /v1/${records}/:id/notes/:noteId/permanent`,
    `PUT /v1/${records}/:id/notes/:noteId/pin`,
    `DELETE /v1/${records}/:id/notes/:noteId/pin`,
  ]),
  // Файлы контакта, организации и задачи (тикет crm-pipedrive-sync/46) — тоже без сделок.
  ...['contacts', 'organizations', 'tasks'].flatMap((records) => [
    `GET /v1/${records}/:id/files`,
    `POST /v1/${records}/:id/files`,
    `POST /v1/${records}/:id/files/link`,
    `GET /v1/${records}/:id/files/:fileId`,
    `DELETE /v1/${records}/:id/files/:fileId`,
    `POST /v1/${records}/:id/files/:fileId/restore`,
    `DELETE /v1/${records}/:id/files/:fileId/permanent`,
  ]),
])

/** Запрос маршрута; `status` — ответ роли со всеми правами (менеджеру прав может не хватить). */
interface Probe {
  path: string
  body?: unknown
  status?: number
}

/** Записи проекта, которыми пробуют маршруты. */
interface World {
  open: { pipeline: string; stage: string; deal: string; task: string; source: string }
  hidden: {
    pipeline: string
    stage: string
    otherStage: string
    deal: string
    trashed: string
    task: string
    note: string
    file: string
    line: string
    registration: string
    source: string
  }
  contact: string
  otherContact: string
  organization: string
  product: string
  label: string
  field: string
  taskType: string
  endpoint: string
  undo: string
  /** Слияние закрытой сделки с открытой. */
  merge: string
  filter: string
  apiKey: string
  manager: string
}

type Checks = Record<string, (w: World) => Probe[]>

const query = (params: Record<string, string>) => `?${new URLSearchParams(params)}`
const all = { status: 'any', archived: 'any', limit: '100' }
const where = (field: string, op: string, value: unknown) =>
  JSON.stringify({ and: [{ field, op, value }] })

/** Прямая ссылка на скрытую сделку и действие с ней — 404, как у несуществующей. */
const closedDeal =
  (suffix: (w: World) => string, body?: (w: World) => unknown) =>
  (w: World): Probe[] => [
    {
      path: `/v1/deals/${w.hidden.deal}${suffix(w)}`,
      ...(body === undefined ? {} : { body: body(w) }),
      status: 404,
    },
  ]
const nothing = () => ({})

/** Журнал растёт от самих проверок: выгрузка — его строка. */
const AUDIT = '/audit?limit=100'

/** Ничего не меняющие запросы: их ответы сравнивает и второй проход. */
const READS: Checks = {
  'GET /members': () => [{ path: '/members' }, { path: '/members?include=records' }],
  'GET /audit': () => [{ path: AUDIT }, { path: `${AUDIT}&action=api_key.request` }],
  'GET /v1/bulk-jobs': () => [{ path: '/v1/bulk-jobs' }],
  'GET /v1/bulk-jobs/:id': () => [{ path: `/v1/bulk-jobs/${randomUUID()}`, status: 404 }],
  'GET /v1/history/operations': () => [{ path: '/v1/history/operations' }],
  'GET /v1/history/undos/:id': (w) => [{ path: `/v1/history/undos/${w.undo}`, status: 200 }],
  'GET /v1/deals': (w) => [
    { path: '/v1/deals', status: 200 },
    { path: `/v1/deals${query(all)}`, status: 200 },
    { path: `/v1/deals${query({ ...all, pipeline: w.hidden.pipeline })}` },
    { path: `/v1/deals${query({ ...all, stage: w.hidden.stage })}` },
    { path: `/v1/deals${query({ ...all, contact: w.contact })}`, status: 200 },
    { path: `/v1/deals${query({ ...all, organization: w.organization })}`, status: 200 },
    { path: `/v1/deals${query({ ...all, owner: w.manager })}`, status: 200 },
    { path: `/v1/deals${query({ ...all, filter_id: w.filter })}`, status: 200 },
    {
      path: `/v1/deals${query({ ...all, filter: where('pipeline', 'eq', w.hidden.pipeline) })}`,
      status: 200,
    },
    {
      path: `/v1/deals${query({ ...all, filter: where('amount', 'gt', 1_000_000) })}`,
      status: 200,
    },
  ],
  'GET /v1/deals/count': (w) => [
    { path: '/v1/deals/count', status: 200 },
    { path: `/v1/deals/count${query({ owner: w.manager })}`, status: 200 },
    { path: `/v1/deals/count${query({ pipeline: w.hidden.pipeline })}` },
  ],
  'GET /v1/deals/totals': (w) => [
    { path: '/v1/deals/totals', status: 200 },
    { path: `/v1/deals/totals${query({ status: 'any', archived: 'any' })}`, status: 200 },
    { path: `/v1/deals/totals${query({ pipeline: w.hidden.pipeline })}` },
  ],
  'GET /v1/deals/export.csv': () => [
    { path: `/v1/deals/export.csv${query({ status: 'any', archived: 'any' })}`, status: 200 },
  ],
  'GET /v1/deals/owners': () => [
    { path: '/v1/deals/owners', status: 200 },
    { path: '/v1/deals/owners?for=filter&withDisabled=true', status: 200 },
  ],
  'GET /v1/deals/:id': (w) => [
    { path: `/v1/deals/${w.hidden.deal}`, status: 404 },
    { path: `/v1/deals/${w.hidden.trashed}`, status: 404 },
    { path: `/v1/deals/${w.open.deal}`, status: 200 },
  ],
  'GET /v1/deals/:id/history': (w) => [
    { path: `/v1/deals/${w.hidden.deal}/history`, status: 404 },
    { path: `/v1/deals/${w.open.deal}/history`, status: 200 },
  ],
  'GET /v1/deals/:id/stage-entries': closedDeal(() => '/stage-entries'),
  'GET /v1/deals/:id/from-pipedrive': closedDeal(() => '/from-pipedrive'),
  'GET /v1/deals/:id/merges': (w) => [
    ...closedDeal(() => '/merges')(w),
    { path: `/v1/deals/${w.open.deal}/merges`, status: 200 },
  ],
  'GET /v1/deals/:id/notes': closedDeal(() => '/notes'),
  'GET /v1/deals/:id/notes/:noteId': closedDeal((w) => `/notes/${w.hidden.note}`),
  'GET /v1/deals/:id/notes/:noteId/history': closedDeal((w) => `/notes/${w.hidden.note}/history`),
  'GET /v1/deals/:id/files': closedDeal(() => '/files'),
  'GET /v1/deals/:id/files/:fileId': closedDeal((w) => `/files/${w.hidden.file}`),
  'GET /v1/deals/:id/registrations': closedDeal(() => '/registrations'),
  'GET /v1/deals/:id/timeline': (w) => [
    { path: `/v1/deals/${w.hidden.deal}/timeline`, status: 404 },
    { path: `/v1/deals/${w.open.deal}/timeline`, status: 200 },
  ],
  'GET /v1/contacts': (w) => [
    { path: '/v1/contacts?limit=100' },
    {
      path: `/v1/contacts${query({ filter: where('deal.title', 'contains', SECRET) })}`,
      status: 200,
    },
    { path: `/v1/contacts${query({ q: 'Спільний' })}` },
    { path: `/v1/contacts${query({ filter: where('product', 'eq', w.product) })}` },
  ],
  'GET /v1/contacts/list': (w) => [
    { path: '/v1/contacts/list?columns=name,openDeals,closedDeals,nextTaskDate', status: 200 },
    {
      path: `/v1/contacts/list${query({ filter: where('deal.pipeline', 'eq', w.hidden.pipeline) })}`,
      status: 200,
    },
  ],
  'GET /v1/contacts/count': () => [
    { path: '/v1/contacts/count', status: 200 },
    {
      path: `/v1/contacts/count${query({ filter: where('deal.amount', 'gt', 1_000_000) })}`,
      status: 200,
    },
  ],
  'GET /v1/contacts/export.csv': () => [
    { path: '/v1/contacts/export.csv?columns=name,openDeals,closedDeals' },
  ],
  'GET /v1/contacts/:id': (w) => [{ path: `/v1/contacts/${w.contact}`, status: 200 }],
  // Основной контакт недоступной сделки не удалить — как и до ролей с воронками.
  'GET /v1/contacts/:id/removal': (w) => [
    { path: `/v1/contacts/${w.contact}/removal`, status: 403 },
  ],
  'GET /v1/contacts/:id/merges': (w) => [{ path: `/v1/contacts/${w.contact}/merges` }],
  'GET /v1/contacts/:id/from-pipedrive': (w) => [
    { path: `/v1/contacts/${w.contact}/from-pipedrive`, status: 200 },
  ],
  'GET /v1/contacts/:id/registrations': (w) => [
    { path: `/v1/contacts/${w.contact}/registrations`, status: 200 },
  ],
  'GET /v1/contacts/:id/timeline': (w) => [
    { path: `/v1/contacts/${w.contact}/timeline`, status: 200 },
  ],
  'GET /v1/organizations': () => [{ path: '/v1/organizations', status: 200 }],
  'GET /v1/organizations/list': () => [
    { path: '/v1/organizations/list', status: 200 },
    {
      path: `/v1/organizations/list${query({ filter: where('deal.title', 'contains', SECRET) })}`,
      status: 200,
    },
  ],
  'GET /v1/organizations/count': () => [
    {
      path: `/v1/organizations/count${query({ filter: where('deal.amount', 'gt', 1_000_000) })}`,
      status: 200,
    },
  ],
  'GET /v1/organizations/export.csv': () => [{ path: '/v1/organizations/export.csv' }],
  'GET /v1/organizations/:id': (w) => [
    { path: `/v1/organizations/${w.organization}`, status: 200 },
  ],
  'GET /v1/organizations/:id/from-pipedrive': (w) => [
    { path: `/v1/organizations/${w.organization}/from-pipedrive`, status: 200 },
  ],
  'GET /v1/organizations/:id/timeline': (w) => [
    { path: `/v1/organizations/${w.organization}/timeline`, status: 200 },
  ],
  'GET /v1/filters': () => [{ path: '/v1/filters?type=deals', status: 200 }],
  'GET /v1/filters/:id': (w) => [{ path: `/v1/filters/${w.filter}`, status: 200 }],
  'GET /v1/filter-pins': () => [{ path: '/v1/filter-pins?type=deals' }],
  'GET /v1/trash': () =>
    ['deal', 'contact', 'organization', 'task', 'note', 'file'].map((type) => ({
      path: `/v1/trash?type=${type}`,
      status: 200,
    })),
  'GET /v1/pipelines': () => [{ path: '/v1/pipelines', status: 200 }],
  'GET /v1/pipelines/:id/stages': (w) => [
    { path: `/v1/pipelines/${w.hidden.pipeline}/stages`, status: 404 },
    { path: `/v1/pipelines/${w.open.pipeline}/stages`, status: 200 },
  ],
  'GET /v1/pipelines/:id/card-fields': (w) => [
    { path: `/v1/pipelines/${w.hidden.pipeline}/card-fields`, status: 404 },
  ],
  'GET /v1/pipelines/:id/required-fields': (w) => [
    { path: `/v1/pipelines/${w.hidden.pipeline}/required-fields`, status: 404 },
    { path: `/v1/pipelines/${w.open.pipeline}/required-fields`, status: 200 },
  ],
  'GET /v1/pipelines/:id/aggregates': (w) => [
    { path: `/v1/pipelines/${w.hidden.pipeline}/aggregates`, status: 404 },
    { path: `/v1/pipelines/${w.open.pipeline}/aggregates`, status: 200 },
  ],
  'GET /v1/deal-labels': () => [{ path: '/v1/deal-labels', status: 200 }],
  'GET /v1/tasks': (w) => [
    { path: '/v1/tasks', status: 200 },
    { path: '/v1/tasks?include=names', status: 200 },
    { path: `/v1/tasks?deal=${w.hidden.deal}`, status: 200 },
    {
      path: `/v1/tasks${query({ filter: where('deal.title', 'contains', SECRET) })}`,
      status: 200,
    },
    { path: `/v1/tasks${query({ filter: where('deal', 'eq', w.hidden.deal) })}`, status: 200 },
  ],
  'GET /v1/tasks/owners': () => [
    { path: '/v1/tasks/owners?for=filter&withDisabled=true', status: 200 },
  ],
  'GET /v1/tasks/:id': (w) => [{ path: `/v1/tasks/${w.hidden.task}`, status: 200 }],
  'GET /v1/tasks/:id/from-pipedrive': (w) => [
    { path: `/v1/tasks/${w.hidden.task}/from-pipedrive`, status: 200 },
  ],
  'GET /v1/notifications': () => [{ path: '/v1/notifications', status: 200 }],
  'GET /v1/notifications/unread-count': () => [
    { path: '/v1/notifications/unread-count', status: 200 },
  ],
  'GET /v1/view-settings': () => [{ path: '/v1/view-settings', status: 200 }],
  'GET /v1/view-settings/columns/:list{deals|contacts|organizations|tasks}': () => [
    { path: '/v1/view-settings/columns/deals', status: 200 },
  ],
  'GET /v1/duplicates': () => [{ path: '/v1/duplicates?type=contact' }],
  'GET /v1/duplicates/count': () => [{ path: '/v1/duplicates/count?type=contact' }],
  'GET /v1/products': () => [{ path: '/v1/products', status: 200 }],
  'GET /v1/products/:id': (w) => [{ path: `/v1/products/${w.product}`, status: 200 }],
  'GET /v1/registrations': () => [{ path: '/v1/registrations?from=2020-01-01T00:00:00Z' }],
  'GET /v1/registrations/:id': (w) => [
    { path: `/v1/registrations/${w.hidden.registration}`, status: 404 },
  ],
  'GET /v1/search': () => [
    { path: `/v1/search${query({ q: SECRET })}`, status: 200 },
    { path: `/v1/search${query({ q: 'Спільний', deals_by_contact: 'true' })}`, status: 200 },
    { path: `/v1/search${query({ q: '+380700000001', deals_by_contact: 'true' })}`, status: 200 },
  ],
  'GET /v1/fields': () => [{ path: '/v1/fields?entity=deal', status: 200 }],
  'GET /v1/fields/:id': (w) => [{ path: `/v1/fields/${w.field}`, status: 200 }],
  // Число доставок за сутки — без событий закрытых воронок.
  'GET /v1/webhook-endpoints': () => [{ path: '/v1/webhook-endpoints', status: 200 }],
  'GET /v1/webhook-endpoints/:id': (w) => [
    { path: `/v1/webhook-endpoints/${w.endpoint}`, status: 200 },
  ],
  'GET /v1/webhook-endpoints/:id/deliveries': (w) => [
    { path: `/v1/webhook-endpoints/${w.endpoint}/deliveries`, status: 200 },
  ],
  'GET /v1/intake-sources': () => [{ path: '/v1/intake-sources', status: 200 }],
  'GET /v1/intake-sources/:id/keys': (w) => [
    { path: `/v1/intake-sources/${w.hidden.source}/keys`, status: 404 },
  ],
  'GET /v1/intake-sources/:id/requests': (w) => [
    { path: `/v1/intake-sources/${w.hidden.source}/requests`, status: 404 },
  ],
  'GET /v1/intake-sources/:id/unlinked-views': (w) => [
    { path: `/v1/intake-sources/${w.hidden.source}/unlinked-views`, status: 404 },
  ],
}

/** Изменяющие запросы: скрытую сделку и воронку не меняют и не называют. */
const WRITES: Checks = {
  'POST /v1/bulk-jobs': (w) => [
    {
      path: '/v1/bulk-jobs',
      body: { action: 'deals.archive', selection: { ids: [w.hidden.deal] } },
      status: 202,
    },
  ],
  'POST /v1/history/operations/:id/undo/preview': () => [
    { path: `/v1/history/operations/${randomUUID()}/undo/preview`, body: {}, status: 404 },
  ],
  'POST /v1/history/operations/:id/undo': () => [
    { path: `/v1/history/operations/${randomUUID()}/undo`, body: {}, status: 404 },
  ],
  'POST /v1/api-keys/:id/undo/preview': (w) => [
    {
      path: `/v1/api-keys/${w.apiKey}/undo/preview`,
      body: {
        from: new Date(Date.now() - 86_400_000).toISOString(),
        to: new Date().toISOString(),
      },
    },
  ],
  // Запуск отмены изменений ключа: сделки закрытых воронок — вне охвата (history/undo).
  'POST /v1/api-keys/:id/undo': (w) => [
    { path: `/v1/api-keys/${w.apiKey}/undo`, body: {}, status: 400 },
  ],
  'POST /v1/members/:userId/transfer': (w) => [
    {
      path: `/v1/members/${w.manager}/transfer`,
      body: { kinds: ['deals'], toUserIds: [] },
      status: 202,
    },
  ],
  'POST /v1/deals': (w) => [
    {
      path: '/v1/deals',
      body: { title: 'Нова', pipelineId: w.hidden.pipeline, contactId: w.contact },
      status: 404,
    },
  ],
  'PUT /v1/deals/:id': closedDeal(
    () => '',
    () => ({ title: 'Інша' }),
  ),
  'PATCH /v1/deals/:id': closedDeal(
    () => '',
    () => ({ title: 'Інша' }),
  ),
  'POST /v1/deals/:id/stage': (w) => [
    {
      path: `/v1/deals/${w.hidden.deal}/stage`,
      body: { stageId: w.hidden.otherStage },
      status: 404,
    },
    {
      path: `/v1/deals/${w.hidden.deal}/stage`,
      body: { stageId: w.hidden.otherStage, fill: { contactPhone: '+380700000009' } },
      status: 404,
    },
    { path: `/v1/deals/${w.open.deal}/stage`, body: { stageId: w.hidden.stage } },
  ],
  'POST /v1/deals/:id/owner': closedDeal(
    () => '/owner',
    () => ({ ownerId: null }),
  ),
  'POST /v1/deals/:id/win': (w) => [
    ...closedDeal(() => '/win', nothing)(w),
    ...closedDeal(
      () => '/win',
      () => ({ fill: { contactEmail: 'novyi@example.com' } }),
    )(w),
  ],
  'POST /v1/deals/:id/lose': closedDeal(
    () => '/lose',
    () => ({ lostReasonText: 'Дорого' }),
  ),
  'POST /v1/deals/:id/reopen': closedDeal(() => '/reopen', nothing),
  'POST /v1/deals/:id/archive': closedDeal(() => '/archive', nothing),
  'POST /v1/deals/:id/unarchive': closedDeal(() => '/unarchive', nothing),
  'POST /v1/deals/:id/move': (w) => [
    {
      path: `/v1/deals/${w.hidden.deal}/move`,
      body: { pipelineId: w.open.pipeline },
      status: 404,
    },
    {
      path: `/v1/deals/${w.open.deal}/move`,
      body: { pipelineId: w.hidden.pipeline },
      status: 404,
    },
    // Обязательные поля закрытого этапа отказ не называет: воронки для роли нет.
    {
      path: `/v1/deals/${w.open.deal}/move`,
      body: {
        pipelineId: w.hidden.pipeline,
        stageId: w.hidden.otherStage,
        fill: { contactPhone: '+380700000009' },
      },
      status: 404,
    },
  ],
  'POST /v1/deals/:id/take': closedDeal(() => '/take', nothing),
  'POST /v1/deals/:id/upsell': (w) => [
    ...closedDeal(() => '/upsell', nothing)(w),
    ...closedDeal(
      () => '/upsell',
      () => ({ pipelineId: w.open.pipeline }),
    )(w),
    {
      path: `/v1/deals/${w.open.deal}/upsell`,
      body: { pipelineId: w.hidden.pipeline },
      status: 404,
    },
  ],
  'POST /v1/deals/:id/duplicate': (w) => [
    ...closedDeal(() => '/duplicate', nothing)(w),
    { path: `/v1/deals/${w.open.deal}/duplicate`, body: {}, status: 201 },
  ],
  'POST /v1/deals/:id/apply-products-total': closedDeal(() => '/apply-products-total', nothing),
  'PUT /v1/deals/:id/labels/:labelId': closedDeal((w) => `/labels/${w.label}`, nothing),
  'DELETE /v1/deals/:id/labels/:labelId': closedDeal((w) => `/labels/${w.label}`),
  'DELETE /v1/deals/:id': closedDeal(() => ''),
  'POST /v1/deals/:id/restore': (w) => [
    { path: `/v1/deals/${w.hidden.trashed}/restore`, body: {}, status: 404 },
  ],
  'DELETE /v1/deals/:id/permanent': (w) => [
    { path: `/v1/deals/${w.hidden.trashed}/permanent`, status: 404 },
  ],
  'POST /v1/deals/:id/participants': closedDeal(
    () => '/participants',
    (w) => ({ contactId: w.otherContact }),
  ),
  'PUT /v1/deals/:id/participants/:contactId': closedDeal(
    (w) => `/participants/${w.otherContact}`,
    () => ({ role: 'Платник' }),
  ),
  'DELETE /v1/deals/:id/participants/:contactId': closedDeal(
    (w) => `/participants/${w.otherContact}`,
  ),
  'POST /v1/deals/:id/products': closedDeal(
    () => '/products',
    (w) => ({ productId: w.product, quantity: 1, unitPrice: 5 }),
  ),
  'PUT /v1/deals/:id/products/:lineId': closedDeal(
    (w) => `/products/${w.hidden.line}`,
    () => ({ quantity: 2 }),
  ),
  'DELETE /v1/deals/:id/products/:lineId': closedDeal((w) => `/products/${w.hidden.line}`),
  'POST /v1/deals/:id/merge/preview': (w) => [
    {
      path: `/v1/deals/${w.open.deal}/merge/preview`,
      body: { merge_deal_id: w.hidden.deal },
      status: 404,
    },
    {
      path: `/v1/deals/${w.hidden.deal}/merge/preview`,
      body: { merge_deal_id: w.open.deal },
      status: 404,
    },
  ],
  'POST /v1/deals/:id/merge': (w) => [
    {
      path: `/v1/deals/${w.open.deal}/merge`,
      body: { merge_deal_id: w.hidden.deal },
      status: 404,
    },
  ],
  'POST /v1/merges/:id/undo': () => [
    { path: `/v1/merges/${randomUUID()}/undo`, body: {}, status: 404 },
  ],
  'POST /v1/deals/:id/notes': closedDeal(
    () => '/notes',
    () => ({ text: 'Нотатка' }),
  ),
  'PATCH /v1/deals/:id/notes/:noteId': closedDeal(
    (w) => `/notes/${w.hidden.note}`,
    () => ({ text: 'Інша' }),
  ),
  'PUT /v1/deals/:id/notes/:noteId': closedDeal(
    (w) => `/notes/${w.hidden.note}`,
    () => ({ text: 'Інша' }),
  ),
  'DELETE /v1/deals/:id/notes/:noteId': closedDeal((w) => `/notes/${w.hidden.note}`),
  'POST /v1/deals/:id/notes/:noteId/restore': closedDeal(
    (w) => `/notes/${w.hidden.note}/restore`,
    nothing,
  ),
  'DELETE /v1/deals/:id/notes/:noteId/permanent': closedDeal(
    (w) => `/notes/${w.hidden.note}/permanent`,
  ),
  'PUT /v1/deals/:id/notes/:noteId/pin': closedDeal((w) => `/notes/${w.hidden.note}/pin`, nothing),
  'DELETE /v1/deals/:id/notes/:noteId/pin': closedDeal((w) => `/notes/${w.hidden.note}/pin`),
  // Тело файла — байты: с JSON маршрут отвечает отказом о форме, до сделки не доходит.
  'POST /v1/deals/:id/files': (w) => [{ path: `/v1/deals/${w.hidden.deal}/files?name=a.txt` }],
  'POST /v1/deals/:id/files/link': closedDeal(
    () => '/files/link',
    () => ({ name: 'Файл', url: 'https://example.com/a.pdf' }),
  ),
  'DELETE /v1/deals/:id/files/:fileId': closedDeal((w) => `/files/${w.hidden.file}`),
  'POST /v1/deals/:id/files/:fileId/restore': closedDeal(
    (w) => `/files/${w.hidden.file}/restore`,
    nothing,
  ),
  'DELETE /v1/deals/:id/files/:fileId/permanent': closedDeal(
    (w) => `/files/${w.hidden.file}/permanent`,
  ),
  // Номер занят клиентом скрытой сделки: подсказка её не называет.
  'POST /v1/contacts': () => [
    {
      path: '/v1/contacts',
      body: { firstName: 'Ще один', phones: ['+380700000001'] },
      status: 201,
    },
  ],
  'PUT /v1/contacts/:id': (w) => [
    { path: `/v1/contacts/${w.contact}`, body: { firstName: 'Спільний' }, status: 200 },
  ],
  'PATCH /v1/contacts/:id': (w) => [
    { path: `/v1/contacts/${w.contact}`, body: { jobTitle: 'Директор' }, status: 200 },
  ],
  // У контакта есть сделки, и не все видны: отказ не говорит о закрытых.
  'DELETE /v1/contacts/:id': (w) => [{ path: `/v1/contacts/${w.contact}` }],
  'POST /v1/contacts/:id/restore': (w) => [{ path: `/v1/contacts/${w.contact}/restore`, body: {} }],
  'DELETE /v1/contacts/:id/permanent': (w) => [{ path: `/v1/contacts/${w.contact}/permanent` }],
  'POST /v1/contacts/:id/merge/preview': (w) => [
    {
      path: `/v1/contacts/${w.otherContact}/merge/preview`,
      body: { merge_contact_id: w.contact },
      status: 200,
    },
  ],
  'POST /v1/contacts/:id/merge': (w) => [
    {
      path: `/v1/contacts/${w.otherContact}/merge`,
      body: {
        merge_contact_id: w.contact,
        deal_pairs: [{ keep_deal_id: w.hidden.deal, merge_deal_id: w.open.deal }],
      },
    },
  ],
  'POST /v1/duplicates/not-duplicate': (w) => [
    {
      path: '/v1/duplicates/not-duplicate',
      body: { type: 'contact', a_id: w.contact, b_id: w.otherContact },
    },
  ],
  'POST /v1/organizations': () => [
    { path: '/v1/organizations', body: { name: 'ТОВ «Вигадка»' }, status: 201 },
  ],
  'PUT /v1/organizations/:id': (w) => [
    { path: `/v1/organizations/${w.organization}`, body: { name: 'Спільна' }, status: 200 },
  ],
  'PATCH /v1/organizations/:id': (w) => [
    { path: `/v1/organizations/${w.organization}`, body: { address: 'Київ' }, status: 200 },
  ],
  'DELETE /v1/organizations/:id': () => [
    { path: `/v1/organizations/${randomUUID()}`, status: 404 },
  ],
  'POST /v1/organizations/:id/restore': (w) => [
    { path: `/v1/organizations/${w.organization}/restore`, body: {} },
  ],
  'DELETE /v1/organizations/:id/permanent': (w) => [
    { path: `/v1/organizations/${w.organization}/permanent` },
  ],
  'POST /v1/pipelines': (w) => [
    { path: '/v1/pipelines', body: { name: 'Нова', code: `new${w.hidden.stage.slice(0, 6)}` } },
  ],
  'PUT /v1/pipelines/order': (w) => [
    { path: '/v1/pipelines/order', body: { ids: [w.open.pipeline, w.hidden.pipeline] } },
  ],
  'PUT /v1/pipelines/:id': (w) => [
    { path: `/v1/pipelines/${w.hidden.pipeline}`, body: { name: 'Інша' }, status: 404 },
  ],
  'PUT /v1/pipelines/:id/card-fields': (w) => [
    { path: `/v1/pipelines/${w.hidden.pipeline}/card-fields`, body: { fieldIds: [] }, status: 404 },
  ],
  'PUT /v1/pipelines/:id/required-fields': (w) => [
    {
      path: `/v1/pipelines/${w.hidden.pipeline}/required-fields`,
      body: { rules: [] },
      status: 404,
    },
    {
      path: `/v1/pipelines/${w.open.pipeline}/required-fields`,
      body: { rules: [{ field: 'amount', stageId: w.hidden.stage }] },
      status: 400,
    },
  ],
  'POST /v1/pipelines/:id/stages': (w) => [
    { path: `/v1/pipelines/${w.hidden.pipeline}/stages`, body: { name: 'Етап' }, status: 404 },
  ],
  'PUT /v1/pipelines/:id/stages/order': (w) => [
    {
      path: `/v1/pipelines/${w.hidden.pipeline}/stages/order`,
      body: { ids: [w.hidden.stage, w.hidden.otherStage] },
      status: 404,
    },
  ],
  'PUT /v1/pipelines/:id/stages/:stageId': (w) => [
    {
      path: `/v1/pipelines/${w.hidden.pipeline}/stages/${w.hidden.stage}`,
      body: { name: 'Інший' },
      status: 404,
    },
    {
      path: `/v1/pipelines/${w.open.pipeline}/stages/${w.hidden.stage}`,
      body: { name: 'Інший' },
      status: 404,
    },
  ],
  'DELETE /v1/pipelines/:id/stages/:stageId': (w) => [
    { path: `/v1/pipelines/${w.hidden.pipeline}/stages/${w.hidden.otherStage}`, status: 404 },
  ],
  'POST /v1/tasks': (w) => [
    {
      path: '/v1/tasks',
      body: { typeId: w.taskType, ownerId: w.manager, dealId: w.hidden.deal },
      status: 403,
    },
  ],
  'PATCH /v1/tasks/:id': (w) => [
    { path: `/v1/tasks/${w.hidden.task}`, body: { subject: 'Дзвінок', dealId: null }, status: 200 },
  ],
  'POST /v1/tasks/:id/complete': (w) => [
    { path: `/v1/tasks/${w.hidden.task}/complete`, body: {}, status: 200 },
  ],
  'POST /v1/tasks/:id/reopen': (w) => [
    { path: `/v1/tasks/${w.hidden.task}/reopen`, body: {}, status: 200 },
  ],
  // Порядок важен: удалённая задача возвращается следующим запросом.
  'DELETE /v1/tasks/:id': (w) => [{ path: `/v1/tasks/${w.hidden.task}`, status: 204 }],
  'POST /v1/tasks/:id/restore': (w) => [
    { path: `/v1/tasks/${w.hidden.task}/restore`, body: {}, status: 200 },
  ],
  'DELETE /v1/tasks/:id/permanent': (w) => [
    { path: `/v1/tasks/${w.hidden.task}/permanent`, status: 409 },
  ],
  'POST /v1/notifications/read': () => [{ path: '/v1/notifications/read', body: {}, status: 200 }],
  'PUT /v1/view-settings': (w) => [
    { path: '/v1/view-settings', body: { kanbanPipelineId: w.hidden.pipeline }, status: 400 },
  ],
  'PUT /v1/view-settings/columns/:list{deals|contacts|organizations|tasks}': () => [
    { path: '/v1/view-settings/columns/deals', body: { columns: ['title'] }, status: 200 },
  ],
  'POST /v1/fields': () => [{ path: '/v1/fields', body: {} }],
  'PUT /v1/fields/:id': (w) => [
    { path: `/v1/fields/${w.field}`, body: { nameUk: 'Бюджет' }, status: 200 },
  ],
  'POST /v1/intake-sources': (w) => [
    { path: '/v1/intake-sources', body: { name: 'Новий', pipelineId: w.hidden.pipeline } },
  ],
  'PATCH /v1/intake-sources/:id': (w) => [
    { path: `/v1/intake-sources/${w.hidden.source}`, body: { name: 'Інший' }, status: 404 },
    { path: `/v1/intake-sources/${w.open.source}`, body: { pipelineId: w.hidden.pipeline } },
  ],
  'POST /v1/intake-sources/:id/reissue-key': (w) => [
    { path: `/v1/intake-sources/${w.hidden.source}/reissue-key`, body: {}, status: 404 },
  ],
  'POST /v1/intake-sources/:id/disable': (w) => [
    { path: `/v1/intake-sources/${w.hidden.source}/disable`, body: {}, status: 404 },
  ],
  'POST /v1/intake-sources/:id/enable': (w) => [
    { path: `/v1/intake-sources/${w.hidden.source}/enable`, body: {}, status: 404 },
  ],
  // Последней: метка стирается, а стояла она и на скрытой сделке — ответ её не считает.
  'DELETE /v1/deal-labels/:id': (w) => [{ path: `/v1/deal-labels/${w.label}`, status: 200 }],
}

const CHECKED: Checks = { ...READS, ...WRITES }

describe('каждый маршрут отнесён к одному из списков', () => {
  it('маршрут с прямым чтением сделок не остаётся без проверки', () => {
    const app = createApp({ auth: {} as never, db: {} as never })
    const routes = [
      ...new Set(app.routes.filter((r) => r.method !== 'ALL').map((r) => `${r.method} ${r.path}`)),
    ]
    const listed = (route: string) => NO_DEALS.has(route) || Object.hasOwn(CHECKED, route)
    expect(
      routes.filter((route) => !listed(route)),
      'маршрута нет в списках: покажет ли он сделку закрытой воронки?',
    ).toEqual([])
    expect(
      [...NO_DEALS, ...Object.keys(CHECKED)].filter((route) => !routes.includes(route)),
      'маршрута больше нет в приложении',
    ).toEqual([])
    expect(Object.keys(CHECKED).filter((route) => NO_DEALS.has(route))).toEqual([])
  })
})

describe('воронка, закрытая роли, не видна ни в одном ответе', () => {
  let h: ApiHarness
  let app: Target
  let admin: SignedInUser
  /** Все права и охват «все», но одна воронка. */
  let chief: SignedInUser
  /** Роль менеджера с одной воронкой; ответственный за скрытые сделки. */
  let manager: SignedInUser
  let project: string
  let key: KeyClient
  let world: World
  let counter = 0

  const limited = (permissions: RolePermissions, pipelines: PipelineAccess) => ({
    ...permissions,
    pipelines,
  })
  const managerPermissions = () => {
    const template = ROLE_TEMPLATES.find((t) => t.key === 'manager')
    if (!template) throw new Error('нет шаблона менеджера')
    return structuredClone(template.permissions)
  }

  async function json<T>(answer: Response | Promise<Response>, status = 201): Promise<T> {
    const res = await answer
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const send = (user: SignedInUser, method: Method, path: string, body?: unknown) =>
    user.call(app, method, path, { project, ...(body === undefined ? {} : { body }) })
  const create = <T = { id: string }>(path: string, body: unknown, status = 201) =>
    json<T>(send(admin, 'POST', path, body), status)

  async function memberWith(user: SignedInUser, permissions: RolePermissions) {
    const roleId = await createRole(h, project, permissions)
    await h.owner
      .insertInto('project_member')
      .values({ project_id: project, user_id: user.id, role_id: roleId })
      .execute()
  }

  /** Скрытая сделка со всем, что к ней бывает привязано; всё — с приметами. */
  async function hiddenDeal(
    w: Omit<World, 'hidden' | 'undo' | 'merge' | 'filter'>,
    place: World['hidden'],
  ) {
    const n = ++counter
    const deal = await create('/v1/deals', {
      title: `${SECRET} ${n}`,
      pipelineId: place.pipeline,
      stageId: place.stage,
      contactId: w.contact,
      organizationId: w.organization,
      amount: SECRET_AMOUNT,
      ownerId: w.manager,
      labelIds: [w.label],
    })
    const note = await create(`/v1/deals/${deal.id}/notes`, { text: `${SECRET}: нотатка` })
    const file = await create(`/v1/deals/${deal.id}/files/link`, {
      name: `${SECRET}.pdf`,
      url: 'https://example.com/a.pdf',
    })
    const line = await h.owner
      .insertInto('deal_product')
      .values({
        project_id: project,
        deal_id: deal.id,
        product_id: w.product,
        quantity: '1',
        unit_price: String(SECRET_AMOUNT),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const registration = await h.owner
      .insertInto('registration')
      .values({
        project_id: project,
        intake_source_id: place.source,
        event_id: `evt-hidden-${n}`,
        contact_id: w.contact,
        deal_id: deal.id,
        form: SECRET,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await h.owner
      .insertInto('notification')
      .values({
        project_id: project,
        user_id: w.manager,
        kind: 'repeat_registration',
        registration_id: registration.id,
      })
      .execute()
    return {
      deal: deal.id,
      note: note.id,
      file: file.id,
      line: line.id,
      registration: registration.id,
    }
  }

  /** Доставка адресу каждого события сделки `dealId`: их пишет фоновая задача, в тесте её нет. */
  const deliver = (endpointId: string, dealId: string) =>
    h.owner
      .insertInto('webhook_delivery')
      .columns(['project_id', 'event_id', 'endpoint_id', 'state', 'succeeded_at'])
      .expression(
        h.owner
          .selectFrom('webhook_event as e')
          .where('e.entity_id', '=', dealId)
          .select([
            'e.project_id',
            'e.id',
            sql<string>`${endpointId}::uuid`.as('endpoint_id'),
            sql<string>`'succeeded'`.as('state'),
            sql<Date>`now()`.as('succeeded_at'),
          ]),
      )
      .execute()

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_pipeline_access')
    app = createApp({
      auth: h.auth,
      db: h.appDb,
      bulk: {
        actions: new Map([...DEAL_BULK_REGISTRY, [MEMBER_TRANSFER_ACTION, transferMemberRecords]]),
        enqueue: async () => {},
      },
    })
    admin = await h.signIn('owner')
    chief = await h.signIn()
    manager = await h.signIn()
    await newWorld()
  })

  /** Проект с открытой и закрытой воронкой; дальше запросы идут в него. */
  async function newWorld() {
    project = (await h.createProject(admin, 'Воронки ролей')).id

    async function pipeline(name: string, stages: string[]) {
      const { id } = await create('/v1/pipelines', { name, code: `pa${++counter}` })
      const ids: string[] = []
      for (const stage of stages) {
        ids.push((await create(`/v1/pipelines/${id}/stages`, { name: stage })).id)
      }
      return { id, stages: ids }
    }
    const open = await pipeline('Відкрита', ['Перший', 'Другий'])
    const closed = await pipeline(`${SECRET} воронка`, [`${SECRET} етап`, `${SECRET} етап 2`])
    // Правило закрытого этапа: журнал и отказы его не называют.
    await json(
      send(admin, 'PUT', `/v1/pipelines/${closed.id}/required-fields`, {
        rules: [{ field: 'contactEmail', stageId: closed.stages[1] }],
      }),
      200,
    )
    await memberWith(chief, limited(fullPermissions(), [open.id]))
    await memberWith(manager, limited(managerPermissions(), [open.id]))

    const source = async (name: string, pipelineId: string) =>
      (await create<IntakeSourceWithKey>('/v1/intake-sources', { name, pipelineId })).source.id
    const contact = await create('/v1/contacts', {
      firstName: 'Спільний',
      phones: ['+380700000001'],
      ownerId: manager.id,
    })
    const taskType = await h.owner
      .selectFrom('task_type')
      .select('id')
      .where('project_id', '=', project)
      .executeTakeFirstOrThrow()
    const group = await create('/v1/field-groups', {
      entity: 'deal',
      nameUk: 'Група',
      nameRu: 'Группа',
    })
    const field = await create('/v1/fields', {
      groupId: group.id,
      type: 'text',
      nameUk: 'Бюджет',
      nameRu: 'Бюджет',
      pipelines: [open.id, closed.id],
    })
    const endpoint = await h.owner
      .insertInto('webhook_endpoint')
      .values({
        project_id: project,
        url: 'https://hooks.example.com/hook',
        description: null,
        event_types: ['deal.created'],
        secret_encrypted: 'v1.test',
        previous_secret_encrypted: null,
        previous_secret_expires_at: null,
        disabled_reason: null,
        disabled_at: null,
        failing_since: null,
        last_failure_at: null,
        last_success_at: null,
        created_by: admin.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    key = await createApiKey(h, admin, project, await createRole(h, project, fullPermissions()))
    const base = {
      contact: contact.id,
      otherContact: (await create('/v1/contacts', { firstName: 'Інший', ownerId: manager.id })).id,
      organization: (await create('/v1/organizations', { name: 'Спільна' })).id,
      product: (await create('/v1/products', { name: 'Курс' })).id,
      label: (await create('/v1/deal-labels', { name: 'Гаряча', color: 'red' })).id,
      field: field.id,
      taskType: taskType.id,
      endpoint: endpoint.id,
      apiKey: key.id,
      manager: manager.id,
      open: {
        pipeline: open.id,
        stage: open.stages[0] ?? '',
        deal: '',
        task: '',
        source: await source('Відкритий', open.id),
      },
    }
    const openDeal = await create('/v1/deals', {
      title: 'Відома угода',
      pipelineId: open.id,
      contactId: contact.id,
      ownerId: manager.id,
      amount: 100,
      labelIds: [base.label],
    })
    base.open.deal = openDeal.id
    base.open.task = (
      await create('/v1/tasks', {
        typeId: taskType.id,
        ownerId: manager.id,
        dealId: openDeal.id,
        startDate: '2030-01-10',
      })
    ).id
    const place: World['hidden'] = {
      pipeline: closed.id,
      stage: closed.stages[0] ?? '',
      otherStage: closed.stages[1] ?? '',
      source: await source(`${SECRET} джерело`, closed.id),
      deal: '',
      trashed: '',
      task: '',
      note: '',
      file: '',
      line: '',
      registration: '',
    }
    const trashed = await hiddenDeal(base, place)
    expect((await send(admin, 'DELETE', `/v1/deals/${trashed.deal}`)).status).toBe(204)
    const hidden = { ...place, ...(await hiddenDeal(base, place)), trashed: trashed.deal }
    hidden.task = (
      await create('/v1/tasks', {
        typeId: taskType.id,
        subject: 'Подзвонити',
        ownerId: manager.id,
        dealId: hidden.deal,
        startDate: '2030-01-11',
      })
    ).id
    for (const deal of [openDeal.id, hidden.deal]) await deliver(endpoint.id, deal)
    // Правка скрытой сделки ключом API: её видят отмена изменений ключа и журнал.
    const byKey = await key.call(app, 'PATCH', `/v1/deals/${hidden.deal}`, {
      body: { amount: SECRET_AMOUNT + 1 },
    })
    expect(byKey.status).toBe(200)
    // Отчёт отмены, где скрытая сделка вернулась, а открытая и слияние ссылаются на неё: операция —
    // того, кто смотрит.
    const merge = await h.owner
      .insertInto('merge_record')
      .values({
        project_id: project,
        entity_type: 'deal',
        survivor_id: openDeal.id,
        merged_id: hidden.deal,
        merged_by: admin.id,
        undo_until: new Date(Date.now() + 86_400_000),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const undo = await undoReport(chief.id, hidden.deal, openDeal.id, merge.id)
    // Открытая сделка ссылается на скрытую всеми связями «сделка → сделка».
    await h.owner
      .insertInto('change_log')
      .values(
        ['copiedFromDealId', 'upsellOfDealId', 'mergedDealId', 'mergedIntoId'].map((name) => ({
          project_id: project,
          entity_type: 'deal',
          entity_id: openDeal.id,
          actor_id: admin.id,
          field: name,
          before: JSON.stringify(null),
          after: JSON.stringify(hidden.deal),
        })),
      )
      .execute()
    // Общий фильтр администратора: условия называют закрытую воронку, её этап и сделку.
    const filter = await create('/v1/filters', {
      type: 'deals',
      name: 'Спільний',
      visibility: 'project',
      conditions: {
        or: [
          { field: 'pipeline', op: 'in', value: [open.id, closed.id] },
          { field: 'stage', op: 'eq', value: hidden.stage },
          { field: 'stageEntered', op: 'eq', value: { stage: hidden.otherStage } },
        ],
      },
    })
    world = { ...base, hidden, undo, merge: merge.id, filter: filter.id }
  }

  /** Ещё скрытые сделки со всем, что к ним привязано: ответы роли от них не меняются. */
  async function addHidden() {
    const more = await hiddenDeal(world, world.hidden)
    await create('/v1/deals', {
      title: `${SECRET} у черзі`,
      pipelineId: world.hidden.pipeline,
      contactId: world.contact,
      ownerId: null,
    })
    await deliver(world.endpoint, more.deal)
    const byKey = await key.call(app, 'PATCH', `/v1/deals/${more.deal}`, { body: { amount: 5 } })
    expect(byKey.status).toBe(200)
  }

  /**
   * Отмена от имени `actorId`: сделка `dealId` вернулась, `mergedId` слита в неё; в разделе слияний —
   * слияние `mergeId` в `mergedId`.
   */
  async function undoReport(
    actorId: string,
    dealId: string,
    mergedId: string,
    mergeId: string,
  ): Promise<string> {
    const job = await h.owner
      .insertInto('bulk_job')
      .values({
        project_id: project,
        initiator_id: actorId,
        action: 'history.undo',
        selection: JSON.stringify({ ids: [`deal:${dealId}`] }),
        params: '{}',
        status: 'done',
        total: 2,
        processed: 2,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const undo = await h.owner
      .insertInto('history_operation')
      .values({
        id: randomUUID(),
        project_id: project,
        kind: 'undo',
        actor_id: actorId,
        bulk_job_id: job.id,
        undo_api_key_id: key.id,
        undo_from: new Date(Date.now() - 86_400_000),
        undo_to: new Date(),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await h.owner
      .insertInto('history_undo_item')
      .values({
        project_id: project,
        undo_id: undo.id,
        entity_type: 'deal',
        entity_id: dealId,
        field: 'amount',
        outcome: 'reverted',
      })
      .execute()
    await h.owner
      .insertInto('history_undo_item')
      .values(
        [
          { entity_type: 'deal', entity_id: mergedId, merged_into_id: dealId },
          { entity_type: 'merge', entity_id: mergeId, merged_into_id: mergedId },
        ].map((row) => ({
          ...row,
          project_id: project,
          undo_id: undo.id,
          field: null,
          outcome: 'skipped' as const,
          reason: 'MERGED',
        })),
      )
      .execute()
    return undo.id
  }

  afterAll(async () => {
    await h?.stop()
  })

  /** Приметы закрытой воронки и её сделок; сумма — и строкой с копейками, и числом. */
  function marks(): Record<string, string> {
    const { hidden } = world
    return {
      название: SECRET,
      сумма: String(SECRET_AMOUNT),
      'сумма после правки': String(SECRET_AMOUNT + 1),
      сделка: hidden.deal,
      'сделка в корзине': hidden.trashed,
      воронка: hidden.pipeline,
      этап: hidden.stage,
      'второй этап': hidden.otherStage,
      заметка: hidden.note,
      файл: hidden.file,
      'строка товара': hidden.line,
      заявка: hidden.registration,
      источник: hidden.source,
      слияние: world.merge,
    }
  }

  /** Приметы в ответе, кроме тех, что назвал сам запрос. */
  function leaks(request: string, answer: string): string[] {
    const asked = decodeURIComponent(request.replaceAll('+', ' '))
    return Object.entries(marks())
      .filter(([, mark]) => answer.includes(mark) && !asked.includes(mark))
      .map(([name]) => name)
  }

  async function probe(user: SignedInUser, checks: Checks, strict: boolean) {
    const found: unknown[] = []
    const answers = new Map<string, string>()
    for (const [route, probes] of Object.entries(checks)) {
      const method = route.slice(0, route.indexOf(' ')) as Method
      for (const { path, body, status } of probes(world)) {
        const res = await send(user, method, path, body)
        const text = await res.text()
        const sent = body === undefined ? '' : ` ${JSON.stringify(body)}`
        answers.set(`${method} ${path}${sent}`, `${res.status} ${text}`)
        const seen = leaks(`${path} ${JSON.stringify(body ?? null)}`, text)
        if (seen.length > 0) found.push({ route, path, leaks: seen, text: text.slice(0, 400) })
        if (res.status >= 500 || (strict && status !== undefined && res.status !== status)) {
          found.push({
            route,
            path,
            status: res.status,
            expected: status,
            text: text.slice(0, 400),
          })
        }
      }
    }
    return { found, answers }
  }

  it('проверка не пустая: администратор те же приметы видит', async () => {
    const seen = async (path: string) => leaks(path, await (await send(admin, 'GET', path)).text())
    expect(await seen(`/v1/deals${query(all)}`)).toEqual(
      expect.arrayContaining(['название', 'сделка', 'воронка', 'этап']),
    )
    for (const path of [
      '/v1/pipelines',
      '/v1/trash?type=deal',
      '/v1/intake-sources',
      '/v1/registrations',
      '/v1/deals/export.csv?status=any',
      `/v1/tasks/${world.hidden.task}`,
      `/v1/fields/${world.field}`,
      `/v1/history/undos/${world.undo}`,
      `/v1/filters/${world.filter}`,
      `/v1/deals/${world.open.deal}/timeline`,
      '/audit?limit=100',
      `/v1/webhook-endpoints/${world.endpoint}/deliveries`,
    ]) {
      expect([path, (await seen(path)).length > 0]).toEqual([path, true])
    }
    const finished = async (user: SignedInUser) => {
      const list = await json<{ deliveries24h: { finished: number } }[]>(
        send(user, 'GET', '/v1/webhook-endpoints'),
        200,
      )
      return list[0]?.deliveries24h.finished ?? 0
    }
    const shown = await finished(chief)
    expect(shown).toBeGreaterThan(0)
    expect(await finished(admin)).toBeGreaterThan(shown)
  })

  it('лента открытой сделки: ни имени человека другого проекта, ни ссылки на скрытую сделку', async () => {
    const stranger = `stranger-${randomUUID()}`
    await sql`
      insert into "user" (id, name, email)
      values (${stranger}, 'Людина іншого проєкту', ${`${stranger}@example.test`})
    `.execute(h.owner)
    const deal = world.open.deal
    const file = await create(`/v1/deals/${deal}/files/link`, {
      name: 'Переїхав.pdf',
      url: 'https://example.com/b.pdf',
    })
    await h.owner
      .updateTable('file')
      .set({ author_id: stranger })
      .where('id', '=', file.id)
      .execute()
    await h.owner
      .insertInto('change_log')
      .values(
        [
          { field: 'title', after: 'Переїхала' },
          { field: 'mergedDealId', after: world.hidden.deal },
        ].map(({ field, after }) => ({
          project_id: project,
          entity_type: 'deal',
          entity_id: deal,
          actor_id: stranger,
          field,
          before: JSON.stringify(null),
          after: JSON.stringify(after),
        })),
      )
      .execute()
    /** Строки этого человека в ленте: что показано и чьим именем подписано. */
    const shown = async (user: SignedInUser) => {
      const path = `/v1/deals/${deal}/timeline?limit=100`
      const page = await json<{
        data: {
          kind: string
          actorId: string | null
          actorName: string | null
          change?: { field: string }
        }[]
      }>(send(user, 'GET', path), 200)
      return page.data
        .filter((row) => row.actorId === stranger)
        .map((row) => [row.change?.field ?? row.kind, row.actorName])
        .sort()
    }
    const open = [
      ['file', null],
      ['title', null],
    ]
    expect(await shown(admin)).toEqual([open[0], ['mergedDealId', null], open[1]])
    expect(await shown(chief)).toEqual(open)
    expect(await shown(manager)).toEqual(open)
  })

  it('чтение: примет нет, прямая ссылка — 404; ещё скрытые сделки не меняют ни одного ответа', async () => {
    const both = async () => ({
      chief: await probe(chief, READS, true),
      manager: await probe(manager, READS, false),
    })
    const before = await both()
    expect(before.chief.found).toEqual([])
    expect(before.manager.found).toEqual([])

    await addHidden()

    const after = await both()
    for (const who of ['chief', 'manager'] as const) {
      expect(after[who].found).toEqual([])
      const changed = [...after[who].answers].flatMap(([request, answer]) => {
        const old = before[who].answers.get(request)
        // Маршруты со случайным id сравнивать не с чем.
        if (request === `GET ${AUDIT}`) return []
        return old === undefined || old === answer ? [] : [{ request, old, answer }]
      })
      expect(changed).toEqual([])
    }
  })

  /** Ответ без того, чем отличаются два одинаковых проекта: id, время и коды воронок. */
  const shape = (text: string) =>
    text
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'id')
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z?/g, 'час')
      .replace(/\b(pa\d+|new[0-9a-f]{6})\b/g, 'код')

  /** Все действия двумя ролями в новом проекте; `more` — в нём ещё и скрытые сделки addHidden. */
  async function actions(more: boolean) {
    await newWorld()
    if (more) await addHidden()
    const rows = () =>
      h.owner
        .selectFrom('deal')
        .selectAll()
        .where('project_id', '=', project)
        .where('pipeline_id', '=', world.hidden.pipeline)
        .orderBy('id')
        .execute()
    const before = await rows()
    // Метку стирает последний запрос главной роли, поэтому менеджер — первым.
    const byManager = await probe(manager, WRITES, false)
    const byChief = await probe(chief, WRITES, true)
    expect(byManager.found).toEqual([])
    expect(byChief.found).toEqual([])
    const after = await rows()
    // «Виконано» у задачи сдвигает время обновления её сделки — это задача исполнителя.
    const withoutTouch = (deals: typeof before) =>
      deals.map((deal) => ({ ...deal, updated_at: null }))
    expect(withoutTouch(after)).toEqual(withoutTouch(before))
    return [byManager, byChief].map(({ answers }) =>
      [...answers].map(([request, answer]) => [shape(request), shape(answer)]),
    )
  }

  it('действия: скрытую сделку не меняют и не называют; ещё скрытые сделки не меняют ни одного ответа', async () => {
    const before = await actions(false)
    expect(before.flat().length).toBeGreaterThan(100)
    expect(await actions(true)).toEqual(before)
  }, 180_000)
})
