"""Read-only, loopback-only WebDAV for synthetic archives."""

import argparse
import base64
import hmac
import math
import re
import shutil
import signal
import time
import xml.etree.ElementTree as ET
from contextlib import contextmanager
from email.utils import formatdate
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock, Thread
from urllib.parse import quote, unquote, urlsplit


STAT_KEYS = (
    "propfindCount", "headCount", "rangeCount", "rangeBytes",
    "fullGetCount", "fullGetViolations", "totalRequests",
)
ARCHIVE_SUFFIXES = {".cbz", ".zip", ".cbr", ".rar", ".pdf", ".7z", ".cb7", ".epub"}
RANGE = re.compile(r"bytes=(\d{0,20})-(\d{0,20})", re.ASCII)
DAV = "{DAV:}"
ET.register_namespace("D", "DAV:")


class MockWebDAV(ThreadingHTTPServer):
    daemon_threads = False

    def __init__(self, root, username="perfdav", password="perfdavpass",
                 upstream_rtt_ms=0, allow_full_get=False):
        self.root = Path(root).resolve()
        self.auth = b"Basic " + base64.b64encode(f"{username}:{password}".encode())
        self.allow_full_get = allow_full_get
        self.lock = Lock()
        self.stats = dict.fromkeys(STAT_KEYS, 0)
        self.configure(upstream_rtt_ms)
        super().__init__(("127.0.0.1", 0), WebDAVHandler)

    @property
    def url(self):
        return f"http://127.0.0.1:{self.server_port}/dav"

    def configure(self, upstream_rtt_ms):
        if not math.isfinite(upstream_rtt_ms) or upstream_rtt_ms < 0:
            raise ValueError("upstream RTT must be finite and nonnegative")
        with self.lock:
            self.delay = upstream_rtt_ms / 1000

    def snapshot(self):
        with self.lock:
            return self.stats.copy()

    def reset(self):
        with self.lock:
            self.stats = dict.fromkeys(STAT_KEYS, 0)

    def begin(self, method, ranged):
        with self.lock:
            stats = self.stats
            stats["totalRequests"] += 1
            if method == "PROPFIND":
                stats["propfindCount"] += 1
            elif method == "HEAD":
                stats["headCount"] += 1
            elif method == "GET":
                stats["rangeCount" if ranged else "fullGetCount"] += 1
            return stats, self.delay

    def add(self, stats, key, amount):
        with self.lock:
            stats[key] += amount


class WebDAVHandler(BaseHTTPRequestHandler):
    # Short-lived connections also let shutdown wait for all handlers.
    protocol_version = "HTTP/1.0"

    def setup(self):
        self.request.settimeout(10)
        super().setup()

    def log_message(self, *args):
        pass

    def headers_only(self, status, size=0, **headers):
        self.send_response(status)
        self.send_header("Content-Length", str(size))
        for name, value in headers.items():
            self.send_header(name.replace("_", "-"), value)
        self.end_headers()

    def target(self):
        raw_path = unquote(urlsplit(self.path).path)
        if raw_path != "/dav" and not raw_path.startswith("/dav/"):
            return None
        relative = Path(raw_path[4:].lstrip("/"))
        if ".." in relative.parts or "\\" in raw_path or "\x00" in raw_path:
            return None
        target = (self.server.root / relative).resolve()
        return target if target.is_relative_to(self.server.root) else None

    def serve(self):
        range_header = self.headers.get("Range")
        stats, delay = self.server.begin(self.command, range_header is not None)
        if delay:
            time.sleep(delay)
        supplied = self.headers.get("Authorization", "").encode("latin-1")
        if not hmac.compare_digest(supplied, self.server.auth):
            self.headers_only(401, WWW_Authenticate='Basic realm="Perf WebDAV"')
            return

        target = self.target()
        if target is None or not target.exists():
            self.headers_only(404)
        elif self.command == "OPTIONS":
            self.headers_only(200, DAV="1", Allow="OPTIONS, PROPFIND, HEAD, GET",
                              Accept_Ranges="bytes")
        elif self.command == "PROPFIND":
            self.propfind(target)
        elif target.is_dir() and self.command == "HEAD":
            self.headers_only(200, Last_Modified=formatdate(target.stat().st_mtime, usegmt=True))
        elif not target.is_file():
            self.headers_only(405)
        else:
            self.send_file(target, range_header, stats)

    def propfind(self, target):
        depth = self.headers.get("Depth", "0")
        if depth not in ("0", "1"):
            self.headers_only(403)
            return
        multistatus = ET.Element(DAV + "multistatus")
        entries = [target]
        if depth == "1" and target.is_dir():
            entries.extend(sorted(p for p in target.iterdir() if not p.is_symlink()))
        for entry in entries:
            directory = entry.is_dir()
            stat = entry.stat()
            relative = entry.relative_to(self.server.root).as_posix()
            href = "/dav/" if relative == "." else "/dav/" + quote(relative)
            if directory and not href.endswith("/"):
                href += "/"
            response = ET.SubElement(multistatus, DAV + "response")
            ET.SubElement(response, DAV + "href").text = href
            propstat = ET.SubElement(response, DAV + "propstat")
            prop = ET.SubElement(propstat, DAV + "prop")
            ET.SubElement(prop, DAV + "getcontentlength").text = str(0 if directory else stat.st_size)
            ET.SubElement(prop, DAV + "getlastmodified").text = formatdate(stat.st_mtime, usegmt=True)
            resource_type = ET.SubElement(prop, DAV + "resourcetype")
            if directory:
                ET.SubElement(resource_type, DAV + "collection")
            ET.SubElement(propstat, DAV + "status").text = "HTTP/1.1 200 OK"
        body = ET.tostring(multistatus, encoding="utf-8", xml_declaration=True)
        self.headers_only(207, len(body), Content_Type="application/xml; charset=utf-8")
        self.wfile.write(body)

    def send_file(self, target, range_header, stats):
        stat = target.stat()
        size = stat.st_size
        headers = {"Accept_Ranges": "bytes", "Content_Type": "application/octet-stream",
                   "Last_Modified": formatdate(stat.st_mtime, usegmt=True)}
        if self.command == "HEAD":
            self.headers_only(200, size, **headers)
            return
        if range_header is None:
            if target.suffix.lower() in ARCHIVE_SUFFIXES and size > 1024 * 1024:
                self.server.add(stats, "fullGetViolations", 1)
                if not self.server.allow_full_get:
                    self.headers_only(403)
                    return
            self.headers_only(200, size, **headers)
            with target.open("rb") as source:
                shutil.copyfileobj(source, self.wfile)
            return

        match = RANGE.fullmatch(range_header)
        start, end = 0, -1
        if match and size:
            first, last = match.groups()
            if first:
                start = int(first)
                end = min(int(last), size - 1) if last else size - 1
            elif last and int(last):
                start, end = max(0, size - int(last)), size - 1
        if end < start:
            self.headers_only(416, Content_Range=f"bytes */{size}", **headers)
            return
        remaining = end - start + 1
        self.headers_only(206, remaining, Content_Range=f"bytes {start}-{end}/{size}", **headers)
        with target.open("rb") as source:
            source.seek(start)
            while remaining:
                block = source.read(min(remaining, 64 * 1024))
                if not block:
                    break
                self.wfile.write(block)
                self.server.add(stats, "rangeBytes", len(block))
                remaining -= len(block)

    def handle_dav(self):
        try:
            self.serve()
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            # Browser prefetches can be cancelled as the reader navigates.
            pass

    do_OPTIONS = do_HEAD = do_PROPFIND = do_GET = handle_dav


@contextmanager
def serve_in_thread(root, **options):
    with MockWebDAV(root, **options) as server:
        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05})
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--username", default="perfdav")
    parser.add_argument("--password", default="perfdavpass")
    parser.add_argument("--upstream-rtt-ms", type=float, default=0)
    parser.add_argument("--allow-full-get", action="store_true")
    args = parser.parse_args()
    if not args.root.is_dir():
        parser.error("root must be a synthetic archive directory")

    def stop(_signal, _frame):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, stop)
    try:
        with serve_in_thread(args.root, username=args.username, password=args.password,
                             upstream_rtt_ms=args.upstream_rtt_ms,
                             allow_full_get=args.allow_full_get) as server:
            print(server.url, flush=True)
            while True:
                signal.pause() if hasattr(signal, "pause") else time.sleep(60)
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
