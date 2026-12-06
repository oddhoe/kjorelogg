#!/usr/bin/env python3
"""Prepare a guarded candidate, never modify the tracked bundle or publish."""
import argparse
from collections import Counter
from datetime import date, datetime, timezone
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("nsm_daily", ROOT / "scripts/report-nsm-source.py")
daily = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(daily)
checker = daily.checker


class ReviewRequired(ValueError):
    pass


def digest(data):
    return hashlib.sha256(data).hexdigest()


def name_counts(polygons):
    result = Counter()
    for key, count in polygons.items():
        result[key[0]] += count
    return result


def validate_drawable(data):
    polygons, summary = checker.summarize_collection(data)
    if summary["missingGeometryCount"]:
        raise ValueError("Candidate includes null geometries")
    for feature in data["features"]:
        g = feature["geometry"]
        for polygon in [g["coordinates"]] if g["type"] == "Polygon" else g["coordinates"]:
            for ring in polygon:
                x, y = ring[0][:2]
                area = sum((a[0]-x)*(b[1]-y)-(b[0]-x)*(a[1]-y) for a, b in zip(ring[1:], ring[2:]))
                if not abs(area) > 0:
                    raise ValueError("Candidate contains a zero-area ring")
    return polygons, summary


def candidate(result, snapshot):
    if not result["geometry"]["completeComparison"] or not result["baselineValid"]:
        raise ValueError("Incomplete verification or invalid baseline")
    check = result["check"]
    if snapshot["remote"] != snapshot["primary"] or not check["comparison"]["sourceRecordCountsMatch"]:
        raise ReviewRequired("upstreams_disagree")
    if result["geometry"]["changedFromBaseline"] is not False:
        raise ReviewRequired("missing_geometry_count_changed")
    old, new = snapshot["local"], snapshot["remote"]
    bundled, metadata = snapshot["bundled"], snapshot["metadata"]
    verified, old_checked = daily.utc_date(metadata["sourceCheckedAt"]), daily.utc_date(bundled.get("sourceCheckedAt"))
    edited, old_edited = daily.utc_date(metadata["sourceDataLastEditedAt"]), daily.utc_date(bundled.get("sourceDataLastEditedAt"))
    retrieved = date.fromisoformat(bundled["retrieved"])
    if not (verified and old_checked and edited and old_edited and verified > old_checked
            and old_edited <= old_checked and edited >= old_edited and edited <= verified
            and retrieved <= old_checked.date() and re.fullmatch(r"[0-9a-f]{64}", metadata["sourceSha256"])):
        raise ValueError("Invalid or regressing verification metadata")
    if validate_drawable(bundled)[0] != old:
        raise ValueError("Baseline geometry mismatch")
    removed, added = old - new, new - old
    old_names, new_names = name_counts(old), name_counts(new)
    # Existing exact matches survive even if names are duplicated. Changed features
    # must have a nonblank, unique name in the relevant complete sets.
    for key in removed:
        name = key[0]
        if not name or not name.strip() or old_names[name] != 1 or new_names[name] != 1:
            raise ReviewRequired("removed_or_ambiguous_zone")
    for key in added:
        name = key[0]
        if not name or not name.strip() or new_names[name] != 1 or old_names[name] > 1:
            raise ReviewRequired("ambiguous_new_or_changed_zone")
    replacements = sum(removed.values())
    additions = sum(added.values()) - replacements
    if additions < 0:
        raise ReviewRequired("removed_zone")
    original = snapshot["original"]
    if not removed and not added:
        raw = checker.metadata_text(original.decode("utf-8"), metadata).encode("utf-8")
        action = "metadata_only"
    else:
        # Match the current bundle schema; copy only validated geometry and navn.
        features = [{"type": "Feature", "properties": {"navn": f["properties"].get("navn")},
                     "geometry": f["geometry"]} for f in snapshot["source"]["features"] if f["geometry"] is not None]
        raw = checker.metadata_text(original.decode("utf-8"), {
            **metadata, "retrieved": verified.date().isoformat(), "features": features,
        }).encode("utf-8")
        action = "geometry_update"
    parsed = checker.parse_json(raw)
    if parsed.get("source") != checker.SOURCE_URL or validate_drawable(parsed)[0] != new:
        raise ValueError("Candidate failed final geometry validation")
    if parsed["sourceRecordCount"] != len(parsed["features"]) + parsed["sourceMissingGeometryCount"]:
        raise ValueError("Candidate record counts inconsistent")
    if any(parsed.get(k) != v for k, v in metadata.items()):
        raise ValueError("Candidate metadata inconsistent")
    return raw, {"decision": action, "added": additions, "geometryReplacements": replacements,
                 "previousSha256": digest(original), "candidateSha256": digest(raw)}


def run(bundle, report_dir, candidate_path, timeout=20, now=None):
    if candidate_path.resolve() == bundle.resolve():
        raise ValueError("Candidate must be separate from the verified bundle")
    report_dir.mkdir(parents=True, exist_ok=True)
    candidate_path.unlink(missing_ok=True)
    snapshot = {}
    try:
        report, code = checker.check_sources(bundle, timeout=timeout, now=now, verified=snapshot)
        result = daily.classify(report, code)
    except Exception as error:
        result = daily.classify({"status": "error", "stamped": False,
            "attemptedAt": checker._iso(now or datetime.now(timezone.utc)),
            "failureStage": "internal", "error": str(error)}, 1)
    plan = {"decision": "blocked", "reason": result["status"]}
    try:
        raw, plan = candidate(result, snapshot)
        if bundle.read_bytes() != snapshot["original"]:
            raise ValueError("Bundle changed during verification")
        candidate_path.write_bytes(raw)
        exit_code = 0
    except ReviewRequired as error:
        plan = {"decision": "manual_review", "reason": str(error)}
        exit_code = 2
    except Exception as error:
        plan = {"decision": "blocked", "reason": result["status"], "error": str(error)}
        exit_code = 1
    if exit_code:
        candidate_path.unlink(missing_ok=True)
    plan["exitCode"] = exit_code
    plan["publication"] = "not_started"
    (report_dir / "report.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (report_dir / "update.json").write_text(json.dumps(plan, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    summary = daily.markdown(result)
    summary += "\n## Automatisk oppdatering\n\nBeslutning: " + plan["decision"] + ". Ingen kandidat er publisert av dette steget.\n"
    (report_dir / "report.md").write_text(summary, encoding="utf-8")
    return exit_code


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bundle", type=Path, default=ROOT / "docs/nsm-zones.geojson")
    parser.add_argument("--report-dir", type=Path, required=True)
    parser.add_argument("--candidate", type=Path, required=True)
    args = parser.parse_args()
    if args.candidate.resolve() == args.bundle.resolve():
        parser.error("candidate must be separate from bundle")
    return run(args.bundle, args.report_dir, args.candidate)


if __name__ == "__main__":
    sys.exit(main())
