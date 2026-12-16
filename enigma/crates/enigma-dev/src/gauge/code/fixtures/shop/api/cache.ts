// @ts-nocheck
import { Redis } from 'ioredis';
import type { Order } from './orders.ts';

const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');

/** Keeps each order in memory, and in Redis for one hour. */
export class OrderCache {
  private byId = new Map<string, Order>();

  async get(id: string): Promise<Order | null> {
    const hit = this.byId.get(id);
    if (hit) return hit;
    const text = await redis.get(`order:${id}`);
    return text ? (JSON.parse(text) as Order) : null;
  }

  async put(order: Order): Promise<void> {
    this.byId.set(order.id, order);
    await redis.set(`order:${order.id}`, JSON.stringify(order), 'EX', 3600);
  }
}
