#!/usr/bin/env python3
"""
Merge live dashboard JSON into repo-root files before CI scan/deploy.

Git checkout often has stale history (e.g. breadth only through 2026-05-22).
Each auto-deploy overwrote Cloudflare with that baseline + today's scan, wiping
mid-week days. This unions live + repo (longest history wins per day/model).

Also merges US breadth_daily_history_us.json (separate from HK).
"""
from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BASE_URL = os.environ.get("DASHBOARD_BASE_URL", "https://hkstockdashboard.chrislau.workers.dev").rstrip("/")
UA = "Mozilla/5.0 (compatible; backtest-dashboard-merge/1.0)"


def _fetch(url_path: str) -> dict | list | None:
    import time

    sep = "&" if "?" in url_path else "?"
    url = f"{BASE_URL}{url_path}{sep}_={int(time.time())}"
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": UA,
            "Cache-Control": "no-cache, no-store",
            "Pragma": "no-cache",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=90) as resp:
            raw = resp.read().decode("utf-8")
            if raw.lstrip().startswith("<"):
                print(f"[merge] skip fetch {url_path}: HTML response (404?)", file=sys.stderr)
                return None
            return json.loads(raw)
    except (urllib.error.URLError, json.JSONDecodeError, TimeoutError) as e:
        print(f"[merge] skip fetch {url_path}: {e}", file=sys.stderr)
        return None


def _read(path: Path) -> dict | None:
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return None


def _write(path: Path, payload: dict) -> None:
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def _scan_universe_total(scan_path: Path, default: int) -> int:
    scan = _read(scan_path)
    if not isinstance(scan, dict):
        return default
    scan_block = scan.get("scan") if isinstance(scan.get("scan"), dict) else {}
    total = scan_block.get("total")
    if isinstance(total, int) and total > 0:
        return total
    stocks = scan.get("stocks")
    if isinstance(stocks, list) and stocks:
        return len(stocks)
    return default


def _breadth_score(entry: dict, expected_total: int = 133) -> tuple:
    """Higher is better: valid universe total, then band sum."""
    total = int(entry.get("total") or 0)
    bands = int(entry.get("strong") or 0) + int(entry.get("watch") or 0) + int(entry.get("caution") or 0)
    total_ok = 0
    if expected_total > 0 and abs(total - expected_total) <= max(5, expected_total * 0.25):
        total_ok = 2
    elif expected_total >= 250 and 250 <= total <= 310:
        total_ok = 2
    elif expected_total >= 150 and 150 <= total <= 210:
        total_ok = 2
    elif 100 <= total <= 160:
        total_ok = 1
    return (total_ok, bands, total)


BREADTH_MAX_DATES = 500


def _trim_breadth_days(days: list[dict], max_dates: int = BREADTH_MAX_DATES) -> list[dict]:
    unique_dates = sorted(
        {str(d.get("date", ""))[:10] for d in days if isinstance(d, dict) and len(str(d.get("date", ""))[:10]) == 10}
    )
    if len(unique_dates) <= max_dates:
        return days
    keep = set(unique_dates[-max_dates:])
    return [d for d in days if isinstance(d, dict) and str(d.get("date", ""))[:10] in keep]


def merge_breadth(repo: dict | None, live: dict | None, *, expected_total: int = 133, extra: dict | None = None) -> dict | None:
    if not isinstance(live, dict) and not isinstance(repo, dict) and not isinstance(extra, dict):
        return repo
    out = dict(repo or live or extra or {})
    days_map: dict[tuple[str, str], dict] = {}
    for src in (repo, live, extra):
        if not isinstance(src, dict):
            continue
        for entry in src.get("days") or []:
            if not isinstance(entry, dict):
                continue
            day = str(entry.get("date") or "")[:10]
            model = str(entry.get("model") or "sell_put").strip().lower()
            if len(day) != 10:
                continue
            key = (day, model)
            prev = days_map.get(key)
            if prev is None or _breadth_score(entry, expected_total) >= _breadth_score(prev, expected_total):
                days_map[key] = entry
    if not days_map:
        return repo
    days = sorted(days_map.values(), key=lambda x: (str(x.get("date", "")), str(x.get("model", ""))))
    out["days"] = _trim_breadth_days(days, BREADTH_MAX_DATES)
    return out


def _signal_key(item: dict) -> str:
    return (
        f"{item.get('entry_date') or item.get('date') or ''}|"
        f"{item.get('ticker', '')}|{item.get('action', '')}|{item.get('score_model', '')}"
    )


def _is_hk_ticker(sym: str) -> bool:
    return str(sym or "").strip().upper().endswith(".HK")


def _is_us_ticker(sym: str) -> bool:
    import re

    s = str(sym or "").strip().upper()
    if not s or _is_hk_ticker(s):
        return False
    return bool(re.match(r"^[A-Z][A-Z0-9.\-]{0,9}$", s))


def _signal_status_rank(item: dict) -> int:
    st = str(item.get("status") or "open").strip().lower()
    if st == "superseded":
        return 3
    if st == "closed":
        return 2
    return 1


def _prefer_signal(cur: dict, cand: dict) -> dict:
    r_cur = _signal_status_rank(cur)
    r_cand = _signal_status_rank(cand)
    if r_cand > r_cur:
        return cand
    if r_cand < r_cur:
        return cur
    if r_cur == 1:
        k_cur = (str(cur.get("last_marked") or ""), int(cur.get("holding_days") or 0))
        k_cand = (str(cand.get("last_marked") or ""), int(cand.get("holding_days") or 0))
        return cand if k_cand > k_cur else cur
    if r_cur == 2:
        has_cur = bool(cur.get("closed_at") or cur.get("exit_price") is not None)
        has_cand = bool(cand.get("closed_at") or cand.get("exit_price") is not None)
        if has_cand and not has_cur:
            return cand
    return cur


def merge_signals(
    repo: dict | None,
    live: dict | None,
    *,
    market: str | None = None,
    as_of: date | None = None,
    max_open_age_days: int = 180,
) -> dict | None:
    if not isinstance(live, dict) and not isinstance(repo, dict):
        return repo
    out = dict(repo or live or {})
    merged: dict[str, dict] = {}

    def _keep(item: dict) -> bool:
        sym = str(item.get("ticker") or "")
        if market == "hk":
            return _is_hk_ticker(sym)
        if market == "us":
            return _is_us_ticker(sym)
        return True

    def _too_old_open(item: dict) -> bool:
        if as_of is None or _signal_status_rank(item) != 1:
            return False
        d_raw = str(item.get("entry_date") or item.get("date") or "")[:10]
        if len(d_raw) != 10:
            return False
        try:
            d = date.fromisoformat(d_raw)
        except ValueError:
            return False
        return (as_of - d).days > max_open_age_days

    for is_live, src in ((False, repo), (True, live)):
        if not isinstance(src, dict):
            continue
        for item in src.get("signals") or []:
            if not isinstance(item, dict) or not _keep(item):
                continue
            if is_live and _too_old_open(item):
                continue
            k = _signal_key(item)
            if k in merged:
                merged[k] = _prefer_signal(merged[k], item)
            else:
                merged[k] = item
    if not merged:
        return repo
    signals = list(merged.values())
    signals.sort(key=lambda x: (str(x.get("date") or ""), str(x.get("ticker") or "")))
    max_entries = 5000
    if len(signals) > max_entries:
        signals = signals[-max_entries:]
    out["signals"] = signals
    return out


def merge_score_history(repo: dict | None, live: dict | None) -> dict | None:
    if not isinstance(live, dict) and not isinstance(repo, dict):
        return repo
    out = dict(repo or live or {})
    models: dict = {}
    for src in (repo, live):
        if not isinstance(src, dict):
            continue
        for model, tickers in (src.get("models") or {}).items():
            if not isinstance(tickers, dict):
                continue
            models.setdefault(model, {})
            for ticker, by_day in tickers.items():
                if not isinstance(by_day, dict):
                    continue
                models[model].setdefault(ticker, {})
                for day, score in by_day.items():
                    if day not in models[model][ticker]:
                        models[model][ticker][day] = score
    if models:
        out["models"] = models
    return out


def _sell_put_dates(payload: dict | None) -> set[str]:
    if not isinstance(payload, dict):
        return set()
    out: set[str] = set()
    for entry in payload.get("days") or []:
        if not isinstance(entry, dict):
            continue
        if str(entry.get("model") or "") != "sell_put":
            continue
        d = str(entry.get("date") or "")[:10]
        if len(d) == 10:
            out.add(d)
    return out


def _merge_breadth_file(
    filename: str,
    url_path: str,
    expected_total: int,
    frontend_copy: str | None = None,
) -> bool:
    path = ROOT / filename
    repo = _read(path)
    live = _fetch(url_path)
    extra = _read(ROOT / frontend_copy) if frontend_copy else None
    before_dates = _sell_put_dates(repo) | _sell_put_dates(live) | _sell_put_dates(extra)
    merged = merge_breadth(repo, live, expected_total=expected_total, extra=extra)
    if not isinstance(merged, dict):
        return False
    after_dates = _sell_put_dates(merged)
    expected_before = set(sorted(before_dates)[-BREADTH_MAX_DATES:])
    if expected_before and not expected_before.issubset(after_dates):
        lost = sorted(expected_before - after_dates)
        print(f"[merge] ERROR: {filename} would lose sell_put dates {lost}", file=sys.stderr)
        return False
    before = len((repo or {}).get("days") or [])
    after = len(merged.get("days") or [])
    sell_dates = sorted(
        {str(d.get("date", ""))[:10] for d in merged.get("days") or [] if d.get("model") == "sell_put"}
    )
    if merged != repo:
        _write(path, merged)
        print(f"[merge] {filename}: updated (rows {before} → {after}) sell_put dates: {sell_dates[-8:]}")
        return True
    print(f"[merge] {filename}: unchanged ({after} rows) sell_put dates: {sell_dates[-8:]}")
    return False


def main() -> int:
    if os.environ.get("SKIP_MERGE_LIVE_JSON", "").strip() in ("1", "true", "yes"):
        print("[merge] SKIP_MERGE_LIVE_JSON set — skipped")
        return 0

    hk_total = _scan_universe_total(ROOT / "daily_scan.json", 133)
    us_total = _scan_universe_total(ROOT / "daily_scan_us.json", 300)

    changed = 0
    if _merge_breadth_file(
        "breadth_daily_history.json",
        "/frontend/data/breadth_daily_history.json",
        hk_total,
        "frontend/data/breadth_daily_history.json",
    ):
        changed += 1
    if _merge_breadth_file(
        "breadth_daily_history_us.json",
        "/frontend-us/data/breadth_daily_history_us.json",
        us_total,
        "frontend-us/data/breadth_daily_history_us.json",
    ):
        changed += 1

    for filename, url_path, merge_fn, market in [
        ("signals_history.json", "/frontend/data/signals_history.json", merge_signals, "hk"),
        ("signals_history_us.json", "/frontend-us/data/signals_history_us.json", merge_signals, "us"),
        ("score_daily_history.json", "/frontend/data/score_daily_history.json", merge_score_history, None),
    ]:
        path = ROOT / filename
        repo = _read(path)
        live = _fetch(url_path)
        merged = (
            merge_fn(repo, live, market=market, as_of=date.today())
            if market
            else merge_fn(repo, live)
        )
        if not isinstance(merged, dict):
            continue
        before = len((repo or {}).get("signals") or [])
        after = len(merged.get("signals") or [])
        if merged != repo:
            _write(path, merged)
            changed += 1
            print(f"[merge] {filename}: updated (rows {before} → {after})")
        else:
            print(f"[merge] {filename}: unchanged ({after} rows)")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
