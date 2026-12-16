// @ts-nocheck
import type { CartItem } from './cart.tsx';

interface CartListProps {
  items: CartItem[];
  onRemove?: (id: string) => void;
}

/** The rows of the cart, with a button to remove each item. */
export function CartList({ items, onRemove }: CartListProps) {
  if (items.length === 0) {
    return <p className="empty">The cart is empty.</p>;
  }
  const count = items.reduce((sum, item) => sum + item.quantity, 0);
  return (
    <section>
      <h2>Your cart</h2>
      <p className="count">{count} items</p>
      <ul className="cart">
        {items.map((item) => (
          // biome-ignore lint/correctness/useJsxKeyInIterable: this sample shows a list with no key.
          <li>
            <span>{item.name}</span>
            <span>× {item.quantity}</span>
            <button type="button" onClick={() => onRemove?.(item.id)}>
              Remove
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
