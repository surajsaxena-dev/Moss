/**
 * The assistant panels: thinking follows each model (the levels of its program, Auto as the
 * default of the model, no row for a model with no levels), the list of models, and the four modes
 * with the consents that Keep and Auto need.
 */
import { describe, expect, it } from 'vitest';
import { chipOf } from '../src/moss/ai/Composer.tsx';
import {
  AUTO_BARS,
  effortBars,
  levelLabel,
  levelsOf,
  MAIN_MODELS,
  type ModelInfo,
  modelOf,
  moreWords,
  noModels,
  splitModels,
  thinkChoices,
  thinkIndex,
  thinkNote,
} from '../src/moss/ai/levels.ts';
import type { ProviderInfo, SessionInfo } from '../src/moss/ai/model.ts';
import {
  isMode,
  MODE_INFO,
  MODE_NEEDS,
  MODES,
  missingScopes,
  modeHeading,
  modeIndex,
  modeRefused,
  modeWhy,
  START_MODE,
} from '../src/moss/ai/modes.ts';

const model = (
  value: string,
  name: string,
  efforts: string[],
  defaultEffort?: string,
): ModelInfo => ({
  value,
  name,
  description: `${name} text`,
  efforts,
  defaultEffort: defaultEffort ?? null,
});

const FIVE = ['low', 'medium', 'high', 'xhigh', 'max'];

// The boards: Opus has five steps, Haiku has one speed, GPT has the steps that Codex lists,
// Gemini has three, and its Claude and GPT-OSS models have none.
const CLAUDE = [
  model('default', 'Default', FIVE),
  model('opus', 'Opus 5.5', FIVE),
  model('haiku', 'Haiku 4.5', []),
];
const CODEX = [model('gpt-6-luna', 'GPT-6 Luna', ['low', 'medium', 'high', 'ultra'], 'medium')];
const GEMINI = [
  model('gemini-3.8-flash', 'Gemini 3.8 Flash', ['low', 'medium', 'high']),
  model('claude-sonnet', 'Claude Sonnet', []),
];

describe('thinking follows each model', () => {
  it('lists the levels of the chosen model, and Auto first', () => {
    expect(levelsOf(CLAUDE, 'opus')).toEqual(FIVE);
    expect(thinkChoices(levelsOf(CLAUDE, 'opus')).map((c) => c.label)).toEqual([
      'Auto',
      'Low',
      'Medium',
      'High',
      'Extra',
      'Max',
    ]);
    // Codex lists its own steps, with a name that Moss has never seen.
    expect(thinkChoices(levelsOf(CODEX, 'gpt-6-luna')).map((c) => c.label)).toEqual([
      'Auto',
      'Low',
      'Medium',
      'High',
      'Ultra',
    ]);
    expect(thinkChoices(levelsOf(GEMINI, 'gemini-3.8-flash'))).toHaveLength(4);
  });

  it('sends null for Auto, and the level itself for the others', () => {
    const [auto, low, , , extra] = thinkChoices(FIVE);
    expect(auto?.value).toBeNull();
    expect(low?.value).toBe('low');
    expect(extra).toEqual({ value: 'xhigh', label: 'Extra' });
  });

  it('hides the row for a model with no levels, or one that is not in the list', () => {
    expect(thinkChoices(levelsOf(CLAUDE, 'haiku'))).toEqual([]);
    expect(thinkChoices(levelsOf(GEMINI, 'claude-sonnet'))).toEqual([]);
    expect(levelsOf(CLAUDE, 'unknown-model')).toEqual([]);
    expect(levelsOf([], null)).toEqual([]);
  });

  it('gives a session with no model the levels of the usual one', () => {
    expect(modelOf(CLAUDE, null)?.value).toBe('default');
    expect(levelsOf(CLAUDE, null)).toEqual(FIVE);
    // A list without a "default" entry: the first model is the usual one.
    expect(modelOf(CODEX, null)?.value).toBe('gpt-6-luna');
  });

  it('names a level, and leaves a new level of a program readable', () => {
    expect(['low', 'xhigh', 'max', 'minimal'].map(levelLabel)).toEqual([
      'Low',
      'Extra',
      'Max',
      'Minimal',
    ]);
    expect(levelLabel('deep-think')).toBe('Deep think');
  });

  it('finds the place of a level, and treats a level the model lacks as Auto', () => {
    expect(thinkIndex(FIVE, null)).toBe(0);
    expect(thinkIndex(FIVE, 'high')).toBe(3);
    expect(thinkIndex(['low', 'medium', 'high'], 'max')).toBe(0);
  });

  it('fills five bars for any list of levels', () => {
    expect([null, ...FIVE].map((e) => effortBars(e, FIVE))).toEqual([AUTO_BARS, 1, 2, 3, 4, 5]);
    // Three levels spread over five bars; the top level always fills all five.
    expect(['low', 'medium', 'high'].map((e) => effortBars(e, ['low', 'medium', 'high']))).toEqual([
      2, 4, 5,
    ]);
    expect(effortBars('high', ['high'])).toBe(5);
    // A level that is not in the list is Auto.
    expect(effortBars('ultra', FIVE)).toBe(AUTO_BARS);
  });

  it('says what each step is, and what Auto means for the model', () => {
    expect(thinkNote(CLAUDE[1] ?? null, null)).toBe('Auto lets Opus 5.5 choose how long to think.');
    expect(thinkNote(CODEX[0] ?? null, null)).toBe('Auto lets GPT-6 Luna choose. It uses Medium.');
    expect(thinkNote(CLAUDE[1] ?? null, 'xhigh')).toMatch(/^Extra:/);
    expect(thinkNote(CODEX[0] ?? null, 'ultra')).toBe(
      'Ultra: one of the steps that GPT-6 Luna lists.',
    );
  });
});

describe('the list of models', () => {
  const many = [
    model('default', 'Default', FIVE),
    ...Array.from({ length: 10 }, (_, i) => model(`m${i}`, `Model ${i}`, FIVE)),
  ];

  it('shows the usual model first, the main ones, and the rest behind "N more models"', () => {
    const l = splitModels(many, null, false);
    expect(l.shown.map((m) => m.value)).toEqual(['default', 'm0', 'm1']);
    expect(l.shown).toHaveLength(MAIN_MODELS);
    expect(l.more).toBe(8);
    expect(moreWords(l.more)).toBe('8 more models');
    expect(moreWords(1)).toBe('1 more model');
  });

  it('puts the usual model first even when the program lists it later', () => {
    const l = splitModels([model('a', 'A', []), model('default', 'Default', [])], null, false);
    expect(l.shown.map((m) => m.value)).toEqual(['default', 'a']);
  });

  it('always shows the model of the session, and the whole list when it is open', () => {
    const l = splitModels(many, 'm7', false);
    expect(l.shown.map((m) => m.value)).toContain('m7');
    expect(l.more).toBe(7);
    const open = splitModels(many, null, true);
    expect(open.shown).toHaveLength(11);
    expect(open.more).toBe(0);
  });

  it('shows a short list whole', () => {
    expect(splitModels(CLAUDE, null, false).more).toBe(0);
  });

  it('never leaves the list empty without saying why', () => {
    expect(noModels(false, false, [])).toBe('missing');
    expect(noModels(true, false, [])).toBe('signed-out');
    expect(noModels(true, true, [])).toBe('none');
    expect(noModels(true, true, CLAUDE)).toBeNull();
  });
});

describe('the chip of the composer', () => {
  const session = (over: Partial<SessionInfo> = {}): SessionInfo => ({
    id: 'as_1',
    provider: 'claude',
    profileId: 'default',
    repoId: 'r1',
    title: '',
    model: 'opus',
    effort: null,
    commands: false,
    budget: { maxUsd: null, maxTokens: null },
    state: 'idle',
    usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: null, turns: 0 },
    parent: null,
    createdAt: '',
    updatedAt: '',
    ...over,
  });
  const provider = (over: Partial<ProviderInfo> = {}): ProviderInfo => ({
    id: 'claude',
    name: 'Claude',
    installed: true,
    version: '2.1.292',
    install: null,
    models: CLAUDE,
    problem: null,
    consentScope: 'claude',
    canFork: true,
    profiles: [
      {
        id: 'default',
        name: 'Personal',
        createdAt: '',
        hasKey: false,
        auth: { signedIn: true, method: 'subscription', plan: 'max', account: 's•••@x.com' },
        problem: null,
        budget: { dailyUsd: null, dailyTokens: null },
      },
    ],
    ...over,
  });

  it('shows the model, the mode and the level', () => {
    const v = chipOf(session({ effort: 'xhigh', mode: 'keep' }), [provider()]);
    expect(v).toEqual({ name: 'Opus 5.5', mode: 'Keep', thinking: 'Extra', levels: 5, bars: 4 });
  });

  it('starts in Ask with Auto when the kernel tells no mode', () => {
    const v = chipOf(session(), [provider()]);
    expect(v.mode).toBe('Ask');
    expect(v.thinking).toBe('Auto');
    expect(v.bars).toBe(AUTO_BARS);
  });

  it('has no bars for a model with no levels', () => {
    expect(chipOf(session({ model: 'haiku' }), [provider()]).levels).toBe(0);
  });

  it('says Signed out or Not installed in place of a model that it cannot name', () => {
    const out = provider({
      models: [],
      profiles: [
        {
          id: 'default',
          name: 'Personal',
          createdAt: '',
          hasKey: false,
          auth: { signedIn: false, method: null, plan: null, account: null },
          problem: 'Sign in to Claude Code first.',
          budget: { dailyUsd: null, dailyTokens: null },
        },
      ],
    });
    expect(chipOf(session(), [out]).name).toBe('Signed out');
    expect(chipOf(session(), [provider({ installed: false, models: [] })]).name).toBe(
      'Not installed',
    );
  });
});

describe('the four modes', () => {
  it('go from careful to on its own, and a new session starts in Ask', () => {
    expect([...MODES]).toEqual(['plan', 'ask', 'keep', 'auto']);
    expect(START_MODE).toBe('ask');
    expect(MODES.map(modeIndex)).toEqual([0, 1, 2, 3]);
    expect(MODES.every((m) => MODE_INFO[m].label && MODE_INFO[m].long && MODE_INFO[m].note)).toBe(
      true,
    );
    expect(isMode('keep')).toBe(true);
    expect(isMode('bypass')).toBe(false);
  });

  it('needs no consent for Plan and Ask, "write" for Keep, "write" and "shell" for Auto', () => {
    expect(MODE_NEEDS).toEqual({ plan: [], ask: [], keep: ['write'], auto: ['write', 'shell'] });
    expect(missingScopes('plan', undefined)).toEqual([]);
    expect(missingScopes('ask', {})).toEqual([]);
    expect(missingScopes('keep', undefined)).toEqual(['write']);
    expect(missingScopes('keep', { write: true })).toEqual([]);
    expect(missingScopes('auto', { write: true })).toEqual(['shell']);
    expect(missingScopes('auto', { write: false, shell: false })).toEqual(['write', 'shell']);
    expect(missingScopes('auto', { write: true, shell: true })).toEqual([]);
  });

  it('asks in plain words, and says why the mode stays when you say no', () => {
    expect(modeHeading('Claude')).toBe('MODE · HOW MUCH CLAUDE DOES ON ITS OWN');
    expect(modeWhy('keep', 'write')).toMatch(/^Keep writes/);
    expect(modeWhy('auto', 'shell')).toMatch(/^Auto runs read-only commands/);
    expect(modeRefused('keep', 'write')).toBe(
      'Keep needs Allow changes for this repo. The mode stays.',
    );
    expect(modeRefused('auto', 'shell')).toBe(
      'Auto needs Allow terminals for this repo. The mode stays.',
    );
  });
});
