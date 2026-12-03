"""Stdlib-only tests for the synthetic benchmark's deterministic pieces."""

from contextlib import closing
import http.client
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import time
import unittest
from urllib.parse import urlsplit
import xml.etree.ElementTree as ET

from mock_webdav import DAV, STAT_KEYS, serve_in_thread
from perf_bench import (DATABASE, Results, classify, cold_copy, json_report,
                        markdown_report, percentile, run_order, structural_gate)


class MockWebDAVTest(unittest.TestCase):
    def setUp(self):
        root = Path(self.enter_temporary())
        self.archive = root / "synthetic 50p.cbz"
        with self.archive.open("wb") as file:
            file.write(b"0123456789")
            file.truncate(1024 * 1024 + 17)
        (root / "synthetic folder").mkdir()
        self.root = root
        self.server = self.start_server()

    def enter_temporary(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        return directory.name

    def start_server(self, **options):
        manager = serve_in_thread(self.root, **options)
        server = manager.__enter__()
        self.addCleanup(manager.__exit__, None, None, None)
        return server

    def request(self, method, path="/dav/synthetic%2050p.cbz", authorized=True, server=None, **headers):
        if authorized:
            headers["Authorization"] = "Basic cGVyZmRhdjpwZXJmZGF2cGFzcw=="
        address = urlsplit((server or self.server).url)
        with closing(http.client.HTTPConnection(address.hostname, address.port, timeout=3)) as client:
            client.request(method, path, headers=headers)
            result = client.getresponse()
            return result.status, result.headers, result.read()

    def test_propfind_depth_auth_and_options(self):
        self.assertEqual(self.request("PROPFIND", "/dav", authorized=False)[0], 401)
        code, headers, _ = self.request("OPTIONS", "/dav")
        self.assertEqual(code, 200)
        self.assertEqual(headers["DAV"], "1")
        self.assertIn("PROPFIND", headers["Allow"])
        code, _, body = self.request("PROPFIND", "/dav", Depth="0")
        self.assertEqual(code, 207)
        shallow = ET.fromstring(body).findall(DAV + "response")
        self.assertEqual(len(shallow), 1)
        self.assertIsNotNone(shallow[0].find(".//" + DAV + "collection"))
        code, _, body = self.request("PROPFIND", "/dav", Depth="1")
        self.assertEqual(code, 207)
        entries = {node.findtext(DAV + "href"): node for node in ET.fromstring(body)}
        archive = entries["/dav/synthetic%2050p.cbz"]
        self.assertEqual(archive.findtext(".//" + DAV + "getcontentlength"), str(self.archive.stat().st_size))
        self.assertTrue(archive.findtext(".//" + DAV + "getlastmodified").endswith("GMT"))
        self.assertIsNotNone(entries["/dav/synthetic%20folder/"].find(".//" + DAV + "collection"))
        self.assertEqual(self.request("PROPFIND", "/dav", Depth="infinity")[0], 403)
        self.assertEqual(self.request("HEAD", "/dav/%2e%2e/fixture")[0], 404)
        self.assertEqual(self.server.snapshot()["propfindCount"], 4)

    def test_head_range_blocking_and_phase_reset(self):
        size = self.archive.stat().st_size
        code, headers, body = self.request("HEAD")
        self.assertEqual((code, headers["Content-Length"], body), (200, str(size), b""))
        code, headers, body = self.request("GET", Range="bytes=2-6")
        self.assertEqual((code, headers["Content-Range"], headers["Accept-Ranges"], body),
                         (206, f"bytes 2-6/{size}", "bytes", b"23456"))
        code, _, body = self.request("GET", Range="bytes=-3")
        self.assertEqual((code, body), (206, b"\0" * 3))
        code, headers, _ = self.request("GET", Range=f"bytes={size}-")
        self.assertEqual((code, headers["Content-Range"]), (416, f"bytes */{size}"))
        self.assertEqual(self.request("GET")[0], 403)
        counts = self.server.snapshot()
        self.assertEqual(counts, dict(propfindCount=0, headCount=1, rangeCount=3, rangeBytes=8,
                                     fullGetCount=1, fullGetViolations=1, totalRequests=5))
        self.server.reset()
        self.assertEqual(self.server.snapshot(), dict.fromkeys(STAT_KEYS, 0))
        self.assertEqual(counts["totalRequests"], 5)

    def test_allowed_full_get_still_records_violation(self):
        server = self.start_server(allow_full_get=True)
        code, _, body = self.request("GET", server=server)
        self.assertEqual((code, len(body)), (200, self.archive.stat().st_size))
        self.assertEqual(server.snapshot()["fullGetViolations"], 1)
        self.assertEqual(server.snapshot()["rangeBytes"], 0)

    def test_rtt_can_be_changed_while_running(self):
        self.server.configure(80)
        start = time.monotonic()
        self.assertEqual(self.request("GET", Range="bytes=0-0")[0], 206)
        self.assertGreaterEqual(time.monotonic() - start, 0.075)
        self.server.configure(0)
        self.assertEqual(self.server.delay, 0)
        for delay in (-1, float("inf"), float("nan")):
            with self.assertRaises(ValueError):
                self.server.configure(delay)

    def test_in_flight_transfer_stays_in_its_original_phase(self):
        old, _ = self.server.begin("GET", True)
        self.server.reset()
        self.server.add(old, "rangeBytes", 100)
        self.assertEqual(self.server.snapshot()["rangeBytes"], 0)
        self.assertEqual(old["rangeBytes"], 100)


class ResultTest(unittest.TestCase):
    def test_regression_requires_both_thresholds_and_two_rounds(self):
        self.assertEqual(classify(5 / .21, 5 / .21 + 5, [(5 / .21, 5 / .21 + 5)] * 3, "api"), "OK")
        old = 120 / .21
        self.assertEqual(classify(old, old + 120, [(old, old + 120), (old, old), (old, old)], "browser"), "OK")
        self.assertEqual(classify(old, old + 120, [(old, old + 120), (old, old), (old, old + 120)], "browser"),
                         "REGRESSION")
        self.assertEqual(classify(100, 120, [(100, 120)] * 3, "api"), "OK")
        self.assertEqual(classify(30, 40, [(30, 40)] * 3, "api"), "OK")
        self.assertEqual(classify(200, 300, [(200, 300)] * 3, "browser"), "OK")
        self.assertEqual(classify(50, 65, [(50, 65)] * 3, "api"), "REGRESSION")
        self.assertEqual(classify(100, 49, [], "browser"), "IMPROVED")
        self.assertEqual(classify(100, 50, [], "browser"), "OK")
        self.assertEqual(classify(None, None, [], "browser", structural_ok=False), "FAIL")

    def test_structure_overrides_timing(self):
        counts = dict.fromkeys(STAT_KEYS, 0)
        self.assertFalse(structural_gate(counts, 0, browsing=True))
        counts["rangeCount"] = counts["fullGetCount"] = counts["fullGetViolations"] = 1
        self.assertEqual(set(structural_gate(counts, 1, browsing=True, low_headers_ok=False)),
                         {"archive_read_during_browse", "full_archive_get", "http_5xx", "low_bandwidth_header"})
        self.assertEqual(structural_gate(counts, 0), ["full_archive_get"])

    def test_interleaving(self):
        self.assertEqual(list(run_order(3, True)),
                         [(1, ("baseline", "candidate")), (2, ("candidate", "baseline")),
                          (3, ("baseline", "candidate"))])
        self.assertEqual(list(run_order(2, False)), [(1, ("candidate",)), (2, ("candidate",))])

    def test_aggregate_reports_and_privacy(self):
        results = Results()
        results.skip("lan", "reader.local.low.cold", "baseline")
        for n, pairs in enumerate(((400, 525), (400, 400), (400, 525)), 1):
            for version, duration in zip(("baseline", "candidate"), pairs):
                results.record("lan", "home", version, n, [
                    ("first_card", "browser", "ms", [duration]),
                ], {"rangeBytes": 0})
        results.record("wan", "series.big", "candidate", 1, [], failures=["http_5xx"])
        results.record("lan", "reader.local.low.cold", "candidate", 1, [
            ("decoded", "browser", "ms", [600]),
        ])
        report = results.report("smoke", 3, True)
        self.assertEqual(report["status"], "FAIL")
        first_card = next(row for row in report["metrics"] if row["metric"] == "first_card")
        self.assertEqual(first_card["status"], "REGRESSION")
        self.assertEqual(first_card["deltaMs"], 125)
        self.assertEqual(first_card["deltaPct"], 31.25)
        self.assertEqual(first_card["candidate"]["max"], 525)
        self.assertEqual(percentile([100, 200, 300], 0.95), 290)
        self.assertEqual(set(row["status"] for row in report["gates"]), {"OK", "FAIL", "SKIPPED"})
        self.assertEqual(json.loads(json_report(report)), report)
        self.assertIn("基线 P95", markdown_report(report))
        self.assertIn("🔴 REGRESSION", markdown_report(report))
        for output in (json_report(report), markdown_report(report)):
            self.assertNotIn("/home/", output)
            self.assertNotRegex(output, r'\b(?:10\.\d+\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|192\.168\.\d+\.\d+)\b')
            self.assertNotIn("Authorization", output)

    def test_clone_rebinds_dav_and_removes_only_clone_caches(self):
        for column in ("url", "base_url"):
            with self.subTest(column=column), tempfile.TemporaryDirectory() as work:
                root = Path(work)
                fixture = root / "fixture"
                archives = fixture / "archives"
                archives.mkdir(parents=True)
                master = fixture / "data"
                (master / "cache").mkdir(parents=True)
                (master / "cache" / "chunk").touch()
                with closing(sqlite3.connect(master / DATABASE)) as db, db:
                    db.execute(f"CREATE TABLE webdav_accounts({column} TEXT)")
                    db.execute("INSERT INTO webdav_accounts VALUES('stale')")
                    db.execute("CREATE TABLE libraries(id TEXT, provider_type TEXT, root_path TEXT)")
                    db.execute("INSERT INTO libraries VALUES('lib','local','archives/books')")
                    db.execute("CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT)")
                    db.execute("CREATE TABLE zip_indexes(version TEXT)")
                    db.execute("INSERT INTO zip_indexes VALUES('old')")
                server_url = "http://127.0.0.1:12345/dav"
                run = root / "run"
                run.mkdir()
                data = cold_copy(fixture, run, server_url)
                self.assertFalse((data / "cache").exists())
                self.assertTrue((master / "cache" / "chunk").is_file())
                if os.name == "posix":
                    self.assertEqual(data.stat().st_mode & 0o777, 0o700)
                with closing(sqlite3.connect(data / DATABASE)) as db:
                    self.assertEqual(db.execute(f"SELECT {column} FROM webdav_accounts").fetchone()[0], server_url)
                    self.assertEqual(db.execute("SELECT root_path FROM libraries").fetchone()[0],
                                     str(archives / "books"))
                    self.assertEqual(db.execute("SELECT COUNT(*) FROM zip_indexes").fetchone()[0], 0)
                with closing(sqlite3.connect(master / DATABASE)) as db:
                    self.assertEqual(db.execute(f"SELECT {column} FROM webdav_accounts").fetchone()[0], "stale")
                    self.assertEqual(db.execute("SELECT version FROM zip_indexes").fetchone()[0], "old")


if __name__ == "__main__":
    unittest.main()
