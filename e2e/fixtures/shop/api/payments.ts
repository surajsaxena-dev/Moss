const PAY_URL = 'https://pay.example.com/v1/charges';

export async function chargeCard(orderId: string, card: string) {
  const res = await fetch(PAY_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ orderId, card }),
  });
  if (!res.ok) throw new Error(`The payment failed: ${res.status}`);
  return (await res.json()) as { chargeId: string };
}
