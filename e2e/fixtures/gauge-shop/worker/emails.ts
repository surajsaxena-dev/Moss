// @ts-nocheck
import { pool } from '../db/orders-repo.ts';
import { enqueue, next } from './queue.ts';

const MAIL_URL = process.env.MAIL_URL ?? 'https://mail.example.com/v1/send';
const PAID_SQL = "SELECT id, customer_id, total_cents FROM orders WHERE status = 'paid'";
const EMAIL_SQL = 'SELECT email FROM customers WHERE id = $1';

interface PaidOrder {
  id: string;
  customer_id: string;
  total_cents: number;
}

/** Put one receipt in the queue for each paid order. */
export async function queueReceipts(): Promise<number> {
  const { rows: orders } = await pool.query(PAID_SQL);
  let count = 0;
  for (const order of orders as PaidOrder[]) {
    if (order.total_cents <= 0) continue;
    const { rows } = await pool.query(EMAIL_SQL, [order.customer_id]);
    const email = rows[0]?.email;
    if (!email) continue;
    enqueue({ to: email, subject: `Your receipt for order ${order.id}`, body: receipt(order) });
    count++;
  }
  return count;
}

function receipt(order: PaidOrder): string {
  return `Thank you. We got ${(order.total_cents / 100).toFixed(2)} for order ${order.id}.`;
}

/** Send the next receipt of the queue. */
export async function sendNext(): Promise<boolean> {
  const job = next();
  if (!job) return false;
  await fetch(MAIL_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(job),
    signal: AbortSignal.timeout(5000),
  });
  return true;
}

setInterval(() => void queueReceipts(), 60_000);
setInterval(() => void sendNext(), 1_000);
