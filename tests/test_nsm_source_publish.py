"""Test the publication script with a local bare Git repo and stubbed Pages API."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/publish-nsm-update.sh'


class PublishTests(unittest.TestCase):
    def git(self, *args):
        return subprocess.check_output(['git', *args], cwd=self.repo, stderr=subprocess.STDOUT, text=True).strip()

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.repo = root / 'repo'
        self.repo.mkdir()
        self.remote = root / 'remote.git'
        self.git('init', '--bare', str(self.remote))
        self.git('init', '-b', 'main')
        self.git('config', 'user.name', 'Synthetic')
        self.git('config', 'user.email', 'synthetic@example.test')
        self.git('remote', 'add', 'origin', str(self.remote))
        self.bundle = self.repo / 'docs/nsm-zones.geojson'
        self.bundle.parent.mkdir()
        self.bundle.write_bytes(b'original\n')
        (self.repo / 'unrelated.txt').write_text('keep')
        self.git('add', '.')
        self.git('commit', '-m', 'baseline')
        self.git('push', 'origin', 'main')
        self.head = self.git('rev-parse', 'HEAD')
        self.temp = root / 'runner'
        self.temp.mkdir()
        self.report = self.temp / 'nsm-source-report'
        self.report.mkdir()
        self.candidate = self.temp / 'nsm-candidate.geojson'
        self.candidate.write_bytes(b'candidate\n')
        h = lambda p: hashlib.sha256(p.read_bytes()).hexdigest()
        (self.report / 'update.json').write_text(json.dumps({'exitCode': 0, 'decision': 'metadata_only',
            'previousSha256': h(self.bundle), 'candidateSha256': h(self.candidate)}))
        bin_dir = root / 'bin'
        bin_dir.mkdir()
        scripts = {
            'gh': '#!/bin/bash\ncase "$*" in\n  *"--method POST"*) [[ "$FAIL_BUILD" != yes ]] && echo \'{"status":"queued"}\' ;;\n  *"/builds/latest"*) echo "$LATEST_BUILD" ;;\n  *"--jq"*) echo "$PAGE_SOURCE" ;;\n  "auth setup-git") exit 0 ;;\n  *) exit 1 ;;\nesac\n',
            'curl': '#!/bin/bash\nwhile [[ "$1" != -o ]]; do shift; done\nif [[ "$STALE_PAGE" == yes ]]; then echo stale > "$2"; else cp "$RUNNER_TEMP/nsm-candidate.geojson" "$2"; fi\n',
            'sleep': '#!/bin/bash\nexit 0\n',
        }
        for name, contents in scripts.items():
            path = bin_dir / name
            path.write_text(contents)
            path.chmod(0o755)
        self.env = dict(os.environ, PATH=str(bin_dir) + ':' + os.environ['PATH'], RUNNER_TEMP=str(self.temp),
            GITHUB_REPOSITORY='oddhoe/kjorelogg', GITHUB_REF='refs/heads/main', GITHUB_SHA=self.head,
            GITHUB_RUN_ID='1', GITHUB_RUN_ATTEMPT='1', PAGE_SOURCE='legacy main /docs', LATEST_BUILD='built ' + self.head, FAIL_BUILD='no', STALE_PAGE='no')

    def run_publish(self, expected_phase, success):
        proc = subprocess.run(['bash', str(SCRIPT)], cwd=self.repo, env=self.env, text=True, capture_output=True, timeout=15)
        self.assertEqual(proc.returncode == 0, success, proc.stdout + proc.stderr)
        report = json.loads((self.report / 'update.json').read_text())
        self.assertEqual(report['publication'], expected_phase)
        self.assertEqual(report['published'], success)
        return self.git('ls-remote', 'origin', 'refs/heads/main').split()[0]

    def test_success_only_changes_bundle(self):
        head = self.run_publish('pages_verified', True)
        self.assertNotEqual(head, self.head)
        self.assertEqual(self.git('diff', '--name-only', self.head, head), 'docs/nsm-zones.geojson')

    def test_changed_candidate_blocks_push(self):
        self.candidate.write_bytes(b'tampered')
        self.assertEqual(self.run_publish('preflight', False), self.head)
        self.assertEqual(self.bundle.read_bytes(), b'original\n')

    def test_different_pages_source_blocks_push(self):
        self.env['PAGE_SOURCE'] = 'workflow main /'
        self.assertEqual(self.run_publish('preflight', False), self.head)

    def test_pending_other_site_change_blocks_push(self):
        (self.repo / 'docs/index.html').write_text('pending app change')
        self.git('add', 'docs/index.html')
        self.git('commit', '-m', 'manual change')
        self.git('push', 'origin', 'main')
        latest = self.git('rev-parse', 'HEAD')
        self.env['GITHUB_SHA'] = latest
        self.assertEqual(self.run_publish('preflight', False), latest)
        self.assertEqual(self.bundle.read_bytes(), b'original\n')

    def test_build_in_progress_blocks_push(self):
        self.env['LATEST_BUILD'] = 'building ' + self.head
        self.assertEqual(self.run_publish('preflight', False), self.head)

    def test_nonmain_ref_blocks_push(self):
        self.env['GITHUB_REF'] = 'refs/heads/other'
        self.assertEqual(self.run_publish('preflight', False), self.head)

    def test_pages_build_failure_not_reported_as_published(self):
        self.env['FAIL_BUILD'] = 'yes'
        self.assertNotEqual(self.run_publish('repository_updated', False), self.head)

    def test_stale_served_file_not_reported_as_published(self):
        self.env['STALE_PAGE'] = 'yes'
        self.assertNotEqual(self.run_publish('pages_build_requested', False), self.head)


if __name__ == '__main__':
    unittest.main()
