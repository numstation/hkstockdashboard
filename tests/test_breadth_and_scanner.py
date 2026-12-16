import pandas as pd
import numpy as np

from daily_scanner import (
    _extract_ticker_df_from_batch,
    compute_indicator_df,
    technical_universe_row,
)
from scripts.merge_live_dashboard_json import (
    BREADTH_MAX_DATES,
    _sell_put_dates,
    _trim_breadth_days,
    merge_breadth,
)


def _make_breadth_days(num_dates: int) -> list[dict]:
    base = pd.date_range("2025-01-01", periods=num_dates, freq="B")
    rows = []
    for dt in base:
        d = dt.strftime("%Y-%m-%d")
        for m in ("buy_put", "buy_stock", "sell_put"):
            rows.append(
                {
                    "date": d,
                    "model": m,
                    "strong": 20,
                    "watch": 60,
                    "caution": 53,
                    "total": 133,
                }
            )
    return rows


def test_breadth_retains_more_than_134_trading_days_without_dropping_oldest():
    # Regression test for 2026-12-16 400-row truncation bug (134 days * 3 models = 402 rows)
    live = {"days": _make_breadth_days(134)}
    repo = {"days": _make_breadth_days(100)}
    merged = merge_breadth(repo, live, expected_total=133)
    assert merged is not None
    assert len(merged["days"]) == 134 * 3
    assert len(_sell_put_dates(merged)) == 134


def test_breadth_trim_keeps_whole_dates_at_retention_limit():
    raw = _make_breadth_days(BREADTH_MAX_DATES + 15)
    trimmed = _trim_breadth_days(raw, max_dates=BREADTH_MAX_DATES)
    assert len(trimmed) == BREADTH_MAX_DATES * 3
    # Every retained date must keep all 3 models intact
    by_date: dict[str, set[str]] = {}
    for row in trimmed:
        by_date.setdefault(row["date"], set()).add(row["model"])
    assert len(by_date) == BREADTH_MAX_DATES
    assert all(models == {"buy_put", "buy_stock", "sell_put"} for models in by_date.values())


def test_extract_ticker_from_multiindex_batch_and_single_pass_scoring():
    idx = pd.date_range("2026-06-01", periods=60, freq="B")
    rng = np.linspace(100.0, 130.0, 60)
    cols = pd.MultiIndex.from_product(
        [["0700.HK", "9988.HK"], ["Open", "High", "Low", "Close", "Volume"]]
    )
    data = np.zeros((60, 10))
    for i, base in enumerate((0, 5)):
        data[:, base + 0] = rng - 0.5
        data[:, base + 1] = rng + 1.5
        data[:, base + 2] = rng - 1.5
        data[:, base + 3] = rng + (i * 2.0)
        data[:, base + 4] = 1_000_000 + i * 200_000
    batch_df = pd.DataFrame(data, index=idx, columns=cols)

    norm_700 = _extract_ticker_df_from_batch(batch_df, "0700.HK", 2)
    assert norm_700 is not None
    assert len(norm_700) == 60

    ind_df = compute_indicator_df("0700.HK", norm_700)
    assert ind_df is not None
    for model in ("sell_put", "buy_stock", "buy_put"):
        row = technical_universe_row("0700.HK", score_model=model, indicator_df=ind_df)
        assert row["data_ok"] is True
        assert row["score_model"] == model
        assert isinstance(row["tech_score"], int)
        assert 0 <= row["tech_score"] <= 100
