"""Synthetic, offline tests for the NSM maintenance check and guarded local stamp."""

from copy import deepcopy
from datetime import datetime, timezone
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import urllib.error


SCRIPT = Path(__file__).resolve().parents[1] / "scripts/check-nsm-source.py"
SPEC = importlib.util.spec_from_file_location("nsm_source_check", SCRIPT)
nsm = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(nsm)
CHECKED = datetime(2026, 12, 5, 10, 30, tzinfo=timezone.utc)
EDITED = 1794690020247


def polygon(name="Testområde", offset=0):
    return {
        "type": "Feature", "properties": {"navn": name},
        "geometry": {"type": "Polygon", "coordinates": [
            [[offset, 60], [offset + 1, 60], [offset + 1, 61], [offset, 60]]
        ]},
    }


class SourceCheckTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.bundle = Path(self.directory.name) / "nsm-zones.geojson"
        self.local = {
            "type": "FeatureCollection", "source": nsm.SOURCE_URL,
            "retrieved": "2026-12-02", "features": [polygon(), polygon("Testøy", 5)],
        }
        self.original = json.dumps(self.local, ensure_ascii=False, indent=2).encode() + b"\n"
        self.bundle.write_bytes(self.original)
        self.remote = deepcopy(self.local)
        self.remote.pop("retrieved")
        self.remote.pop("source")
        self.remote["features"].append({
            "type": "Feature", "properties": {"navn": "Uten geometri"}, "geometry": None,
        })
        self.primary = deepcopy(self.remote)
        self.metadata = {"maxRecordCount": 2000, "editingInfo": {"dataLastEditDate": EDITED}}
        self.metadata_after = None
        self.count = 3
        self.calls = []

    def fake_fetch(self, url, timeout):
        self.calls.append(url)
        if url == nsm.SOURCE_URL:
            data = self.remote
        elif url == nsm.COUNT_URL:
            data = {"count": self.count}
        elif url == nsm.QUERY_URL:
            data = self.primary
        elif url == nsm.PRIMARY_URL + "?f=json":
            data = self.metadata_after if self.calls.count(url) > 1 and self.metadata_after is not None else self.metadata
        else:
            self.fail("Unexpected URL " + url)
        return deepcopy(data), {"url": url, "sha256": "a" * 64}

    def run_check(self, stamp=False):
        with patch.object(nsm, "fetch_document", side_effect=self.fake_fetch):
            return nsm.check_sources(self.bundle, stamp=stamp, now=CHECKED)

    def assert_unchanged(self):
        self.assertEqual(self.bundle.read_bytes(), self.original)
        self.assertEqual(list(self.bundle.parent.glob(".nsm-check-*")), [])

    def test_default_is_read_only_and_counts_nonspatial_records(self):
        report, code = self.run_check()
        self.assertEqual(code, 0)
        self.assertEqual(report["status"], "match")
        self.assertFalse(report["stamped"])
        self.assertEqual(report["dronesoner"], {"recordCount": 3, "polygonCount": 2, "missingGeometryCount": 1})
        self.assertIn("oppføringer uten geometri", report["warnings"][0])
        self.assertEqual(report["metadataPatch"]["sourceDataLastEditedAt"], "2026-11-14T21:00:20.247Z")
        self.assert_unchanged()

    def test_stamp_preserves_retrieved_and_exact_nonmetadata_bytes(self):
        features_text = json.dumps(self.local["features"], ensure_ascii=False).replace("[0, 60]", "[0.00, 60]")
        original_text = (
            '{"type":"FeatureCollection","source":' + json.dumps(nsm.SOURCE_URL)
            + ',"retrieved":"2026-12-02","sourceCheckedAt":"old","features":'
            + features_text + '}\n'
        )
        self.bundle.write_text(original_text)
        report, code = self.run_check(stamp=True)
        self.assertEqual(code, 0)
        self.assertTrue(report["stamped"])
        updated_text = self.bundle.read_text()
        updated = json.loads(updated_text)
        self.assertIn(features_text, updated_text)
        self.assertEqual(updated["retrieved"], "2026-12-02")
        self.assertEqual(updated["features"], self.local["features"])
        for key, value in report["metadataPatch"].items():
            self.assertEqual(updated[key], value)
        self.assertEqual(len(self.calls), 5)
        self.assertEqual(list(self.bundle.parent.glob(".nsm-check-*")), [])

    def test_feature_order_and_extra_source_properties_do_not_change_geometry(self):
        self.remote["features"].reverse()
        self.remote["features"][1]["properties"]["OBJECTID"] = 432
        report, code = self.run_check()
        self.assertEqual(code, 0)
        self.assertTrue(report["comparison"]["bundleMatchesDronesoner"])

    def test_changed_coordinate_blocks_stamp(self):
        self.remote["features"][0]["geometry"]["coordinates"][0][1][0] = 1.5
        report, code = self.run_check(stamp=True)
        self.assertEqual((code, report["status"]), (2, "changed"))
        self.assertFalse(report["comparison"]["bundleMatchesDronesoner"])
        self.assert_unchanged()

    def test_changed_name_blocks_stamp(self):
        self.primary["features"][0]["properties"]["navn"] = "Endret navn"
        report, code = self.run_check(stamp=True)
        self.assertEqual(code, 2)
        self.assertFalse(report["comparison"]["bundleMatchesPrimary"])
        self.assert_unchanged()

    def test_duplicate_polygon_is_not_hidden_by_set_comparison(self):
        self.remote["features"].append(deepcopy(self.remote["features"][0]))
        report, code = self.run_check(stamp=True)
        self.assertEqual(code, 2)
        self.assertFalse(report["comparison"]["bundleMatchesDronesoner"])
        self.assert_unchanged()

    def test_count_mismatch_blocks_partial_download(self):
        self.count = 4
        report, code = self.run_check(stamp=True)
        self.assertEqual(code, 1)
        self.assertIn("incomplete", report["error"])
        self.assert_unchanged()

    def test_transfer_limit_blocks_stamp_even_if_counts_match(self):
        self.primary["exceededTransferLimit"] = True
        report, code = self.run_check(stamp=True)
        self.assertEqual(code, 1)
        self.assertIn("exceededTransferLimit", report["error"])
        self.assert_unchanged()

    def test_large_source_requires_pagination_before_verification(self):
        self.metadata["maxRecordCount"] = 2
        report, code = self.run_check(stamp=True)
        self.assertEqual(code, 1)
        self.assertIn("pagination", report["error"])
        self.assertNotIn(nsm.QUERY_URL, self.calls)
        self.assert_unchanged()

    def test_unknown_edit_date_blocks_stamp(self):
        self.metadata["editingInfo"] = None
        report, code = self.run_check(stamp=True)
        self.assertEqual(code, 1)
        self.assertIn("dataLastEditDate", report["error"])
        self.assert_unchanged()

    def test_source_change_during_check_blocks_stamp(self):
        self.metadata_after = deepcopy(self.metadata)
        self.metadata_after["editingInfo"]["dataLastEditDate"] += 1000
        report, code = self.run_check(stamp=True)
        self.assertEqual(code, 1)
        self.assertIn("changed during verification", report["error"])
        self.assert_unchanged()

    def test_future_source_date_blocks_stamp(self):
        self.metadata["editingInfo"]["dataLastEditDate"] = int(CHECKED.timestamp() * 1000) + 1
        report, code = self.run_check(stamp=True)
        self.assertEqual(code, 1)
        self.assertIn("future", report["error"])
        self.assert_unchanged()

    def test_network_errors_are_reported_without_writing(self):
        errors = [
            TimeoutError("simulated timeout"),
            urllib.error.HTTPError(nsm.SOURCE_URL, 503, "simulated outage", None, None),
            nsm.http.client.IncompleteRead(b"simulated incomplete body"),
            json.JSONDecodeError("simulated bad JSON", "x", 0),
        ]
        for error in errors:
            with self.subTest(error=type(error).__name__):
                with patch.object(nsm, "fetch_document", side_effect=error):
                    report, code = nsm.check_sources(self.bundle, stamp=True, now=CHECKED)
                self.assertEqual(code, 1)
                self.assertFalse(report["stamped"])
                self.assert_unchanged()

    def test_malformed_geometry_does_not_get_silently_skipped(self):
        self.remote["features"][0]["geometry"]["coordinates"][0].pop()
        report, code = self.run_check(stamp=True)
        self.assertEqual(code, 1)
        self.assertIn("closed", report["error"])
        self.assert_unchanged()

    def test_local_edit_during_fetch_is_preserved(self):
        def concurrent_fetch(url, timeout):
            result = self.fake_fetch(url, timeout)
            if len(self.calls) == 5:
                self.bundle.write_bytes(self.original + b" ")
            return result
        with patch.object(nsm, "fetch_document", side_effect=concurrent_fetch):
            report, code = nsm.check_sources(self.bundle, stamp=True, now=CHECKED)
        self.assertEqual(code, 1)
        self.assertIn("refusing to overwrite", report["error"])
        self.assertEqual(self.bundle.read_bytes(), self.original + b" ")
        self.assertEqual(list(self.bundle.parent.glob(".nsm-check-*")), [])

    def test_atomic_replace_failure_keeps_original(self):
        with patch.object(nsm.os, "replace", side_effect=OSError("simulated write failure")):
            report, code = self.run_check(stamp=True)
        self.assertEqual(code, 1)
        self.assertIn("simulated write failure", report["error"])
        self.assert_unchanged()

    def test_different_bundle_source_blocks_stamp(self):
        self.local["source"] = "https://example.test/unknown.geojson"
        self.original = json.dumps(self.local).encode()
        self.bundle.write_bytes(self.original)
        report, code = self.run_check(stamp=True)
        self.assertEqual(code, 1)
        self.assertIn("Bundle source", report["error"])
        self.assertEqual(self.calls, [])
        self.assert_unchanged()


class HttpReadTests(unittest.TestCase):
    def response(self, body):
        response = io.BytesIO(body)
        response.status = 200
        response.headers = {"ETag": "synthetic"}
        return response

    def test_live_reader_rejects_invalid_json_and_arcgis_error_response(self):
        for body in (b"not JSON", b'{"error":{"code":400}}', b'{"x":NaN}', b'{"x":1,"x":2}'):
            with self.subTest(body=body):
                with patch.object(nsm.urllib.request, "urlopen", return_value=self.response(body)):
                    with self.assertRaises(ValueError):
                        nsm.fetch_document(nsm.SOURCE_URL, 2)

    def test_timeout_and_cache_revalidation_are_sent(self):
        with patch.object(nsm.urllib.request, "urlopen", return_value=self.response(b'{"type":"FeatureCollection"}')) as opener:
            data, receipt = nsm.fetch_document(nsm.SOURCE_URL, 2)
        request = opener.call_args.args[0]
        self.assertEqual(opener.call_args.kwargs["timeout"], 2)
        self.assertEqual(request.get_header("Cache-control"), "no-cache")
        self.assertEqual(data["type"], "FeatureCollection")
        self.assertEqual(len(receipt["sha256"]), 64)

    def test_download_deadline_is_enforced(self):
        with patch.object(nsm.urllib.request, "urlopen", return_value=self.response(b'{}')):
            with patch.object(nsm.time, "monotonic", side_effect=[0, 3]):
                with self.assertRaises(TimeoutError):
                    nsm.fetch_document(nsm.SOURCE_URL, 2)

    def test_incomplete_http_body_is_rejected_even_if_json_parses(self):
        response = self.response(b'{}')
        response.headers["Content-Length"] = "100"
        with patch.object(nsm.urllib.request, "urlopen", return_value=response):
            with self.assertRaisesRegex(ValueError, "Incomplete HTTP"):
                nsm.fetch_document(nsm.SOURCE_URL, 2)


if __name__ == "__main__":
    unittest.main()
