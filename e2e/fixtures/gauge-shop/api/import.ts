// @ts-nocheck
import { pool } from '../db/orders-repo.ts';

/** One row of an order import, as the shop owner uploads it. */
export interface ImportRow {
  orderId: string;
  customerId: string;
  totalCents: number;
}

export interface ImportResult {
  added: number;
  skipped: number;
  duplicates: number;
}

/** A row needs an order id, a customer and a total. */
function isValid(row: ImportRow): boolean {
  return row.orderId.length > 0 && row.customerId.length > 0 && row.totalCents > 0;
}

/** Add the rows that are new. A row with the same order id as an earlier row is a duplicate. */
export async function importOrders(rows: ImportRow[]): Promise<ImportResult> {
  const valid = rows.filter(isValid);
  const duplicates = new Set(findDuplicates(valid));
  const fresh = valid.filter((row) => !duplicates.has(row));
  await pool.query(
    'INSERT INTO orders (id, customer_id, total_cents) SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::int[])',
    [fresh.map((r) => r.orderId), fresh.map((r) => r.customerId), fresh.map((r) => r.totalCents)],
  );
  return { added: fresh.length, skipped: rows.length - valid.length, duplicates: duplicates.size };
}

/**
 * The rows whose order id is in an earlier row too. This happens when the
 * owner uploads the same file two times.
 */
export function findDuplicates(rows: ImportRow[]): ImportRow[] {
  const duplicates: ImportRow[] = [];
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      if (rows[i].orderId === rows[j].orderId) duplicates.push(rows[j]);
    }
  }
  return duplicates;
}
