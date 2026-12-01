/** Schema 8 only. Migrations 1–7 remain unchanged. Execute with foreign_keys OFF,
 * inside a write transaction; foreign_key_check must pass before committing. */
export const ROLLING_SUMMARY_SCHEMA = `
PRAGMA legacy_alter_table=ON;
CREATE TABLE app_provider_calls_new (
 workspace_id TEXT NOT NULL, room_id TEXT NOT NULL, run_id TEXT NOT NULL,
 call_id TEXT NOT NULL, ordinal INTEGER NOT NULL, persona_id TEXT NOT NULL,
 purpose TEXT NOT NULL CHECK(purpose IN ('decision','subagent','answer','memory','summary')),
 worker_id TEXT, provider TEXT NOT NULL, model TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('RESERVED','DISPATCH_INTENT','COMPLETED','REJECTED','INVALID','OUTCOME_UNKNOWN','DISCARDED')),
 owner_id TEXT NOT NULL, manifest_json TEXT NOT NULL, manifest_digest TEXT NOT NULL,
 reserved_input_tokens INTEGER NOT NULL, reserved_output_tokens INTEGER NOT NULL,
 reserved_cost_micros INTEGER NOT NULL, pricing_version TEXT NOT NULL,
 usage_state TEXT NOT NULL CHECK(usage_state IN ('UNKNOWN','COMPLETE','PARTIAL')),
 usage_json TEXT, actual_cost_micros INTEGER, reason TEXT,
 reserved_at INTEGER NOT NULL, dispatched_at INTEGER, completed_at INTEGER,
 response_digest TEXT,
 PRIMARY KEY(workspace_id,room_id,call_id), UNIQUE(call_id),
 UNIQUE(workspace_id,room_id,run_id,ordinal),
 UNIQUE(workspace_id,room_id,run_id,call_id),
 UNIQUE(workspace_id,room_id,run_id,call_id,persona_id),
 FOREIGN KEY(workspace_id,room_id,run_id) REFERENCES app_generation_runs(workspace_id,room_id,run_id),
 FOREIGN KEY(workspace_id,room_id,persona_id) REFERENCES room_personas(workspace_id,room_id,persona_id)
) STRICT;

INSERT INTO app_provider_calls_new SELECT * FROM app_provider_calls;
DROP TABLE app_provider_calls;
ALTER TABLE app_provider_calls_new RENAME TO app_provider_calls;
PRAGMA legacy_alter_table=OFF;
CREATE UNIQUE INDEX app_summary_call_run_persona ON app_provider_calls(run_id,persona_id) WHERE purpose='summary';
CREATE UNIQUE INDEX app_summary_call_source ON app_provider_calls(workspace_id,room_id,
 json_extract(manifest_json,'$.summaryGeneration.sourceDigest'),
 json_extract(manifest_json,'$.summaryGeneration.settingsDigest')) WHERE purpose='summary';
CREATE TABLE app_rolling_summaries (
 workspace_id TEXT NOT NULL, room_id TEXT NOT NULL, summary_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0), actor_id TEXT NOT NULL, persona_id TEXT NOT NULL,
 purpose TEXT NOT NULL CHECK(purpose='summary'), visibility TEXT NOT NULL CHECK(visibility='public'),
 run_id TEXT NOT NULL, producer_call_id TEXT NOT NULL UNIQUE,
 provider TEXT NOT NULL, model TEXT NOT NULL,
 prompt_version TEXT NOT NULL, policy_version TEXT NOT NULL, format_version TEXT NOT NULL, estimator_version TEXT NOT NULL,
 source_digest TEXT NOT NULL CHECK(length(source_digest)=64), settings_digest TEXT NOT NULL CHECK(length(settings_digest)=64),
 body_json TEXT CHECK(body_json IS NULL OR (json_valid(body_json) AND length(body_json)<=32768)),
 body_digest TEXT CHECK(body_digest IS NULL OR length(body_digest)=64),
 state TEXT NOT NULL CHECK(state IN ('AVAILABLE','REJECTED','INVALIDATED')),
 reason TEXT, created_at INTEGER NOT NULL,
 PRIMARY KEY(workspace_id,room_id,summary_id,version),
 UNIQUE(workspace_id,room_id,source_digest,settings_digest),
 CHECK((body_json IS NULL)=(body_digest IS NULL)),
 CHECK(state!='AVAILABLE' OR body_json IS NOT NULL),
 FOREIGN KEY(workspace_id,actor_id) REFERENCES principals(workspace_id,actor_id),
 FOREIGN KEY(workspace_id,room_id,run_id,producer_call_id,persona_id)
   REFERENCES app_provider_calls(workspace_id,room_id,run_id,call_id,persona_id)
) STRICT;
CREATE INDEX app_summary_reuse ON app_rolling_summaries(workspace_id,room_id,state,created_at);
CREATE TRIGGER app_summary_producer BEFORE INSERT ON app_rolling_summaries
BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM app_provider_calls c
   JOIN app_generation_runs r USING(workspace_id,room_id,run_id)
   WHERE c.call_id=NEW.producer_call_id AND c.purpose='summary' AND c.persona_id=NEW.persona_id
    AND c.provider=NEW.provider AND c.model=NEW.model AND r.actor_id=NEW.actor_id)
   THEN RAISE(ABORT,'SUMMARY_PRODUCER_MISMATCH') END;
END;
CREATE TRIGGER app_summary_identity BEFORE UPDATE ON app_rolling_summaries
BEGIN
 SELECT CASE WHEN NEW.workspace_id!=OLD.workspace_id OR NEW.room_id!=OLD.room_id
  OR NEW.summary_id!=OLD.summary_id OR NEW.version!=OLD.version OR NEW.actor_id!=OLD.actor_id
  OR NEW.persona_id!=OLD.persona_id OR NEW.purpose!=OLD.purpose OR NEW.visibility!=OLD.visibility
  OR NEW.run_id!=OLD.run_id OR NEW.producer_call_id!=OLD.producer_call_id
  OR NEW.provider!=OLD.provider OR NEW.model!=OLD.model OR NEW.prompt_version!=OLD.prompt_version
  OR NEW.policy_version!=OLD.policy_version OR NEW.format_version!=OLD.format_version
  OR NEW.estimator_version!=OLD.estimator_version OR NEW.source_digest!=OLD.source_digest
  OR NEW.settings_digest!=OLD.settings_digest OR NEW.body_json IS NOT OLD.body_json
  OR NEW.body_digest IS NOT OLD.body_digest OR NEW.created_at!=OLD.created_at
  OR (OLD.state!='AVAILABLE' AND NEW.state!=OLD.state)
  THEN RAISE(ABORT,'SUMMARY_IMMUTABLE') END;
END;
CREATE TABLE app_rolling_summary_sources (
 workspace_id TEXT NOT NULL, room_id TEXT NOT NULL, summary_id TEXT NOT NULL, version INTEGER NOT NULL,
 ordinal INTEGER NOT NULL CHECK(ordinal>=0 AND ordinal<16), message_id TEXT NOT NULL,
 revision INTEGER NOT NULL CHECK(revision>0), revision_id TEXT NOT NULL, seq INTEGER NOT NULL CHECK(seq>0),
 recorded_at INTEGER NOT NULL, speaker_json TEXT CHECK(speaker_json IS NULL OR json_valid(speaker_json)),
 segments_json TEXT NOT NULL CHECK(json_valid(segments_json) AND length(segments_json)<=16384),
 PRIMARY KEY(workspace_id,room_id,summary_id,version,ordinal),
 UNIQUE(workspace_id,room_id,summary_id,version,message_id),
 FOREIGN KEY(workspace_id,room_id,summary_id,version) REFERENCES app_rolling_summaries(workspace_id,room_id,summary_id,version),
 FOREIGN KEY(workspace_id,room_id,message_id,revision) REFERENCES message_revisions(workspace_id,room_id,message_id,revision)
) STRICT;
CREATE INDEX app_summary_source_message ON app_rolling_summary_sources(workspace_id,room_id,message_id,revision);
CREATE TRIGGER app_summary_source_immutable BEFORE UPDATE ON app_rolling_summary_sources
BEGIN SELECT RAISE(ABORT,'SUMMARY_SOURCE_IMMUTABLE'); END;
CREATE TABLE app_rolling_summary_uses (
 workspace_id TEXT NOT NULL, room_id TEXT NOT NULL, call_id TEXT NOT NULL,
 summary_id TEXT NOT NULL, version INTEGER NOT NULL,
 body_digest TEXT NOT NULL CHECK(length(body_digest)=64), source_digest TEXT NOT NULL CHECK(length(source_digest)=64),
 created_at INTEGER NOT NULL,
 PRIMARY KEY(workspace_id,room_id,call_id,summary_id,version),
 FOREIGN KEY(workspace_id,room_id,call_id) REFERENCES app_provider_calls(workspace_id,room_id,call_id),
 FOREIGN KEY(workspace_id,room_id,summary_id,version) REFERENCES app_rolling_summaries(workspace_id,room_id,summary_id,version)
) STRICT;
CREATE TRIGGER app_summary_use_scope BEFORE INSERT ON app_rolling_summary_uses
BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM app_rolling_summaries s
   JOIN app_provider_calls c ON c.workspace_id=s.workspace_id AND c.room_id=s.room_id
   WHERE s.workspace_id=NEW.workspace_id AND s.room_id=NEW.room_id AND s.summary_id=NEW.summary_id
    AND s.version=NEW.version AND s.body_digest=NEW.body_digest AND s.source_digest=NEW.source_digest
    AND c.call_id=NEW.call_id AND c.purpose IN ('decision','subagent','answer'))
   THEN RAISE(ABORT,'SUMMARY_USE_MISMATCH') END;
END;
CREATE TRIGGER app_summary_use_immutable BEFORE UPDATE ON app_rolling_summary_uses
BEGIN SELECT RAISE(ABORT,'SUMMARY_USE_IMMUTABLE'); END;
CREATE TABLE app_summary_plans (
 workspace_id TEXT NOT NULL, room_id TEXT NOT NULL, run_id TEXT NOT NULL, persona_id TEXT NOT NULL,
 mode TEXT NOT NULL CHECK(mode IN ('off','auto')), plan_json TEXT NOT NULL CHECK(json_valid(plan_json)),
 reason TEXT, created_at INTEGER NOT NULL,
 PRIMARY KEY(workspace_id,room_id,run_id,persona_id),
 FOREIGN KEY(workspace_id,room_id,run_id) REFERENCES app_generation_runs(workspace_id,room_id,run_id),
 FOREIGN KEY(workspace_id,room_id,persona_id) REFERENCES room_personas(workspace_id,room_id,persona_id)
) STRICT;
CREATE TRIGGER app_summary_plan_immutable BEFORE UPDATE ON app_summary_plans
BEGIN SELECT RAISE(ABORT,'SUMMARY_PLAN_IMMUTABLE'); END;
CREATE TABLE app_summary_lineage_work (
 proof_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, room_id TEXT NOT NULL, source_digest TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('PENDING','DONE','INVALID')), last_step INTEGER NOT NULL DEFAULT 0,
 reason TEXT, snapshot_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(snapshot_json)),
 FOREIGN KEY(workspace_id,room_id) REFERENCES rooms(workspace_id,room_id)
) STRICT;
CREATE TABLE app_summary_lineage_items (
 proof_id TEXT NOT NULL REFERENCES app_summary_lineage_work(proof_id),
 kind TEXT NOT NULL CHECK(kind IN ('CALL','NOTE')), item_id TEXT NOT NULL,
 checked INTEGER NOT NULL DEFAULT 0 CHECK(checked IN (0,1)), payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
 PRIMARY KEY(proof_id,kind,item_id)
) STRICT;
CREATE INDEX app_summary_lineage_ready ON app_summary_lineage_items(proof_id,checked,kind,item_id);
`;
