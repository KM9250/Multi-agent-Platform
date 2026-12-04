import assert from "node:assert/strict";
import test from "node:test";
import { appFixture } from "../app-data-fixture.ts";
import { roleFixture } from "./roles.ts";

test("N0/N1 change only the ordered worker definitions and their role-prompt hash", () => {
  const solo = roleFixture("N0");
  const team = roleFixture("N1");
  assert.deepEqual(solo, {
    ...team,
    promptHash: solo.promptHash,
    persona: { ...team.persona, subAgents: [] },
  });
  assert.deepEqual(team.persona.subAgents.map(worker => worker.id), ["task-analyst", "evidence-checker"]);
  assert.equal(solo.promptHash, "9febb1adcf696d7c663f344e9a4ea26313d83b8aaf14c17dd870dff78a2086ba");
  assert.equal(team.promptHash, "4a17cea722087270995fb06627700e1d9d7e271f319a927c1a473d6e5c3334e6");
});

for (const variant of ["N0", "N1"] as const) {
  test(`${variant} round-trips the controlled settings through the Persona repository`, t => {
    const { actor, repository, dispose } = appFixture();
    t.after(dispose);
    const { room, persona, personaId, recipient } = roleFixture(variant);
    const savedRoom = repository.createRoom(actor, room);
    repository.createPersona(actor, savedRoom.id, persona, { personaId });
    const resolved = repository.getRoom(actor, savedRoom.id);
    assert.deepEqual(resolved.agents.map(agent => agent.id), ["neutral-supervisor"]);
    assert.equal(resolved.summaryMode, "off");
    assert.equal(resolved.contextMode, "none");
    const [supervisor] = resolved.agents;
    assert.deepEqual(recipient, { type: "agent", agentIds: [supervisor.id] });
    assert.equal(supervisor.model, "synthetic");
    assert.equal(supervisor.thinkingBudget, 0);
    assert.equal(supervisor.historyWindow, 8);
    assert.equal(supervisor.pinFirstMessage, false);
    assert.equal(supervisor.summaryMode, "off");
    assert.equal(supervisor.contextMode, "none");
    assert.equal(supervisor.subAgentPolicy.mode, "fixed_serial");
    assert.equal(supervisor.systemInstruction, persona.systemInstruction);
    assert.equal(supervisor.description, "");
    assert.equal(supervisor.participationProfile, undefined);
    assert.equal(supervisor.importedSystemInstruction, undefined);
    assert.deepEqual(supervisor.contextAttachmentIds, []);
    assert.deepEqual(supervisor.subAgents, persona.subAgents);
    for (const worker of supervisor.subAgents) {
      assert.equal(worker.provider, "synthetic");
      assert.equal(worker.model, supervisor.model);
      assert.equal(worker.thinkingBudget, supervisor.thinkingBudget);
      assert.equal(worker.isEnabled, true);
      assert.equal(worker.maxCallsPerTurn, 1);
      assert.equal(worker.maxOutputTokens, 512);
    }
  });
}
