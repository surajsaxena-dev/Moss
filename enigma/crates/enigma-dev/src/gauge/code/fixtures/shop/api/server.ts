// @ts-nocheck
import express from 'express';
import { requireUser } from './auth.ts';
import { importOrders } from './import.ts';
import { getOrder, listOrders } from './orders.ts';
import { charge } from './payments.ts';

const app = express();
app.use(express.json());

app.get('/orders', requireUser, async (_req, res) => {
  res.json(await listOrders());
});

app.get('/orders/:id', requireUser, async (req, res) => {
  const order = await getOrder(req.params.id);
  if (order) res.json(order);
  else res.status(404).json({ error: 'There is no order with this id.' });
});

app.post('/orders/import', requireUser, async (req, res) => {
  res.json(await importOrders(req.body.rows));
});

app.post('/checkout', requireUser, async (req, res) => {
  res.json(await charge(req.body.orderId, req.body.amountCents));
});

const port = Number(process.env.PORT ?? 4000);
app.listen(port, () => console.log(`The shop API listens on port ${port}.`));
