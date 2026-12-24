import { type Kysely, sql } from 'kysely'

// Скидка, налог, примечание и дробное количество строки товара (тикет crm-deals/22; решение
// владельца 2026-12-24, .scratch/crm-mvp/spec.md, 13.0.5, пункт 7).
//
// - quantity — десятичное, до 6 знаков после запятой, больше нуля (проверка 0011_products прежняя).
// - discount и discount_type — скидка процентом (0–100, до 4 знаков) или суммой в валюте сделки
//   (с копейками); tax и tax_method — ставка налога в процентах и способ: без налога, в цене, сверху;
//   comment — примечание, пустого не бывает.
// - Сумму строки база не считает и не проверяет: формула и предел «скидка не больше суммы строки» —
//   в packages/shared/src/deal-lines.ts, один на сервер и экран.
// - Прежние строки: скидка и налог 0, количество то же.
// - Изоляция проектов — прежняя политика строк deal_product; роли приложения — UPDATE новых
//   столбцов.
// - Откат: есть дробное количество, скидка, налог или примечание — отказ с числом строк, данные не
//   меняются.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table deal_product
      alter column quantity type numeric(13, 6),
      add column discount numeric(16, 4) not null default 0,
      add column discount_type text not null default 'percentage',
      add column tax numeric(7, 4) not null default 0,
      add column tax_method text not null default 'none',
      add column comment text,
      add constraint deal_product_discount_valid check (
        discount >= 0 and case discount_type
          when 'percentage' then discount <= 100
          when 'amount' then discount = round(discount, 2)
          else false
        end
      ),
      add constraint deal_product_tax_valid check (
        tax between 0 and 100 and tax_method in ('none', 'inclusive', 'exclusive')
      ),
      add constraint deal_product_comment_valid check (
        btrim(comment) <> '' and char_length(comment) <= 5000
      )
  `.execute(db)
  await sql`
    grant update (discount, discount_type, tax, tax_method, comment) on deal_product to alpi_app
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Без записи в строки до конца миграции: иначе новая могла бы появиться после подсчёта.
  await sql`lock table deal_product in share row exclusive mode`.execute(db)
  const { rows } = await sql<Record<'fractions' | 'discounts' | 'taxes' | 'comments', number>>`
    select
      count(*) filter (where quantity <> trunc(quantity))::int as fractions,
      count(*) filter (where discount <> 0)::int as discounts,
      count(*) filter (where tax <> 0 or tax_method <> 'none')::int as taxes,
      count(*) filter (where comment is not null)::int as comments
    from deal_product
  `.execute(db)
  const { fractions = 0, discounts = 0, taxes = 0, comments = 0 } = rows[0] ?? {}
  if (fractions + discounts + taxes + comments > 0) {
    throw new Error(
      `откат 0078_line_discount_tax_comment невозможен: строк товаров с дробным количеством — ${fractions}, со скидкой — ${discounts}, с налогом — ${taxes}, с примечанием — ${comments}. Уберите их; данные не изменены.`,
    )
  }
  await sql`
    alter table deal_product
      drop column discount,
      drop column discount_type,
      drop column tax,
      drop column tax_method,
      drop column comment,
      alter column quantity type integer
  `.execute(db)
}
