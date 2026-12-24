import { can, type RequiredFieldsMissing } from '@alpi/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { CopyLinkButton } from '../../../components/copy-link/copy-link-button.tsx'
import { fieldsQueryKey } from '../../../components/custom-fields/custom-field-groups.tsx'
import {
  type CustomValues,
  useCustomFieldsApi,
} from '../../../components/custom-fields/custom-fields-api.tsx'
import {
  AlreadyFilledError,
  type FillAttempt,
  type FilledValues,
} from '../../../components/custom-fields/fill-attempt.ts'
import { readRequiredFieldsMissing } from '../../../components/custom-fields/required-fields.ts'
import { RequiredFieldsDialog } from '../../../components/custom-fields/required-fields-form.tsx'
import type { DealFill } from '../../../components/custom-fields/system-fields-form.tsx'
import { useProjectCode } from '../../../components/project-switcher/current-project.tsx'
import { WonDealHint } from '../../../components/task-form/won-deal-hint.tsx'
import { Badge } from '../../../ui/badge.tsx'
import { Button } from '../../../ui/button.tsx'
import { cx } from '../../../ui/cx.ts'
import { Input } from '../../../ui/field.tsx'
import { initials } from '../../../ui/initials.ts'
import { Menu, type MenuItem } from '../../../ui/menu.tsx'
import { type DealWarnings, useOwnerWarning } from '../owner-warning.ts'
import { type DealCard, DealCardApiError } from './deal-card-api.ts'
import type { DealCardModel } from './deal-card-page.tsx'
import {
  DeleteDialog,
  DuplicateDialog,
  LoseDialog,
  MoveDialog,
  UpsellDialog,
  WinDialog,
} from './deal-dialogs.tsx'
import { ActionError, useCardErrorText } from './deal-errors.tsx'
import { MergeDealDialog } from './merge/merge-deal-dialog.tsx'
import { dealMergesQueryKey } from './merge/undo-deal-merge.tsx'

// Шапка карточки на всю ширину, три строки: 1) название (правится на месте, длинное — с
// многоточием), ответственный (смена — из меню у имени), «Виграно» / «Програно» или статус с
// «Відкрити знову» и «Створити допродаж», «…» (архив, удаление); 2) путь этапов на всю ширину —
// нажатие меняет этап; 3) «Воронка → Етап» — смена воронки (тикет crm-pipedrive-look/53).
// Отказ 422 смены этапа, переноса или выигрыша о незаполненных обязательных полях (тикет crm-fields/04)
// открывает форму заполнения; «Зберегти» повторяет действие вместе со значениями, другой отказ — в
// самой форме. После выигрыша — подсказка «Запланувати задачу через 3 місяці?» (тикет crm-tasks/08). У проигранной
// — причина (из справочника или свободная) на плашке и комментарий под «Воронка → Етап»
// (тикет crm-pipedrive-look/24). Выиграть другой датой — «Виграно з датою…» в «⋯» (тикет
// crm-deals/28). Там же «Дублювати» и допродажа из открытой и проигранной сделки (тикет
// crm-deals/32); у выигранной «Створити допродаж» — кнопкой.

const MAX_TITLE_LENGTH = 200
/** Значение списка ответственных «в общую очередь». */
const QUEUE = ''

type Opened = 'win' | 'lose' | 'upsell' | 'duplicate' | 'move' | 'remove' | 'merge' | null

/** Действие, которое может потребовать обязательные поля: значения формы уходят с ним. */
export type Placing = (
  custom?: CustomValues,
  fill?: DealFill,
  idempotencyKey?: string,
) => Promise<DealCard & DealWarnings>

/** Открытая форма заполнения. */
interface Filling {
  title: string
  missing: RequiredFieldsMissing
  submit: (values: FilledValues, attempt: FillAttempt) => void
  /** Отказ повтора. */
  error?: unknown
}

export function DealHeader({ card }: { card: DealCardModel }) {
  const { t } = useTranslation('deal-card')
  const { deal, rights } = card
  const [opened, setOpened] = useState<Opened>(null)
  const [error, setError] = useState<unknown>(null)
  const [filling, setFilling] = useState<Filling | null>(null)
  const errorText = useCardErrorText()
  const warnOwner = useOwnerWarning()
  /** Дата выигрыша в этой карточке: подсказка «задача через 3 місяці» (тикет crm-tasks/08). */
  const [justWonAt, setJustWonAt] = useState<string | null>(null)
  const close = () => setOpened(null)
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const code = useProjectCode()
  const fieldsApi = useCustomFieldsApi()
  const fields = useQuery({
    queryKey: fieldsQueryKey(card.projectId, 'deal'),
    queryFn: () => fieldsApi.fields(card.projectId, 'deal'),
    retry: false,
  })
  // Дни на этапах (тикет crm-pipedrive-look/34): ключ — этап, его время и статус сделки, чтобы
  // смена этапа, перенос, выигрыш, проигрыш и «Відкрити знову» перечитывали дни.
  const stageDays = useQuery({
    queryKey: [
      'deal-stage-days',
      card.projectId,
      deal.id,
      deal.stageId,
      deal.stageChangedAt,
      deal.status,
    ],
    queryFn: () => card.api.stageDays(card.projectId, deal.id),
    select: (items) => new Map(items.map((item) => [item.stageId, item.days])),
    retry: false,
  })

  /** Действие из шапки: отказ — строкой под шапкой. */
  const run = async (action: () => Promise<DealCard | undefined>) => {
    setError(null)
    setError(await card.act(action))
  }
  const { api, projectId } = card
  const id = deal.id

  /**
   * Смена этапа, перенос или выигрыш: отказ о незаполненных обязательных полях открывает форму, её
   * «Зберегти» повторяет действие со значениями; другой отказ — ответом, а у повтора — в форме.
   */
  const tryPlace = async (
    title: string,
    action: Placing,
    filled?: { values: FilledValues; attempt: FillAttempt },
  ): Promise<unknown> => {
    setError(null)
    setFilling((current) => current && { ...current, error: null })
    const failure = await card.act(async () => {
      if (!filled) return action()
      let changed: DealCard | undefined
      const answer = await filled.attempt.create(filled.values, async ({ custom, fill }, key) => {
        const done = await action(custom, fill, key)
        changed = done
        return done
      })
      warnOwner(answer, card.ownerName(filled.values.fill?.ownerId ?? null))
      return changed
    })
    const missing =
      failure instanceof DealCardApiError
        ? readRequiredFieldsMissing(failure.code, failure.details)
        : null
    if (missing) {
      setFilling({
        title,
        missing,
        submit: (values, attempt) => void tryPlace(title, action, { values, attempt }),
      })
      return null
    }
    if (failure instanceof AlreadyFilledError) {
      card.refresh()
      setFilling(null)
      setError(failure)
      return null
    }
    if (failure && filled) {
      setFilling((current) => current && { ...current, error: failure })
      return null
    }
    setFilling(null)
    return failure
  }

  /** То же, отказ — строкой под шапкой. */
  const place = async (title: string, action: Placing) => setError(await tryPlace(title, action))

  const winning =
    (wonAt?: string): Placing =>
    async (custom, fill, key) => {
      const won = await api.win(projectId, id, custom, wonAt, fill, key)
      setJustWonAt(won.wonAt)
      return won
    }

  const more: MenuItem[] = []
  if (rights.edit) {
    if (deal.status === 'open') {
      more.push({ id: 'win', label: t('actions.winOn'), onSelect: () => setOpened('win') })
    }
    more.push(
      deal.archivedAt === null
        ? {
            id: 'archive',
            label: t('actions.archive'),
            onSelect: () => run(() => api.archive(projectId, id)),
          }
        : {
            id: 'unarchive',
            label: t('actions.unarchive'),
            onSelect: () => run(() => api.unarchive(projectId, id)),
          },
      { id: 'merge', label: t('actions.merge'), onSelect: () => setOpened('merge') },
    )
  }

  /** Слияние прошло: осталась эта — перечитать её; осталась вторая — перейти к ней. */
  const merged = (survivorId: string) => {
    close()
    if (survivorId === id) {
      card.refresh()
      void queryClient.invalidateQueries({ queryKey: dealMergesQueryKey(projectId, id) })
    } else {
      void navigate({ to: '/p/$code/deals/$dealId', params: { code, dealId: survivorId } })
    }
  }
  if (rights.copy) {
    more.push({
      id: 'duplicate',
      label: t('actions.duplicate'),
      onSelect: () => setOpened('duplicate'),
    })
    if (deal.status !== 'won') {
      more.push({ id: 'upsell', label: t('actions.upsell'), onSelect: () => setOpened('upsell') })
    }
  }
  if (rights.remove) {
    more.push({
      id: 'remove',
      label: t('actions.remove'),
      danger: true,
      onSelect: () => setOpened('remove'),
    })
  }

  return (
    <header className="deal-card__head">
      <div className="deal-card__row1">
        <Title card={card} onError={setError} />
        <div className="deal-card__head-actions">
          <Owner card={card} run={run} onFailed={setError} />
          {deal.archivedAt !== null && <Badge>{t('status.archived')}</Badge>}
          {deal.status === 'open' && rights.edit && (
            <>
              <Button
                size="sm"
                className="deal-card__win"
                busy={card.busy}
                onClick={() => place(t('fill.win'), winning())}
              >
                {t('actions.win')}
              </Button>
              <Button size="sm" variant="danger" onClick={() => setOpened('lose')}>
                {t('actions.lose')}
              </Button>
            </>
          )}
          {deal.status !== 'open' && <StatusBadge card={card} />}
          {deal.status !== 'open' && rights.edit && (
            <Button size="sm" busy={card.busy} onClick={() => run(() => api.reopen(projectId, id))}>
              {t('actions.reopen')}
            </Button>
          )}
          {deal.status === 'won' && rights.copy && (
            <Button size="sm" variant="primary" onClick={() => setOpened('upsell')}>
              {t('actions.upsell')}
            </Button>
          )}
          <CopyLinkButton />
          {more.length > 0 && (
            <Menu
              label={t('actions.more')}
              icon={<span aria-hidden="true">⋯</span>}
              items={more}
              size="sm"
              align="end"
            />
          )}
        </div>
      </div>
      <StagePath card={card} place={place} days={stageDays.data ?? null} />
      <p className="deal-card__row3">
        <PipelineLink card={card} onOpen={() => setOpened('move')} />
      </p>
      {deal.status === 'lost' && deal.lostComment && (
        <p className="deal-card__row3 deal-card__lost-comment">
          {t('status.lostComment', { comment: deal.lostComment })}
        </p>
      )}
      <ActionError error={error} />
      {justWonAt !== null && deal.status === 'won' && can(card.permissions, 'tasks', 'create') && (
        <WonDealHint
          projectId={projectId}
          dealId={id}
          ownerId={deal.ownerId ?? card.user.id}
          wonAt={justWonAt}
          onClose={() => setJustWonAt(null)}
        />
      )}
      {opened === 'win' && (
        <WinDialog
          busy={card.busy}
          win={(wonAt) => tryPlace(t('fill.win'), winning(wonAt))}
          onClose={close}
        />
      )}
      {opened === 'lose' && <LoseDialog card={card} onClose={close} />}
      {opened === 'upsell' && <UpsellDialog card={card} onClose={close} />}
      {opened === 'duplicate' && <DuplicateDialog card={card} onClose={close} />}
      {opened === 'move' && (
        <MoveDialog
          card={card}
          place={(stage, action) => tryPlace(t('fill.stage', { stage }), action)}
          onClose={close}
        />
      )}
      {opened === 'remove' && <DeleteDialog card={card} onClose={close} />}
      {opened === 'merge' && (
        <MergeDealDialog projectId={projectId} deal={deal} onClose={close} onMerged={merged} />
      )}
      {filling && (
        <RequiredFieldsDialog
          // Другое действие — новая форма; новый отказ на то же — та же, введённое остаётся.
          key={filling.title}
          projectId={projectId}
          title={filling.title}
          missing={filling.missing}
          fields={(fields.data ?? []).filter((f) => f.archivedAt === null)}
          values={deal.custom}
          deal={deal}
          userId={card.user.id}
          permissions={card.permissions}
          members={card.members ?? []}
          busy={card.busy}
          error={filling.error ? errorText(filling.error) : null}
          onCancel={() => setFilling(null)}
          onSubmit={filling.submit}
        />
      )}
    </header>
  )
}

function StatusBadge({ card }: { card: DealCardModel }) {
  const { t } = useTranslation('deal-card')
  const { deal } = card
  if (deal.status === 'won') return <Badge tone="win">{t('status.won')}</Badge>
  // Причина из справочника или свободным вводом (тикет crm-pipedrive-look/24).
  const reason =
    card.reasons.flatMap((group) => group.reasons).find((item) => item.id === deal.lostReasonId)
      ?.name ?? deal.lostReasonText
  return <Badge tone="danger">{reason ? t('status.lostWith', { reason }) : t('status.lost')}</Badge>
}

function Title({ card, onError }: { card: DealCardModel; onError: (error: unknown) => void }) {
  const { t } = useTranslation('deal-card')
  const [draft, setDraft] = useState<string | null>(null)
  const { deal } = card

  if (draft === null) {
    return (
      <div className="deal-card__title-wrap">
        {/* Длинное название обрезается многоточием, полное — во всплывающей подсказке. */}
        <h1 className="deal-card__title" title={deal.title}>
          {deal.title}
        </h1>
        {card.rights.edit && (
          <Button
            size="sm"
            variant="quiet"
            icon
            aria-label={t('title.rename')}
            title={t('title.rename')}
            onClick={() => setDraft(deal.title)}
          >
            <span aria-hidden="true">✎</span>
          </Button>
        )}
      </div>
    )
  }

  const save = async (event: FormEvent) => {
    event.preventDefault()
    const title = draft.trim()
    if (title === '' || title === deal.title) {
      setDraft(null)
      return
    }
    const failure = await card.act(() => card.api.update(card.projectId, deal.id, { title }))
    onError(failure)
    if (!failure) setDraft(null)
  }

  return (
    <form className="deal-card__title-form" aria-label={t('title.rename')} onSubmit={save}>
      <Input
        aria-label={t('title.label')}
        value={draft}
        maxLength={MAX_TITLE_LENGTH}
        autoFocus
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            setDraft(null)
          }
        }}
      />
      <Button type="submit" size="sm" variant="primary" busy={card.busy}>
        {t('save')}
      </Button>
      <Button size="sm" variant="quiet" onClick={() => setDraft(null)}>
        {t('cancel')}
      </Button>
    </form>
  )
}

function Owner({
  card,
  run,
  onFailed,
}: {
  card: DealCardModel
  run: (action: () => Promise<DealCard | undefined>) => Promise<void>
  /** Отказ передачи — строкой под шапкой; null — отказа нет, прежний убрать. */
  onFailed: (error: unknown) => void
}) {
  const { t } = useTranslation('deal-card')
  const { deal, rights, api, projectId } = card
  const name = card.ownerName(deal.ownerId)
  // Кому можно передать — ровно те, кого предлагает ячейка «Відповідальний» списка сделок (тикеты
  // crm-pipedrive-look/68 и 78); списка нет (грузится или отказ) — только себе. Нынешний
  // ответственный вне списка (отключён) остаётся пунктом, но не выбирается.
  const candidates = [...(card.owners ?? [{ id: card.user.id, name: card.user.name }])]
  if (deal.ownerId !== null && !candidates.some((candidate) => candidate.id === deal.ownerId)) {
    candidates.push({ id: deal.ownerId, name })
  }
  const transfer = async (ownerId: string | null, to: string) => {
    onFailed(null)
    onFailed(await card.transfer(ownerId, to))
  }
  // Нынешний ответственный в меню есть, но не выбирается: смена на него же ничего не меняет.
  const items: MenuItem[] = [
    ...candidates.map((candidate) => ({
      id: candidate.id,
      label: candidate.name,
      disabled: candidate.id === deal.ownerId,
      onSelect: () => void transfer(candidate.id, candidate.name),
    })),
  ]
  // Вернуть сделку в очередь сервер разрешает только с правом «передача сделок», даже свою.
  if (rights.release) {
    items.push({
      id: QUEUE,
      label: t('owner.queue'),
      disabled: deal.ownerId === null,
      onSelect: () => void transfer(null, t('owner.queue')),
    })
  }
  const face = (
    <>
      <span className="deal-card__avatar" aria-hidden="true">
        {deal.ownerId === null ? '—' : initials(name)}
      </span>
      <span className="deal-card__owner-text">
        <span className="deal-card__owner-name">{name}</span>
        <span className="deal-card__owner-label">{t('owner.label')}</span>
      </span>
    </>
  )
  return (
    <div className="deal-card__owner">
      {rights.transfer ? (
        // Смена ответственного — меню у имени, как «Передать право собственности» Pipedrive
        // (тикет crm-pipedrive-look/53); отдельного выбора рядом нет.
        <Menu
          label={t('owner.change', { name })}
          icon={
            <>
              {face}
              <span className="deal-card__owner-caret" aria-hidden="true">
                ▾
              </span>
            </>
          }
          items={items}
          variant="quiet"
          size="sm"
          align="end"
        />
      ) : (
        face
      )}
      {rights.take && (
        <Button size="sm" busy={card.busy} onClick={() => run(() => api.take(projectId, deal.id))}>
          {t('owner.take')}
        </Button>
      )}
    </div>
  )
}

interface StagePathProps {
  card: DealCardModel
  place: (title: string, action: Placing) => Promise<void>
  /**
   * Дни на этапах текущей воронки по id этапа (ответ `stage-entries`, тикет
   * crm-pipedrive-look/34). Этапа нет — у него только название; null — дни ещё не загружены
   * или не пришли: только названия.
   */
  days: ReadonlyMap<string, number> | null
}

function StagePath({ card, place, days }: StagePathProps) {
  const { t } = useTranslation('deal-card')
  const { deal, api, projectId } = card
  const pipeline = card.pipelines.find((item) => item.id === deal.pipelineId)
  const stages = pipeline?.stages ?? []
  const current = stages.findIndex((stage) => stage.id === deal.stageId)
  /** «N дн. · Етап» — на пройденных и текущем, если у этапа есть история; иначе название. */
  const label = (name: string, stageId: string, index: number) => {
    const count = index <= current ? days?.get(stageId) : undefined
    return count === undefined ? name : `${t('stages.days', { count })} · ${name}`
  }
  return (
    <ol className="deal-card__path" aria-label={t('stages.label')}>
      {stages.map((stage, index) => (
        <li key={stage.id} className="deal-card__path-item">
          <button
            type="button"
            className={cx(
              'deal-card__stage',
              index < current && 'deal-card__stage--done',
              index === current && 'deal-card__stage--current',
            )}
            aria-current={index === current ? 'step' : undefined}
            title={stage.name}
            disabled={!card.rights.edit || card.busy}
            onClick={() => {
              if (index === current) return
              void place(t('fill.stage', { stage: stage.name }), (custom, fill, key) =>
                api.changeStage(projectId, deal.id, stage.id, custom, fill, key),
              )
            }}
          >
            <span>{label(stage.name, stage.id, index)}</span>
          </button>
        </li>
      ))}
    </ol>
  )
}

function PipelineLink({ card, onOpen }: { card: DealCardModel; onOpen: () => void }) {
  const { deal } = card
  const pipeline = card.pipelines.find((item) => item.id === deal.pipelineId)
  const stage = pipeline?.stages.find((item) => item.id === deal.stageId)
  const text = `${pipeline?.name ?? '—'} → ${stage?.name ?? '—'}`
  if (!card.rights.edit) return <span className="deal-card__pipeline">{text}</span>
  return (
    <button type="button" className="deal-card__pipeline" onClick={onOpen}>
      {text}
    </button>
  )
}
