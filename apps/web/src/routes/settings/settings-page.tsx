import type { ProjectAccess } from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { type ReactNode, useId } from 'react'
import { useTranslation } from 'react-i18next'
import {
  projectQueryKey,
  useCurrentProject,
  useProjectCode,
} from '../../components/project-switcher/current-project.tsx'
import { fieldsSettingsAllowed } from './fields/fields-data.ts'
import { labelsSettingsAllowed } from './labels-page.tsx'
import { RightsFailed, useSectionRights } from './section-rights.tsx'
import { visibleValueLists } from './value-lists-page.tsx'
import './settings.css'

// Настройки проекта: роли, пользователи, команды, журнал действий, история операций (тикет
// crm-history/07), воронки, причины проигрыша, метки сделок (тикет crm-pipedrive-look/25), типы
// задач (тикет crm-tasks/02), списки значений (crm-tasks/19), валюты (crm-build/38), товары, поля, ключи API, вебхуки и
// источники регистраций; остальные подразделы придут со своими тикетами.
// Плитка видна, если пользователь может открыть раздел (тикет crm-pipedrive-look/72): условие — то
// же право, что проверяет маршрут чтения раздела в apps/api; права — `GET /project/access`.
// «Історія операцій» открыта каждому участнику: сервер отдаёт ему его собственные операции.
// Разделы — плитками со значком и описанием по всей ширине (тикет crm-pipedrive-look/64).
// Описание — не часть имени ссылки, а её описание (aria-describedby): имя остаётся названием
// раздела.
// Пункт «Синхронізація з Pipedrive» (тикет crm-pipedrive-sync/21) — только администратору проекта
// (`isAdmin`); экран и API проверяют это сами.
export function SettingsPage({
  access,
  isAdmin,
}: {
  access: (projectId: string) => Promise<ProjectAccess>
  /** Администратор ли пользователь в проекте: пункт синхронизации — только ему. */
  isAdmin: (projectId: string) => Promise<boolean>
}) {
  const { t } = useTranslation('settings')
  const { t: tAudit } = useTranslation('audit')
  const { t: tLists } = useTranslation('lists')
  const { t: tFields } = useTranslation('fields-settings')
  const { t: tSources } = useTranslation('intake-sources')
  const code = useProjectCode()
  const projectId = useCurrentProject().current?.id ?? ''
  const rights = useSectionRights(projectId, access)
  const fieldsAllowed = rights.permissions ? fieldsSettingsAllowed(rights.permissions) : false
  const labelsAllowed = rights.permissions ? labelsSettingsAllowed(rights.permissions) : false
  const integrationsAllowed = rights.can('integrations', 'view')
  // Воронки и причины проигрыша читает каждый, кто видит сделки: без права менять — без кнопок.
  const dealsAllowed = rights.can('deals', 'view')
  // На экране причин — ещё и настройка проекта «Вимагати причину програшу» (тикет crm-deals/25).
  const lostReasonsAllowed = dealsAllowed || rights.has('project_settings')
  // Проба администратора читает участников и роли (право «пользователи и роли»): без этого права
  // пользователь точно не администратор — пробы нет, и нет лишних запросов с ответом 403.
  const usersAllowed = rights.can('users_roles', 'view')
  const admin = useQuery({
    queryKey: projectQueryKey(projectId, 'api-keys-admin'),
    queryFn: () => isAdmin(projectId),
    retry: false,
    enabled: projectId !== '' && usersAllowed,
  })

  return (
    <section>
      <h1>{t('title')}</h1>
      <RightsFailed rights={rights} />
      <nav aria-label={t('sectionsLabel')}>
        <ul className="settings-index">
          {usersAllowed && (
            <Tile
              icon={<RolesIcon />}
              text={t('index.roles')}
              link={(describedBy) => (
                <Link to="/p/$code/settings/roles" params={{ code }} aria-describedby={describedBy}>
                  {t('roles.title')}
                </Link>
              )}
            />
          )}
          {rights.has('project_settings') && (
            <Tile
              icon={<AuditIcon />}
              text={t('index.audit')}
              link={(describedBy) => (
                <Link to="/p/$code/settings/audit" params={{ code }} aria-describedby={describedBy}>
                  {tAudit('title')}
                </Link>
              )}
            />
          )}
          <Tile
            icon={<HistoryIcon />}
            text={t('index.history')}
            link={(describedBy) => (
              <Link to="/p/$code/settings/history" params={{ code }} aria-describedby={describedBy}>
                {t('operationsHistory')}
              </Link>
            )}
          />
          {usersAllowed && (
            <Tile
              icon={<UsersIcon />}
              text={t('index.users')}
              link={(describedBy) => (
                <Link to="/p/$code/settings/users" params={{ code }} aria-describedby={describedBy}>
                  {t('members.title')}
                </Link>
              )}
            />
          )}
          {usersAllowed && (
            <Tile
              icon={<TeamsIcon />}
              text={t('index.teams')}
              link={(describedBy) => (
                <Link to="/p/$code/settings/teams" params={{ code }} aria-describedby={describedBy}>
                  {t('teams.title')}
                </Link>
              )}
            />
          )}
          {dealsAllowed && (
            <Tile
              icon={<PipelinesIcon />}
              text={t('index.pipelines')}
              link={(describedBy) => (
                <Link
                  to="/p/$code/settings/pipelines"
                  params={{ code }}
                  aria-describedby={describedBy}
                >
                  {t('pipelines.title')}
                </Link>
              )}
            />
          )}
          {lostReasonsAllowed && (
            <Tile
              icon={<LostReasonsIcon />}
              text={t('index.lostReasons')}
              link={(describedBy) => (
                <Link
                  to="/p/$code/settings/lost-reasons"
                  params={{ code }}
                  aria-describedby={describedBy}
                >
                  {t('lostReasons.title')}
                </Link>
              )}
            />
          )}
          {labelsAllowed && (
            <Tile
              icon={<LabelsIcon />}
              text={t('index.labels')}
              link={(describedBy) => (
                <Link
                  to="/p/$code/settings/labels"
                  params={{ code }}
                  aria-describedby={describedBy}
                >
                  {t('labels.title')}
                </Link>
              )}
            />
          )}
          {rights.can('tasks', 'view') && (
            <Tile
              icon={<TaskTypesIcon />}
              text={t('index.taskTypes')}
              link={(describedBy) => (
                <Link
                  to="/p/$code/settings/task-types"
                  params={{ code }}
                  aria-describedby={describedBy}
                >
                  {t('taskTypes.title')}
                </Link>
              )}
            />
          )}
          {visibleValueLists(rights).length > 0 && (
            <Tile
              icon={<ValueListsIcon />}
              text={t('index.valueLists')}
              link={(describedBy) => (
                <Link
                  to="/p/$code/settings/value-lists"
                  params={{ code }}
                  aria-describedby={describedBy}
                >
                  {t('valueLists.title')}
                </Link>
              )}
            />
          )}
          {rights.has('project_settings') && (
            <Tile
              icon={<CurrenciesIcon />}
              text={t('index.currencies')}
              link={(describedBy) => (
                <Link
                  to="/p/$code/settings/currencies"
                  params={{ code }}
                  aria-describedby={describedBy}
                >
                  {t('currencies.title')}
                </Link>
              )}
            />
          )}
          {rights.can('products', 'view') && (
            <Tile
              icon={<ProductsIcon />}
              text={t('index.products')}
              link={(describedBy) => (
                <Link
                  to="/p/$code/settings/products"
                  params={{ code }}
                  aria-describedby={describedBy}
                >
                  {t('products.title')}
                </Link>
              )}
            />
          )}
          {integrationsAllowed && (
            <Tile
              icon={<ApiKeysIcon />}
              text={t('index.apiKeys')}
              link={(describedBy) => (
                <Link
                  to="/p/$code/settings/api-keys"
                  params={{ code }}
                  aria-describedby={describedBy}
                >
                  {t('apiKeys.title')}
                </Link>
              )}
            />
          )}
          {integrationsAllowed && (
            <Tile
              icon={<WebhooksIcon />}
              text={t('index.webhooks')}
              link={(describedBy) => (
                <Link
                  to="/p/$code/settings/webhooks"
                  params={{ code }}
                  aria-describedby={describedBy}
                >
                  {t('webhooks.title')}
                </Link>
              )}
            />
          )}
          {integrationsAllowed && (
            <Tile
              icon={<IntakeSourcesIcon />}
              text={t('index.intakeSources')}
              link={(describedBy) => (
                <Link
                  to="/p/$code/settings/intake-sources"
                  params={{ code }}
                  aria-describedby={describedBy}
                >
                  {tSources('title')}
                </Link>
              )}
            />
          )}
          {fieldsAllowed && (
            <Tile
              icon={<FieldsIcon />}
              text={t('index.fields')}
              link={(describedBy) => (
                <Link
                  to="/p/$code/settings/fields"
                  params={{ code }}
                  aria-describedby={describedBy}
                >
                  {tFields('title')}
                </Link>
              )}
            />
          )}
          {admin.data === true && (
            <Tile
              icon={<SyncIcon />}
              text={t('index.pipedriveSync')}
              link={(describedBy) => (
                <Link
                  to="/p/$code/settings/pipedrive-sync"
                  params={{ code }}
                  aria-describedby={describedBy}
                >
                  {t('pipedriveSync.title')}
                </Link>
              )}
            />
          )}
          {rights.can('trash', 'view') && (
            <Tile
              icon={<TrashIcon />}
              text={t('index.trash')}
              link={(describedBy) => (
                <Link to="/p/$code/settings/trash" params={{ code }} aria-describedby={describedBy}>
                  {tLists('trash.title')}
                </Link>
              )}
            />
          )}
        </ul>
      </nav>
    </section>
  )
}

/**
 * Плитка раздела: значок, название-ссылка и описание под ним. Нажимается вся плитка — ссылка
 * растянута на неё (settings.css), но в имя ссылки входит только название.
 */
function Tile({
  icon,
  text,
  link,
}: {
  icon: ReactNode
  text: string
  link: (describedBy: string) => ReactNode
}) {
  const id = useId()
  return (
    <li className="settings-index__tile">
      <span className="settings-index__icon">{icon}</span>
      <span className="settings-index__body">
        {link(id)}
        <span id={id} className="settings-index__text">
          {text}
        </span>
      </span>
    </li>
  )
}

// Значки плиток — свои inline SVG по правилам дизайн-системы (docs/design/actum-design-system.md,
// «Иконки интерфейса»: сетка 16, обводка 1.5, цвет текста), как значки левой панели. Декоративные:
// имя раздела — подпись ссылки.

function TileIcon({ children }: { children: ReactNode }) {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  )
}

/** «Ролі та права»: щит. */
function RolesIcon() {
  return (
    <TileIcon>
      <path d="M8 1.75 2.75 3.6v3.9c0 3 2.15 5.3 5.25 6.75 3.1-1.45 5.25-3.75 5.25-6.75V3.6z" />
      <path d="m5.75 8 1.6 1.6 2.9-3.1" />
    </TileIcon>
  )
}

/** «Журнал дій»: лист со строками. */
function AuditIcon() {
  return (
    <TileIcon>
      <rect x="3" y="1.75" width="10" height="12.5" rx="1.6" />
      <path d="M5.5 5.25h5M5.5 8h5M5.5 10.75h3" />
    </TileIcon>
  )
}

/** «Історія операцій»: часы со стрелкой назад. */
function HistoryIcon() {
  return (
    <TileIcon>
      <path d="M2.4 6.25A5.75 5.75 0 1 1 2.25 8" />
      <path d="M2.25 3.25v3h3M8 5v3.25l2.25 1.5" />
    </TileIcon>
  )
}

/** «Користувачі»: человек. */
function UsersIcon() {
  return (
    <TileIcon>
      <circle cx="8" cy="5.25" r="2.75" />
      <path d="M2.75 14c.6-2.6 2.6-4.25 5.25-4.25s4.65 1.65 5.25 4.25" />
    </TileIcon>
  )
}

/** «Команди»: два человека. */
function TeamsIcon() {
  return (
    <TileIcon>
      <circle cx="6" cy="5.5" r="2.25" />
      <path d="M1.75 13.5c.5-2.2 2.1-3.5 4.25-3.5s3.75 1.3 4.25 3.5" />
      <path d="M10.25 3.4a2.25 2.25 0 0 1 0 4.2M11.75 10.2c1.3.5 2.15 1.6 2.5 3.3" />
    </TileIcon>
  )
}

/** «Воронки»: воронка. */
function PipelinesIcon() {
  return (
    <TileIcon>
      <path d="M2 2.75h12L9.5 8.5v4.25l-3 1.5V8.5z" />
    </TileIcon>
  )
}

/** «Причини програшу»: перечёркнутый круг. */
function LostReasonsIcon() {
  return (
    <TileIcon>
      <circle cx="8" cy="8" r="6.25" />
      <path d="m3.6 3.6 8.8 8.8" />
    </TileIcon>
  )
}

/** «Мітки»: ярлык. */
function LabelsIcon() {
  return (
    <TileIcon>
      <path d="M1.75 2.75v4.6l6.9 6.9 5.6-5.6-6.9-6.9h-4.6z" />
      <circle cx="5" cy="5" r="1" />
    </TileIcon>
  )
}

/** «Типи задач»: флажок с галочкой. */
function TaskTypesIcon() {
  return (
    <TileIcon>
      <rect x="2.25" y="2.25" width="11.5" height="11.5" rx="2" />
      <path d="m5.25 8.25 1.9 1.9 3.6-4" />
    </TileIcon>
  )
}

/** «Списки значень»: список с точками. */
function ValueListsIcon() {
  return (
    <TileIcon>
      <path d="M6 4h7.5M6 8h7.5M6 12h7.5M2.75 4h.01M2.75 8h.01M2.75 12h.01" />
    </TileIcon>
  )
}

/** «Валюти»: монета со знаком евро. */
function CurrenciesIcon() {
  return (
    <TileIcon>
      <circle cx="8" cy="8" r="6.25" />
      <path d="M10.5 5.6a3 3 0 1 0 0 4.8M4.75 7.25h4M4.75 8.75h4" />
    </TileIcon>
  )
}

/** «Товари»: коробка. */
function ProductsIcon() {
  return (
    <TileIcon>
      <path d="M8 1.75 13.75 4.6v6.8L8 14.25 2.25 11.4V4.6z" />
      <path d="M2.25 4.6 8 7.45l5.75-2.85M8 7.45v6.8" />
    </TileIcon>
  )
}

/** «Ключі API»: ключ. */
function ApiKeysIcon() {
  return (
    <TileIcon>
      <circle cx="5.25" cy="10.75" r="3" />
      <path d="m7.4 8.6 6.1-6.1M11.25 4.75l1.75 1.75M9.75 6.25l1.25 1.25" />
    </TileIcon>
  )
}

/** «Вебхуки»: стрелки обмена. */
function WebhooksIcon() {
  return (
    <TileIcon>
      <path d="M2.75 5.25h10.5M10.25 2.25l3 3-3 3M13.25 10.75H2.75M5.75 7.75l-3 3 3 3" />
    </TileIcon>
  )
}

/** «Джерела»: лоток входящих. */
function IntakeSourcesIcon() {
  return (
    <TileIcon>
      <path d="M2.25 9.25h3.25l1 1.75h3l1-1.75h3.25" />
      <path d="M3.9 3.25h8.2l1.65 6v3.5a1 1 0 0 1-1 1H3.25a1 1 0 0 1-1-1v-3.5z" />
    </TileIcon>
  )
}

/** «Поля»: поле ввода с курсором. */
function FieldsIcon() {
  return (
    <TileIcon>
      <rect x="1.75" y="4.25" width="12.5" height="7.5" rx="1.6" />
      <path d="M5 6.5v3M4.25 6.5h1.5M4.25 9.5h1.5" />
    </TileIcon>
  )
}

/** «Синхронізація з Pipedrive»: две стрелки по кругу. */
function SyncIcon() {
  return (
    <TileIcon>
      <path d="M13.25 6.5A5.5 5.5 0 0 0 3.1 5M2.75 9.5a5.5 5.5 0 0 0 10.15 1.5" />
      <path d="M3 2.25V5h2.75M13 13.75V11h-2.75" />
    </TileIcon>
  )
}

/** «Кошик»: корзина. */
function TrashIcon() {
  return (
    <TileIcon>
      <path d="M2.75 4.25h10.5M6.25 4.25V2.75h3.5v1.5M4.25 4.25l.6 8.6c.05.7.6 1.15 1.25 1.15h3.8c.65 0 1.2-.45 1.25-1.15l.6-8.6" />
    </TileIcon>
  )
}
