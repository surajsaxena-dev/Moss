// @ts-nocheck
import { pool } from '../db/orders-repo.ts';
import { OrderCache } from './cache.ts';

export interface Order {
  id: string;
  customerId: string;
  totalCents: number;
}

export async function listOrders(): Promise<Order[]> {
  const { rows } = await pool.query('SELECT * FROM orders ORDER BY created_at DESC');
  return rows;
}

const cache = new OrderCache();

export async function getOrder(id: string): Promise<Order | null> {
  const hit = await cache.get(id);
  if (hit) return hit;
  const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [id]);
  if (rows[0]) await cache.put(rows[0]);
  return rows[0] ?? null;
}
