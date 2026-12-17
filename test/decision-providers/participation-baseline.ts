import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MessageDTO } from '../../shared/app-contracts/index.ts';
import { AppDatabase } from '../../server/app-data/db.ts';
import { ConversationRepository } from '../../server/app-data/repository.ts';
import { digest } from '../../server/app-data/validation.ts';
import { AuthorizationPolicy, PUBLIC_USER_OPERATIONS } from '../../server/auth/authorization.ts';
import { GenerationCoordinator } from '../../server/generation/coordinator.ts';
import { FakeProvider, type ProviderResult } from '../../server/generation/provider.ts';
import {
  GROUP_ID, buildParticipationInput, participationCases, privateCanaries, publicPersonas,
  type CandidateId, type CaseId, type ParticipationCase,
} from './participation-fixtures.ts';

const actor = { actorId: 'shadow-fixture', workspaceId: 'shadow-workspace' };
const candidates = ['A', 'B'] as const;
export const syntheticAnswer = '回答後に生成した展示案内です。';
type Action = 'RESPOND' | 'STAMP' | 'IGNORE';
type LegacyDecision = { raw: string; action: Action; reaction: string | null };

export interface BaselineRow {
  caseId: CaseId;
  personaId: CandidateId;
  name: string;
  fixedSource: string | null;
  legacy: LegacyDecision | null;
  final: { action: Action; source: string; reaction: string | null };
  publicMessages: number;
  reactions: string[];
}

export interface BaselineData {
  rows: BaselineRow[];
  candidateLedger: {
    caseId: CaseId; personaId: CandidateId | 'C' | 'D'; name: string;
    included: boolean; reason: 'candidate' | 'disabled' | 'historical_identity' | 'regeneration_other_persona';
  }[];
}

function decodeLegacy(raw: string): LegacyDecision {
  if (raw === 'RESPOND' || raw === 'IGNORE') return { raw, action: raw, reaction: null };
  const stamp = /^STAMP:(ACK|AGREE|THINK|AMUSED|CARE|DISAGREE)$/.exec(raw);
  assert.ok(stamp, 'unrecognized scripted MAP decision');
  return { raw, action: 'STAMP', reaction: stamp[1] };
}

function mockReply(text: string): ProviderResult {
  return { text, finish: 'STOP',
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, completeness: 'COMPLETE', semantics: 'synthetic-v1' },
  };
}

function registerRoom(repository: ConversationRepository, fixture: ParticipationCase) {
  const room = repository.createRoom(actor, {
    title: fixture.id,
    internalStateSettings: { enabled: fixture.id === 'D09' },
  });
  const ids = { A: fixture.id + '-A', B: fixture.id + '-B', C: fixture.id + '-C' };
  for (const key of candidates) {
    const { name, scope } = publicPersonas[key];
    repository.createPersona(actor, room.id, {
      name, description: scope, model: 'synthetic', systemInstruction: privateCanaries.setting,
      groups: key === 'A' ? [GROUP_ID] : [],
      subAgents: [{ id: 'synthetic-worker', name: '模擬Worker', model: 'synthetic',
        provider: 'synthetic', isEnabled: false, systemInstruction: privateCanaries.worker }],
    }, { personaId: ids[key] });
  }
  if (fixture.id === 'D08') {
    repository.createPersona(actor, room.id, {
      name: publicPersonas.C.name, model: 'synthetic', isEnabled: false,
    }, { personaId: ids.C });
    repository.withImport('shadow-import', () => repository.createHistoricalPersona(actor, room.id, {
      legacyRoomId: fixture.id, legacyPersonaId: 'D',
    }));
  }
  for (const message of fixture.history) {
    if (message.speaker === 'user') {
      repository.appendMessage(actor, room.id, { role: 'user', content: message.text });
    } else {
      repository.appendMessage(actor, room.id, { role: 'model', personaId: ids[message.speaker], segments: [
        { channel: 'public_message', visibility: 'public', content: message.text },
        { channel: 'private_state', visibility: 'self_only', content: privateCanaries.memo },
      ] });
    }
  }
  return { room: repository.getRoom(actor, room.id), ids };
}

async function runCase(
  app: AppDatabase, repository: ConversationRepository, policy: AuthorizationPolicy, fixture: ParticipationCase,
  baseline: BaselineData, providers: FakeProvider[],
) {
  const { room, ids } = registerRoom(repository, fixture);
  const rawByCandidate = new Map<CandidateId, { raw: string; ordinal: number }>();
  let setup = fixture.id === 'D10';
  let callOffset = 0;
  const provider = new FakeProvider((request, index) => {
    if (request.purpose === 'memory') {
      return mockReply(JSON.stringify({ memory_export: [{ visibility: 'self_only', content: privateCanaries.memo }] }));
    }
    if (request.purpose === 'answer') {
      return mockReply(request.structured ? JSON.stringify({ public_message: syntheticAnswer }) : syntheticAnswer);
    }
    assert.equal(request.purpose, 'decision');
    // The mock identifies the actual requested persona, not the position in a queue.
    const owners = candidates.filter(key =>
      request.systemInstruction.includes('あなたは「' + publicPersonas[key].name + '」という名前のエージェントです。'));
    assert.equal(owners.length, 1, 'unbound or ambiguous legacy call');
    const key = owners[0];
    // Cross-check the allowed activity/recipient metadata against the coordinator's actual decision context.
    // No compiled prompt or provider payload is copied into the observation.
    const { speaking, recipient } = JSON.parse(buildParticipationInput(fixture, key));
    const last = speaking.lastSpokenDistance === null ? 'never' : speaking.lastSpokenDistance + ' messages ago';
    const lines = request.systemInstruction.split('\n');
    for (const line of [
      '- messages in last 8: ' + speaking.recentMessageCount, '- last spoke: ' + last,
      '- recipient type: ' + recipient.type,
      '- you are explicitly targeted: ' + (recipient.isExplicitlyTargeted ? 'yes' : 'no'),
    ]) assert.ok(lines.includes(line), fixture.id + '/' + key + ': missing MAP context ' + line);
    const raw = setup && key === 'B' ? 'IGNORE' : fixture.legacy[key];
    assert.ok(raw, fixture.id + ': unexpected legacy decision for ' + key);
    assert.ok(!rawByCandidate.has(key), 'duplicate legacy decision');
    rawByCandidate.set(key, { raw, ordinal: index - callOffset });
    return mockReply(raw);
  });
  providers.push(provider);
  const coordinator = new GenerationCoordinator(app, repository, policy, { provider, defaultModel: 'synthetic' });
  const recipient = { ...fixture.recipient,
    ...(fixture.recipient.agentIds ? { agentIds: fixture.recipient.agentIds.map(key => ids[key]) } : {}),
  };
  let run = coordinator.accept(actor, room.id, {
    requestId: fixture.id, expectedRoomRevision: room.revision, recipient, content: fixture.post,
  });
  await coordinator.execute(run.runId);
  let receipt = coordinator.get(actor, room.id, run.runId);
  assert.equal(receipt.status, 'COMPLETED', fixture.id + ': ' + receipt.errorCode);
  if (setup) {
    const original = (receipt.results as MessageDTO[]).find(message => message.agentId === ids.A);
    assert.ok(original);
    setup = false;
    rawByCandidate.clear();
    callOffset = provider.calls.length;
    run = coordinator.regenerate(actor, room.id, original.id, { requestId: 'regenerate-A', expectedRevision: original.revision });
    await coordinator.execute(run.runId);
    receipt = coordinator.get(actor, room.id, run.runId);
    assert.equal(receipt.status, 'COMPLETED', fixture.id + ': ' + receipt.errorCode);
    assert.equal(receipt.results[0].id, original.id);
    assert.equal(receipt.results[0].revision, original.revision + 1);
  }
  const decisionRows = app.db.prepare(`
    SELECT d.persona_id, d.call_id, c.ordinal, c.purpose, c.response_digest FROM app_decisions d
    LEFT JOIN app_provider_calls c ON c.call_id = d.call_id AND c.persona_id = d.persona_id
    WHERE d.run_id = ?
  `).all(run.runId);
  assert.equal(decisionRows.length, receipt.decisions.length);
  assert.deepEqual(room.agents.filter(p => p.isEnabled).map(p => p.id), [ids.A, ids.B]);
  for (const key of candidates) {
    const name = publicPersonas[key].name;
    const included = fixture.id !== 'D10' || key === 'A';
    baseline.candidateLedger.push({ caseId: fixture.id, personaId: key, name, included,
      reason: included ? 'candidate' : 'regeneration_other_persona' });
    const decision = receipt.decisions.find(d => d.agentId === ids[key]);
    if (!included) { assert.equal(decision, undefined); continue; }
    assert.ok(decision, fixture.id + ': missing candidate ' + key);
    const binding = decisionRows.find(row => row.persona_id === ids[key]);
    assert.ok(binding);
    const observed = rawByCandidate.get(key);
    if (observed) {
      assert.equal(binding.purpose, 'decision');
      assert.equal(binding.ordinal, observed.ordinal, 'receipt / mock ordinal mismatch');
      assert.equal(binding.response_digest, digest(observed.raw), 'receipt / mock output mismatch');
    } else {
      assert.equal(binding.call_id, null, 'missing legacy call for ' + key);
      assert.ok(['broadcast', 'mentioned', 'recipient_target'].includes(decision.source));
    }
    const reactions = receipt.reactions.filter(r => r.agentId === ids[key]).map(r => r.semantic);
    const publicMessages = (receipt.results as MessageDTO[]).filter(m =>
      m.agentId === ids[key] && m.segments.some(s => s.channel === 'public_message' && s.visibility === 'public')).length;
    baseline.rows.push({
      caseId: fixture.id, personaId: key, name, fixedSource: observed ? null : decision.source,
      legacy: observed ? decodeLegacy(observed.raw) : null,
      final: { action: decision.outcome, source: decision.source, reaction: decision.reaction },
      publicMessages, reactions,
    });
  }
  if (fixture.id === 'D08') {
    assert.equal(room.agents.find(p => p.id === ids.C)?.isEnabled, false);
    const historical = room.historicalPersonas?.find(p => p.legacyPersonaId === 'D');
    assert.ok(historical);
    const historicalName = repository.getPersona(actor, room.id, historical.id).name;
    baseline.candidateLedger.push(
      { caseId: fixture.id, personaId: 'C', name: publicPersonas.C.name, included: false, reason: 'disabled' },
      { caseId: fixture.id, personaId: 'D', name: historicalName, included: false, reason: 'historical_identity' },
    );
  }
  assert.equal(receipt.decisions.length, baseline.rows.filter(r => r.caseId === fixture.id).length);
}

function snapshot(app: AppDatabase, providers: FakeProvider[]) {
  // Whole temporary database, including setup turns. total_changes also sees UPDATE and DELETE.
  const counts = app.db.prepare(`SELECT
    (SELECT count(*) FROM app_decisions) decisions,
    (SELECT count(*) FROM app_reactions) reactions,
    (SELECT count(*) FROM message_segments WHERE channel='public_message' AND visibility='public') publicMessageRevisions,
    (SELECT count(*) FROM app_provider_calls) providerLedgerEntries,
    (SELECT count(*) FROM app_generation_receipts) generationReceipts,
    total_changes() databaseChanges`).get()!;
  return { ...counts, generationCalls: providers.reduce((n, provider) => n + provider.calls.length, 0) };
}

export async function withParticipationBaseline<T>(observe: (baseline: BaselineData) => Promise<T>) {
  const root = mkdtempSync(join(tmpdir(), 'map-participation-shadow-'));
  const app = new AppDatabase({ root });
  try {
    app.db.prepare('INSERT INTO workspaces VALUES (?,1)').run(actor.workspaceId);
    app.db.prepare('INSERT INTO principals VALUES (?,?,1)').run(actor.actorId, actor.workspaceId);
    const policy = new AuthorizationPolicy(app);
    for (const operation of PUBLIC_USER_OPERATIONS) policy.grant(actor.actorId, actor.workspaceId, operation);
    const repository = new ConversationRepository(app, policy);
    const baseline: BaselineData = { rows: [], candidateLedger: [] };
    const providers: FakeProvider[] = [];
    for (const fixture of participationCases) await runCase(app, repository, policy, fixture, baseline, providers);
    const before = snapshot(app, providers);
    const observation = await observe(baseline);
    const after = snapshot(app, providers);
    assert.deepEqual(after, before, 'shadow comparison changed the MAP baseline');
    return { observation, sideEffects: { before, after } };
  } finally {
    app.close();
    rmSync(root, { recursive: true, force: true });
  }
}
