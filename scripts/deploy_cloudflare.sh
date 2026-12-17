#!/usr/bin/env bash
# Build Cloudflare static bundle and deploy.
#
# DEPLOY_MARKET controls which scan JSON is refreshed from the repo workspace:
#   hk   — HK workflow: fresh HK JSON + keep US JSON from live site
#   us   — US workflow: fresh US JSON + keep HK JSON from live site
#   both — local/manual: sync both from repo (fallback to live if missing)
#
# HK and US workflows share one Worker asset bundle; without this split each
# deploy overwrote the other market with stale git checkout files.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CF="$ROOT/cloudflare"
PUBLIC="$CF/public"
BASE_URL="${DASHBOARD_BASE_URL:-https://hkstockdashboard.chrislau.workers.dev}"
DEPLOY_MARKET="${DEPLOY_MARKET:-both}"

HK_JSON_FILES=(
  daily_scan.json
  daily_scan_sell_put.json
  daily_scan_buy_stock.json
  daily_scan_buy_put.json
  macro_snapshot.json
  market_catalysts_hk.json
  signals_history.json
  closed_transactions.json
  breadth_daily_history.json
  score_daily_history.json
  future_log.json
)

US_JSON_FILES=(
  daily_scan_us.json
  daily_scan_us_sell_put.json
  daily_scan_us_buy_stock.json
  daily_scan_us_buy_put.json
  breadth_daily_history_us.json
  signals_history_us.json
  closed_transactions_us.json
)

_is_valid_json() {
  local path="$1"
  python3 - <<PY
import json, sys
try:
    json.load(open("$path", "r", encoding="utf-8"))
except Exception:
    sys.exit(1)
PY
}

_fetch_live_json() {
  local url_path="$1"
  local dst="$2"
  local tmp="${dst}.tmp"
  local bust="${3:-$(date +%s)}"
  local url="${BASE_URL}${url_path}"
  if [[ "$url_path" == *"?"* ]]; then
    url="${url}&_=${bust}"
  else
    url="${url}?_=${bust}"
  fi

  rm -f "$tmp" || true
  if ! curl -fsSL --retry 3 --retry-delay 2 --connect-timeout 10 --max-time 90 \
    -H "Cache-Control: no-cache, no-store" \
    -H "Pragma: no-cache" \
    --user-agent "Mozilla/5.0 (compatible; backtest-dashboard/1.0)" \
    "$url" > "$tmp"; then
    rm -f "$tmp" || true
    echo "::warning:: live fetch failed: ${url_path}"
    return 1
  fi
  if ! _is_valid_json "$tmp"; then
    rm -f "$tmp" || true
    echo "::warning:: live fetch not JSON (missing asset?): ${url_path}"
    return 1
  fi
  mv "$tmp" "$dst"
  return 0
}

_pull_live_market_data() {
  local market="$1"
  local data_dir="$2"
  local required="${3:-0}"
  local -a files
  local url_prefix

  mkdir -p "$data_dir"

  if [[ "$market" == "hk" ]]; then
    url_prefix="/frontend/data"
    files=("${HK_JSON_FILES[@]}")
  else
    url_prefix="/frontend-us/data"
    files=("${US_JSON_FILES[@]}")
  fi

  echo "==> Pull ${market} JSON from live (${BASE_URL})"
  local ok=0
  for f in "${files[@]}"; do
    local dest="${data_dir}/${f}"
    local live_tmp="${dest}.live.tmp"
    rm -f "$live_tmp" || true
    if _fetch_live_json "${url_prefix}/${f}" "$live_tmp"; then
      if [[ -f "$dest" ]] && _is_valid_json "$dest"; then
        python3 "$ROOT/scripts/pick_newer_json.py" "$dest" "$live_tmp" "$dest" \
          || cp "$live_tmp" "$dest"
      else
        mv "$live_tmp" "$dest"
      fi
      rm -f "$live_tmp" || true
      ok=$((ok + 1))
    fi
  done
  echo "    fetched ${ok}/${#files[@]} files"

  local primary=""
  if [[ "$market" == "hk" ]]; then primary="daily_scan.json"; else primary="daily_scan_us.json"; fi
  if [[ ! -f "${data_dir}/${primary}" ]]; then
    if [[ "$required" == "1" ]]; then
      echo "::error:: Could not fetch live ${market} ${primary} — aborting deploy."
      exit 1
    fi
    echo "::warning:: live ${market} ${primary} missing — deploy continues with partial ${market} data."
  fi
}

_prepare_hk_data() {
  local data_dir="$ROOT/frontend/data"
  mkdir -p "$data_dir"

  if [[ "$DEPLOY_MARKET" == "hk" || "$DEPLOY_MARKET" == "both" ]]; then
    echo "==> HK JSON: ensure recent breadth → merge live+repo → sync"
    python3 "$ROOT/scripts/ensure_recent_breadth.py" --market HK --days 10 --sleep 0.05 \
      || echo "::warning:: ensure_recent_breadth HK failed"
    python3 "$ROOT/scripts/merge_live_dashboard_json.py" \
      || echo "::warning:: merge_live_dashboard_json failed — continuing with repo files"
    bash "$ROOT/scripts/sync_frontend_data.sh"
  else
    echo "==> HK JSON: pull from live (US-only deploy must not downgrade HK scans)"
    _pull_live_market_data "hk" "$data_dir" "1"
  fi
}

_ensure_us_data_files() {
  local data_dir="$1"
  local -a extra=(us_stock_names.json)
  local -a files=("${US_JSON_FILES[@]}" "${extra[@]}")
  local filled=0

  for f in "${files[@]}"; do
    if [[ -f "${data_dir}/${f}" ]] && _is_valid_json "${data_dir}/${f}"; then
      continue
    fi
    if [[ -f "${ROOT}/${f}" ]] && _is_valid_json "${ROOT}/${f}"; then
      cp "${ROOT}/${f}" "${data_dir}/${f}"
      filled=$((filled + 1))
      echo "    restored US from repo root: ${f}"
      continue
    fi
    if [[ -f "${ROOT}/frontend-us/data/${f}" ]] && _is_valid_json "${ROOT}/frontend-us/data/${f}"; then
      cp "${ROOT}/frontend-us/data/${f}" "${data_dir}/${f}"
      filled=$((filled + 1))
      echo "    restored US from frontend-us/data: ${f}"
      continue
    fi
    if _fetch_live_json "/frontend-us/data/${f}" "${data_dir}/${f}"; then
      filled=$((filled + 1))
      echo "    restored US from live: ${f}"
    fi
  done
  echo "    US backfill total: ${filled} file(s)"
}

_verify_us_scan_in_bundle() {
  local primary="${PUBLIC}/frontend-us/data/daily_scan_us_sell_put.json"
  if [[ ! -f "$primary" ]] || ! _is_valid_json "$primary"; then
    echo "::error:: US scan missing from deploy bundle (${primary})."
    echo "         Commit daily_scan_us*.json to git or run: python3 run_scan_export_json.py US --skip-macro"
    exit 1
  fi
  local n
  n=$(python3 - <<PY
import json
d = json.load(open("${primary}", encoding="utf-8"))
print(len(d.get("stocks") or []))
PY
)
  if [[ "${n:-0}" -lt 50 ]]; then
    echo "::error:: US scan bundle has only ${n} stocks — aborting deploy (would break US page)."
    exit 1
  fi
  echo "==> US scan bundle OK (${n} stocks in daily_scan_us_sell_put.json)"
}

_merge_us_scan_file() {
  local name="$1"
  local data_dir="$2"
  local live_only="${3:-0}"
  local live_tmp="${data_dir}/${name}.live.tmp"
  local repo_a="${ROOT}/${name}"
  local repo_b="${ROOT}/frontend-us/data/${name}"
  local dest="${data_dir}/${name}"

  rm -f "$live_tmp" || true
  if _fetch_live_json "/frontend-us/data/${name}" "$live_tmp"; then
    if [[ -f "$dest" ]] && _is_valid_json "$dest"; then
      python3 "$ROOT/scripts/pick_newer_json.py" "$dest" "$live_tmp" "$dest" || cp "$live_tmp" "$dest"
    elif [[ "$live_only" == "1" ]]; then
      mv "$live_tmp" "$dest"
    elif [[ -f "$repo_a" ]] && _is_valid_json "$repo_a"; then
      python3 "$ROOT/scripts/pick_newer_json.py" "$dest" "$live_tmp" "$repo_a" || cp "$live_tmp" "$dest"
    elif [[ -f "$repo_b" ]] && _is_valid_json "$repo_b"; then
      python3 "$ROOT/scripts/pick_newer_json.py" "$dest" "$live_tmp" "$repo_b" || cp "$live_tmp" "$dest"
    else
      mv "$live_tmp" "$dest"
    fi
    rm -f "$live_tmp" || true
  elif [[ "$live_only" == "1" ]]; then
    echo "::warning:: US preserve: live fetch failed for ${name} — keeping bundle copy (not git stale)"
  elif [[ -f "$repo_a" ]] && _is_valid_json "$repo_a"; then
    cp "$repo_a" "$dest"
  elif [[ -f "$repo_b" ]] && _is_valid_json "$repo_b"; then
    cp "$repo_b" "$dest"
  fi
}

_prepare_us_data() {
  local data_dir="$ROOT/frontend-us/data"
  mkdir -p "$data_dir"

  if [[ "$DEPLOY_MARKET" == "us" ]]; then
    echo "==> US JSON: fresh scan → merge live+repo → sync"
    python3 "$ROOT/scripts/ensure_recent_breadth.py" --market US --days 10 --sleep 0.05 \
      || echo "::warning:: ensure_recent_breadth US failed"
    python3 "$ROOT/scripts/merge_live_dashboard_json.py" \
      || echo "::warning:: merge_live_dashboard_json failed before US sync"
    bash "$ROOT/scripts/sync_frontend_us_data.sh"
  elif [[ "$DEPLOY_MARKET" == "both" ]]; then
    echo "==> US JSON: manual/both — workspace + merge + sync"
    python3 "$ROOT/scripts/ensure_recent_breadth.py" --market US --days 10 --sleep 0.05 \
      || echo "::warning:: ensure_recent_breadth US failed"
    python3 "$ROOT/scripts/merge_live_dashboard_json.py" \
      || echo "::warning:: merge_live_dashboard_json failed before US sync"
    bash "$ROOT/scripts/sync_frontend_us_data.sh"
    _ensure_us_data_files "$data_dir"
  else
    echo "==> US JSON: preserve live site (HK deploy — never copy stale git over newer US scans)"
    if [[ -f "$ROOT/us_top300.txt" || -f "$ROOT/us_top200.txt" ]]; then
      python3 "$ROOT/scripts/export_us_stock_names.py" || true
    fi
    for f in daily_scan_us.json daily_scan_us_sell_put.json daily_scan_us_buy_stock.json daily_scan_us_buy_put.json; do
      _merge_us_scan_file "$f" "$data_dir" "1"
    done
    _pull_live_market_data "us" "$data_dir" "0"
    _ensure_us_data_files "$data_dir"
  fi

  echo "==> US JSON: backfill any missing files"
  _ensure_us_data_files "$data_dir"
}

echo "==> Deploy market scope: ${DEPLOY_MARKET}"
_prepare_hk_data
_prepare_us_data

echo "==> Copy static UI → cloudflare/public/"
rm -rf "$PUBLIC"
mkdir -p "$PUBLIC/frontend" "$PUBLIC/frontend-us"
cp "$ROOT/frontend/index.html" "$PUBLIC/frontend/index.html"
cp "$ROOT/frontend-us/index.html" "$PUBLIC/frontend-us/index.html"
bash "$ROOT/scripts/inject_refresh_key.sh" "$PUBLIC/frontend/index.html"
bash "$ROOT/scripts/inject_refresh_key.sh" "$PUBLIC/frontend-us/index.html"
cp -R "$ROOT/frontend/data" "$PUBLIC/frontend/data"
cp -R "$ROOT/frontend-us/data" "$PUBLIC/frontend-us/data"

_verify_us_scan_in_bundle

cat > "$PUBLIC/index.html" <<'EOF'
<!doctype html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8">
  <meta http-equiv="refresh" content="0; url=/frontend/index.html">
  <title>Redirecting…</title>
</head>
<body>
  <p><a href="/frontend/index.html">HK 技術掃描</a> · <a href="/frontend-us/index.html">US 技術掃描</a></p>
</body>
</html>
EOF

echo "==> Guard: block deploy if history would shrink vs live"
python3 "$ROOT/scripts/guard_deploy_history.py"

echo "==> Install npm deps (Wrangler)"
cd "$CF"
if [[ -f package-lock.json ]]; then
  npm ci
else
  npm install
fi

echo "==> Deploy to Cloudflare (worker name: hkstockdashboard)"
# Chrislau@numstation.com's Account. wrangler.toml account_id is authoritative
# for Wrangler 3 (config wins over this env). Set the env too so a missing
# config field cannot fall through to the interactive account picker, and so
# this cannot target the temporary "Noon Sofa" account.
export CLOUDFLARE_ACCOUNT_ID="${CLOUDFLARE_ACCOUNT_ID:-00de92daaee5095fa3ba77cb45d94d57}"
if [[ "$CLOUDFLARE_ACCOUNT_ID" != "00de92daaee5095fa3ba77cb45d94d57" ]]; then
  echo "::error::Refusing to deploy: CLOUDFLARE_ACCOUNT_ID must be Chrislau@numstation.com's Account (00de92daaee5095fa3ba77cb45d94d57), got ${CLOUDFLARE_ACCOUNT_ID}"
  exit 1
fi
WRANGLER="$CF/node_modules/.bin/wrangler"
if [[ ! -x "$WRANGLER" ]]; then
  WRANGLER="npx wrangler"
fi
if ! ( cd "$CF" && $WRANGLER deploy --config wrangler.toml ); then
  echo "::warning:: Primary deploy with [ai] binding failed — retrying without [ai] binding so dashboard data stays fresh (ensure CLOUDFLARE_API_TOKEN has Workers Scripts:Edit / Workers AI permissions)"
  TMP_TOML="$CF/.wrangler.noai.toml"
  awk '/^\[ai\]/{skip=1; next} /^\[/{skip=0} !skip' "$CF/wrangler.toml" > "$TMP_TOML"
  trap 'rm -f "$TMP_TOML"' EXIT
  ( cd "$CF" && $WRANGLER deploy --config "$TMP_TOML" )
  rm -f "$TMP_TOML"
fi

if [[ "${SYNC_WORKER_SECRETS:-1}" == "1" ]]; then
  if [[ -n "${GITHUB_PAT:-}" ]]; then
    echo "==> Sync Worker secret GITHUB_PAT (from env)"
    printf '%s' "$GITHUB_PAT" | ( cd "$CF" && $WRANGLER secret put GITHUB_PAT --config wrangler.toml )
  else
    echo "::warning:: DASHBOARD_GITHUB_PAT not set — Scan only button will fail until repo secret DASHBOARD_GITHUB_PAT is added"
  fi

  if [[ -n "${REFRESH_SECRET:-}" ]]; then
    echo "==> Sync Worker secret REFRESH_SECRET"
    printf '%s' "$REFRESH_SECRET" | ( cd "$CF" && $WRANGLER secret put REFRESH_SECRET --config wrangler.toml )
  fi

  if [[ -n "${GITHUB_MODELS_TOKEN:-}" ]]; then
    echo "==> Sync Worker secret GITHUB_MODELS_TOKEN"
    printf '%s' "$GITHUB_MODELS_TOKEN" | ( cd "$CF" && $WRANGLER secret put GITHUB_MODELS_TOKEN --config wrangler.toml )
  fi

  if [[ -n "${OPENROUTER_API_KEY:-}" ]]; then
    echo "==> Sync Worker secret OPENROUTER_API_KEY"
    printf '%s' "$OPENROUTER_API_KEY" | ( cd "$CF" && $WRANGLER secret put OPENROUTER_API_KEY --config wrangler.toml )
  fi

  if [[ -n "${ANALYSIS_API_URL:-}" ]]; then
    if grep -q '^ANALYSIS_API_URL\s*=' "$CF/wrangler.toml" 2>/dev/null; then
      echo "==> ANALYSIS_API_URL already in wrangler.toml [vars] — skip secret put"
    else
      echo "==> Sync Worker secret ANALYSIS_API_URL (Railway analysis API)"
      printf '%s' "$ANALYSIS_API_URL" | ( cd "$CF" && $WRANGLER secret put ANALYSIS_API_URL --config wrangler.toml )
    fi
  elif grep -q '^ANALYSIS_API_URL\s*=' "$CF/wrangler.toml" 2>/dev/null; then
    echo "==> ANALYSIS_API_URL from wrangler.toml [vars]"
  else
    echo "::notice:: ANALYSIS_API_URL not set — HK Stock Hunter Pro tab needs Railway URL (see RAILWAY_DEPLOY.md)"
  fi
else
  echo "==> Routine automated deploy (SYNC_WORKER_SECRETS=0) — existing Worker secrets preserved"
fi

echo "Done (${DEPLOY_MARKET}). Open:"
echo "  HK: https://hkstockdashboard.chrislau.workers.dev/frontend/"
echo "  US: https://hkstockdashboard.chrislau.workers.dev/frontend-us/"
echo "On-demand Scan only: add GitHub repo secret DASHBOARD_GITHUB_PAT (see AUTO_UPDATE_SETUP.md)."
echo "Hard-refresh browser: Safari Develop→Empty Caches then reload; Chrome hold Shift+click Reload"
