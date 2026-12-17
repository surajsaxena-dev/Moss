const pending: Array<{ kind: string; orderId: string }> = [];

export async function enqueueEmail(message: { kind: string; orderId: string }) {
  pending.push(message);
}

export function takeEmail() {
  return pending.shift() ?? null;
}
