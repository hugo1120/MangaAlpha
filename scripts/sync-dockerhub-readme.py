#!/usr/bin/env python3
"""Validate and sync Docker Hub repository descriptions using Python stdlib only."""

from __future__ import annotations

import argparse
import http.client
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

MAX_README_BYTES = 25000
MAX_SUMMARY_CHARS = 100
DEFAULT_API_BASE = "https://hub.docker.com"
REPO_PATTERN = re.compile(r"^[a-z0-9][a-z0-9_-]*/[a-z0-9][a-z0-9._-]*$")


def validate_repo(repo: str) -> str:
    value = repo.strip()
    if ".." in value or not REPO_PATTERN.fullmatch(value):
        raise ValueError(
            f"Invalid --repo {repo!r}: expected lowercase <namespace>/<repository>."
        )
    return value


def validate_api_base(api_base: str) -> str:
    parsed = urllib.parse.urlparse(api_base.strip())
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError(f"Invalid --api-base {api_base!r}: expected http(s) URL.")
    return api_base.strip().rstrip("/")


def load_and_validate_inputs(
    repo: str, readme_path: str, summary: str | None
) -> tuple[str, str, int]:
    validated_repo = validate_repo(repo)
    path = Path(readme_path)
    if not path.is_file():
        raise ValueError(f"README file not found: {readme_path}")

    full_description = path.read_text(encoding="utf-8")
    if not full_description.strip():
        raise ValueError(f"README file is empty: {readme_path}")

    byte_len = len(full_description.encode("utf-8"))
    if byte_len > MAX_README_BYTES:
        raise ValueError(
            f"README UTF-8 size {byte_len} exceeds Docker Hub limit of {MAX_README_BYTES} bytes."
        )

    if summary is not None and len(summary) > MAX_SUMMARY_CHARS:
        raise ValueError(
            f"Summary length {len(summary)} exceeds Docker Hub limit of {MAX_SUMMARY_CHARS} characters."
        )

    return validated_repo, full_description, byte_len


def redact_secrets(text: str, secrets: tuple[str, ...]) -> str:
    sanitized = text
    for secret in secrets:
        if secret:
            sanitized = sanitized.replace(secret, "***")
    return sanitized


def request_json(
    url: str,
    method: str,
    payload: dict[str, object],
    headers: dict[str, str],
    timeout: float,
    secrets: tuple[str, ...],
) -> dict[str, object]:
    data = json.dumps(payload).encode("utf-8")
    req_headers = {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "MangaAlpha-DockerHub-Sync/1.0",
        **headers,
    }
    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            if not raw.strip():
                return {}
            parsed = json.loads(raw)
            return parsed if isinstance(parsed, dict) else {}
    except urllib.error.HTTPError as exc:
        body = ""
        try:
            body = exc.read(512).decode("utf-8", errors="replace")
        except Exception:
            body = ""
        safe_body = redact_secrets(body.strip(), secrets)
        detail = f": {safe_body}" if safe_body else ""
        raise RuntimeError(
            f"Docker Hub API {method} {urllib.parse.urlparse(url).path} failed with HTTP {exc.code}{detail}"
        ) from None
    except urllib.error.URLError as exc:
        reason = redact_secrets(str(exc.reason), secrets)
        raise RuntimeError(
            f"Docker Hub API {method} {urllib.parse.urlparse(url).path} network error: {reason}"
        ) from None
    except (json.JSONDecodeError, TimeoutError, http.client.HTTPException, OSError) as exc:
        reason = redact_secrets(str(exc), secrets)
        raise RuntimeError(
            f"Docker Hub API {method} {urllib.parse.urlparse(url).path} request error: {reason}"
        ) from None


def sync_dockerhub_readme(
    repo: str,
    full_description: str,
    summary: str | None,
    username: str,
    password: str,
    api_base: str,
    timeout: float,
) -> None:
    login_url = f"{api_base}/v2/users/login/"
    login_resp = request_json(
        login_url,
        method="POST",
        payload={"username": username, "password": password},
        headers={},
        timeout=timeout,
        secrets=(password,),
    )
    token = login_resp.get("token")
    if not isinstance(token, str) or not token.strip():
        raise RuntimeError("Docker Hub login response did not include a JWT token.")
    token = token.strip()

    patch_url = f"{api_base}/v2/repositories/{repo}/"
    patch_payload: dict[str, object] = {"full_description": full_description}
    if summary is not None:
        patch_payload["description"] = summary

    request_json(
        patch_url,
        method="PATCH",
        payload=patch_payload,
        headers={"Authorization": f"Bearer {token}"},
        timeout=timeout,
        secrets=(password, token),
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Validate and update a Docker Hub repository description and README."
    )
    parser.add_argument(
        "--repo",
        required=True,
        help="Target Docker Hub repository in <namespace>/<name> format.",
    )
    parser.add_argument(
        "--readme",
        "--readme-file",
        dest="readme",
        required=True,
        help="Path to the Markdown README file.",
    )
    parser.add_argument(
        "--summary",
        "--short-description",
        dest="summary",
        default=None,
        help="Optional short repository description (max 100 characters).",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Only validate inputs and limits locally without contacting Docker Hub.",
    )
    parser.add_argument(
        "--api-base",
        default=DEFAULT_API_BASE,
        help=f"Docker Hub API base URL (default: {DEFAULT_API_BASE}).",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=30.0,
        help="HTTP request timeout in seconds (default: 30).",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    try:
        repo, full_description, byte_len = load_and_validate_inputs(
            args.repo, args.readme, args.summary
        )
        api_base = validate_api_base(args.api_base)
    except ValueError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2

    summary_len = len(args.summary) if args.summary is not None else 0
    if args.dry_run:
        print(
            f"Dry-run OK: repo={repo}, readme_bytes={byte_len}, summary_chars={summary_len}"
        )
        return 0

    username = os.environ.get("DOCKERHUB_USER", "").strip()
    password = os.environ.get("DOCKERHUB_PASS", "")
    if not username or not password:
        print(
            "Error: DOCKERHUB_USER and DOCKERHUB_PASS environment variables are required.",
            file=sys.stderr,
        )
        return 2

    try:
        sync_dockerhub_readme(
            repo=repo,
            full_description=full_description,
            summary=args.summary,
            username=username,
            password=password,
            api_base=api_base,
            timeout=args.timeout,
        )
    except RuntimeError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    print(
        f"Synced Docker Hub README: repo={repo}, readme_bytes={byte_len}, summary_chars={summary_len}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
