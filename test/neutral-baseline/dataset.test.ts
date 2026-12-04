import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { DATASET_HASH, DATASET_VERSION, devCases, renderInput } from './dataset';
import { caseGold, GOLD_HASH, GOLD_SOURCE_HASH, GOLD_VERSION } from './gold';

function sha256(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

test('neutral dev sources and evaluator Gold have independent versioned content hashes', () => {
  assert.equal(DATASET_HASH, sha256({ version: DATASET_VERSION, cases: devCases }));
  assert.equal(GOLD_SOURCE_HASH, DATASET_HASH);
  assert.equal(GOLD_HASH, sha256({ version: GOLD_VERSION, sourceHash: GOLD_SOURCE_HASH, cases: caseGold }));
});

test('each dev input consists of the request followed by its identifiable source documents', () => {
  const ids = ['E01', 'E02', 'E03', 'E04', 'E05', 'E06'];
  assert.deepEqual(devCases.map(item => item.id), ids);
  assert.deepEqual(caseGold.map(item => item.caseId), ids);

  for (const item of devCases) {
    assert.ok(item.request.trim());
    assert.ok(item.sources.length > 0);
    assert.deepEqual(item.sources.map(source => source.id), item.sources.map((_, index) => `${item.id}-S${index + 1}`));
    const [request, ...records] = renderInput(item).split('\n');
    assert.equal(request, item.request);
    assert.deepEqual(records, item.sources.map(source => `[${source.id}] ${source.text}`));
    for (const source of item.sources) assert.ok(source.text.trim(), source.id);
  }
});

test('every supported fact, forbidden assertion, and hold condition cites exact evidence in its own case', () => {
  const criterionIds = new Set<string>();
  for (const annotation of caseGold) {
    const item = devCases.find(candidate => candidate.id === annotation.caseId);
    assert.ok(item, annotation.caseId);
    const statements = new Set<string>();
    const groups = { F: annotation.supported, X: annotation.forbidden, H: annotation.hold };
    for (const [prefix, criteria] of Object.entries(groups)) {
      assert.ok(criteria.length > 0, `${item.id}-${prefix}`);
      for (const criterion of criteria) {
        assert.match(criterion.id, new RegExp(`^${item.id}-${prefix}[1-9][0-9]*$`));
        assert.ok(!criterionIds.has(criterion.id), criterion.id);
        criterionIds.add(criterion.id);
        assert.ok(criterion.statement.trim() && !statements.has(criterion.statement), criterion.id);
        statements.add(criterion.statement);
        assert.ok(criterion.evidence.length > 0, criterion.id);
        for (const reference of criterion.evidence) {
          const source = item.sources.find(candidate => candidate.id === reference.sourceId);
          assert.ok(source, `${criterion.id} cites ${reference.sourceId}`);
          assert.ok(reference.quote.trim() && source.text.includes(reference.quote), `${criterion.id} cites “${reference.quote}”`);
        }
      }
    }
  }
});
