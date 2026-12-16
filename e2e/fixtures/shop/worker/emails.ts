import { takeEmail } from './queue.ts';

const MAIL_URL = 'https://mail.example.com/v1/send';

export async function sendNext() {
  const message = takeEmail();
  if (!message) return false;
  await fetch(MAIL_URL, { method: 'POST', body: JSON.stringify(message) });
  return true;
}

setInterval(() => void sendNext(), 1000);
