import {
  hasPhoneOrEmail,
  type MissingRecordField,
  type MissingSystemField,
  NAMELESS,
} from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useDefaultCurrency } from '../../../components/currencies/currencies-api.tsx'
import { fieldsQueryKey } from '../../../components/custom-fields/custom-field-groups.tsx'
import { useCustomFieldsApi } from '../../../components/custom-fields/custom-fields-api.tsx'
import type { FieldDraft } from '../../../components/custom-fields/field-values.ts'
import { RequiredFieldInputs } from '../../../components/custom-fields/required-field-inputs.tsx'
import {
  collectRequired,
  mergeRecordsMissing,
  mergeSystemMissing,
  type RequiredFieldProblem,
  readRequiredFieldsMissing,
  requiredDrafts,
  requiredFor,
  splitByAccess,
} from '../../../components/custom-fields/required-fields.ts'
import { useSystemFieldsForm } from '../../../components/custom-fields/system-fields-form.tsx'
import {
  projectQueryKey,
  useProjectCode,
} from '../../../components/project-switcher/current-project.tsx'
import { Button } from '../../../ui/button.tsx'
import { Checkbox } from '../../../ui/checkbox.tsx'
import { Dialog } from '../../../ui/dialog.tsx'
import { Field, Input, Select } from '../../../ui/field.tsx'
import { DealAlreadyCreated, DealAlreadyCreatedError, useDealAttempt } from '../create-attempt.tsx'
import type { LoseInput } from '../deals-api.ts'
import { LostDialog } from '../lost-dialog.tsx'
import { useLostReasonRequired } from '../lost-reason-required.ts'
import { MomentInput, useMomentField } from '../moment-field.tsx'
import { OpenDealsHint } from '../open-deals-hint.tsx'
import { useOwnerWarning } from '../owner-warning.ts'
import { type CopiedDeal, DealCardApiError, type UpsellInput } from './deal-card-api.ts'
import type { DealCardModel } from './deal-card-page.tsx'
import { ActionError } from './deal-errors.tsx'
import type { Placing } from './deal-header.tsx'
import { contactName } from './deal-sidebar.tsx'

// Диалоги карточки: «Позначити як програну» (общее с канбаном окно), выигрыш с датой, копия сделки,
// допродажа (воронка, название, товары), смена воронки и этапа, удаление в корзину.

const MAX_TITLE_LENGTH = 200

/**
 * «Позначити як програну» — то же окно, что на канбане (`../lost-dialog.tsx`, тикет
 * crm-pipedrive-look/24); отказ API показывается в окне, успех его закрывает.
 */
export function LoseDialog({ card, onClose }: { card: DealCardModel; onClose: () => void }) {
  const [error, setError] = useState<unknown>(null)
  const required = useLostReasonRequired(card.projectId, card.api.lostReasonRequired)

  const submit = async (input: LoseInput) => {
    setError(null)
    const failure = await card.act(() => card.api.lose(card.projectId, card.deal.id, input))
    if (failure) setError(failure)
    else onClose()
  }

  return (
    <LostDialog
      groups={card.reasons}
      reasonRequired={required.data === true}
      busy={card.busy}
      error={<ActionError error={error} />}
      onClose={onClose}
      onSubmit={(input) => void submit(input)}
    />
  )
}

/**
 * «Виграно з датою» (тикет crm-deals/28): дата выигрыша, по умолчанию — «сейчас». Кнопка «Виграно»
 * шапки по-прежнему выигрывает сразу, без окна. `win` отвечает отказом для показа в окне или null:
 * выиграно либо открыта форма обязательных полей.
 */
export function WinDialog({
  busy,
  win,
  onClose,
}: {
  busy: boolean
  win: (wonAt: string | undefined) => Promise<unknown>
  onClose: () => void
}) {
  const { t } = useTranslation('deal-card')
  const [error, setError] = useState<unknown>(null)
  const wonAt = useMomentField('project')

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const at = wonAt.read()
    if (at === null) return
    const failure = await win(at === '' ? undefined : at)
    if (failure) setError(failure)
    else onClose()
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('winOn.title')}
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button type="submit" form="deal-win" variant="primary" busy={busy}>
            {t('winOn.submit')}
          </Button>
        </>
      }
    >
      <form id="deal-win" className="deal-card__dialog-form" onSubmit={submit} noValidate>
        <MomentInput label={t('fields.wonAt')} field={wonAt} />
        <ActionError error={error} />
      </form>
    </Dialog>
  )
}

/** Закрыть окно и открыть карточку новой сделки. */
function useOpenDeal(onClose: () => void) {
  const navigate = useNavigate()
  const code = useProjectCode()
  return async (dealId: string) => {
    onClose()
    await navigate({ to: '/p/$code/deals/$dealId', params: { code, dealId } })
  }
}

/**
 * Новая сделка создана, но не со всем (тикет crm-deals/32): чего нет — видом данных. Названий и
 * значений здесь нет: поле могло быть скрыто от роли.
 */
function NotCopiedDialog({ deal, onClose }: { deal: CopiedDeal; onClose: () => void }) {
  const { t } = useTranslation('deal-card')
  const open = useOpenDeal(onClose)
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('notCopied.title')}
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>
            {t('notCopied.stay')}
          </Button>
          <Button variant="primary" onClick={() => void open(deal.id)}>
            {t('notCopied.open')}
          </Button>
        </>
      }
    >
      <p>{t('notCopied.text')}</p>
      <ul className="deal-card__not-copied">
        {deal.notCopied.map((part) => (
          <li key={part}>{t(`notCopied.parts.${part}`)}</li>
        ))}
      </ul>
    </Dialog>
  )
}

/**
 * «Дублювати» (тикет crm-deals/32): окно говорит, что перейдёт в копию, а что нет, и создаёт её.
 * Скопировано всё — открывается копия, иначе сначала NotCopiedDialog. Двойное нажатие и повтор после
 * потерянного ответа второй копии не создают (../create-attempt.tsx).
 */
export function DuplicateDialog({ card, onClose }: { card: DealCardModel; onClose: () => void }) {
  const { t } = useTranslation('deal-card')
  const open = useOpenDeal(onClose)
  const [error, setError] = useState<unknown>(null)
  const [partial, setPartial] = useState<CopiedDeal | null>(null)
  // Один и тот же объект на все нажатия: запрос копии всегда один и тот же.
  const [input] = useState({ title: card.deal.title })
  const attempt = useDealAttempt<{ title: string }, CopiedDeal>()
  const warnOwner = useOwnerWarning()

  const submit = async () => {
    setError(null)
    const created: { deal?: CopiedDeal } = {}
    const failure = await card.act(async () => {
      created.deal = await attempt.create(input, (_sent, key) =>
        card.api.duplicate(card.projectId, card.deal.id, key),
      )
      // Копия — новая сделка, текущая не меняется: в кэш её не кладём.
      return undefined
    })
    if (failure || !created.deal) {
      setError(failure)
      return
    }
    // Копия остаётся на ответственном исходной сделки: воронка могла быть закрыта его роли.
    warnOwner(created.deal, card.ownerName(created.deal.ownerId))
    if (created.deal.notCopied.length > 0) setPartial(created.deal)
    else await open(created.deal.id)
  }

  if (partial) return <NotCopiedDialog deal={partial} onClose={onClose} />
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('duplicate.title')}
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button variant="primary" busy={card.busy} onClick={() => void submit()}>
            {t('duplicate.submit')}
          </Button>
        </>
      }
    >
      <p>{t('duplicate.text')}</p>
      <p>{t('duplicate.left')}</p>
      <ActionError error={error} />
    </Dialog>
  )
}

/**
 * Допродажа: воронка допродаж предвыбрана, название предзаполнено. Новая сделка встаёт на первый
 * этап выбранной воронки: его обязательные поля и поля «всегда» (тикет crm-fields/04) — в форме,
 * без них запрос не уходит; поля групп «только чтение» — строкой, без правки. Повтор после
 * потерянного ответа второй допродажи не создаёт (../create-attempt.tsx). «Перенести товари» (тикет
 * crm-deals/32) выключено; его нет, когда у сделки нет товаров или нет права менять сделки.
 */
export function UpsellDialog({ card, onClose }: { card: DealCardModel; onClose: () => void }) {
  const { t } = useTranslation('deal-card')
  const open = useOpenDeal(onClose)
  const [withProducts, setWithProducts] = useState(false)
  const [partial, setPartial] = useState<CopiedDeal | null>(null)
  const pipelines = card.pipelines.filter((pipeline) => pipeline.archivedAt === null)
  const preferred =
    pipelines.find((pipeline) => pipeline.isUpsell) ??
    pipelines.find((pipeline) => pipeline.id === card.deal.pipelineId)
  const [pipelineId, setPipelineId] = useState(preferred?.id ?? '')
  const pipeline = pipelines.find((item) => item.id === pipelineId)
  // Тот же запрос описаний полей, что у шапки и групп полей карточки (fieldsQueryKey).
  const fieldsApi = useCustomFieldsApi()
  const fields = useQuery({
    queryKey: fieldsQueryKey(card.projectId, 'deal'),
    queryFn: () => fieldsApi.fields(card.projectId, 'deal'),
    retry: false,
  })
  const firstStage = pipeline?.stages[0]?.id
  const { editable: required, readOnly } = splitByAccess(
    pipeline && firstStage ? requiredFor(fields.data ?? [], pipeline, { stageId: firstStage }) : [],
    card.permissions,
  )
  const [edited, setEdited] = useState<Record<string, FieldDraft>>({})
  const drafts = { ...requiredDrafts(required), ...edited }
  const [problems, setProblems] = useState<Record<string, RequiredFieldProblem>>({})
  // Обязательные системные поля этапа (тикет crm-fields/11) — из отказа сервера; отвеченные раньше
  // остаются: их значения уходят и со следующей попыткой.
  const [missing, setMissing] = useState<readonly MissingSystemField[]>([])
  const [missingRecords, setMissingRecords] = useState<readonly MissingRecordField[]>([])
  // «Перенести товари» сам заполняет обязательные товары. Отказали и с ним — в новую сделку не
  // перешло ни строки (все товары в архиве): тогда строки нужны из формы.
  const [nothingCopied, setNothingCopied] = useState(false)
  const asked =
    withProducts && !nothingCopied ? missing.filter((field) => field.code !== 'products') : missing
  // Без товаров сделка создаётся в валюте проекта по умолчанию — её ставит сервер.
  const projectCurrency = useDefaultCurrency(card.projectId)
  const system = useSystemFieldsForm({
    projectId: card.projectId,
    missing: asked,
    records: missingRecords,
    deal: {
      currency: withProducts ? card.deal.currency : projectCurrency,
      primaryContactId: card.deal.primaryContactId,
      organizationId: card.deal.organizationId,
    },
    permissions: card.permissions,
    members: card.members ?? [],
    userId: card.user.id,
  })
  // Как название допродажи по умолчанию в API: «Ім'я Прізвище — допродаж», у сделки без контакта —
  // по организации (тикет crm-deals/21); их нет или не видно — по названию сделки. Введённое пользователем не подменяется. Телефон и email в
  // название не попадают (тикет crm-integrations-api/21): в старых сделках они бывают и в названии.
  const [typed, setTitle] = useState<string | null>(null)
  const { organizationId, primaryContactId } = card.deal
  // Ключ — как у запроса организации в DealSidebar.
  const organization = useQuery({
    queryKey: projectQueryKey(card.projectId, 'organization', organizationId),
    queryFn: () => card.api.organization(card.projectId, organizationId ?? ''),
    enabled: primaryContactId === null && organizationId !== null,
    retry: false,
  })
  const company = primaryContactId === null ? organization.data?.name : undefined
  const who = card.contact ? contactName(card.contact) : (company ?? card.deal.title)
  const title =
    typed ??
    t('upsell.defaultTitle', { title: hasPhoneOrEmail(who) ? NAMELESS : who }).slice(
      0,
      MAX_TITLE_LENGTH,
    )
  const [error, setError] = useState<unknown>(null)
  const attempt = useDealAttempt<UpsellInput, CopiedDeal>()

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    // Описания полей ещё грузятся — обязательные поля неизвестны: запрос не уходит.
    if (pipelineId === '' || title.trim() === '' || fields.isPending) return
    const collected = collectRequired(required, drafts)
    const fill = system.collect()
    setProblems(collected.ok ? {} : collected.problems)
    if (!collected.ok || fill === null) return
    setError(null)
    // Допродажа — новая сделка, текущая не меняется: в кэш её не кладём.
    const created: { deal?: CopiedDeal } = {}
    const input: UpsellInput = {
      pipelineId,
      title: title.trim(),
      ...(Object.keys(collected.custom).length > 0 ? { custom: collected.custom } : {}),
      ...(system.fillable ? { fill } : {}),
      ...(withProducts ? { withProducts } : {}),
    }
    const failure = await card.act(async () => {
      created.deal = await attempt.create(input, (sent, key) =>
        card.api.upsell(card.projectId, card.deal.id, sent, key),
      )
      return undefined
    })
    if (failure || !created.deal) {
      setError(failure)
      const refused =
        failure instanceof DealCardApiError
          ? readRequiredFieldsMissing(failure.code, failure.details)
          : null
      if (refused) {
        const again = refused.system ?? []
        setMissing((current) => mergeSystemMissing(current, again))
        setMissingRecords((current) => mergeRecordsMissing(current, refused.records ?? []))
        if (withProducts && again.some((field) => field.code === 'products')) {
          setNothingCopied(true)
        }
      }
    } else if (created.deal.notCopied.length > 0) setPartial(created.deal)
    else await open(created.deal.id)
  }

  if (partial) return <NotCopiedDialog deal={partial} onClose={onClose} />
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('upsell.title')}
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button type="submit" form="deal-upsell" variant="primary" busy={card.busy}>
            {t('upsell.submit')}
          </Button>
        </>
      }
    >
      <form id="deal-upsell" className="deal-card__dialog-form" onSubmit={submit}>
        <Field label={t('upsell.pipeline')}>
          <Select
            value={pipelineId}
            onChange={(event) => {
              setPipelineId(event.target.value)
              setMissing([])
              setMissingRecords([])
              setNothingCopied(false)
            }}
          >
            {pipelines.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </Select>
        </Field>
        {pipelineId !== '' && primaryContactId !== null && (
          <OpenDealsHint
            api={card.api}
            projectId={card.projectId}
            contactId={primaryContactId}
            pipelineId={pipelineId}
          />
        )}
        <Field label={t('upsell.name')}>
          <Input
            required
            maxLength={MAX_TITLE_LENGTH}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
        </Field>
        {card.deal.products.length > 0 && card.rights.copyProducts && (
          <Checkbox
            label={t('upsell.withProducts')}
            checked={withProducts}
            onChange={(event) => setWithProducts(event.target.checked)}
          />
        )}
        {required.length + readOnly.length + asked.length + missingRecords.length > 0 && (
          <fieldset className="deal-card__required">
            <legend>{t('upsell.required')}</legend>
            {system.inputs}
            <RequiredFieldInputs
              projectId={card.projectId}
              fields={required}
              readOnly={readOnly}
              drafts={drafts}
              onDraft={(fieldCode, draft) =>
                setEdited((current) => ({ ...current, [fieldCode]: draft }))
              }
              problems={problems}
              members={card.members ?? []}
            />
          </fieldset>
        )}
        {error instanceof DealAlreadyCreatedError ? (
          <DealAlreadyCreated deal={error.deal} />
        ) : (
          <ActionError error={error} />
        )}
      </form>
    </Dialog>
  )
}

/**
 * «Воронка → Етап»: другая воронка (и этап в ней) или другой этап этой же. `place` отвечает отказом
 * для показа в окне или null: перенесено либо открыта форма обязательных полей нового этапа, и
 * перенос завершается из неё (тикет crm-deals/29).
 */
export function MoveDialog({
  card,
  place,
  onClose,
}: {
  card: DealCardModel
  place: (stage: string, action: Placing) => Promise<unknown>
  onClose: () => void
}) {
  const { t } = useTranslation('deal-card')
  const pipelines = card.pipelines.filter(
    (pipeline) => pipeline.archivedAt === null || pipeline.id === card.deal.pipelineId,
  )
  const [pipelineId, setPipelineId] = useState(card.deal.pipelineId)
  const [stageId, setStageId] = useState(card.deal.stageId)
  const [error, setError] = useState<unknown>(null)
  const pipeline = pipelines.find((item) => item.id === pipelineId)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (stageId === '') return
    const { api, projectId, deal } = card
    const stage = pipeline?.stages.find((item) => item.id === stageId)
    const failure = await place(stage?.name ?? '', (custom, fill, key) =>
      pipelineId === deal.pipelineId
        ? api.changeStage(projectId, deal.id, stageId, custom, fill, key)
        : api.move(projectId, deal.id, pipelineId, stageId, custom, fill, key),
    )
    if (failure) setError(failure)
    else onClose()
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('move.title')}
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button type="submit" form="deal-move" variant="primary" busy={card.busy}>
            {t('move.submit')}
          </Button>
        </>
      }
    >
      <form id="deal-move" className="deal-card__dialog-form" onSubmit={submit}>
        <Field label={t('move.pipeline')}>
          <Select
            value={pipelineId}
            onChange={(event) => {
              const next = pipelines.find((item) => item.id === event.target.value)
              setPipelineId(event.target.value)
              setStageId(next?.stages[0]?.id ?? '')
            }}
          >
            {pipelines.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t('move.stage')}>
          <Select value={stageId} onChange={(event) => setStageId(event.target.value)}>
            {pipeline?.stages.map((stage) => (
              <option key={stage.id} value={stage.id}>
                {stage.name}
              </option>
            ))}
          </Select>
        </Field>
        <ActionError error={error} />
      </form>
    </Dialog>
  )
}

/** Удаление в корзину: сделку можно восстановить из корзины 30 дней. */
export function DeleteDialog({ card, onClose }: { card: DealCardModel; onClose: () => void }) {
  const { t } = useTranslation('deal-card')
  const navigate = useNavigate()
  const code = useProjectCode()
  const [error, setError] = useState<unknown>(null)
  const confirm = async () => {
    const { api, projectId, deal } = card
    try {
      await api.remove(projectId, deal.id)
    } catch (failure) {
      setError(failure)
      return
    }
    onClose()
    await navigate({ to: '/p/$code/deals', params: { code } })
  }
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('remove.title')}
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button variant="danger" onClick={confirm}>
            {t('remove.submit')}
          </Button>
        </>
      }
    >
      <p>{t('remove.text', { title: card.deal.title })}</p>
      <ActionError error={error} />
    </Dialog>
  )
}
