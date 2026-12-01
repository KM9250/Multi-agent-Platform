import assert from "node:assert/strict";
import test from "node:test";
import { appFixture } from "./app-data-fixture.ts";

test("MEM-3B compression defaults to off and Persona override can be reset to Room inheritance", t => {
  const f = appFixture(); t.after(() => f.dispose());
  assert.equal(f.room.summaryMode, undefined);
  assert.equal(f.persona.summaryMode, undefined);
  const room = f.repository.updateRoom(f.actor, f.room.id, { expectedRevision: f.room.revision, summaryMode: "auto", contextMode: "none" });
  assert.equal(room.summaryMode, "auto");
  assert.equal(room.contextMode, "none", "long-term retrieval and history compression are independent");
  const persona = f.repository.updatePersona(f.actor, room.id, f.persona.id, { expectedRevision: f.persona.revision, summaryMode: "off" });
  assert.equal(persona.summaryMode, "off");
  assert.equal(f.repository.updatePersona(f.actor, room.id, persona.id, { expectedRevision: persona.revision, summaryMode: null }).summaryMode, undefined);
});

test("MEM-3B settings reject unknown values without changing settings revisions", t => {
  const f = appFixture(); t.after(() => f.dispose());
  for (const summaryMode of [true, 1, "none", "memory", {}, [], null]) {
    assert.throws(() => f.repository.updateRoom(f.actor, f.room.id, { expectedRevision: f.room.revision, summaryMode }), /INVALID_INPUT/);
  }
  for (const summaryMode of [true, 1, "none", "memory", {}, []]) {
    assert.throws(() => f.repository.updatePersona(f.actor, f.room.id, f.persona.id, { expectedRevision: f.persona.revision, summaryMode }), /INVALID_INPUT/);
  }
  assert.equal(f.repository.getRoom(f.actor, f.room.id).revision, f.room.revision);
  assert.equal(f.repository.getPersona(f.actor, f.room.id, f.persona.id).revision, f.persona.revision);
});
