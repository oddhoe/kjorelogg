"""Offline end-to-end candidate tests using the real checker and synthetic sources."""
from copy import deepcopy
from datetime import timedelta
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from test_nsm_source_daily import zone, null_zone, NOW, EDITED

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("nsm_auto", ROOT / "scripts/prepare-nsm-update.py")
auto = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(auto)
checker = auto.checker


class AutoTests(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        root = Path(d.name)
        self.bundle = root / 'bundle.geojson'
        self.out = root / 'reports'
        self.candidate = root / 'candidate.geojson'
        self.local = {'type': 'FeatureCollection', 'source': checker.SOURCE_URL,
                      'retrieved': '2026-12-02', 'sourceCheckedAt': checker._iso(NOW - timedelta(days=1)),
                      'sourceDataLastEditedAt': '2026-11-14T21:00:20.247Z',
                      'sourceRecordCount': 3, 'sourceMissingGeometryCount': 1,
                      'sourceSha256': 'a'*64, 'features': [zone(1), zone(2)]}
        self.remote = {'type': 'FeatureCollection', 'features': deepcopy(self.local['features']) + [null_zone()]}
        self.primary = deepcopy(self.remote)
        self.edited = EDITED
        self.failure = None
        self.count_override = None

    def fetch(self, url, timeout):
        if self.failure:
            raise self.failure
        if url == checker.SOURCE_URL:
            data = self.remote
        elif url == checker.QUERY_URL:
            data = self.primary
        elif url == checker.COUNT_URL:
            data = {'count': self.count_override or len(self.primary['features'])}
        else:
            data = {'maxRecordCount': 2000, 'editingInfo': {'dataLastEditDate': self.edited}}
        return deepcopy(data), {'url': url, 'sha256': 'b'*64}

    def sync(self):
        self.primary = deepcopy(self.remote)

    def run_auto(self, expected, decision):
        original = json.dumps(self.local, ensure_ascii=False, indent=2).encode() + b'\n'
        self.bundle.write_bytes(original)
        self.candidate.write_text('old invalid candidate')
        with patch.object(checker, 'fetch_document', side_effect=self.fetch):
            code = auto.run(self.bundle, self.out, self.candidate, now=NOW)
        self.assertEqual(code, expected)
        self.assertEqual(self.bundle.read_bytes(), original)
        plan = json.loads((self.out / 'update.json').read_text())
        self.assertEqual(plan['decision'], decision)
        self.assertEqual(self.candidate.exists(), expected == 0)
        if expected == 0:
            self.assertEqual(plan['previousSha256'], auto.digest(original))
            self.assertEqual(plan['candidateSha256'], auto.digest(self.candidate.read_bytes()))
            return json.loads(self.candidate.read_bytes()), plan

    def test_match_preserves_retrieved_and_geometry(self):
        candidate, _ = self.run_auto(0, 'metadata_only')
        self.assertEqual(candidate['retrieved'], self.local['retrieved'])
        self.assertEqual(candidate['features'], self.local['features'])
        self.assertEqual(candidate['sourceCheckedAt'], checker._iso(NOW))

    def test_confirmed_addition(self):
        self.remote['features'].append(zone(3))
        self.sync()
        candidate, plan = self.run_auto(0, 'geometry_update')
        self.assertEqual((len(candidate['features']), candidate['sourceRecordCount'], plan['added']), (3, 4, 1))
        self.assertEqual(candidate['retrieved'], NOW.date().isoformat())

    def test_confirmed_unique_geometry_replacement(self):
        self.remote['features'][0]['geometry']['coordinates'][0][1][0] += .00001
        self.sync()
        candidate, plan = self.run_auto(0, 'geometry_update')
        self.assertEqual(plan['geometryReplacements'], 1)
        self.assertEqual(candidate['features'][0]['geometry'], self.remote['features'][0]['geometry'])

    def test_removal(self):
        self.remote['features'].pop(0)
        self.sync()
        self.run_auto(2, 'manual_review')

    def test_rename_not_assumed_geometry_update(self):
        self.remote['features'][0]['properties']['navn'] = 'Renamed'
        self.sync()
        self.run_auto(2, 'manual_review')

    def test_duplicate_name_change(self):
        self.local['features'][1]['properties']['navn'] = self.local['features'][0]['properties']['navn']
        self.remote['features'] = deepcopy(self.local['features']) + [null_zone()]
        self.remote['features'][0]['geometry']['coordinates'][0][1][0] += .00001
        self.sync()
        self.run_auto(2, 'manual_review')

    def test_unchanged_duplicate_names(self):
        self.local['features'][1]['properties']['navn'] = self.local['features'][0]['properties']['navn']
        self.remote['features'] = deepcopy(self.local['features']) + [null_zone()]
        self.sync()
        self.run_auto(0, 'metadata_only')

    def test_missing_geometry_increase_and_decrease(self):
        for new_count in (0, 2):
            self.remote['features'] = deepcopy(self.local['features']) + [null_zone() for _ in range(new_count)]
            self.sync()
            self.run_auto(2, 'manual_review')

    def test_upstream_disagreement_same_counts(self):
        self.primary['features'][0]['geometry']['coordinates'][0][1][0] += .00001
        self.run_auto(2, 'manual_review')

    def test_zero_area(self):
        self.remote['features'][0]['geometry']['coordinates'] = [[[10, 60], [11, 60], [12, 60], [10, 60]]]
        self.sync()
        self.run_auto(1, 'blocked')

    def test_timeout(self):
        self.failure = TimeoutError('synthetic')
        self.run_auto(1, 'blocked')

    def test_partial_query(self):
        self.count_override = 4
        self.run_auto(1, 'blocked')

    def test_edit_timestamp_regression(self):
        self.edited -= 1000
        self.run_auto(1, 'blocked')

    def test_missing_baseline(self):
        self.local['sourceMissingGeometryCount'] = None
        self.run_auto(1, 'blocked')


if __name__ == '__main__':
    unittest.main()
