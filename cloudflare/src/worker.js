/**
 * Static dashboard + on-demand scan trigger via GitHub Actions workflow_dispatch.
 *
 * Worker secret GITHUB_PAT (synced from GitHub repo secret DASHBOARD_GITHUB_PAT):
 *   Classic PAT recommended for private repo — scopes: repo + workflow
 *   Fine-grained also works if org approved + Actions (R/W) + Contents (Read)
 */

const WORKFLOWS = {
  hk: "280047321",
  us: "283958997",
};
const ON_DEMAND_WORKFLOW = "289018494";
const ON_DEMAND_RUN_NAMES = {
  hk: "scan_hk",
  us: "scan_us",
};
const WORKFLOW_LABELS = {
  hk: "cloudflare-auto.yml",
  us: "cloudflare-auto-us.yml",
};

const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8" };
const GITHUB_API = "2022-11-28";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function cors(request) {
  const origin = request.headers.get("Origin");
  if (!origin) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Refresh-Key",
  };
}

function withCors(response, request) {
  const extra = cors(request);
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  return new Response(response.body, { status: response.status, headers });
}

function parseMarket(url) {
  const m = String(url.searchParams.get("market") || "hk").toLowerCase();
  return m === "us" ? "us" : "hk";
}

function workflowId(market) {
  return WORKFLOWS[market] || WORKFLOWS.hk;
}

function workflowLabel(market) {
  return WORKFLOW_LABELS[market] || WORKFLOW_LABELS.hk;
}

function cooldownMs(env) {
  const n = parseInt(String(env.REFRESH_COOLDOWN_MIN || "10"), 10);
  return (Number.isFinite(n) && n > 0 ? n : 10) * 60 * 1000;
}

function authOk(request, env) {
  const secret = String(env.REFRESH_SECRET || "").trim();
  if (!secret) return true;
  const key = String(request.headers.get("X-Refresh-Key") || "").trim();
  return key === secret;
}

function tokenMissing(env) {
  return !String(env.GITHUB_PAT || "").trim();
}

function githubAuthError(status, text) {
  if (status === 401) {
    return "GitHub token rejected — update DASHBOARD_GITHUB_PAT (classic PAT: repo + workflow scopes)";
  }
  if (status === 403) {
    return "GitHub token forbidden — for private repo use classic PAT (repo + workflow) or get org to approve fine-grained token";
  }
  if (status === 404) {
    return (
      "GitHub 404 — token cannot see private repo numstation/hkstockdashboard. " +
      "Create NEW classic token (ghp_…) at github.com/settings/tokens/new with BOTH repo + workflow checked. " +
      "If you see numstation → click Authorize SSO. Update secret DASHBOARD_GITHUB_PAT, then Run Cloudflare auto update."
    );
  }
  return `GitHub API ${status}: ${text.slice(0, 180)}`;
}

async function githubFetch(env, path, init = {}) {
  const token = String(env.GITHUB_PAT || "").trim();
  if (!token) {
    throw new Error("GITHUB_PAT not configured on Worker");
  }
  const repo = String(env.GITHUB_REPO || "numstation/hkstockdashboard").trim();
  const url = `https://api.github.com/repos/${repo}${path}`;
  return fetch(url, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": GITHUB_API,
      "User-Agent": "hkstockdashboard-refresh/1.0",
      Authorization: `Bearer ${token}`,
      ...(init.headers || {}),
    },
  });
}

async function cacheCooldownHit(env, market, cooldown) {
  const cache = caches.default;
  const key = new Request(`https://scan-cooldown.local/${market}`, { method: "GET" });
  const hit = await cache.match(key);
  if (!hit) return null;
  const ts = parseInt(await hit.text(), 10);
  if (!Number.isFinite(ts)) return null;
  const age = Date.now() - ts;
  if (age < cooldown) {
    return Math.ceil((cooldown - age) / 60000);
  }
  return null;
}

async function markCooldown(env, market) {
  const cache = caches.default;
  const key = new Request(`https://scan-cooldown.local/${market}`, { method: "GET" });
  await cache.put(
    key,
    new Response(String(Date.now()), {
      headers: { "Cache-Control": `max-age=${Math.ceil(cooldownMs(env) / 1000)}` },
    }),
  );
}

async function latestWorkflowRun(env, market) {
  const scheduledId = workflowId(market);
  const onDemandName = ON_DEMAND_RUN_NAMES[market] || ON_DEMAND_RUN_NAMES.hk;

  const [scheduledRes, onDemandRes] = await Promise.all([
    githubFetch(env, `/actions/workflows/${scheduledId}/runs?per_page=1`),
    githubFetch(env, `/actions/workflows/${ON_DEMAND_WORKFLOW}/runs?per_page=15`),
  ]);

  if (!scheduledRes.ok && !onDemandRes.ok) {
    const errRes = scheduledRes.ok ? onDemandRes : scheduledRes;
    return { run: null, apiError: githubAuthError(errRes.status, await errRes.text()) };
  }

  const candidates = [];

  if (scheduledRes.ok) {
    const scheduledData = await scheduledRes.json();
    const scheduledRun = Array.isArray(scheduledData.workflow_runs)
      ? scheduledData.workflow_runs[0]
      : null;
    if (scheduledRun) candidates.push(scheduledRun);
  }

  if (onDemandRes.ok) {
    const onDemandData = await onDemandRes.json();
    for (const run of onDemandData.workflow_runs || []) {
      const name = String(run.name || "").toLowerCase();
      const title = String(run.display_title || "").toLowerCase();
      if (name === onDemandName || title === onDemandName) {
        candidates.push(run);
      }
    }
  }

  candidates.sort(
    (a, b) => Date.parse(b.created_at || "") - Date.parse(a.created_at || ""),
  );
  return { run: candidates[0] || null, apiError: null };
}

function runSummary(run) {
  if (!run) return null;
  return {
    id: run.id,
    status: run.status,
    conclusion: run.conclusion,
    created_at: run.created_at,
    updated_at: run.updated_at,
    html_url: run.html_url,
    event: run.event,
  };
}

function runBlocksNewTrigger(run, cooldown) {
  if (!run) return { blocked: false };
  const created = Date.parse(run.created_at || "");
  if (!Number.isFinite(created)) return { blocked: false };

  const age = Date.now() - created;
  const st = String(run.status || "").toLowerCase();
  if (st === "queued" || st === "in_progress" || st === "waiting" || st === "pending") {
    return {
      blocked: true,
      code: 409,
      error: "scan_already_running",
      message: "掃描已在進行中，請稍候再試。",
      run: runSummary(run),
    };
  }
  if (age < cooldown) {
    const waitMin = Math.ceil((cooldown - age) / 60000);
    return {
      blocked: true,
      code: 429,
      error: "cooldown",
      message: `請 ${waitMin} 分鐘後再觸發（避免 Yahoo 限流）。`,
      run: runSummary(run),
      retry_after_min: waitMin,
    };
  }
  return { blocked: false };
}

async function dispatchWorkflow(env, market) {
  const eventType = market === "us" ? "scan_us" : "scan_hk";
  const res = await githubFetch(env, `/dispatches`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      event_type: eventType,
      client_payload: { market },
    }),
  });
  if (res.status === 204) return { ok: true };
  const text = await res.text();
  throw new Error(githubAuthError(res.status, text));
}

async function handleStockAnalyze(request, env) {
  const base = String(env.ANALYSIS_API_URL || "").trim().replace(/\/$/, "");
  if (!base) {
    return json(
      {
        ok: false,
        error: "analysis_api_not_configured",
        message:
          "Set Worker secret ANALYSIS_API_URL to your Railway analysis API (e.g. https://xxx.up.railway.app).",
      },
      503,
    );
  }
  let code = "";
  try {
    if (request.method === "GET") {
      const u = new URL(request.url);
      code = String(u.searchParams.get("code") || u.searchParams.get("stock_code") || "").trim();
    } else {
      const body = await request.json();
      code = String(body?.stock_code || body?.code || "").trim();
    }
  } catch (_) {
    code = "";
  }
  if (!code) {
    return json({ ok: false, error: "missing_code", message: "Provide stock_code or code." }, 400);
  }
  const target = `${base}/api/v1/stock/analyze`;
  const res = await fetch(target, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ stock_code: code }),
  });
  const text = await res.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch (_) {
    return json(
      { ok: false, error: "upstream_invalid_json", message: text.slice(0, 200) },
      502,
    );
  }
  return json(payload, res.status);
}

async function handleApi(request, env, url) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: cors(request) });
  }

  if (tokenMissing(env)) {
    return withCors(
      json({ ok: false, error: "GITHUB_PAT not configured on Worker" }, 502),
      request,
    );
  }

  const market = parseMarket(url);

  if (url.pathname === "/api/refresh/status" && request.method === "GET") {
    try {
      const { run, apiError } = await latestWorkflowRun(env, market);
      return withCors(
        json({
          ok: !apiError,
          market,
          workflow: workflowLabel(market),
          run: runSummary(run),
          warning: apiError,
        }),
        request,
      );
    } catch (err) {
      return withCors(
        json({ ok: false, error: String(err.message || err) }, 502),
        request,
      );
    }
  }

  if (url.pathname === "/api/refresh" && request.method === "POST") {
    if (!authOk(request, env)) {
      return withCors(
        json({ ok: false, error: "unauthorized", message: "Invalid refresh key." }, 401),
        request,
      );
    }
    try {
      let bodyMarket = market;
      try {
        const body = await request.json();
        if (body && body.market === "us") bodyMarket = "us";
        if (body && body.market === "hk") bodyMarket = "hk";
      } catch (_) {
        /* empty body ok */
      }

      const cooldown = cooldownMs(env);
      const cacheWait = await cacheCooldownHit(env, bodyMarket, cooldown);
      if (cacheWait != null) {
        return withCors(
          json(
            {
              ok: false,
              error: "cooldown",
              message: `請 ${cacheWait} 分鐘後再觸發（避免 Yahoo 限流）。`,
              retry_after_min: cacheWait,
            },
            429,
          ),
          request,
        );
      }

      const { run, apiError } = await latestWorkflowRun(env, bodyMarket);
      if (!apiError && run) {
        const gate = runBlocksNewTrigger(run, cooldown);
        if (gate.blocked) {
          return withCors(
            json(
              {
                ok: false,
                error: gate.error,
                message: gate.message,
                run: gate.run,
                retry_after_min: gate.retry_after_min,
              },
              gate.code || 429,
            ),
            request,
          );
        }
      }

      await dispatchWorkflow(env, bodyMarket);
      await markCooldown(env, bodyMarket);
      return withCors(
        json({
          ok: true,
          market: bodyMarket,
          message: "掃描已排隊，約 5 分鐘後按 Reload 或等待自動更新。",
          previous_run: runSummary(run),
          warning: apiError || undefined,
        }),
        request,
      );
    } catch (err) {
      return withCors(
        json({ ok: false, error: "dispatch_failed", message: String(err.message || err) }, 502),
        request,
      );
    }
  }

  return withCors(json({ ok: false, error: "not_found" }, 404), request);
}

const AI_MODELS = [
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  "@cf/deepseek-ai/deepseek-r1-distill-qwen-32b",
  "@cf/meta/llama-3.1-8b-instruct-fast",
  "@cf/meta/llama-3.1-8b-instruct",
];

const MODEL_LABELS = {
  sell_put: "穩健收租 (Sell Put)",
  buy_stock: "極限爆發 (Buy Stock / Call)",
  buy_put: "恐慌破底 (Buy Put / 造淡)",
};

function parseScoreModel(raw) {
  const s = String(raw || "sell_put").trim().toLowerCase();
  if (s === "buy_stock" || s === "buy") return "buy_stock";
  if (s === "buy_put" || s === "bear_put") return "buy_put";
  return "sell_put";
}

function cleanAiText(raw) {
  let s = String(raw || "").trim();
  // Strip <think>...</think> blocks from reasoning models like DeepSeek-R1
  s = s.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  return s;
}

async function runWorkersAi(env, messages, maxTokens = 900) {
  if (!env.AI || typeof env.AI.run !== "function") {
    const err = new Error(
      "Cloudflare Workers AI 未綁定（請確認 wrangler.toml 含 [ai] binding = \"AI\" 並重新部署 Worker）。",
    );
    err.code = "ai_binding_missing";
    throw err;
  }
  const errors = [];
  for (const model of AI_MODELS) {
    try {
      const out = await env.AI.run(model, {
        messages,
        max_tokens: maxTokens,
        temperature: 0.35,
      });
      const text = cleanAiText(
        out?.response ??
          out?.result?.response ??
          out?.choices?.[0]?.message?.content ??
          "",
      );
      if (text && text.length >= 20) {
        return { text, model };
      }
      errors.push(`${model}: empty response`);
    } catch (e) {
      errors.push(`${model}: ${String(e?.message || e).slice(0, 120)}`);
    }
  }
  throw new Error(`Workers AI 暫時無法回應 (${errors.join(" | ")})`);
}

async function readAssetJson(env, requestUrl, assetPath) {
  if (!env.ASSETS || typeof env.ASSETS.fetch !== "function") return null;
  try {
    const u = new URL(assetPath, requestUrl);
    const res = await env.ASSETS.fetch(new Request(u.toString(), { method: "GET" }));
    if (!res.ok) return null;
    const text = await res.text();
    if (!text || text.trimStart().startsWith("<")) return null;
    return JSON.parse(text);
  } catch (_) {
    return null;
  }
}

function summarizeMacroForPrompt(macro, market) {
  if (!macro || typeof macro !== "object") return "暫無宏觀快照。";
  const parts = [];
  if (Array.isArray(macro.metrics)) {
    for (const m of macro.metrics) {
      if (!m || !m.name) continue;
      if (market === "us" && String(m.name).includes("北水")) continue;
      parts.push(`${m.name}: ${m.value ?? "—"}${m.change ? ` (${m.change})` : ""}`);
    }
  }
  const adv = macro.advanced && typeof macro.advanced === "object" ? macro.advanced : {};
  const advLines = [];
  for (const [k, v] of Object.entries(adv)) {
    if (!v || typeof v !== "object") continue;
    const cur = v.current != null ? Number(v.current).toFixed(2) : "—";
    const chg = v.change_pct != null ? `${v.change_pct >= 0 ? "+" : ""}${Number(v.change_pct).toFixed(2)}%` : "";
    const rsi = v.rsi != null ? ` RSI=${Number(v.rsi).toFixed(1)}` : "";
    const sma = v.dist_sma200 != null ? ` vsSMA200=${Number(v.dist_sma200).toFixed(1)}%` : "";
    advLines.push(`${k}: ${cur} ${chg}${rsi}${sma}`);
  }
  return [parts.join(" | "), advLines.slice(0, 7).join(" ; ")].filter(Boolean).join("\n");
}

function summarizeBreadthForPrompt(breadth, scoreModel) {
  const days = Array.isArray(breadth?.days) ? breadth.days : [];
  const filtered = days
    .filter((d) => d && String(d.model || "sell_put").toLowerCase() === scoreModel)
    .slice(-5);
  if (!filtered.length) return "暫無近期市寬歷史。";
  return filtered
    .map((d) => {
      const tot = Number(d.total) || (Number(d.strong || 0) + Number(d.watch || 0) + Number(d.caution || 0)) || 1;
      const pct = ((Number(d.strong || 0) / tot) * 100).toFixed(1);
      return `${d.date}: 強勢=${d.strong}/觀望=${d.watch}/危險=${d.caution} (強勢佔比 ${pct}%)`;
    })
    .join("\n");
}

function pickTopStocksForBrief(scanData, limit = 6) {
  const stocks = Array.isArray(scanData?.stocks) ? scanData.stocks : [];
  const valid = stocks.filter((s) => s && s.data_ok !== false && Number.isFinite(Number(s.tech_score)));
  valid.sort((a, b) => Number(b.tech_score) - Number(a.tech_score));
  return valid.slice(0, limit).map((s) => {
    const sym = s.ticker || s.Ticker || "";
    const name = s.stock_name || s.name || "";
    const sc = s.tech_score;
    const arc = s.score_arc || `${s.tech_score_d2 ?? "—"}→${s.tech_score_d1 ?? "—"}→${sc}`;
    const arcLbl = s.score_arc_label || "";
    const close = s.close ?? s.Close ?? s.Price ?? "—";
    const rvol = s.rvol ?? s.RVOL ?? "—";
    const adx = s.adx ?? s.ADX ?? "—";
    const macd = s.macd_histogram_status || s.macd_sign || s.MACD_Sign || "—";
    const rs = s.rs_20d ?? s.RS_20d ?? "—";
    return `${sym}${name ? `(${name})` : ""}: Score=${sc} [${arc} ${arcLbl}] 現價=${close} RVOL=${rvol} ADX=${adx} MACD=${macd} RS20d=${rs}`;
  });
}

async function handleAiMarketBrief(request, env, url) {
  let body = {};
  if (request.method === "POST") {
    try {
      body = (await request.json()) || {};
    } catch (_) {
      body = {};
    }
  }
  const market = (String(body.market || url.searchParams.get("market") || "hk").toLowerCase() === "us") ? "us" : "hk";
  const scoreModel = parseScoreModel(body.score_model || body.model || url.searchParams.get("model"));
  const force = body.force === true || url.searchParams.get("force") === "1";

  const scanFile =
    market === "us"
      ? `/frontend-us/data/daily_scan_us_${scoreModel}.json`
      : `/frontend/data/daily_scan_${scoreModel}.json`;
  const breadthFile =
    market === "us"
      ? "/frontend-us/data/breadth_daily_history_us.json"
      : "/frontend/data/breadth_daily_history.json";

  const [scanData, macroData, breadthData, catalystsData] = await Promise.all([
    readAssetJson(env, request.url, scanFile),
    readAssetJson(env, request.url, "/frontend/data/macro_snapshot.json"),
    readAssetJson(env, request.url, breadthFile),
    market === "hk" ? readAssetJson(env, request.url, "/frontend/data/market_catalysts_hk.json") : Promise.resolve(null),
  ]);

  const scanUpdated = String(scanData?.last_updated || body.last_updated || "unknown");
  const cacheKeyUrl = `https://ai-brief-cache.local/${market}/${scoreModel}/${encodeURIComponent(scanUpdated)}`;
  const cacheKey = new Request(cacheKeyUrl, { method: "GET" });

  if (!force) {
    const cachedRes = await caches.default.match(cacheKey);
    if (cachedRes) {
      const cachedPayload = await cachedRes.json();
      return json({ ...cachedPayload, cached: true });
    }
  }

  const scanMeta = scanData?.scan || {};
  const strongCount = scanMeta.buy_count ?? "—";
  const watchCount = scanMeta.wait_count ?? "—";
  const cautionCount = scanMeta.sell_count ?? "—";
  const totalCount = scanMeta.total ?? (Array.isArray(scanData?.stocks) ? scanData.stocks.length : "—");
  const topLines = pickTopStocksForBrief(scanData, 6);
  const macroSummary = summarizeMacroForPrompt(macroData, market);
  const breadthSummary = summarizeBreadthForPrompt(breadthData, scoreModel);

  let newsLines = "";
  const newsArr = catalystsData?.sections?.news;
  if (Array.isArray(newsArr) && newsArr.length) {
    newsLines = newsArr
      .slice(0, 5)
      .map((n) => `- [${n.ticker || "大市"}] ${n.text || ""}`)
      .join("\n");
  }

  const marketLabel = market === "us" ? "美股 (US Top 300)" : "港股 (HK 核心股池)";
  const modeLabel = MODEL_LABELS[scoreModel] || scoreModel;

  const systemPrompt =
    "你是一位資深港美股量化與期權交易策略師。請只使用繁體中文（香港金融術語，如「北水」、「市寬」、「收租 Sell Put」、「引伸波幅」、「止蝕」），根據提供的真實掃描數據撰寫精煉、專業、可直接輔助決策的市場解讀。切勿編造未提供的股價或數據；保持結構清晰，總字數約 280–420 字。";

  const userPrompt = [
    `市場：${marketLabel}`,
    `當前策略引擎：${modeLabel}`,
    `掃描更新時間：${scanUpdated}`,
    `本輪強弱分佈（共 ${totalCount} 隻）：強勢 ${strongCount} · 觀望 ${watchCount} · 危險 ${cautionCount}`,
    `\n【近 5 日市寬趨勢 (${scoreModel})】\n${breadthSummary}`,
    `\n【宏觀與資金快照】\n${macroSummary}`,
    topLines.length ? `\n【本輪最高分焦點股 Top 6】\n${topLines.join("\n")}` : "",
    newsLines ? `\n【近期港股催化新聞】\n${newsLines}` : "",
    `\n請按以下 4 點作結構化重點輸出（每點 2–3 句，精準到位）：`,
    `1. **大市風向與資金流**：結合指數、VIX、美元/債息${market === "hk" ? "及北水動向" : ""}判斷目前屬進攻、震盪還是防守格局。`,
    `2. **市寬演變與策略適配**：分析近 5 日強勢股佔比變化，說明目前是否適合執行「${modeLabel}」。`,
    `3. **焦點強勢股結構點評**：從 Top 6 挑出 2–3 隻評分軌跡（如完美加速／放量突破）最佳的標的作簡評。`,
    `4. **實戰風控提示**：給出倉位控制、追高/接貨警戒或期權行使價安全邊際建議。`,
  ]
    .filter(Boolean)
    .join("\n");

  const { text, model: aiModel } = await runWorkersAi(
    env,
    [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    950,
  );

  const payload = {
    ok: true,
    market,
    score_model: scoreModel,
    strategy_label: modeLabel,
    ai_model: aiModel,
    scan_updated_at: scanUpdated,
    generated_at: new Date().toISOString(),
    cached: false,
    briefing: text,
  };

  await caches.default.put(
    cacheKey,
    new Response(JSON.stringify(payload), {
      headers: { ...JSON_HEADERS, "Cache-Control": "public, max-age=1800" },
    }),
  );

  return json(payload);
}

function findTickerRowInScan(scanData, ticker) {
  const target = String(ticker || "").trim().toUpperCase();
  if (!target || !Array.isArray(scanData?.stocks)) return null;
  return (
    scanData.stocks.find(
      (s) => String(s?.ticker || s?.Ticker || "").trim().toUpperCase() === target,
    ) || null
  );
}

async function handleAiStockVerdict(request, env) {
  let body = {};
  try {
    body = (await request.json()) || {};
  } catch (_) {
    return json({ ok: false, error: "invalid_json", message: "Invalid JSON body." }, 400);
  }

  const stock = body.stock && typeof body.stock === "object" ? body.stock : {};
  const hunter = body.hunter && typeof body.hunter === "object" ? body.hunter : null;
  const rawTicker = String(
    body.ticker || stock.ticker || stock.Ticker || hunter?.stock_code || "",
  )
    .trim()
    .toUpperCase();
  if (!rawTicker) {
    return json({ ok: false, error: "missing_ticker", message: "請提供股票代號。" }, 400);
  }

  const isHk = rawTicker.endsWith(".HK") || /^\d{1,5}$/.test(rawTicker);
  const market = body.market
    ? (String(body.market).toLowerCase() === "us" ? "us" : "hk")
    : (isHk ? "hk" : "us");
  const scoreModel = parseScoreModel(body.score_model || stock.score_model);
  const force = body.force === true;

  // Cross-reference all 3 models from bundled JSON if present
  const prefix = market === "us" ? "/frontend-us/data/daily_scan_us" : "/frontend/data/daily_scan";
  const [spScan, bsScan, bpScan, macroData] = await Promise.all([
    readAssetJson(env, request.url, `${prefix}_sell_put.json`),
    readAssetJson(env, request.url, `${prefix}_buy_stock.json`),
    readAssetJson(env, request.url, `${prefix}_buy_put.json`),
    readAssetJson(env, request.url, "/frontend/data/macro_snapshot.json"),
  ]);

  const spRow = findTickerRowInScan(spScan, rawTicker);
  const bsRow = findTickerRowInScan(bsScan, rawTicker);
  const bpRow = findTickerRowInScan(bpScan, rawTicker);
  const primaryRow =
    (scoreModel === "buy_stock" ? bsRow : scoreModel === "buy_put" ? bpRow : spRow) ||
    spRow ||
    bsRow ||
    bpRow ||
    stock;

  const priceStamp = String(
    hunter?.current_price || primaryRow?.close || primaryRow?.Close || stock?.close || "0",
  );
  const cacheKey = new Request(
    `https://ai-stock-cache.local/${market}/${encodeURIComponent(rawTicker)}/${scoreModel}/${encodeURIComponent(priceStamp)}`,
    { method: "GET" },
  );
  if (!force) {
    const hit = await caches.default.match(cacheKey);
    if (hit) {
      const cachedPayload = await hit.json();
      return json({ ...cachedPayload, cached: true });
    }
  }

  const stockName =
    hunter?.stock_name ||
    primaryRow?.stock_name ||
    primaryRow?.name ||
    stock?.stock_name ||
    stock?.name ||
    "";

  const crossModelSummary = [
    spRow ? `Sell Put 收租評分: ${spRow.tech_score ?? "—"}/100 (${spRow.signal || spRow.Signal || ""}) 軌跡=${spRow.score_arc || "—"}` : null,
    bsRow ? `Buy Stock 爆發評分: ${bsRow.tech_score ?? "—"}/100 (${bsRow.signal || bsRow.Signal || ""}) 軌跡=${bsRow.score_arc || "—"}` : null,
    bpRow ? `Buy Put 造淡評分: ${bpRow.tech_score ?? "—"}/100 (${bpRow.signal || bpRow.Signal || ""}) 軌跡=${bpRow.score_arc || "—"}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  const indLines = [];
  const r = primaryRow || {};
  indLines.push(`現價 Close: ${hunter?.current_price ?? r.close ?? r.Close ?? r.Price ?? "—"}`);
  indLines.push(`當前視角 (${MODEL_LABELS[scoreModel]}): Score=${r.tech_score ?? "—"} | 三日連續性=${r.score_arc ?? "—"} (${r.score_arc_label ?? "—"})`);
  indLines.push(
    `RVOL=${hunter?.indicators?.rvol ?? r.rvol ?? r.RVOL ?? "—"} | ADX=${hunter?.indicators?.adx ?? r.adx ?? r.ADX ?? "—"} | +DI/-DI Gap=${r.dmi_gap ?? r.DMI_Gap ?? "—"} | MFI=${hunter?.indicators?.mfi ?? r.mfi ?? r.MFI ?? "—"} | RSI=${hunter?.indicators?.rsi ?? r.rsi ?? r.RSI ?? "—"}`,
  );
  indLines.push(
    `MACD=${r.macd_histogram_status ?? r.macd_sign ?? "—"} (Hist=${hunter?.indicators?.macd_hist ?? r.macd_hist ?? r.MACD_Hist ?? "—"}) | RS_20d=${hunter?.indicators?.rs_20d ?? r.rs_20d ?? r.RS_20d ?? "—"} | VWAP=${hunter?.indicators?.vwap ?? r.vwap ?? r.VWAP ?? "—"} (偏離過大vwap_ext=${r.vwap_ext ?? "—"}) | ATR=${r.atr ?? r.ATR ?? "—"}`,
  );

  if (hunter) {
    const f = hunter.factors || {};
    const rk = hunter.risk || {};
    indLines.push(
      `Hunter 多因子評級: ${f.rating || "—"} (${f.composite ?? "—"}/10; Trend=${f.trend ?? "—"}, Flow=${f.flow ?? "—"}, Location=${f.location ?? "—"}, Momentum=${f.momentum ?? "—"})`,
    );
    indLines.push(
      `Risk-Exit 危險雷達: ${rk.score ?? "—"}/10 (${rk.label || "—"}; 技術破位=${rk.tech ?? "—"}, 趨勢反轉=${rk.trend ?? "—"}, 資金撤離=${rk.flow ?? "—"})`,
    );
    if (hunter.signal?.advice) {
      indLines.push(`系統訊號建議: ${hunter.signal.advice} — ${hunter.signal.commentary || ""}`);
    }
  }

  const macroBrief = summarizeMacroForPrompt(macroData, market).split("\n")[0] || "";

  const systemPrompt =
    "你是一位專精港美股量化技術分析與期權策略（Short Put 收租、Long Call/正股突破、Long Put 對沖/造淡）的資深交易顧問。請只用繁體中文作答，語氣客觀、果斷、具實戰操作價值，嚴格依據輸入數據分析，切勿虛構價格，字數約 240–360 字。";

  const userPrompt = [
    `標的：${rawTicker}${stockName ? ` (${stockName})` : ""} [${market.toUpperCase()}]`,
    macroBrief ? `大市背景：${macroBrief}` : "",
    crossModelSummary ? `\n【三模型交叉比對】\n${crossModelSummary}` : "",
    `\n【核心技術與風險指標】\n${indLines.join("\n")}`,
    `\n請按以下 4 個小標題輸出診斷：`,
    `1. **核心結論與最佳策略**：明確指出目前最匹配哪種操作（Sell Put 穩健收租／正股或 Call 順勢突破／Buy Put 造淡／觀望不沾手）及原因。`,
    `2. **量價與動能結構**：解讀三日評分軌跡、RVOL/MFI 資金參與度、ADX 趨勢強度與 MACD 柱體配合度。`,
    `3. **關鍵價位與期權部署**：結合現價與 VWAP／ATR 距離評估是否過熱超買或超賣，給出安全邊際（如 Short Put 宜守 VWAP 下方／正股回踩觀察位）。`,
    `4. **主要風險警訊**：指出目前最需提防的背離、波動或大市逆風風險。`,
  ]
    .filter(Boolean)
    .join("\n");

  const { text, model: aiModel } = await runWorkersAi(
    env,
    [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    850,
  );

  const payload = {
    ok: true,
    ticker: rawTicker,
    stock_name: stockName,
    market,
    score_model: scoreModel,
    ai_model: aiModel,
    generated_at: new Date().toISOString(),
    cached: false,
    verdict: text,
    cross_models: {
      sell_put: spRow?.tech_score ?? null,
      buy_stock: bsRow?.tech_score ?? null,
      buy_put: bpRow?.tech_score ?? null,
    },
  };

  await caches.default.put(
    cacheKey,
    new Response(JSON.stringify(payload), {
      headers: { ...JSON_HEADERS, "Cache-Control": "public, max-age=900" },
    }),
  );

  return json(payload);
}

async function handleScheduledCron(event, env) {
  const dt = new Date(event?.scheduledTime || Date.now());
  const dow = dt.getUTCDay();
  if (dow === 0 || dow === 6) return;
  const hour = dt.getUTCHours();
  const min = dt.getUTCMinutes();

  let market = null;
  if (hour >= 1 && hour <= 8) {
    market = "hk";
  } else if (hour >= 13 && hour <= 21) {
    // US cash open is 13:30 UTC (EDT) / 14:30 UTC (EST); skip 13:10 slot
    if (hour === 13 && min < 30) return;
    market = "us";
  }
  if (!market) return;

  if (tokenMissing(env)) {
    console.warn(`[cron] GITHUB_PAT missing — cannot dispatch ${market} scan`);
    return;
  }

  try {
    const { run, apiError } = await latestWorkflowRun(env, market);
    if (!apiError && run) {
      // 8-minute minimum spacing avoids duplicate overlap while allowing 30-min cadence
      const gate = runBlocksNewTrigger(run, 8 * 60 * 1000);
      if (gate.blocked) {
        console.log(`[cron] skip ${market} dispatch: ${gate.error} (run ${run.id})`);
        return;
      }
    }
    await dispatchWorkflow(env, market);
    console.log(`[cron] dispatched ${market} scan at ${dt.toISOString()}`);
  } catch (err) {
    console.error(`[cron] dispatch ${market} failed:`, err?.message || err);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/ai/market-brief" || url.pathname === "/api/ai/stock-verdict") {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: cors(request) });
      }
      try {
        if (url.pathname === "/api/ai/market-brief" && (request.method === "GET" || request.method === "POST")) {
          return withCors(await handleAiMarketBrief(request, env, url), request);
        }
        if (url.pathname === "/api/ai/stock-verdict" && request.method === "POST") {
          return withCors(await handleAiStockVerdict(request, env), request);
        }
        return withCors(json({ ok: false, error: "method_not_allowed" }, 405), request);
      } catch (err) {
        return withCors(
          json(
            {
              ok: false,
              error: err?.code || "ai_failed",
              message: String(err?.message || err),
            },
            502,
          ),
          request,
        );
      }
    }
    if (url.pathname === "/api/stock/analyze") {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: cors(request) });
      }
      if (request.method === "GET" || request.method === "POST") {
        try {
          return withCors(await handleStockAnalyze(request, env), request);
        } catch (err) {
          return withCors(
            json({ ok: false, error: "analysis_proxy_failed", message: String(err.message || err) }, 502),
            request,
          );
        }
      }
      return withCors(json({ ok: false, error: "method_not_allowed" }, 405), request);
    }
    if (url.pathname.startsWith("/api/")) {
      return handleApi(request, env, url);
    }
    return env.ASSETS.fetch(request);
  },

  async scheduled(event, env, ctx) {
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(handleScheduledCron(event, env));
    } else {
      await handleScheduledCron(event, env);
    }
  },
};
