// @ts-nocheck
import { CartList } from './CartList.tsx';

export interface CartItem {
  id: string;
  name: string;
  quantity: number;
}

export interface Price {
  itemId: string;
  cents: number;
}

export function totalOf(items: CartItem[], prices: Price[]): number {
  let total = 0;
  for (const item of items) {
    const price = prices.find((p) => p.itemId === item.id);
    total += (price?.cents ?? 0) * item.quantity;
  }
  return total;
}

export function Cart({ items, prices }: { items: CartItem[]; prices: Price[] }) {
  return (
    <section>
      <CartList items={items} />
      <p>Total: {(totalOf(items, prices) / 100).toFixed(2)}</p>
    </section>
  );
}
