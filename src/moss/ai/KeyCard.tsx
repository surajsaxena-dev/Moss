/**
 * The API key of a profile: kept in the vault, never read back. Settings › Assistants and the
 * form of an assistant of your own use it.
 */
import { useState } from 'react';
import * as k from './kernel.ts';
import { PROVIDER_NAME, type ProviderId } from './model.ts';
import { Glint, Icon } from './parts.tsx';
import { loadProviders } from './store.ts';

function say(error: unknown): string {
  return k.problemOf(error).message;
}

export function KeyCard({
  provider,
  profileId,
  hasKey,
  label,
}: {
  provider: ProviderId;
  profileId: string;
  hasKey: boolean;
  /** The name in the label of the field: an assistant of your own has its own. */
  label?: string;
}) {
  const [value, setValue] = useState('');
  const [note, setNote] = useState<string | null>(null);
  return (
    <div className="ai-acct">
      <h3>
        <Icon name="key" size={18} />
        API key
      </h3>
      <input
        className="ai-field"
        type="password"
        autoComplete="off"
        aria-label={`${label ?? PROVIDER_NAME[provider]} API key`}
        placeholder={hasKey ? 'A key is in the vault' : 'Paste a key'}
        value={value}
        onChange={(e) => setValue(e.target.value)}
      />
      <div className="ai-row2">
        <Glint
          tone="p"
          disabled={value.trim().length < 8}
          onClick={async () => {
            try {
              await k.setKey(provider, profileId, value.trim());
              setValue('');
              setNote('The key is in the vault.');
              await loadProviders();
            } catch (error) {
              setNote(say(error));
            }
          }}
        >
          Keep the key
        </Glint>
        {hasKey ? (
          <Glint
            onClick={async () => {
              await k.setKey(provider, profileId, null).catch((e) => setNote(say(e)));
              await loadProviders();
            }}
          >
            Remove it
          </Glint>
        ) : null}
      </div>
      <p className="ai-note">{note ?? 'Kept in the vault. Moss never reads it back.'}</p>
    </div>
  );
}
