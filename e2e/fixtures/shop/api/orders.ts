import { insertOrder, selectOrders } from '../db/orders-repo.ts';
import { enqueueEmail } from '../worker/queue.ts';

export async function createOrder(body: { orderId?: string; items?: string[] }) {
  const order = { id: body.orderId ?? crypto.randomUUID(), items: body.items ?? [] };
  await insertOrder(order);
  await enqueueEmail({ kind: 'order-created', orderId: order.id });
  return order;
}

export async function listOrders() {
  return selectOrders();
}
