"""Offline integration tests: real checker, synthetic GeoJSON and HTTP failures."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import urllib.error

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/report-nsm-source.py"
SPEC = importlib.util.spec_from_file_location("nsm_daily", SCRIPT)
daily = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(daily)
checker = daily.checker
NOW = datetime(2026, 12, 6, 10, 37, 52, tzinfo=timezone.utc)
EDITED = 1794690020247


def zone(i):
    x = 10 + i / 1000
    return {"type": "Feature", "properties": {"navn": f"Synthetic {i}"},
            "geometry": {"type": "Polygon", "coordinates": [[[x, 60], [x + .0001, 60], [x, 60.0001], [x, 60]]]}}


def null_zone():
    return {"type": "Feature", "properties": {"navn": None}, "geometry": None}


class DailyTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.bundle = self.root / "nsm-zones.geojson"
        self.out = self.root / "reports"
        self.local = {"type": "FeatureCollection", "source": checker.SOURCE_URL,
                      "retrieved": "2026-12-02", "sourceCheckedAt": checker._iso(NOW - timedelta(days=1)),
                      "sourceDataLastEditedAt": "2026-11-14T21:00:20.247Z",
                      "sourceRecordCount": 197, "sourceMissingGeometryCount": 40,
                      "sourceSha256": "a" * 64, "features": [zone(i) for i in range(157)]}
        self.remote = {"type": "FeatureCollection", "features": deepcopy(self.local["features"]) + [null_zone() for _ in range(40)]}
        self.primary = deepcopy(self.remote)
        self.metadata = {"maxRecordCount": 2000, "editingInfo": {"dataLastEditDate": EDITED}}
        self.metadata_after = None
        self.count = 197
        self.calls = []
        self.failures = {}
        self.sha = "a" * 64

    def fetch(self, url, timeout):
        self.calls.append(url)
        if url in self.failures:
            raise self.failures[url]
        if url == checker.SOURCE_URL:
            data = self.remote
        elif url == checker.QUERY_URL:
            data = self.primary
        elif url == checker.COUNT_URL:
            data = {"count": self.count}
        elif url == checker.PRIMARY_URL + "?f=json":
            data = self.metadata_after if self.metadata_after is not None and self.calls.count(url) == 2 else self.metadata
        else:
            raise AssertionError("Unexpected fetch")
        return deepcopy(data), {"url": url, "sha256": self.sha}

    def run_daily(self):
        self.calls.clear()
        original = json.dumps(self.local, ensure_ascii=False).encode()
        self.bundle.write_bytes(original)
        original_check = checker.check_sources
        def fixed_check(bundle, stamp, timeout):
            self.assertFalse(stamp)
            return original_check(bundle, stamp=stamp, timeout=timeout, now=NOW)
        with patch.object(checker, "fetch_document", side_effect=self.fetch), patch.object(checker, "check_sources", side_effect=fixed_check), patch.object(checker, "stamp_metadata", side_effect=AssertionError("Unexpected stamp")):
            code = daily.run(self.bundle, self.out)
        self.assertEqual(self.bundle.read_bytes(), original)
        self.assertEqual(list(self.root.glob(".nsm-check-*")), [])
        report = json.loads((self.out / "report.json").read_text())
        summary = (self.out / "report.md").read_text()
        self.assertEqual(report["exitCode"], code)
        self.assertFalse(report["check"]["stamped"])
        return report, summary

    def test_known_missing_geometry_is_information(self):
        r, md = self.run_daily()
        self.assertEqual((r["exitCode"], r["status"]), (0, "match"))
        self.assertEqual(r["geometry"]["missingBySource"], {"dronesoner": 40, "primary": 40})
        self.assertFalse(r["geometry"]["changedFromBaseline"])
        self.assertIn("Kjent manglende geometri er uendret", md)
        self.assertEqual(len(self.calls), 5)

    def test_matching_upstreams_new_missing_geometry_is_change(self):
        self.remote["features"].append(null_zone())
        self.primary["features"].append(null_zone())
        self.count += 1
        r, md = self.run_daily()
        self.assertEqual(r["checkerExitCode"], 0)
        self.assertEqual((r["exitCode"], r["status"]), (2, "source_change"))
        self.assertIn("missing_geometry_count_changed", r["sourceDifferences"])
        self.assertIn("Antallet uten geometri avviker", md)

    def test_matching_upstreams_missing_geometry_reduction_is_change(self):
        self.remote["features"].pop()
        self.primary["features"].pop()
        self.count -= 1
        r, _ = self.run_daily()
        self.assertEqual(r["exitCode"], 2)
        self.assertTrue(r["geometry"]["changedFromBaseline"])

    def test_sources_disagree_on_missing_geometry(self):
        self.remote["features"].pop()
        r, _ = self.run_daily()
        self.assertEqual(r["exitCode"], 2)
        self.assertIn("upstream_record_or_geometry_count_difference", r["sourceDifferences"])

    def test_changed_polygon_same_counts(self):
        self.primary["features"][0]["properties"]["navn"] = "Different name"
        r, _ = self.run_daily()
        self.assertEqual(r["exitCode"], 2)
        self.assertIn("primary_polygon_or_name_difference", r["sourceDifferences"])
        self.assertFalse(r["geometry"]["changedFromBaseline"])

    def test_all_null_geometry_rejected_but_reported(self):
        self.remote["features"] = [null_zone() for _ in range(197)]
        r, md = self.run_daily()
        self.assertEqual((r["exitCode"], r["status"]), (1, "validation_error"))
        self.assertEqual(r["geometry"]["missingBySource"]["dronesoner"], 197)
        self.assertIsNone(r["geometry"]["changedFromBaseline"])
        self.assertIn("Kontrollen er ufullstendig", md)

    def test_http_timeout_json_and_incomplete_read_are_load_errors(self):
        for error in (TimeoutError("synthetic timeout"), urllib.error.HTTPError(checker.SOURCE_URL, 503, "synthetic", None, None), json.JSONDecodeError("bad JSON", "x", 0), checker.http.client.IncompleteRead(b"partial")):
            with self.subTest(error=type(error).__name__):
                self.failures[checker.SOURCE_URL] = error
                r, md = self.run_daily()
                self.assertEqual((r["exitCode"], r["status"]), (1, "load_error"))
                self.assertIsNone(r["geometry"]["missingBySource"]["dronesoner"])
                self.assertIn("Ukjent", md)

    def test_primary_network_failure_not_a_geometry_change(self):
        self.failures[checker.QUERY_URL] = urllib.error.URLError("synthetic DNS")
        r, _ = self.run_daily()
        self.assertEqual(r["status"], "load_error")
        self.assertEqual(r["check"]["failureStage"], "fetch_primary_query")
        self.assertEqual(r["sourceDifferences"], [])

    def test_malformed_polygon_is_validation_failure(self):
        self.remote["features"][0]["geometry"]["coordinates"][0].pop()
        r, _ = self.run_daily()
        self.assertEqual((r["exitCode"], r["status"]), (1, "validation_error"))

    def test_partial_primary_query_not_approved(self):
        self.count += 1
        r, _ = self.run_daily()
        self.assertEqual(r["status"], "validation_error")
        self.assertFalse(r["geometry"]["completeComparison"])

    def test_source_changed_during_check(self):
        self.metadata_after = deepcopy(self.metadata)
        self.metadata_after["editingInfo"]["dataLastEditDate"] += 1000
        r, _ = self.run_daily()
        self.assertEqual((r["exitCode"], r["status"]), (1, "source_changed_during_check"))

    def test_published_age_boundary_not_reset_by_match(self):
        for age, expected in ((timedelta(days=7, milliseconds=-1), "within_threshold"), (timedelta(days=7), "stale")):
            with self.subTest(age=age):
                self.local["sourceCheckedAt"] = checker._iso(NOW - age)
                r, _ = self.run_daily()
                self.assertEqual(r["publishedFreshness"], expected)
                self.assertEqual(r["exitCode"], 0)
                self.assertNotEqual(r["check"]["baseline"]["sourceCheckedAt"], r["check"]["checkedAt"])

    def test_missing_or_inconsistent_baseline_does_not_pass(self):
        for value in (None, True, 41):
            with self.subTest(value=value):
                self.local["sourceMissingGeometryCount"] = value
                r, _ = self.run_daily()
                self.assertEqual((r["exitCode"], r["status"]), (1, "baseline_unavailable"))

    def test_future_baseline_rejected(self):
        self.local["sourceCheckedAt"] = checker._iso(NOW + timedelta(minutes=6))
        r, _ = self.run_daily()
        self.assertEqual(r["status"], "baseline_unavailable")
        self.assertEqual(r["publishedFreshness"], "unknown")

    def test_technical_hash_and_edit_signals_not_polygon_change(self):
        self.sha = "b" * 64
        self.metadata["editingInfo"]["dataLastEditDate"] += 1000
        r, md = self.run_daily()
        self.assertEqual(r["exitCode"], 0)
        self.assertEqual(len(r["technicalSignals"]), 2)
        self.assertFalse(r["sourceDifferences"])
        self.assertIn("Dette alene beviser ikke endrede polygoner", md)

    def test_unexpected_failure_still_writes_reports(self):
        with patch.object(checker, "check_sources", side_effect=RuntimeError("synthetic crash")):
            self.assertEqual(daily.run(self.bundle, self.out), 1)
        r = json.loads((self.out / "report.json").read_text())
        self.assertEqual(r["status"], "internal_error")
        self.assertTrue((self.out / "report.md").is_file())


if __name__ == "__main__":
    unittest.main()
