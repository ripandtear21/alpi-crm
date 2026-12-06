import type { Kysely } from 'kysely'

// Коды полей проигрыша заняты и базой (тикет crm-pipedrive-look/47): заготовка ранней проверки —
// тела up и down появятся после ответа проверяющего.

export async function up(_db: Kysely<unknown>): Promise<void> {}

export async function down(_db: Kysely<unknown>): Promise<void> {}
