#!/usr/bin/env python3
"""
Repair HK and US signals_history*.json and closed_transactions*.json:
1. Drop/re-resolve bogus 2026-12-17 closes with holding_days > 30 using historical daily bars.
2. Resolve stale open signals (> 1 trading day old) using historical daily bars.
3. Reconcile duplicates, enforce 180-day retention, and sync frontend/data & frontend-us/data.
"""
from __future__ import annotations

import argparse
import json
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "stocktrackeryahoo"))

from portfolio_reconcile import (  # noqa: E402
    consolidate_closed_transactions,
    is_open_signal,
    reconcile_signals_history,
    resolve_historical_exit,
    supersede_opens_covered_by_closed,
)
from schema_versioning import apply_schema_floor, schema_version_for_export, strategy_display_name  # noqa: E402
from stocktrackeryahoo.app import (  # noqa: E402
    _entry_date_from_iso,
    _exit_decision_for_position,
    _fetch_daily_closes_batch,
    _is_within_days,
    _now_iso,
    _pnl_pct_underlying,
    _signal_is_bearish_underlying,
    _to_number,
    _trading_days_since,
)

BASE_URL = "https://hkstockdashboard.chrislau.workers.dev"


def _fetch_live(path: str) -> dict | None:
    req = urllib.request.Request(
        f"{BASE_URL}{path}",
        headers={"User-Agent": "Mozilla/5.0"},
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception as e:
        print(f"[warn] fetch {path} failed: {e}")
        return None


def is_bogus_close(row: dict) -> bool:
    hd = _to_number(row.get("holding_days")) or 0
    ed = str(row.get("entry_date") or "")[:10]
    xd = str(row.get("exit_date") or "")[:10]
    if xd == "2026-12-17" and hd > 30:
        return True
    if ed and xd and _trading_days_since(ed, xd) > 45 and hd > 45:
        return True
    return False


def repair_market(
    *,
    market: str,
    signals_file: str,
    closed_file: str,
    live_signals_path: str,
    live_closed_path: str,
    frontend_dir: Path,
    retention_days: int = 180,
    no_fetch: bool = False,
    only_if_bogus: bool = False,
) -> None:
    sig_path = ROOT / signals_file
    cls_path = ROOT / closed_file
    repo_sig = json.loads(sig_path.read_text(encoding="utf-8"))
    repo_cls = json.loads(cls_path.read_text(encoding="utf-8"))
    live_sig = {} if no_fetch else (_fetch_live(live_signals_path) or {})
    live_cls = {} if no_fetch else (_fetch_live(live_closed_path) or {})

    if only_if_bogus:
        has_bogus = any(
            is_bogus_close(c)
            for src in (repo_cls, live_cls)
            for c in (src.get("closed") or [])
            if isinstance(c, dict)
        )
        if not has_bogus:
            print(f"[{market}] No bogus closes detected — skipping repair")
            return

    now_str = _now_iso()
    today = _entry_date_from_iso(now_str)

    # Combine repo + live signals (prefer closed/superseded over open)
    by_key: dict[str, dict] = {}
    rank = {"open": 1, "closed": 2, "superseded": 3}
    for src in (repo_sig, live_sig):
        for s in src.get("signals") or []:
            if not isinstance(s, dict):
                continue
            k = "|".join([
                str(s.get("entry_date") or _entry_date_from_iso(s.get("date", ""))),
                str(s.get("ticker") or "").upper(),
                str(s.get("action") or "").upper(),
                str(s.get("score_model") or "").lower(),
            ])
            prev = by_key.get(k)
            if prev is None:
                by_key[k] = dict(s)
            else:
                st_new = str(s.get("status") or "open").lower()
                st_old = str(prev.get("status") or "open").lower()
                if rank.get(st_new, 1) > rank.get(st_old, 1):
                    by_key[k] = dict(s)
    signals = list(by_key.values())

    valid_closed: list[dict] = []
    bogus_entries: list[dict] = []
    for src in (repo_cls, live_cls):
        for c in src.get("closed") or []:
            if not isinstance(c, dict):
                continue
            if is_bogus_close(c):
                bogus_entries.append(c)
            else:
                valid_closed.append(dict(c))

    bogus_keys = {
        f"{str(c.get('entry_date') or '')[:10]}|{str(c.get('ticker') or '').upper()}|{str(c.get('score_model') or '').lower()}"
        for c in bogus_entries
    }
    for s in signals:
        sk = f"{str(s.get('entry_date') or _entry_date_from_iso(s.get('date', '')))[:10]}|{str(s.get('ticker') or '').upper()}|{str(s.get('score_model') or '').lower()}"
        if sk in bogus_keys and str(s.get("status") or "").lower() == "closed":
            if (_to_number(s.get("holding_days")) or 0) > 30:
                s["status"] = "open"
                for k in ("closed_at", "exit_date", "exit_price", "exit_reason", "exit_type"):
                    s.pop(k, None)

    existing_sk = {
        f"{str(s.get('entry_date') or _entry_date_from_iso(s.get('date', '')))[:10]}|{str(s.get('ticker') or '').upper()}|{str(s.get('score_model') or '').lower()}"
        for s in signals
    }
    for c in bogus_entries:
        sk = f"{str(c.get('entry_date') or '')[:10]}|{str(c.get('ticker') or '').upper()}|{str(c.get('score_model') or '').lower()}"
        if sk not in existing_sk:
            signals.append({
                "date": f"{c['entry_date']}T00:00:00+00:00",
                "entry_date": c["entry_date"],
                "ticker": c["ticker"],
                "action": c.get("action"),
                "score_model": c.get("score_model"),
                "strategy": c.get("strategy_label"),
                "entry_price": c.get("entry_price"),
                "latest_price": c.get("exit_price"),
                "status": "open",
            })
            existing_sk.add(sk)

    hist_bars: dict[str, list[tuple[str, float]]] = {}
    if not no_fetch:
        tickers_min_date: dict[str, str] = {}
        for s in signals:
            if not is_open_signal(s):
                continue
            model = str(s.get("score_model") or "").strip().lower()
            sym = str(s.get("ticker") or "").strip().upper()
            ed = str(s.get("entry_date") or _entry_date_from_iso(s.get("date", "")))[:10]
            if model in ("sell_put", "buy_stock", "buy_put") and sym and len(ed) == 10:
                if sym not in tickers_min_date or ed < tickers_min_date[sym]:
                    tickers_min_date[sym] = ed
        if tickers_min_date:
            print(f"[{market}] Fetching historical daily closes for {len(tickers_min_date)} tickers...")
            hist_bars = _fetch_daily_closes_batch(tickers_min_date, today)
            print(f"[{market}] Fetched bars for {len(hist_bars)}/{len(tickers_min_date)} tickers")

    closed_key_set = {str(c.get("_key")) for c in valid_closed if c.get("_key")}
    resolved_count = 0
    dropped_legacy = 0

    for s in signals:
        if not is_open_signal(s):
            continue
        model = str(s.get("score_model") or "").strip().lower()
        sym = str(s.get("ticker") or "").strip().upper()
        ed = str(s.get("entry_date") or _entry_date_from_iso(s.get("date", "")))[:10]
        entry_px = _to_number(s.get("entry_price", s.get("close")))
        if model not in ("sell_put", "buy_stock", "buy_put") or not sym or not ed or entry_px is None:
            s["status"] = "superseded"
            dropped_legacy += 1
            continue
        bars = hist_bars.get(sym, [])
        hist_exit = resolve_historical_exit(
            s,
            bars,
            exit_decision_fn=_exit_decision_for_position,
            trading_days_fn=_trading_days_since,
        )
        if hist_exit is not None:
            exit_date = hist_exit["exit_date"]
            exit_price = float(hist_exit["exit_price"])
            hd = int(hist_exit["holding_days"])
            pnl = _pnl_pct_underlying(
                float(entry_px),
                exit_price,
                bearish=_signal_is_bearish_underlying(s),
            )
            key = f"{ed}|{sym}|{str(s.get('action') or '').upper()}|{model}"
            if key not in closed_key_set:
                valid_closed.append({
                    "_key": key,
                    "exit_date": exit_date,
                    "entry_date": ed,
                    "ticker": sym,
                    "score_model": model,
                    "strategy_label": strategy_display_name(model, model),
                    "action": s.get("action"),
                    "entry_price": round(float(entry_px), 4),
                    "exit_price": round(exit_price, 4),
                    "final_pnl_pct": pnl,
                    "holding_days": hd,
                    "exit_type": hist_exit["exit_type"],
                    "exit_reason": hist_exit["exit_reason"],
                })
                closed_key_set.add(key)
            s["status"] = "closed"
            s["exit_date"] = exit_date
            s["closed_at"] = now_str
            s["exit_price"] = round(exit_price, 4)
            s["exit_type"] = hist_exit["exit_type"]
            s["exit_reason"] = hist_exit["exit_reason"]
            s["holding_days"] = hd
            resolved_count += 1

    signals, n_sup = reconcile_signals_history(signals)
    n_cov = supersede_opens_covered_by_closed(signals, valid_closed)
    if n_cov:
        signals, n2 = reconcile_signals_history(signals)
        n_sup += n_cov + n2

    signals = [x for x in signals if _is_within_days(x.get("date"), retention_days)]
    valid_closed = [x for x in valid_closed if _is_within_days(x.get("exit_date"), retention_days)]
    valid_closed = consolidate_closed_transactions(valid_closed)

    schema_ver = apply_schema_floor(schema_version_for_export(bump=False))
    sig_out = {
        "schema_version": schema_ver,
        "last_updated": now_str,
        "signals": signals,
    }
    cls_out = {
        "schema_version": schema_ver,
        "last_updated": now_str,
        "closed": valid_closed,
    }

    sig_path.write_text(json.dumps(sig_out, ensure_ascii=False, indent=4) + "\n", encoding="utf-8")
    cls_path.write_text(json.dumps(cls_out, ensure_ascii=False, indent=4) + "\n", encoding="utf-8")
    frontend_dir.mkdir(parents=True, exist_ok=True)
    (frontend_dir / signals_file).write_text(json.dumps(sig_out, ensure_ascii=False, indent=4) + "\n", encoding="utf-8")
    (frontend_dir / closed_file).write_text(json.dumps(cls_out, ensure_ascii=False, indent=4) + "\n", encoding="utf-8")

    remaining_open = sum(1 for x in signals if is_open_signal(x))
    print(
        f"[{market}] Repaired: resolved={resolved_count}, dropped_legacy={dropped_legacy}, "
        f"superseded={n_sup}, remaining_open={remaining_open}, final_signals={len(signals)}, "
        f"final_closed={len(valid_closed)}"
    )


def main() -> int:
    parser = argparse.ArgumentParser(description="Repair HK/US signals and closed transactions history.")
    parser.add_argument("--market", choices=["HK", "US", "all"], default="all")
    parser.add_argument("--no-fetch", action="store_true", help="Skip live URL and Yahoo Finance fetches.")
    parser.add_argument("--only-if-bogus", action="store_true", help="Only run if bogus >30d closes exist.")
    args = parser.parse_args()

    if args.market in ("HK", "all"):
        repair_market(
            market="HK",
            signals_file="signals_history.json",
            closed_file="closed_transactions.json",
            live_signals_path="/frontend/data/signals_history.json",
            live_closed_path="/frontend/data/closed_transactions.json",
            frontend_dir=ROOT / "frontend" / "data",
            no_fetch=args.no_fetch,
            only_if_bogus=args.only_if_bogus,
        )
    if args.market in ("US", "all"):
        repair_market(
            market="US",
            signals_file="signals_history_us.json",
            closed_file="closed_transactions_us.json",
            live_signals_path="/frontend-us/data/signals_history_us.json",
            live_closed_path="/frontend-us/data/closed_transactions_us.json",
            frontend_dir=ROOT / "frontend-us" / "data",
            no_fetch=args.no_fetch,
            only_if_bogus=args.only_if_bogus,
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
