import { post } from './api.ts';

export function Cart({ items }: { items: string[] }) {
  const checkout = async (card: string) => {
    const result = await post<{ order: { id: string } }>('/checkout', { items, card });
    return result.order.id;
  };
  return (
    <button type="button" onClick={() => void checkout('tok_test')}>
      Pay for {items.length} items
    </button>
  );
}
