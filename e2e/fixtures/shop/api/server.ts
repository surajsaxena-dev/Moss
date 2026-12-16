import { createServer } from 'node:http';
import { requireSession } from './auth.ts';
import { createOrder, listOrders } from './orders.ts';
import { chargeCard } from './payments.ts';

const routes = {
  'GET /orders': listOrders,
  'POST /orders': createOrder,
  'POST /checkout': checkout,
};

async function checkout(body: { orderId: string; card: string }) {
  const order = await createOrder(body);
  const receipt = await chargeCard(order.id, body.card);
  return { order, receipt };
}

export const server = createServer(async (req, res) => {
  const route = routes[`${req.method} ${req.url}` as keyof typeof routes];
  if (!route) {
    res.writeHead(404).end();
    return;
  }
  const session = requireSession(req.headers.cookie);
  if (!session) {
    res.writeHead(401).end();
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
  const result = await route(body);
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
});

server.listen(4000);
