/**
 * Whether an assistant can answer a question of Gusto. Pure: it reads the
 * providers that the store of the assistant panels knows (helper.ts gives it
 * those), so the tests check it with no assistant.
 */
import { PROVIDER_NAME } from '../ai/model.ts';

export type HelperState =
  | { kind: 'checking' }
  | { kind: 'ready'; name: string; model: string | null }
  | { kind: 'unavailable'; why: string };

interface ProviderLike {
  id: string;
  installed: boolean;
  problem?: string | null;
  profiles: Array<{ auth: { signedIn: boolean }; hasKey: boolean }>;
}

/** Whether an assistant can answer: from the providers that the store of the panels knows. Pure. */
export function helperState(
  providers: readonly ProviderLike[] | null,
  problem: { message: string } | null,
  open: string,
  model: string | null = null,
): HelperState {
  if (providers === null)
    return problem ? { kind: 'unavailable', why: problem.message } : { kind: 'checking' };
  const usable = (p: ProviderLike) =>
    p.installed && p.profiles.some((x) => x.auth.signedIn || x.hasKey);
  const pick = providers.find((p) => p.id === open && usable(p)) ?? providers.find(usable);
  if (pick) {
    const name = (PROVIDER_NAME as Record<string, string>)[pick.id] ?? pick.id;
    return { kind: 'ready', name, model };
  }
  if (!providers.some((p) => p.installed))
    return { kind: 'unavailable', why: 'No assistant program is installed on this Mac.' };
  return { kind: 'unavailable', why: 'No assistant is signed in on this Mac.' };
}
