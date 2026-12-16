/**
 * The security check of a repo, a view of the assistant pane: packages
 * with known flaws (OSV.dev: only names and versions leave the Mac),
 * secrets in the files and the history (on this Mac only), and updates of
 * the assistant tools. Upgrade puts the bumps into Changes to write.
 */
import { useEffect, useState } from 'react';
import { Orb } from '../../ui/fx/index.ts';
import { openFile } from '../docs.ts';
import * as k from './kernel.ts';
import type { ProviderId } from './model.ts';
import { Glint, Icon } from './parts.tsx';
import { loadScan, startScan, upgradeFindings, useAi } from './store.ts';

type Tab = 'deps' | 'secrets' | 'updates';

const SEV_ORDER: Record<k.Severity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  unknown: 4,
};

function providerOfTool(tool: string): ProviderId | null {
  if (/claude/i.test(tool)) return 'claude';
  if (/codex|chatgpt|openai/i.test(tool)) return 'chatgpt';
  // The Antigravity CLI, and the companion extension of the room from Google.
  if (/antigravity|gemini/i.test(tool)) return 'antigravity';
  return null;
}

function ago(iso: string | null): string {
  if (!iso) return '';
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
}

export function SecurityView({ repoId }: { repoId: string }) {
  const scan = useAi((s) => (s.scan?.repoId === repoId ? s.scan : null));
  const [tab, setTab] = useState<Tab>('deps');
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const [bumped, setBumped] = useState(0);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    void loadScan(repoId);
  }, [repoId]);
  const deps = [...(scan?.deps?.findings ?? [])].sort(
    (a, b) =>
      Number(b.malicious) - Number(a.malicious) || SEV_ORDER[a.severity] - SEV_ORDER[b.severity],
  );
  const chosen =
    picked ??
    new Set(
      deps
        .filter((d) => d.malicious || d.fixed)
        .filter((d) => d.severity !== 'low' || d.malicious)
        .map((d) => d.id),
    );
  const secrets = scan?.secrets?.findings ?? [];
  const updates = scan?.updates ?? [];
  const running = scan?.state === 'running';
  const tabs: Array<[Tab, string, number, boolean]> = [
    ['deps', 'Packages', deps.length, deps.length > 0],
    ['secrets', 'Secrets', secrets.length, secrets.length > 0],
    ['updates', 'Tools', updates.filter((u) => u.update).length, false],
  ];
  return (
    <div className="ai-body-in" data-testid="ai-security">
      <div className="ai-segs" role="tablist" aria-label="Security check">
        {tabs.map(([id, label, n, bad]) => (
          <button
            type="button"
            key={id}
            role="tab"
            aria-selected={tab === id}
            className={tab === id ? 'is-on' : ''}
            onClick={() => setTab(id)}
          >
            {label}
            {scan ? <span className={`ai-cnt2${bad ? '' : ' is-z'}`}>{n}</span> : null}
          </button>
        ))}
      </div>
      <div className="ai-scanned">
        {running ? <Orb activity="reading" size={20} /> : <Icon name="check" size={14} />}
        <span>
          {!scan
            ? 'No check yet.'
            : running
              ? 'Checking…'
              : tab === 'deps'
                ? `${scan.deps?.packages ?? 0} packages · ${ago(scan.endedAt)}`
                : tab === 'secrets'
                  ? `${scan.secrets?.files ?? 0} files and ${scan.secrets?.commits ?? 0} commits, on this Mac only`
                  : `Checked ${ago(scan.endedAt)}`}
        </span>
        <button
          type="button"
          className="ai-lnk"
          disabled={running}
          onClick={() => void startScan(repoId)}
        >
          {scan ? 'Check again' : 'Check this repo'}
        </button>
      </div>
      {tab === 'deps' ? (
        <>
          {bumped ? (
            <div className="ai-bumped" role="status">
              <span className="ai-ni">
                <Icon name="check" />
              </span>
              <div>
                <strong>
                  {bumped} change{bumped === 1 ? '' : 's'} wait in Changes to write
                </strong>
                <p>
                  Try them first. A proof run installs them in a scratch copy and runs your tests.
                </p>
                <div className="ai-acts">
                  <Glint
                    tone="p"
                    size="sm"
                    onClick={() => useAi.setState({ view: 'proof', proof: null })}
                  >
                    Proof run
                  </Glint>
                  <Glint size="sm" onClick={() => useAi.setState({ view: 'changes' })}>
                    Open Changes
                  </Glint>
                </div>
              </div>
            </div>
          ) : null}
          {deps.map((d) => (
            <div className="ai-vuln" key={d.id}>
              <div className="ai-vtop">
                <strong>
                  {d.package.name} {d.package.version}
                </strong>
                <span className={`ai-sev ${d.malicious ? 'is-mal' : `is-${d.severity}`}`}>
                  {d.malicious ? 'MALICIOUS' : d.severity.toUpperCase()}
                </span>
              </div>
              <p>{d.summary || 'A known problem.'}</p>
              <div className="ai-vfix">
                {d.fixed ? (
                  <>
                    <span>{d.package.version}</span>
                    <Icon name="send" size={13} />
                    <b>{d.fixed}</b>
                  </>
                ) : (
                  <span>{d.malicious ? 'No safe version' : 'No fixed version yet'}</span>
                )}
                <span className="ai-cve">
                  {d.aliases.find((a) => a.startsWith('CVE-')) ?? d.id}
                </span>
              </div>
              {d.fixed || d.malicious ? (
                <label>
                  <input
                    type="checkbox"
                    checked={chosen.has(d.id)}
                    onChange={() => {
                      const next = new Set(chosen);
                      if (next.has(d.id)) next.delete(d.id);
                      else next.add(d.id);
                      setPicked(next);
                    }}
                  />
                  {d.malicious ? `Take it out of ${d.package.file.split('/').pop()}` : 'Upgrade'}
                </label>
              ) : null}
            </div>
          ))}
          {deps.length ? (
            <Glint
              tone="p"
              disabled={chosen.size === 0}
              onClick={async () => {
                const n = await upgradeFindings(repoId, [...chosen]);
                setBumped(n);
              }}
            >
              Upgrade {chosen.size}
            </Glint>
          ) : scan && !running ? (
            <p className="ai-note">No package of this repo has a known problem.</p>
          ) : null}
          <p className="ai-note">
            Only the names and versions of packages go to OSV.dev. Moss asks you once for each repo.
          </p>
        </>
      ) : null}
      {tab === 'secrets' ? (
        <>
          {secrets.map((f) => (
            <div className="ai-secr" key={f.id}>
              <div className="ai-vtop">
                <strong>{f.label}</strong>
                <span className={`ai-wtag${f.where === 'history' ? ' is-h' : ''}`}>
                  {f.where === 'history' ? 'IN GIT HISTORY' : 'IN THE FILES'}
                </span>
              </div>
              <span className="ai-where">
                {f.path}
                {f.line ? `:${f.line}` : ''}
                {f.commit ? ` · commit ${f.commit.slice(0, 7)}` : ''}
              </span>
              {f.preview ? (
                <div className="ai-mask" title="Masked value">
                  {f.preview}
                </div>
              ) : null}
              {f.where === 'history' ? (
                <p className="ai-note">
                  It stays in the history after a fix. Turn the key off where it was made, and make
                  a new one.
                </p>
              ) : f.kind === 'secret-file' ? (
                <p className="ai-note">
                  Git tracks this file. Add it to .gitignore, and keep its values in the vault.
                </p>
              ) : (
                <div className="ai-row2">
                  <Glint
                    size="sm"
                    onClick={() => void openFile(repoId, f.path, f.line ?? undefined)}
                  >
                    Open the line
                  </Glint>
                </div>
              )}
            </div>
          ))}
          {scan && !running && secrets.length === 0 ? (
            <p className="ai-note">No secret found.</p>
          ) : null}
        </>
      ) : null}
      {tab === 'updates' ? (
        <>
          {updates.map((u) => {
            const p = providerOfTool(u.tool);
            // A program that updates itself: its version and its command, and no "latest".
            if (u.source === 'self')
              return (
                <div className="ai-tool2" key={u.id}>
                  <strong>{u.tool}</strong>
                  <small>
                    {u.installed ?? 'not installed'}
                    {u.installed && u.command ? ` · ${u.command}` : null}
                  </small>
                  <span className="ai-note">Updates itself</span>
                </div>
              );
            return (
              <div className="ai-tool2" key={u.id}>
                <strong>{u.tool}</strong>
                <small>
                  {u.installed ?? 'not installed'}
                  {u.update && u.latest ? (
                    <>
                      {' '}
                      → <b>{u.latest}</b>
                    </>
                  ) : null}
                </small>
                {u.update && p && u.source === 'npm' ? (
                  <Glint
                    tone="p"
                    size="sm"
                    data-hue={p}
                    onClick={() =>
                      void k.install(p, repoId).catch((e) => setNote(k.problemOf(e).message))
                    }
                  >
                    Update
                  </Glint>
                ) : u.update ? (
                  <span className="ai-note">Update in the room</span>
                ) : (
                  <span className="ai-okk">
                    <Icon name="check" size={14} />
                    Up to date
                  </span>
                )}
              </div>
            );
          })}
          <p className="ai-note">
            Update opens a terminal with the official command and needs the shell consent. The names
            of the tools went to npm and Open VSX to find new versions. The Antigravity CLI updates
            itself: run its command in a terminal to check.
          </p>
        </>
      ) : null}
      {note ? (
        <p className="ai-note" role="status">
          {note}
        </p>
      ) : null}
    </div>
  );
}
