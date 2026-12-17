import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync('shop.db');

export async function insertOrder(order: { id: string; items: string[] }) {
  db.prepare('INSERT INTO orders (id, items) VALUES (?, ?)').run(
    order.id,
    JSON.stringify(order.items),
  );
}

export async function selectOrders() {
  return db.prepare('SELECT * FROM orders ORDER BY created_at DESC').all();
}
