import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { Socket } from 'node:net';
import { dirname, join, normalize } from 'node:path';
import { before, mock, test } from 'node:test';
import { preProcessFile } from 'typescript';
import type { CapturedPost, ShadowFault } from './participation-adapters.ts';
import { syntheticAnswer } from './participation-baseline.ts';
import { privateCanaries, participationCases, publicPersonas } from './participation-fixtures.ts';
import { runParticipationShadow } from './participation-shadow.ts';

let report: Awaited<ReturnType<typeof runParticipationShadow>>;
const posts: (CapturedPost & { scenario: 'normal' | ShadowFault })[] = [];
const providers = ['openai', 'google', 'jev'] as const;

before(async () => {
  const unexpected = () => { throw new Error('Unexpected network access in the shadow comparison'); };
  const fetch = mock.method(globalThis, 'fetch', unexpected);
  const socket = mock.method(Socket.prototype, 'connect', unexpected);
  try {
    report = await runParticipationShadow({ onPost: (post, scenario) => posts.push({ ...post, scenario }) });
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(socket.mock.callCount(), 0);
  } finally {
    socket.mock.restore();
    fetch.mock.restore();
  }
});

test('19 MAP candidate rows retain the raw Decision, fixed branch, final action and resulting public effects', () => {
  const { normal } = report;
  assert.equal(report.mode, 'offline-mock');
  assert.deepEqual([normal.turns, normal.candidateRows, normal.fixedRows, normal.eligibleRows, normal.mockPosts],
    [10, 19, 7, 12, 36]);
  // Independent transcript: key, raw provider text, final source, final action, public text count, reactions.
  const actual = normal.rows.map(row => [
    `${row.caseId}/${row.personaId}`, row.legacy?.raw ?? null, row.final.source, row.final.action,
    row.publicMessages, row.reactions,
  ]);
  assert.deepEqual(actual, [
    ['D01/A', 'RESPOND', 'llm_decision', 'RESPOND', 1, []], ['D01/B', 'IGNORE', 'llm_decision', 'IGNORE', 0, []],
    ['D02/A', 'IGNORE', 'llm_decision', 'IGNORE', 0, []], ['D02/B', 'RESPOND', 'llm_decision', 'RESPOND', 1, []],
    ['D03/A', null, 'recipient_target', 'RESPOND', 1, []], ['D03/B', 'STAMP:ACK', 'llm_decision', 'STAMP', 0, ['ACK']],
    ['D04/A', null, 'mentioned', 'RESPOND', 1, []], ['D04/B', 'IGNORE', 'llm_decision', 'IGNORE', 0, []],
    ['D05/A', 'STAMP:ACK', 'llm_decision', 'STAMP', 0, ['ACK']], ['D05/B', 'IGNORE', 'llm_decision', 'IGNORE', 0, []],
    ['D06/A', 'IGNORE', 'fallback', 'RESPOND', 1, []], ['D06/B', 'IGNORE', 'llm_decision', 'IGNORE', 0, []],
    ['D07/A', 'STAMP:THINK', 'fallback', 'RESPOND', 1, []], ['D07/B', 'IGNORE', 'llm_decision', 'IGNORE', 0, []],
    ['D08/A', null, 'recipient_target', 'RESPOND', 1, []], ['D08/B', null, 'recipient_target', 'RESPOND', 1, []],
    ['D09/A', null, 'broadcast', 'RESPOND', 0, []], ['D09/B', null, 'broadcast', 'RESPOND', 0, []],
    ['D10/A', null, 'recipient_target', 'RESPOND', 1, []],
  ]);
  for (const row of normal.rows) {
    assert.equal(row.final.reaction, row.reactions[0] ?? null);
    if (row.legacy) {
      const [action, reaction] = row.legacy.raw.split(':');
      assert.deepEqual([row.legacy.action, row.legacy.reaction, row.fixedSource], [action, reaction ?? null, null]);
      assert.equal(row.eligibilityReason, 'legacy_decision_observed');
    } else {
      assert.equal(row.fixedSource, row.final.source);
      assert.equal(row.eligibilityReason, `fixed:${row.fixedSource}`);
      assert.deepEqual([row.mockPosts, row.observations, row.input, row.digests], [0, [], null, null]);
    }
  }
  const ledger = report.candidateLedger;
  assert.deepEqual(ledger.filter(entry => entry.included).map(entry => [entry.caseId, entry.personaId]),
    normal.rows.map(row => [row.caseId, row.personaId]));
  assert.deepEqual(ledger.filter(entry => !entry.included).map(entry => [entry.caseId, entry.personaId, entry.reason]),
    [['D08', 'C', 'disabled'], ['D08', 'D', 'historical_identity'], ['D10', 'B', 'regeneration_other_persona']]);
});

test('all 36 normal POSTs carry the same public candidate input and one common question across wire formats', () => {
  const normalPosts = posts.filter(p => p.scenario === 'normal');
  assert.equal(normalPosts.length, 36);
  const question = report.question;
  assert.equal(question.id, 'agent_action');
  assert.equal(question.type, 'choice');
  assert.deepEqual(question.options.map(o => o.id), ['RESPOND', 'STAMP', 'IGNORE']);
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  for (const row of report.normal.rows) {
    const captured = normalPosts.filter(p => p.caseId === row.caseId && p.personaId === row.personaId);
    assert.equal(captured.length, row.mockPosts);
    if (!row.legacy) continue;
    assert.deepEqual(captured.map(p => p.provider).sort(), ['google', 'jev', 'openai']);
    assert.deepEqual(row.digests, { inputSha256: hash(row.input), questionsSha256: hash(JSON.stringify([question])) });
    const fixture = participationCases.find(c => c.id === row.caseId);
    const publicInput = JSON.parse(row.input);
    const explicitGroup = row.caseId === 'D03';
    assert.deepEqual(publicInput, {
      candidate: publicPersonas[row.personaId], post: fixture.post,
      history: fixture.history.map(({ speaker, text }) => ({ speaker: speaker === 'user' ? 'user' : publicPersonas[speaker].name, text })),
      speaking: row.caseId !== 'D02' ? { recentMessageCount: 0, lastSpokenDistance: null }
        : row.personaId === 'A' ? { recentMessageCount: 1, lastSpokenDistance: 5 } : { recentMessageCount: 2, lastSpokenDistance: 2 },
      recipient: explicitGroup ? { type: 'group', groupId: 'reception', isExplicitRecipient: true, isExplicitlyTargeted: false }
        : { type: 'auto', isExplicitRecipient: false, isExplicitlyTargeted: false },
    });
    for (const post of captured) {
      const body = JSON.parse(post.body);
      assert.equal(post.provider === 'jev' ? body.state : body.input, row.input);
      const criteria = Object.fromEntries(question.options.map(o => [o.id, o.description]));
      if (post.provider === 'openai') {
        assert.deepEqual(body.questions, [{ name: 'agent_action', type: 'choice', instructions: question.instructions,
          choices: question.options.map(({ id, description }) => ({ value: id, description })) }]);
      } else {
        assert.deepEqual(body.questions, { agent_action: { type: 'choice', instructions: question.instructions, criteria } });
      }
    }
  }
  for (const canary of Object.values(privateCanaries)) {
    assert.ok(!JSON.stringify(report).includes(canary));
    assert.ok(posts.every(p => !p.body.includes(canary)));
  }
  assert.ok(posts.every(p => !p.body.includes(syntheticAnswer)));
});

test('provider provenance and failed selections remain attributable to each provider, with at most one mock POST', () => {
  const models = { openai: 'gpt-6-luna', google: 'gemini-decision-1', jev: 'mock-jev' };
  for (const row of report.normal.rows.filter(r => r.legacy)) {
    assert.deepEqual(row.observations.map(o => o.provider), [...providers]);
    for (const o of row.observations) {
      assert.deepEqual([o.status, o.mockPosts, o.provenance], ['COMPLETED', 1, 'injected-transport']);
      assert.equal(o.requestedModel, models[o.provider]);
      assert.equal(o.responseModel, o.provider === 'google' ? null : models[o.provider]);
      assert.equal(o.reason, o.provider === 'google' ? 'RESPONSE_MODEL_NOT_REPORTED' : null);
      assert.equal(o.syntheticModel, o.provider === 'jev');
      assert.equal(o.usage.provider, o.provider);
      assert.deepEqual(o.probabilities.map(p => p.value).sort(), ['IGNORE', 'RESPOND', 'STAMP']);
      assert.equal(typeof o.confidence, 'number');
    }
  }
  const normal = report.normal.rows.find(r => r.caseId === 'D01' && r.personaId === 'A');
  assert.deepEqual(normal.observations.map(o => [o.provider, o.action]),
    [['openai', 'RESPOND'], ['google', 'STAMP'], ['jev', 'IGNORE']]);
  const exceptions = {
    'openai-refusal': ['openai', 'REFUSED', 1], 'jev-model-not-allowed': ['jev', 'NOT_DISPATCHED', 0],
    'google-503': ['google', 'OUTCOME_UNKNOWN', 1], 'google-invalid': ['google', 'INVALID_RESPONSE', 1],
    'jev-http-rejected': ['jev', 'HTTP_REJECTED', 1],
  } as const;
  assert.deepEqual(report.faults.map(f => f.fault).sort(), Object.keys(exceptions).sort());
  for (const { fault, row } of report.faults) {
    assert.deepEqual([row.caseId, row.personaId, row.legacy, row.final, row.input, row.digests],
      ['D01', 'A', normal.legacy, normal.final, normal.input, normal.digests]);
    const [failedProvider, status, expectedPosts] = exceptions[fault];
    const captured = posts.filter(p => p.scenario === fault);
    assert.equal(captured.length, 2 + expectedPosts);
    assert.equal(row.mockPosts, captured.length);
    assert.deepEqual(row.observations.map(o => o.provider), [...providers]);
    for (const observation of row.observations) {
      const { provider } = observation;
      const attempts = captured.filter(p => p.provider === provider);
      assert.equal(attempts.length, observation.mockPosts);
      if (provider === failedProvider) {
        assert.deepEqual([observation.status, observation.action, observation.mockPosts], [status, null, expectedPosts]);
      } else {
        assert.deepEqual(observation, normal.observations.find(o => o.provider === provider));
      }
      for (const p of attempts) {
        const original = posts.find(x => x.scenario === 'normal' && x.caseId === 'D01' && x.personaId === 'A' && x.provider === provider);
        assert.deepEqual([p.url, p.body], [original.url, original.body]);
      }
    }
  }
});

test('observation leaves the populated MAP store and FakeProvider untouched; a fresh run reproduces the report', async () => {
  assert.deepEqual(report.sideEffects.before, report.sideEffects.after);
  const before = report.sideEffects.before;
  const counters = ['decisions', 'reactions', 'publicMessageRevisions', 'providerLedgerEntries',
    'generationReceipts', 'generationCalls', 'databaseChanges'] as const;
  for (const counter of counters) {
    assert.ok(Number(before[counter]) > 0, `${counter} must witness a populated baseline`);
  }
  assert.deepEqual([report.externalProviderRequests, report.actualCostJPY], [0, 0]);
  assert.deepEqual(await runParticipationShadow(), report);
});

test('application modules import neither the shadow comparison nor its Decision adapters', () => {
  const roots = ['components', 'server', 'services', 'shared', 'utils'];
  const files = ['App.tsx', 'index.tsx', 'types.ts', 'constants.ts',
    ...roots.flatMap(root => readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter(file => /\.[cm]?[jt]sx?$/.test(file)).map(file => join(root, file)))];
  for (const file of files) {
    const { importedFiles } = preProcessFile(readFileSync(file, 'utf8'), true, true);
    for (const { fileName } of importedFiles) {
      const target = fileName.startsWith('.') ? join(dirname(file), fileName) : normalize(fileName.replace(/^@\//, ''));
      assert.doesNotMatch(target, /^test\/decision-providers(?:\/|$)/, file);
      if (!file.startsWith('server/decision-providers/')) {
        assert.doesNotMatch(target, /^server\/decision-providers(?:\/|$)/, `${file} imports ${fileName}`);
      }
    }
  }
});
