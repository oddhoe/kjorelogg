#!/usr/bin/env python3
"""Read-only daily NSM check. Write JSON and Markdown, never stamp the bundle."""
import argparse
from datetime import datetime, timedelta, timezone
import importlib.util
import json
import math
import os
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("nsm_source_check", ROOT / "scripts/check-nsm-source.py")
checker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(checker)


def utc_date(value):
    if not isinstance(value, str) or not value.endswith("Z") or "T" not in value:
        return None
    try:
        return datetime.fromisoformat(value[:-1] + "+00:00")
    except ValueError:
        return None


def count(value):
    return value if type(value) is int and value >= 0 else None


def classify(report, code):
    """Keep verification outcome, geometry coverage and freshness independent."""
    baseline = report.get("baseline", {})
    old_total = count(baseline.get("sourceRecordCount"))
    old_missing = count(baseline.get("sourceMissingGeometryCount"))
    local_polygons = count(report.get("bundled", {}).get("polygonCount"))
    attempted = utc_date(report.get("attemptedAt"))
    verified = utc_date(baseline.get("sourceCheckedAt"))
    # The app's published check timestamp is never advanced by this job.
    age = attempted - verified if attempted and verified else None
    freshness = ("unknown" if age is None or age < -timedelta(minutes=5)
                 else "stale" if age >= timedelta(days=7) else "within_threshold")
    baseline_valid = (old_total is not None and old_missing is not None
                      and local_polygons is not None and local_polygons > 0
                      and old_total == local_polygons + old_missing
                      and freshness != "unknown")
    missing_counts = {key: count(report.get(key, {}).get("missingGeometryCount"))
                      for key in ("dronesoner", "primary")}
    missing_observed = any(n is not None and n > 0 for n in missing_counts.values())
    complete = code in (0, 2)
    geometry = {
        "completeComparison": complete,
        "baselineMissing": old_missing,
        "missingBySource": missing_counts,
        "missingObserved": missing_observed,
        "changedFromBaseline": (any(n != old_missing for n in missing_counts.values())
                                if complete and baseline_valid else None),
    }
    findings = []
    technical = []
    if complete:
        if not report["comparison"]["bundleMatchesDronesoner"]:
            findings.append("dronesoner_polygon_or_name_difference")
        if not report["comparison"]["bundleMatchesPrimary"]:
            findings.append("primary_polygon_or_name_difference")
        if not report["comparison"]["sourceRecordCountsMatch"]:
            findings.append("upstream_record_or_geometry_count_difference")
        if baseline_valid:
            if geometry["changedFromBaseline"]:
                findings.append("missing_geometry_count_changed")
            if any(report[key]["recordCount"] != old_total for key in ("dronesoner", "primary")):
                findings.append("record_count_changed_from_baseline")
        old_edit = utc_date(baseline.get("sourceDataLastEditedAt"))
        new_edit = utc_date(report.get("observedPrimaryEditedAt"))
        if old_edit and new_edit and old_edit != new_edit:
            technical.append("primary_edit_timestamp_changed")
        old_hash = baseline.get("sourceSha256")
        new_hash = report.get("sources", {}).get("dronesoner", {}).get("sha256")
        if isinstance(old_hash, str) and re.fullmatch(r"[0-9a-f]{64}", old_hash) and new_hash and old_hash != new_hash:
            technical.append("dronesoner_raw_sha256_changed")
    if not complete:
        stage = report.get("failureStage", "internal")
        if stage.startswith("fetch_") or stage == "bundle_read":
            status = "load_error"
        elif stage == "source_changed_during_check":
            status = "source_changed_during_check"
        elif stage == "internal":
            status = "internal_error"
        else:
            status = "validation_error"
        exit_code = 1
    elif code == 2 or findings:
        status, exit_code = "source_change", 2
    elif not baseline_valid:
        status, exit_code = "baseline_unavailable", 1
    else:
        status, exit_code = "match", 0
    return {
        "schemaVersion": 1,
        "status": status,
        "exitCode": exit_code,
        "checkerExitCode": code,
        "baselineValid": baseline_valid,
        "geometry": geometry,
        "sourceDifferences": findings,
        "technicalSignals": technical,
        "publishedFreshness": freshness,
        "publishedAgeHours": round(age.total_seconds() / 3600, 2) if freshness != "unknown" else None,
        "revision": os.environ.get("GITHUB_SHA"),
        "check": report,
    }


LABELS = {
    "match": "Samsvar i kontrollerte navn, polygoner og postantall",
    "source_change": "Kildeavvik – manuell gjennomgang kreves",
    "load_error": "Innlastingsfeil – kontroll ikke fullført",
    "validation_error": "Valideringsfeil / ufullstendig uttrekk",
    "source_changed_during_check": "Kilden endret seg under kontroll – prøv på nytt",
    "baseline_unavailable": "Godkjent referansegrunnlag mangler eller er ugyldig",
    "internal_error": "Intern kontrollfeil",
}


def markdown(result):
    check = result["check"]
    baseline = check.get("baseline", {})
    fmt_count = lambda n: str(n) if count(n) is not None else "Ukjent"
    lines = ["# NSM-kildekontroll", "", f"**{LABELS[result['status']]}**", ""]
    for label, value in (("Kontrollforsøk (UTC)", check.get("attemptedAt")),
                         ("Fullført sammenligning (UTC)", check.get("checkedAt")),
                         ("Publisert kontrolldato (UTC)", baseline.get("sourceCheckedAt")),
                         ("Primærkildens observerte endringsdato (UTC)", check.get("observedPrimaryEditedAt"))):
        # Render only validated timestamps, not arbitrary upstream text.
        lines.append(f"- {label}: {value if utc_date(value) else 'Ukjent'}")
    lines += ["", "| Datasett | Poster | Polygoner | Uten geometri |", "| --- | ---: | ---: | ---: |"]
    for key, name in (("bundled", "Medfølgende fil"), ("dronesoner", "Dronesoner"), ("primary", "NSM-primærkilde")):
        data = check.get(key, {})
        values = [fmt_count(data.get(k)) for k in ("recordCount", "polygonCount", "missingGeometryCount")]
        lines.append(f"| {name} | {' | '.join(values)} |")
    geometry = result["geometry"]
    lines += ["", f"Tidligere dokumentert antall uten geometri: {fmt_count(geometry['baselineMissing'])}."]
    if not geometry["completeComparison"]:
        lines.append("Kontrollen er ufullstendig. Observerte tall kan ikke godkjennes som nytt referansegrunnlag.")
    elif geometry["changedFromBaseline"] is True:
        lines.append("Antallet uten geometri avviker fra godkjent referanse.")
    elif geometry["changedFromBaseline"] is False and geometry["missingObserved"]:
        lines.append("Kjent manglende geometri er uendret; dette er kildeinformasjon, ikke en innlastingsfeil.")
    lines.append("Null-geometrier er ikke dokumentasjon for et tilsvarende antall ulike områder.")
    lines += ["", "## Endringer og aktualitet", ""]
    if result["sourceDifferences"]:
        lines.append("Kildeavvik: " + ", ".join(result["sourceDifferences"]) + ".")
    if result["technicalSignals"]:
        lines.append("Tekniske endringssignaler: " + ", ".join(result["technicalSignals"]) + ". Dette alene beviser ikke endrede polygoner.")
    labels = {"stale": "Sju-døgnsgrensen er nådd; appens publiserte kopi kan være utdatert.",
              "unknown": "Appens publiserte aktualitet er ukjent.",
              "within_threshold": "Appens publiserte kontrolldato er innenfor sju-døgnsgrensen."}
    lines.append(labels[result["publishedFreshness"]])
    lines += ["", "Ingen sonefil, appmetadata eller reservekopi er oppdatert av denne kontrollen.",
              "Detaljer, kildekvitteringer og eventuelle feilmeldinger: `report.json`.", ""]
    return "\n".join(lines)


def run(bundle, report_dir, timeout=20):
    # Capture unexpected checker exceptions as failures, not green runs.
    try:
        report, code = checker.check_sources(bundle, stamp=False, timeout=timeout)
        result = classify(report, code)
    except Exception as error:
        result = classify({"status": "error", "stamped": False,
                           "attemptedAt": checker._iso(datetime.now(timezone.utc)),
                           "failureStage": "internal", "error": str(error)}, 1)
    report_dir.mkdir(parents=True, exist_ok=True)
    (report_dir / "report.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (report_dir / "report.md").write_text(markdown(result), encoding="utf-8")
    print(LABELS[result["status"]])
    prefix = "::warning::" if os.environ.get("GITHUB_ACTIONS") == "true" else ""
    if result["technicalSignals"]:
        print(prefix + "Tekniske endringssignaler – se rapporten.")
    if result["publishedFreshness"] != "within_threshold":
        print(prefix + "Publisert kontrolldato er gammel eller ukjent; filen er ikke oppdatert.")
    return result["exitCode"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bundle", type=Path, default=ROOT / "docs/nsm-zones.geojson")
    parser.add_argument("--report-dir", type=Path, required=True)
    parser.add_argument("--timeout", type=float, default=20)
    args = parser.parse_args()
    if not math.isfinite(args.timeout) or not 0 < args.timeout <= 60:
        parser.error("--timeout must be greater than zero and at most 60 seconds")
    return run(args.bundle, args.report_dir, args.timeout)


if __name__ == "__main__":
    sys.exit(main())
