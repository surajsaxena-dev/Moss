const sessions = new Map<string, { userId: string; expires: number }>();

export function requireSession(cookie: string | undefined) {
  const id = /sid=([a-z0-9]+)/.exec(cookie ?? '')?.[1];
  if (!id) return null;
  const session = sessions.get(id);
  if (!session || session.expires < Date.now()) return null;
  return session;
}
