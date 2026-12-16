// @ts-nocheck
import { createRoot } from 'react-dom/client';
import { Cart } from './cart.tsx';

const items = [{ id: 'tea', name: 'Green tea', quantity: 2 }];
const prices = [{ itemId: 'tea', cents: 450 }];

const root = document.getElementById('root');
if (root) createRoot(root).render(<Cart items={items} prices={prices} />);
