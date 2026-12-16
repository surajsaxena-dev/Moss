const PAY_URL = process.env.PAY_URL ?? 'https://pay.example.com/v1/charges';

export async function charge(orderId: string, amountCents: number) {
  const res = await fetch(PAY_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${process.env.STRIPE_KEY}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ orderId, amountCents }),
  });
  if (!res.ok) throw new Error(`The payment failed with status ${res.status}.`);
  return (await res.json()) as { chargeId: string };
}
