"""Read the frozen inputs and PR #47 archive without extracting or rescoring any trial."""
import hashlib
import json
import sys
import tarfile
from collections import Counter
from pathlib import Path

BASE = "0ea3ba14272f934b488bae85d8e5388df22fff44"
ARCHIVE = "docs/benchmarks/artifacts/mem3-full-20261202-01.tar.gz"
AUDIT = "docs/benchmarks/map-mem3-full-evidence-audit.json"
FULL = "mem3c-evaluation/campaigns/mem3-full-20261202-01/"
SMOKE = "mem3c-evaluation/campaigns/pr44-dev-smoke-20261202-proxy-recovery-01/"
LEDGER = "mem3c-evaluation/ledger/live/evaluation.json"
CANONICAL = Path("/workspace/work") / LEDGER
PROTECTED = [
    "test/fixtures/mem3-eval/dataset.json", "test/fixtures/mem3-eval/scoring-rules.json",
    "test/eval/mem3/scoring.ts", "test/eval/mem3/annotations.ts",
    "docs/benchmarks/map-mem3-d01-diagnostic-design.json", "docs/map-mem3-d01-c01-diagnostics.md",
    "docs/benchmarks/map-mem3-full-evaluation.json", "docs/map-mem3-full-evaluation.md", AUDIT, ARCHIVE,
]


def sha(data):
    return hashlib.sha256(data).hexdigest()


def mapping_hash(mapping):
    return sha(json.dumps(mapping, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode())


def snapshot():
    files = {path: sha(Path(path).read_bytes()) for path in PROTECTED}
    audit = json.loads(Path(AUDIT).read_bytes())
    if files[ARCHIVE] != audit["archiveSha256"]:
        raise ValueError("PR #47 archive digest mismatch")
    payload, answers, annotations, scores, examples = {}, {}, {}, {}, {}
    with tarfile.open(ARCHIVE, "r|gz") as archive:
        for entry in archive:
            if not entry.isreg() or entry.name in payload:
                raise ValueError(f"Unexpected archive entry {entry.name}")
            data = archive.extractfile(entry).read()
            name = entry.name
            if name == "manifest.json":
                if sha(data) != audit["manifestSha256"]:
                    raise ValueError("PR #47 manifest digest mismatch")
                manifest = json.loads(data)["files"]
                continue
            payload[name] = {"path": name, "bytes": len(data), "sha256": sha(data)}
            if name == LEDGER:
                ledger = json.loads(data)
            if name.startswith(FULL + "trials/") or name == SMOKE + "trials/D01--baseline--1.json":
                trial = json.loads(data)
                digest = sha(trial["answer"].encode())
                if trial["answerHash"] != digest:
                    raise ValueError(f"Saved answer digest mismatch in {name}")
                if name.startswith(FULL):
                    answers[trial["trialId"]] = digest
                if trial["caseId"] in ("D01", "D05"):
                    examples[name] = {"fileSha256": sha(data), "answerSha256": digest}
            if name.startswith(FULL + "annotations/"):
                annotation = json.loads(data)
                annotations[annotation["trialId"]] = annotation["answerHash"]
            if name == FULL + "scores.json":
                scores = {s["trialId"]: s["answerHash"] for s in json.loads(data)["scores"]}
    if sorted(payload.values(), key=lambda f: f["path"]) != sorted(manifest, key=lambda f: f["path"]):
        raise ValueError("PR #47 payload differs from manifest")
    if len(answers) != 106 or answers != annotations or answers != scores:
        raise ValueError("Expected 106 answer hashes bound to annotations and stored scores")
    if payload[LEDGER]["sha256"] != audit["ledgerSha256"]:
        raise ValueError("Archived shared ledger digest mismatch")
    dataset = json.loads(Path(PROTECTED[0]).read_bytes())
    report = json.loads(Path("docs/benchmarks/map-mem3-full-evaluation.json").read_bytes())
    units = ledger["units"].values()
    try:
        canonical_digest = sha(CANONICAL.read_bytes())
    except FileNotFoundError:
        canonical_digest = None
    return {
        "baselineMain": BASE, "fileSha256": files,
        "datasetVersion": dataset["version"], "casesBySplit": dict(Counter(c["split"] for c in dataset["cases"])),
        "archivePayloadFilesVerified": len(payload), "archiveManifestSha256": audit["manifestSha256"],
        "savedTrialAnswerHashesVerified": len(answers), "answerMapSha256": mapping_hash(answers),
        "selectedSavedAnswers": examples, "scoreCounts": report["counts"], "billingActual": report["billingActual"],
        "archivedLedger": {"path": LEDGER, "sha256": payload[LEDGER]["sha256"], "updatedAt": ledger["updatedAt"],
                           "confirmedJpyMicros": sum(u["confirmedJpyMicros"] for u in units),
                           "retainedJpyMicros": sum(u["retainedJpyMicros"] for u in units),
                           "uncertainCalls": sum(u["uncertainCalls"] for u in units), "limitJpyMicros": ledger["limitJpyMicros"],
                           "heldoutFirstUsedAt": ledger["heldoutHistory"][0]["at"], "providerBalance": ledger["providerBalance"]},
        "canonicalLedger": {"path": str(CANONICAL), "sha256": canonical_digest,
                            "status": "PRESENT" if canonical_digest else "MISSING"},
    }


if __name__ == "__main__":
    current = snapshot()
    if len(sys.argv) == 2:
        before = json.loads(Path(sys.argv[1]).read_bytes())
        if before != current:
            sys.exit("Protected evidence changed; stop the diagnostic.")
        current = {"match": True, "before": before, "after": current}
    elif len(sys.argv) != 1:
        sys.exit("Usage: preservation.py [before.json]")
    print(json.dumps(current, ensure_ascii=False, indent=2))
