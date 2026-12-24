import type { ProjectPlan } from './plan.ts'

// Владельцы контактов и организаций для pnpm seed (тикет crm-pipedrive-look/38; владелец —
// тикет 46, migrations/0053_record_owner.ts; GLOSSARY.md — «Владелец контакта») — чистая
// функция от плана проекта, без генератора: люди, сделки и всё остальное при том же зерне не
// меняются.
//
// - Владелец контакта — ответственный первой по порядку плана сделки, где контакт основной и
//   ответственный есть (как в Pipedrive: персона числится за менеджером, который её ведёт).
//   Контакт без таких сделок — без владельца.
// - Владелец организации — владелец первого по порядку плана её контакта, у которого владелец
//   есть; иначе — без владельца.
// - Владелец пишется только при создании записи (store.ts). Повторный seed без --reset
//   владельца не ставит: ни контактам и организациям, созданным до этого тикета, ни тем, кому
//   его поменяли или сняли руками.

/** Проставляет `ownerKey` контактам и организациям плана `project` (см. заголовок). */
export function addRecordOwners(project: ProjectPlan): void {
  const contactOwner = new Map<string, string>()
  for (const deal of project.deals) {
    const { contactKey, ownerKey } = deal
    if (contactKey !== null && ownerKey !== null && !contactOwner.has(contactKey)) {
      contactOwner.set(contactKey, ownerKey)
    }
  }
  const organizationOwner = new Map<string, string>()
  for (const contact of project.contacts) {
    contact.ownerKey = contactOwner.get(contact.key) ?? null
    const { organizationKey, ownerKey } = contact
    if (organizationKey !== null && ownerKey && !organizationOwner.has(organizationKey)) {
      organizationOwner.set(organizationKey, ownerKey)
    }
  }
  for (const organization of project.organizations) {
    organization.ownerKey = organizationOwner.get(organization.key) ?? null
  }
}
