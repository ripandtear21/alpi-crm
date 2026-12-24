import { MAX_JOB_TITLE_LENGTH } from '@alpi/shared'
import { z } from '@hono/zod-openapi'
import { requirePermission } from '../middleware/permissions.ts'
import {
  IdSchema,
  IsoTimeSchema,
  jsonBody,
  jsonContent,
  keyRoute,
  PageQuerySchema,
  pageSchema,
  pathParams,
} from '../openapi/openapi.ts'
import { listValueCode } from '../value-lists/openapi.ts'
import { DEALS_CHOICES } from './dependents.ts'

// Контакты и организации, открытые ключу API (тикет crm-api/04), в описании OpenAPI. Как у
// сделок (deals/openapi.ts): каждый маршрут — keyRoute, те же маршруты обслуживают и сессию
// apps/web, схема ловит форму и типы, а последнее слово — за разбором тела в contacts.ts и
// organizations.ts (тот же код ответа: 400 INVALID_CONTACT / INVALID_ORGANIZATION с путём).
// Корзина (тикет crm-integrations-api/30): убрать и вернуть; окончательного удаления у ключа нет.
// Прежнее «удаления через API нет» — отменено 2026-12-24, 13.0.5, тикет crm-integrations-api/30.
// Примеры — только выдуманные данные.

const EXAMPLE_IDS = {
  contact: '2e7c9a4b-5f1d-4c8e-a3b6-8d0f1e2c7a95',
  organization: '8c4f1b6e-3a7d-4e2b-b9c5-0a6d2f8e1c37',
  owner: 'Xq7tR2mK9vLp4sWb',
  deal: '3f6b2c1e-8a4d-4e7f-9b21-5c0d7e9a1b42',
} as const

const CONTACT_EXAMPLE = {
  id: EXAMPLE_IDS.contact,
  firstName: 'Олена',
  lastName: 'Тестова',
  jobTitle: 'Керівниця гуртка',
  birthday: '1990-03-25',
  language: 'uk',
  organizationId: EXAMPLE_IDS.organization,
  possibleDuplicate: false,
  possibleDuplicateOf: null,
  phones: ['067 000 00 01'],
  phoneDetails: [
    { phone: '067 000 00 01', international: '+380670000001', label: null, shared: true },
  ],
  emails: ['olena.testova@example.test'],
  custom: { dzherelo: 'Сайт' },
  ownerId: EXAMPLE_IDS.owner,
  pipedriveId: 12345,
  createdBy: null,
  createdAt: '2026-11-04T10:00:00.000Z',
  updatedAt: '2026-11-04T10:15:00.000Z',
}

const CONTACT_CARD_EXAMPLE = {
  ...CONTACT_EXAMPLE,
  hasHiddenRecords: false,
  fromPipedrive: {
    labels: ['Постійний клієнт'],
    messengers: [{ label: 'telegram', value: '@olena_testova' }],
  },
}

const SAVED_CONTACT_EXAMPLE = {
  ...CONTACT_CARD_EXAMPLE,
  phoneMatches: [
    {
      phone: '067 000 00 01',
      contacts: [
        { id: 'b7f0c1d2-3e4a-4b5c-8d6e-7f8091a2b3c4', firstName: 'Іван', lastName: 'Тестовий' },
      ],
      hasMore: false,
      outOfScope: null,
    },
  ],
}

const ORGANIZATION_EXAMPLE = {
  id: EXAMPLE_IDS.organization,
  name: 'ТОВ «Тестова школа»',
  address: 'м. Київ, вул. Вигадана, 1',
  website: 'https://school.example.test',
  custom: {},
  ownerId: EXAMPLE_IDS.owner,
  pipedriveId: null,
  createdBy: null,
  createdAt: '2026-11-04T09:00:00.000Z',
  updatedAt: '2026-11-04T09:00:00.000Z',
}

const Custom = z.record(z.string(), z.unknown()).openapi({
  description:
    'Значения пользовательских полей по коду. Меняются только переданные коды; null — очистить. Код скрытой для роли ключа группы — 422 CUSTOM_FIELD_UNKNOWN, группы «только чтение» — 403',
  example: { dzherelo: 'Сайт' },
})

const CustomOut = z.record(z.string(), z.unknown()).openapi({
  description: 'Значения пользовательских полей по коду; полей скрытых для роли групп нет',
})

/**
 * Номер записи в Pipedrive в ответе (тикет crm-pipedrive-sync/03, ADR 0008): внешняя ссылка
 * проекта с `source` pipedrive. И у сделок (deals/openapi.ts).
 */
export const PipedriveIdOut = z.number().int().nullable().openapi({
  description:
    'id записи в Pipedrive — внешняя ссылка проекта (перенос и синхронизация из Pipedrive); null — записи нет в Pipedrive',
  example: 12345,
})

/** Параметр `pipedrive_id` списка: id записи в Pipedrive (тикет crm-pipedrive-sync/03). */
export const PipedriveIdQuery = (description: string) =>
  z
    .string()
    .regex(/^\d{1,16}$/)
    .optional()
    .openapi({
      description: `${description} Значение — целое число от 1 до 2^53 − 1, иначе 400. Ищутся только ссылки своего проекта`,
      example: '12345',
    })

const CreatedBy = z.string().nullable().openapi({
  description: 'Кто создал (id пользователя); null — ключ API или система',
})

/** Владелец записи в ответе (тикет crm-pipedrive-look/46). */
const OwnerOut = (record: 'контакт' | 'организация', visibility: string) =>
  z
    .string()
    .nullable()
    .openapi({
      description: `Владелец — участник проекта (id пользователя), за которым числится ${record}, как «Владелец» в Pipedrive; null — нет. ${visibility}`,
    })

/** Владелец записи в теле запроса: участник проекта или null. */
const OwnerIn = (record: 'контакта' | 'организации') =>
  z
    .string()
    .min(1)
    .max(100)
    .nullable()
    .optional()
    .openapi({
      description: `Владелец ${record} — действующий участник проекта (id пользователя), иначе 422 OWNER_NOT_MEMBER; null — снять. При создании без поля: сессией — тот, кто создаёт, ключом — без владельца. Ключ создаёт запись с отключённым участником — она создаётся без владельца, в ответе warnings: ["OWNER_DISABLED"]. Изменение пишется в историю (поле ownerId)`,
      example: EXAMPLE_IDS.owner,
    })

/** Номер контакта с подробностями (contacts/phones.ts, PhoneDetails). */
const PhoneDetailsSchema = z
  .object({
    phone: z.string().openapi({ description: 'Номер, как введён; тот же текст, что в `phones`' }),
    international: z.string().nullable().openapi({
      description:
        'Тот же номер в международном виде E.164; null — страна не известна, номер неполный или с добавочным',
    }),
    label: z
      .string()
      .nullable()
      .openapi({ description: 'Подпись номера, например «робочий»; null — нет' }),
    shared: z.boolean().openapi({
      description:
        'Такой же номер есть у другого клиента, в том числе вне охвата роли. У номера короче 9 цифр — всегда false',
    }),
  })
  .openapi('ContactPhone')

/** Предупреждение ответа о созданной записи (contacts/owner.ts, OwnerWarnings). */
export const OwnerWarningsOut = z.array(z.literal('OWNER_DISABLED')).optional().openapi({
  description:
    'Только в ответе на создание ключом API: OWNER_DISABLED — участник из `ownerId` отключён, запись создана без ответственного',
})

export const ContactSchema = z
  .object({
    id: IdSchema,
    firstName: z.string(),
    lastName: z.string().nullable(),
    jobTitle: z.string().nullable().openapi({ description: 'Должность' }),
    birthday: z.string().nullable().openapi({
      format: 'date',
      description: 'День рождения ГГГГ-ММ-ДД — день без времени и часового пояса',
    }),
    language: listValueCode('Язык общения', 'contact-languages').nullable(),
    organizationId: IdSchema.nullable(),
    possibleDuplicate: z.boolean().openapi({
      description: 'Возможный дубль: email совпал с другим контактом',
    }),
    possibleDuplicateOf: IdSchema.nullable().openapi({
      description:
        'С каким контактом совпал email при отметке «возможный дубль»; null — не известно',
    }),
    phones: z.array(z.string()).openapi({
      description:
        'Номера, как их ввели, основной — первым: номер может быть без «+» и кода страны, коротким, с добавочным, и один номер бывает у нескольких клиентов. Международный вид — в `phoneDetails`',
    }),
    phoneDetails: z
      .array(PhoneDetailsSchema)
      .openapi({ description: 'Те же номера в том же порядке, с подробностями' }),
    emails: z.array(z.string()).openapi({ description: 'В нижнем регистре, основной — первым' }),
    custom: CustomOut,
    ownerId: OwnerOut(
      'контакт',
      'Владельцу контакт виден с охватом «свои», его команде — с охватом «команда»; ключу API владение доступа не даёт',
    ),
    pipedriveId: PipedriveIdOut,
    createdBy: CreatedBy,
    createdAt: IsoTimeSchema,
    updatedAt: IsoTimeSchema,
  })
  .openapi('Contact')

export const OrganizationSchema = z
  .object({
    id: IdSchema,
    name: z.string(),
    address: z.string().nullable(),
    website: z.string().nullable(),
    custom: CustomOut,
    ownerId: OwnerOut('организация', 'На видимость не влияет'),
    warnings: OwnerWarningsOut,
    pipedriveId: PipedriveIdOut,
    createdBy: CreatedBy,
    createdAt: IsoTimeSchema,
    updatedAt: IsoTimeSchema,
  })
  .openapi('Organization')

const OutOfScopeSchema = z
  .object({
    managerName: z.string().nullable().openapi({
      description: 'Менеджер открытой сделки контакта («клиент уже в работе у …»); null — нет',
    }),
  })
  .nullable()
  .openapi('ContactOutOfScope', {
    description:
      '«Чужой клиент»: совпал контакт вне охвата роли — без его id, имени, телефонов и email; null — таких совпадений нет',
  })

/** Контакт в ответе на запрос по id: ещё и метки и мессенджеры из Pipedrive. */
const ContactCardSchema = ContactSchema.extend({
  fromPipedrive: z
    .object({
      labels: z.array(z.string()).openapi({ description: 'Метки персоны' }),
      messengers: z.array(
        z.object({
          label: z.string().nullable().openapi({ description: 'Мессенджер; null — не указан' }),
          value: z.string(),
        }),
      ),
    })
    .nullable()
    .openapi({
      description:
        'Данные контакта из Pipedrive, которым в CRM нет поля; только чтение. null — таких данных нет',
    }),
  hasHiddenRecords: z.boolean().openapi({
    description:
      'У контакта есть сделки, задачи или заявки, которых роль не видит. Сколько их и чьи — не сообщается',
  }),
}).openapi('ContactCard')

/** Контакт в ответе на создание и изменение: ещё и у кого есть его номера. */
const SavedContactSchema = ContactCardSchema.extend({
  warnings: OwnerWarningsOut,
  phoneMatches: z
    .array(
      z.object({
        phone: z.string().openapi({ description: 'Номер этого контакта, как введён' }),
        contacts: z
          .array(z.object({ id: IdSchema, firstName: z.string(), lastName: z.string().nullable() }))
          .openapi({
            description: 'Другие клиенты с этим номером в охвате роли, старые — первыми',
          }),
        hasMore: z
          .boolean()
          .openapi({ description: 'В охвате есть ещё: в `contacts` — первые 10' }),
        outOfScope: OutOfScopeSchema,
      }),
    )
    .openapi({
      description:
        'Подсказка «такой номер уже есть»: только номера, которые есть и у других клиентов; пусто — ни у кого. Запись она не запрещает',
    }),
}).openapi('SavedContact')

/** Сколько условий сохранённого фильтра не применено (только с `filter_id`; и у сделок). */
export const UnavailableConditionsSchema = z.number().int().min(0).optional().openapi({
  description:
    'Только с `filter_id`: сколько условий сохранённого фильтра не применено — поле скрыто от роли, в архиве или удалено',
})

const ContactSearchPageSchema = pageSchema(ContactSchema).extend({
  outOfScope: OutOfScopeSchema,
  possibleMatches: z.array(ContactSchema).openapi({
    description:
      'Только с `phone`: контакты в охвате роли, у которых с номером совпали лишь последние 9 цифр (`612345678` и `+34612345678`). Это может быть другой человек: берите такой контакт, только если совпало что-то ещё. Контакты вне охвата здесь не упоминаются',
  }),
  unavailableConditions: UnavailableConditionsSchema,
})

/** Параметр `filter_id` списка `type` (тикет crm-filters/05). */
const FilterIdSchema = (type: 'contacts' | 'organizations') =>
  IdSchema.optional().openapi({
    description: `id сохранённого фильтра (\`GET /v1/filters?type=${type}\`). Невидимый ключу (личный или командный фильтр пользователя, фильтр другого ключа или проекта) — 404 FILTER_NOT_FOUND; фильтр другой сущности — 422 FILTER_TYPE_MISMATCH. Условие с me у ключа — 400; условие по полю, скрытому от роли ключа, не применяется — его число в \`unavailableConditions\` ответа`,
  })

const Text = (max: number) => z.string().max(max)

const ContactBody = {
  lastName: Text(100).nullable().optional(),
  jobTitle: Text(MAX_JOB_TITLE_LENGTH)
    .nullable()
    .optional()
    .openapi({ description: 'Должность; null — очистить' }),
  birthday: z.string().nullable().optional().openapi({
    format: 'date',
    description:
      'День рождения ГГГГ-ММ-ДД, год от 1800 до 2999; иначе 400 INVALID_CONTACT. null — очистить',
    example: '1990-03-25',
  }),
  language: listValueCode('Язык общения', 'contact-languages')
    .nullable()
    .optional()
    .openapi({
      description:
        'Язык общения: код из справочника `GET /v1/contact-languages`; null — очистить. Кода нет — 400 INVALID_CONTACT, значение в архиве — 422 CONTACT_LANGUAGE_ARCHIVED',
    }),
  organizationId: z.string().nullable().optional().openapi({
    format: 'uuid',
    description: 'Организация своего проекта; null — снять',
  }),
  phones: z.array(z.string()).max(10).optional().openapi({
    description:
      'Телефоны: сохраняются как присланы, страна не угадывается. 422 INVALID_PHONE — только если в тексте нет ни одной цифры или он длиннее 100 знаков. Первый — основной. Передан — заменяет весь список; подписи номеров, которые остались, сохраняются',
  }),
  emails: z.array(z.string()).max(10).optional().openapi({
    description: 'Email; первый — основной. Передан — заменяет весь список',
  }),
  ownerId: OwnerIn('контакта'),
  custom: Custom.optional(),
}

const CreateContactBody = z.strictObject({ firstName: Text(100), ...ContactBody })
const PatchContactBody = z.strictObject({ firstName: Text(100).optional(), ...ContactBody })

const OrganizationBody = {
  address: Text(500).nullable().optional(),
  website: Text(500).nullable().optional(),
  ownerId: OwnerIn('организации'),
  custom: Custom.optional(),
}
const CreateOrganizationBody = z.strictObject({ name: Text(200), ...OrganizationBody })
const PatchOrganizationBody = z.strictObject({ name: Text(200).optional(), ...OrganizationBody })

const ContactParams = pathParams({ id: EXAMPLE_IDS.contact })
const OrganizationParams = pathParams({ id: EXAMPLE_IDS.organization })

const contactResponse = (status: 200 | 201, description: string) => ({
  [status]: { description, content: jsonContent(ContactCardSchema, CONTACT_CARD_EXAMPLE) },
})
const savedContactResponse = (status: 200 | 201, description: string) => ({
  [status]: { description, content: jsonContent(SavedContactSchema, SAVED_CONTACT_EXAMPLE) },
})
const organizationResponse = (status: 200 | 201, description: string) => ({
  [status]: { description, content: jsonContent(OrganizationSchema, ORGANIZATION_EXAMPLE) },
})

// ---- Контакты -------------------------------------------------------------------------------

export const searchContactsRoute = keyRoute({
  method: 'get',
  path: '/',
  tags: ['Контакты'],
  summary: 'Найти контакт по телефону или email; контакты сохранённого фильтра',
  description:
    'Точное совпадение по телефону (в любой записи: `067 123 45 67`, `+380671234567` и `(067) 123-45-67` — один номер) или email без учёта регистра; оба параметра — оба условия. Ответ — совпадения одной страницей, старые первыми, не больше 200 (`next_cursor` — null). **Один телефон бывает у нескольких клиентов**: в `data` тогда несколько контактов, и первый — не обязательно нужный. Номер без «+» и кода страны считается украинским, только если это 0, код украинского мобильного оператора и ещё 7 цифр; иначе страна не известна, и контакты, у которых совпали лишь последние 9 цифр, приходят отдельно, в `possibleMatches`. В `phone` нет ни одной цифры — 422 INVALID_PHONE. Контакт вне охвата роли в `data` не попадает: вместо него — `outOfScope` («чужой клиент») без данных контакта.\n\nСохранённый фильтр — `filter_id` вместо `phone` и `email` (вместе с ними — 400): контакты фильтра в охвате роли, новые сверху (`createdAt` по убыванию), курсорная выдача (`limit`, `cursor`); `outOfScope` — null, контакт вне охвата в выдачу не попадает.\n\nКонтакт по id Pipedrive — `pipedrive_id` вместо `phone`, `email` и `filter_id` (вместе с ними — 400): 0 или 1 контакт одной страницей; контакт вне охвата роли — `outOfScope`, как при поиске по телефону. Нужен `phone`, `email`, `filter_id` или `pipedrive_id`, иначе 400.',
  middleware: [requirePermission('contacts', 'view')],
  request: {
    query: PageQuerySchema.partial().extend({
      phone: z.string().optional().openapi({ example: '067 000 00 01' }),
      email: z.string().optional().openapi({ example: 'olena.testova@example.test' }),
      filter_id: FilterIdSchema('contacts'),
      pipedrive_id: PipedriveIdQuery('id контакта (персоны) в Pipedrive.'),
    }),
  },
  responses: {
    200: {
      description: 'Совпадения',
      content: jsonContent(ContactSearchPageSchema, {
        data: [CONTACT_EXAMPLE],
        next_cursor: null,
        outOfScope: null,
        possibleMatches: [],
      }),
    },
  },
})

export const getContactRoute = keyRoute({
  method: 'get',
  path: '/{id}',
  tags: ['Контакты'],
  summary: 'Контакт',
  description:
    'Контакт вне охвата чтения или в корзине отвечает 404, как несуществующий. Контакт, слитый с другим, — 404 с кодом CONTACT_MERGED: `details.merged_into_id` — оставшийся контакт (в цепочке слияний — последний), `details.merge_id` и `details.undo_until` — слияние и срок его отката. То же — на изменение слитого контакта.',
  middleware: [requirePermission('contacts', 'view')],
  request: { params: ContactParams },
  responses: contactResponse(200, 'Контакт'),
})

export const createContactRoute = keyRoute({
  method: 'post',
  path: '/',
  tags: ['Контакты'],
  summary: 'Создать контакт',
  description:
    'Телефон может быть и у другого клиента: контакт создаётся, а `phoneMatches` ответа говорит, у кого номер уже есть. О контакте вне охвата роли — только `outOfScope` с именем менеджера, если он в работе. Не нужен второй клиент с тем же номером — сначала найдите его: `GET /v1/contacts?phone=`. Совпал email — контакт создаётся с `possibleDuplicate: true`. Контакт, созданный ключом, входит в охват «свои» и «команда» этого ключа.',
  middleware: [requirePermission('contacts', 'create')],
  request: jsonBody(CreateContactBody, {
    firstName: 'Олена',
    lastName: 'Тестова',
    language: 'uk',
    phones: ['067 000 00 01'],
    emails: ['olena.testova@example.test'],
    custom: { dzherelo: 'Сайт' },
  }),
  responses: savedContactResponse(201, 'Контакт создан'),
})

export const patchContactRoute = keyRoute({
  method: 'patch',
  path: '/{id}',
  tags: ['Контакты'],
  summary: 'Изменить контакт',
  description:
    'Меняются только переданные поля. Телефон и email, которые есть у другого контакта, — по тем же правилам, что при создании. Контакт в охвате чтения, но не изменения — 403.',
  middleware: [requirePermission('contacts', 'edit')],
  request: {
    params: ContactParams,
    ...jsonBody(PatchContactBody, { lastName: 'Тестова-Приклад', language: 'ru' }),
  },
  responses: savedContactResponse(200, 'Контакт после изменения'),
})

export const contactRemovalRoute = keyRoute({
  method: 'get',
  path: '/{id}/removal',
  tags: ['Контакты'],
  summary: 'Что спросить до удаления контакта',
  description:
    'Сделки, где контакт основной, и что роль вправе с ними сделать: `keep` — оставить без контакта, `trash` — убрать вместе с ним. Ничего не меняет.',
  middleware: [requirePermission('contacts', 'delete')],
  request: { params: ContactParams },
  responses: {
    200: {
      description: 'Сделки контакта и варианты',
      content: jsonContent(
        z.object({
          deals: z.array(z.object({ id: IdSchema, title: z.string() })),
          choices: z.array(z.enum(DEALS_CHOICES)),
          registrations: z.number().int().openapi({
            description:
              'Сколько заявок сотрётся, если потом удалить контакт окончательно, — из тех, что роль видит',
          }),
          registrationsHidden: z.boolean().openapi({
            description: 'Сотрутся и заявки, которых роль не видит; сколько их — не сообщается',
          }),
        }),
        {
          deals: [{ id: EXAMPLE_IDS.deal, title: 'Літній табір — Тестова Олена' }],
          choices: ['keep', 'trash'],
          registrations: 1,
          registrationsHidden: false,
        },
      ),
    },
  },
})

export const trashContactRoute = keyRoute({
  method: 'delete',
  path: '/{id}',
  tags: ['Контакты'],
  summary: 'Убрать контакт в корзину',
  description:
    'Если контакт основной в сделках, запрос говорит, что с ними сделать: `?deals=keep` — остаются без контакта (право «сделки: изменять»), `?deals=trash&confirm=<id сделок через запятую>` — уходят в корзину вместе с ним (право «сделки: удалять»). Без выбора или если список сделок уже другой — 409 `CONTACT_HAS_DEALS` со сделками и вариантами в `details`, ничего не меняется. Из корзины контакт возвращает `…/restore`; через 30 дней корзина стирает его.',
  middleware: [requirePermission('contacts', 'delete')],
  request: {
    params: ContactParams,
    // Значения проверяет readDealsDecision: код отказа — INVALID_CONTACT.
    query: z.object({
      deals: z
        .string()
        .optional()
        .openapi({ enum: [...DEALS_CHOICES], example: 'keep' }),
      confirm: z.string().optional().openapi({
        description: 'Только с `deals=trash`: ровно те сделки, что уйдут в корзину',
        example: EXAMPLE_IDS.deal,
      }),
    }),
  },
  responses: { 204: { description: 'Контакт в корзине' } },
})

export const restoreContactRoute = keyRoute({
  method: 'post',
  path: '/{id}/restore',
  tags: ['Контакты'],
  summary: 'Вернуть контакт из корзины',
  description:
    'Вместе с контактом возвращаются сделки, убранные с ним, а сделки, оставленные без него, снова получают его основным, если им не поставили другой. Право «корзина: изменять». Контакт не в корзине — 409 `NOT_IN_TRASH`.',
  middleware: [requirePermission('trash', 'edit')],
  request: { params: ContactParams },
  responses: {
    200: {
      description: 'Контакт после возврата',
      content: jsonContent(
        SavedContactSchema.extend({
          returnedDeals: z.number().int().openapi({
            description: 'Скольким сделкам, оставленным без контакта, он вернулся',
          }),
        }),
        { ...SAVED_CONTACT_EXAMPLE, returnedDeals: 1 },
      ),
    },
  },
})

// ---- Организации ----------------------------------------------------------------------------

export const listOrganizationsRoute = keyRoute({
  method: 'get',
  path: '/',
  tags: ['Организации'],
  summary: 'Найти организацию по названию; организации сохранённого фильтра',
  description:
    'Название содержит `name` (без учёта регистра), как фильтр «название» списка организаций (пустой — все организации). Сортировка — по названию; курсорная выдача.\n\nСохранённый фильтр — `filter_id` вместо `name` (вместе с ним — 400): организации фильтра по названию, курсорная выдача.\n\nОрганизация по id Pipedrive — `pipedrive_id` вместо `name` и `filter_id` (вместе с ними — 400): 0 или 1 организация одной страницей. Нужен `name`, `filter_id` или `pipedrive_id`, иначе 400.',
  middleware: [requirePermission('organizations', 'view')],
  request: {
    query: PageQuerySchema.extend({
      name: z.string().max(200).optional().openapi({ example: 'Тестова' }),
      filter_id: FilterIdSchema('organizations'),
      pipedrive_id: PipedriveIdQuery('id организации в Pipedrive.'),
    }),
  },
  responses: {
    200: {
      description: 'Страница организаций',
      content: jsonContent(
        pageSchema(OrganizationSchema).extend({
          unavailableConditions: UnavailableConditionsSchema,
        }),
        { data: [ORGANIZATION_EXAMPLE], next_cursor: null },
      ),
    },
  },
})

export const getOrganizationRoute = keyRoute({
  method: 'get',
  path: '/{id}',
  tags: ['Организации'],
  summary: 'Организация',
  description: 'Организация в корзине отвечает 404, как несуществующая.',
  middleware: [requirePermission('organizations', 'view')],
  request: { params: OrganizationParams },
  responses: organizationResponse(200, 'Организация'),
})

export const createOrganizationRoute = keyRoute({
  method: 'post',
  path: '/',
  tags: ['Организации'],
  summary: 'Создать организацию',
  middleware: [requirePermission('organizations', 'create')],
  request: jsonBody(CreateOrganizationBody, {
    name: ORGANIZATION_EXAMPLE.name,
    website: ORGANIZATION_EXAMPLE.website,
  }),
  responses: organizationResponse(201, 'Организация создана'),
})

export const patchOrganizationRoute = keyRoute({
  method: 'patch',
  path: '/{id}',
  tags: ['Организации'],
  summary: 'Изменить организацию',
  description: 'Меняются только переданные поля.',
  middleware: [requirePermission('organizations', 'edit')],
  request: {
    params: OrganizationParams,
    ...jsonBody(PatchOrganizationBody, { address: 'м. Львів, вул. Вигадана, 2' }),
  },
  responses: organizationResponse(200, 'Организация после изменения'),
})

export const trashOrganizationRoute = keyRoute({
  method: 'delete',
  path: '/{id}',
  tags: ['Организации'],
  summary: 'Убрать организацию в корзину',
  description:
    'Контакты и сделки организации остаются. Из корзины её возвращает `…/restore`; через 30 дней корзина стирает её.',
  middleware: [requirePermission('organizations', 'delete')],
  request: { params: OrganizationParams },
  responses: { 204: { description: 'Организация в корзине' } },
})

export const restoreOrganizationRoute = keyRoute({
  method: 'post',
  path: '/{id}/restore',
  tags: ['Организации'],
  summary: 'Вернуть организацию из корзины',
  description: 'Право «корзина: изменять». Организация не в корзине — 409 `NOT_IN_TRASH`.',
  middleware: [requirePermission('trash', 'edit')],
  request: { params: OrganizationParams },
  responses: organizationResponse(200, 'Организация после возврата'),
})
