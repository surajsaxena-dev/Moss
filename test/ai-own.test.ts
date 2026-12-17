/**
 * Assistants of your own: the rules of their form, their names, their models and whether they can
 * answer.
 */
import { describe, expect, it } from 'vitest';
import { stateOfAccount } from '../src/moss/ai/account.ts';
import { modelsOf, nameOf, type ProfileInfo, type ProviderInfo } from '../src/moss/ai/model.ts';
import {
  addressProblem,
  describeOwn,
  EMPTY_FORM,
  formOf,
  formProblem,
  hostOf,
  isLocal,
  joinArgs,
  ownState,
  specOf,
  splitArgs,
} from '../src/moss/ai/own.ts';

const profile = (over: Partial<ProfileInfo> = {}): ProfileInfo => ({
  id: 'p_gemini1',
  name: 'Gemini',
  createdAt: '2026-12-01T10:00:00Z',
  hasKey: false,
  auth: { signedIn: true, method: null, plan: null, account: null },
  problem: null,
  budget: { dailyUsd: null, dailyTokens: null },
  own: { kind: 'agent', command: 'gemini', args: ['--acp'] },
  installed: true,
  models: [],
  ...over,
});

const own = (profiles: ProfileInfo[]): ProviderInfo => ({
  id: 'own',
  name: 'Your own',
  installed: profiles.length > 0,
  version: null,
  install: null,
  models: [],
  problem: null,
  consentScope: '',
  canFork: false,
  profiles,
});

describe('the arguments of a program', () => {
  it('splits a line as a terminal does, and quotes keep spaces', () => {
    expect(splitArgs('')).toEqual([]);
    expect(splitArgs('  --acp   --model big ')).toEqual(['--acp', '--model', 'big']);
    expect(splitArgs('--name "two words" \'it"s\' ""')).toEqual([
      '--name',
      'two words',
      'it"s',
      '',
    ]);
  });

  it('joins them back to the same line', () => {
    for (const args of [['--acp'], ['--name', 'two words'], ['it"s'], ['']])
      expect(splitArgs(joinArgs(args))).toEqual(args);
  });
});

describe('the address of a model', () => {
  it('takes https, and http on this Mac only', () => {
    expect(addressProblem('https://api.example.com/v1')).toBeNull();
    expect(addressProblem('http://localhost:11434/v1')).toBeNull();
    expect(addressProblem('http://127.0.0.1:1234/v1')).toBeNull();
    expect(addressProblem('http://example.com/v1')).toMatch(/only for a model on this Mac/);
    expect(addressProblem('ftp://example.com')).toMatch(/https/);
    expect(addressProblem('example.com')).toMatch(/whole address/);
  });

  it('keeps a key and a query out of the address', () => {
    expect(addressProblem('https://me:secret@example.com/v1')).toMatch(/key field/);
    expect(addressProblem('https://example.com/v1?key=1')).toMatch(/\?/);
  });

  it('knows a model on this Mac and the host of an address', () => {
    expect(isLocal('http://localhost:11434/v1')).toBe(true);
    expect(isLocal('https://api.example.com/v1')).toBe(false);
    expect(hostOf('http://localhost:11434/v1')).toBe('localhost:11434');
    expect(hostOf('not an address')).toBeNull();
  });
});

describe('the form', () => {
  it('says what is missing, one thing at a time', () => {
    expect(formProblem(EMPTY_FORM)).toBe('Give it a name.');
    const named = { ...EMPTY_FORM, name: 'Gemini' };
    expect(formProblem(named)).toMatch(/Type the program/);
    expect(formProblem({ ...named, command: 'gemini --acp' })).toMatch(
      /arguments in their own field/,
    );
    expect(formProblem({ ...named, command: '/Applications/My Agent/agent' })).toBeNull();
    expect(formProblem({ ...named, command: 'gemini', args: '--acp' })).toBeNull();
    const model = { ...named, kind: 'model' as const, baseUrl: 'http://localhost:11434/v1' };
    expect(formProblem(model)).toMatch(/name of the model/);
    expect(formProblem({ ...model, model: 'two words' })).toMatch(/no spaces/);
    expect(formProblem({ ...model, model: 'qwen3:8b' })).toBeNull();
    expect(formProblem({ ...named, name: 'x'.repeat(41), command: 'a' })).toMatch(/40/);
  });

  it('gives the kernel a clean spec, and reads one back', () => {
    const agent = { ...EMPTY_FORM, name: 'G', command: ' gemini ', args: '--acp "a b"' };
    expect(specOf(agent)).toEqual({ kind: 'agent', command: 'gemini', args: ['--acp', 'a b'] });
    const model = {
      ...EMPTY_FORM,
      kind: 'model' as const,
      name: 'M',
      baseUrl: 'https://x.dev/v1//',
      model: 'm',
    };
    expect(specOf(model)).toEqual({ kind: 'model', baseUrl: 'https://x.dev/v1', model: 'm' });
    const p = profile({ own: { kind: 'agent', command: 'gemini', args: ['--acp', 'a b'] } });
    expect(formOf(p)).toMatchObject({
      kind: 'agent',
      name: 'Gemini',
      command: 'gemini',
      args: '--acp "a b"',
    });
  });

  it('describes each one in a line', () => {
    expect(describeOwn({ kind: 'agent', command: '/usr/local/bin/gemini', args: ['--acp'] })).toBe(
      'Program · gemini --acp',
    );
    expect(
      describeOwn({ kind: 'model', baseUrl: 'http://localhost:11434/v1', model: 'qwen3' }),
    ).toBe('Model · qwen3 at localhost:11434');
  });
});

describe('an assistant of your own in the panel', () => {
  it('has its own name, and its own models', () => {
    const model = profile({
      id: 'p_local01',
      name: 'Local',
      own: { kind: 'model', baseUrl: 'http://localhost:11434/v1', model: 'qwen3' },
      models: [{ value: 'qwen3', name: 'qwen3' } as never],
    });
    const providers = [own([profile(), model])];
    expect(nameOf(providers, 'own', 'p_gemini1')).toBe('Gemini');
    expect(nameOf(providers, 'own', 'p_gone')).toBe('Your own');
    expect(nameOf(null, 'claude', 'default')).toBe('Claude');
    expect(modelsOf(providers[0], 'p_local01').map((m) => m.value)).toEqual(['qwen3']);
    expect(modelsOf(providers[0], 'p_gemini1')).toEqual([]);
  });

  it('cannot answer when its program is missing or its address wants a key', () => {
    const missing = profile({ installed: false });
    const keyless = profile({
      id: 'p_remote1',
      own: { kind: 'model', baseUrl: 'https://api.example.com/v1', model: 'm' },
      auth: { signedIn: false, method: null, plan: null, account: null },
    });
    const info = own([profile(), missing, keyless]);
    expect(ownState(profile())).toBe('ready');
    expect(ownState(missing)).toBe('missing');
    expect(ownState(keyless)).toBe('needs-key');
    expect(ownState({ ...keyless, hasKey: true })).toBe('ready');
    expect(stateOfAccount(info, 'p_gemini1')).toBe('signed-in');
    expect(stateOfAccount({ ...info, profiles: [missing] }, missing.id)).toBe('missing');
    expect(stateOfAccount(info, 'p_remote1')).toBe('signed-out');
  });
});
