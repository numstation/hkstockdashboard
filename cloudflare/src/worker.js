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
  "@cf/meta/llama-3.1-8b-instruct-fast",
  "@cf/meta/llama-3.2-3b-instruct",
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

async function runGeminiAi(apiKey, messages, maxTokens = 900) {
  const sysText = messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");
  const contents = messages
    .filter((m) => m.role !== "system")
    .map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: String(m.content || "") }],
    }));

  const geminiModels = ["gemini-2.5-flash", "gemini-2.0-flash"];
  const errors = [];
  for (const model of geminiModels) {
    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const payload = {
        contents,
        generationConfig: { maxOutputTokens: maxTokens, temperature: 0.35 },
      };
      if (sysText) {
        payload.systemInstruction = { parts: [{ text: sysText }] };
      }
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        errors.push(`${model}: HTTP ${res.status} ${data?.error?.message || ""}`.trim().slice(0, 140));
        continue;
      }
      const text = cleanAiText(
        (data?.candidates?.[0]?.content?.parts || []).map((p) => p?.text || "").join(""),
      );
      if (text && text.length >= 20) {
        return { text, model: `gemini/${model}` };
      }
      errors.push(`${model}: empty response`);
    } catch (e) {
      errors.push(`${model}: ${String(e?.message || e).slice(0, 120)}`);
    }
  }
  return { error: errors.join(" | ") };
}

async function runGroqAi(apiKey, messages, maxTokens = 900) {
  const groqModels = ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"];
  const errors = [];
  for (const model of groqModels) {
    try {
      const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages,
          max_tokens: maxTokens,
          temperature: 0.35,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        errors.push(`${model}: HTTP ${res.status} ${data?.error?.message || ""}`.trim().slice(0, 140));
        continue;
      }
      const text = cleanAiText(data?.choices?.[0]?.message?.content || "");
      if (text && text.length >= 20) {
        return { text, model: `groq/${model}` };
      }
      errors.push(`${model}: empty response`);
    } catch (e) {
      errors.push(`${model}: ${String(e?.message || e).slice(0, 120)}`);
    }
  }
  return { error: errors.join(" | ") };
}

async function runGitHubModelsAi(token, messages, maxTokens = 900) {
  const ghModels = [
    "openai/gpt-4o-mini",
    "deepseek/DeepSeek-V3-0324",
    "meta/Llama-3.3-70B-Instruct",
  ];
  const errors = [];
  for (const model of ghModels) {
    try {
      const res = await fetch("https://models.github.ai/inference/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "hkstockdashboard-worker/1.0",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          model,
          messages,
          max_tokens: maxTokens,
          temperature: 0.35,
        }),
      });
      const rawText = await res.text().catch(() => "");
      let data = {};
      try {
        data = rawText ? JSON.parse(rawText) : {};
      } catch (_) {
        data = {};
      }
      if (!res.ok) {
        errors.push(`${model}: HTTP ${res.status} ${data?.error?.message || data?.message || rawText}`.trim().slice(0, 140));
        continue;
      }
      const text = cleanAiText(data?.choices?.[0]?.message?.content || "");
      if (text && text.length >= 20) {
        return { text, model: `github/${model}` };
      }
      errors.push(`${model}: empty(HTTP ${res.status}, ${rawText.slice(0, 80)})`);
    } catch (e) {
      errors.push(`${model}: ${String(e?.message || e).slice(0, 120)}`);
    }
  }
  return { error: errors.join(" | ") };
}

async function runOpenRouterAi(apiKey, messages, maxTokens = 900) {
  const orModels = [
    "meta-llama/llama-3.3-70b-instruct:free",
    "openrouter/free",
  ];
  const errors = [];
  for (const model of orModels) {
    try {
      const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
          "HTTP-Referer": "https://hkstockdashboard.chrislau.workers.dev",
          "X-Title": "HK/US Stock Dashboard",
        },
        body: JSON.stringify({
          model,
          messages,
          max_tokens: maxTokens,
          temperature: 0.35,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        errors.push(`${model}: HTTP ${res.status} ${data?.error?.message || ""}`.trim().slice(0, 140));
        continue;
      }
      const text = cleanAiText(data?.choices?.[0]?.message?.content || "");
      if (text && text.length >= 20) {
        return { text, model: `openrouter/${model}` };
      }
      errors.push(`${model}: empty response`);
    } catch (e) {
      errors.push(`${model}: ${String(e?.message || e).slice(0, 120)}`);
    }
  }
  return { error: errors.join(" | ") };
}

async function runWorkersAi(env, messages, maxTokens = 900) {
  const errors = [];
  const orKey = String(env.OPENROUTER_API_KEY || "").trim();
  if (orKey) {
    const orRes = await runOpenRouterAi(orKey, messages, maxTokens);
    if (orRes.text) return orRes;
    if (orRes.error) errors.push(`OpenRouter(${orRes.error})`);
  }

  const ghModelsToken = String(env.GITHUB_MODELS_TOKEN || "").trim();
  if (ghModelsToken) {
    const gh = await runGitHubModelsAi(ghModelsToken, messages, maxTokens);
    if (gh.text) return gh;
    if (gh.error) errors.push(`GitHubModels(${gh.error})`);
  }

  const geminiKey = String(env.GEMINI_API_KEY || "").trim();
  if (geminiKey) {
    const g = await runGeminiAi(geminiKey, messages, maxTokens);
    if (g.text) return g;
    if (g.error) errors.push(`Gemini(${g.error})`);
  }

  const groqKey = String(env.GROQ_API_KEY || "").trim();
  if (groqKey) {
    const gr = await runGroqAi(groqKey, messages, maxTokens);
    if (gr.text) return gr;
    if (gr.error) errors.push(`Groq(${gr.error})`);
  }

  if (!env.AI || typeof env.AI.run !== "function") {
    if (errors.length) {
      throw new Error(`AI 暫時無法回應 (${errors.join(" | ")})`);
    }
    const err = new Error(
      "Cloudflare Workers AI 未綁定（請確認 wrangler.toml 含 [ai] binding = \"AI\" 或設定 GITHUB_MODELS_TOKEN / GEMINI_API_KEY / GROQ_API_KEY）。",
    );
    err.code = "ai_binding_missing";
    throw err;
  }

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
  throw new Error(`AI 暫時無法回應 (${errors.join(" | ")})`);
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
  return valid.slice(0, limit).map((s, idx) => {
    const sym = s.ticker || s.Ticker || "";
    const name = s.stock_name || s.name || "";
    const band = s.signal || s.Signal || "—";
    const sc = s.tech_score;
    const arc = s.score_arc || `${s.tech_score_d2 ?? "—"}→${s.tech_score_d1 ?? "—"}→${sc}`;
    const arcLbl = s.score_arc_label || "";
    const delta = s.tech_score_delta != null ? (Number(s.tech_score_delta) >= 0 ? `+${s.tech_score_delta}` : `${s.tech_score_delta}`) : "—";
    const close = s.close ?? s.Close ?? s.Price ?? "—";
    const vwap = s.vwap ?? s.VWAP ?? "—";
    let vwapRel = "";
    const cNum = Number(close);
    const vNum = Number(vwap);
    if (Number.isFinite(cNum) && Number.isFinite(vNum) && vNum > 0) {
      const diffPct = ((cNum - vNum) / vNum) * 100;
      vwapRel = ` (${cNum >= vNum ? "高於VWAP" : "低於VWAP"} ${diffPct >= 0 ? "+" : ""}${diffPct.toFixed(1)}%)`;
    }
    const rvol = s.rvol ?? s.RVOL ?? "—";
    const adx = s.adx ?? s.ADX ?? "—";
    const mfi = s.mfi ?? s.MFI ?? "—";
    const macd = s.macd_histogram_status || s.macd_sign || s.MACD_Sign || "—";
    const macdHist = s.macd_hist ?? s["MACD Hist"] ?? s.MACD_Hist ?? "—";
    const rs = s.rs_20d ?? s.RS_20d ?? "—";
    return (
      `${idx + 1}. ${sym}${name ? ` (${name})` : ""} | Band=${band} | Score=${sc}/100 | 軌跡=${arc} (${arcLbl}, Δ=${delta}) | ` +
      `現價=${close} vs VWAP=${vwap}${vwapRel} | RVOL=${rvol} | ADX=${adx} | MFI=${mfi} | MACD=${macd} (Hist=${macdHist}) | RS(20d)=${rs}`
    );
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
  const cacheOnly = !force && (body.cache_only === true || url.searchParams.get("cache_only") === "1");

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
  const cacheKeyUrl = `https://ai-brief-cache.local/v2/${market}/${scoreModel}/${encodeURIComponent(scanUpdated)}`;
  const cacheKey = new Request(cacheKeyUrl, { method: "GET" });

  if (!force) {
    const cachedRes = await caches.default.match(cacheKey);
    if (cachedRes) {
      const cachedPayload = await cachedRes.json();
      return json({ ...cachedPayload, cached: true });
    }
    if (cacheOnly) {
      return json({
        ok: true,
        market,
        score_model: scoreModel,
        strategy_label: MODEL_LABELS[scoreModel] || scoreModel,
        scan_updated_at: scanUpdated,
        cached: false,
        pending: true,
        briefing: null,
      });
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
      .slice(0, 6)
      .map((n) => `- [${n.ticker || "大市"}] ${n.text || ""}`)
      .join("\n");
  }

  const marketLabel = market === "us" ? "美股 (US Top 300)" : "港股 (HK 核心股池)";
  const modeLabel = MODEL_LABELS[scoreModel] || scoreModel;

  const systemPrompt =
    "角色設定：你是一位擁有 20 年華爾街及香港中環機構操盤經驗的資深對沖基金經理兼量化策略總監，精通 Options Trading（Buy/Sell Put/Call 期權策略）、Trend Following 及量化多因子技術分析。\n" +
    "語氣與紀律：稱用戶為「你 / 客戶」，稱系統為「量化系統 / 模型」。只使用專業、沉穩、客觀、精煉的廣東話（港式財經專業用語，如北水、市寬、蟹貨區、整數心理關口、機構成本線 VWAP、引伸波幅），拒絕單純複述數字或含糊其辭，嚴禁編造未提供的價格或數據。";

  const userPrompt = [
    `【量化系統大市及策略掃描報告】`,
    `市場：${marketLabel}`,
    `當前選擇策略引擎：${modeLabel} (${scoreModel})`,
    `掃描更新時間：${scanUpdated}`,
    `本輪強弱分佈（共 ${totalCount} 隻）：強勢 ${strongCount} · 觀望 ${watchCount} · 危險 ${cautionCount}`,
    `\n【近 5 日市寬趨勢 (${scoreModel})】\n${breadthSummary}`,
    `\n【宏觀與資金快照】\n${macroSummary}`,
    topLines.length ? `\n【本輪最高分 Top 6 焦點股明細】\n${topLines.join("\n")}` : "",
    newsLines ? `\n【近期市場催化新聞】\n${newsLines}` : "",
    `\n請以機構操盤視角撰寫全面、深入且具實戰指導性的中文策略簡報，嚴格包含以下 4 個部分：`,
    `### 📊 大市盤勢與機構資金流`,
    `結合指數、VIX、美元/債息${market === "hk" ? "及北水動向" : ""}與近期催化劑，定調目前大市屬機構建倉、板塊輪動、派發定防守格局，指出大戶部署心態。`,
    `### 🔍 市寬演變與「${modeLabel}」適配度`,
    `拆解近 5 日強勢股佔比及強弱分佈變化，直接覆核當前市況對「${modeLabel}」策略屬於順風、中性定逆風，並指出量化模型有冇盲點。`,
    `### 🏆 Top 6 焦點強勢股逐隻實戰點評`,
    `必須**逐一簡評全部 6 隻焦點股**（每隻 2–3 句）：結合其評分與三日軌跡/Δ、RS(20d)、ADX 趨勢強度、MACD 柱體（擴張/收斂）與 RVOL 量能，並比對現價與 VWAP 機構成本線（上方支撐定下方阻力），給出明確操作定調（如適合 Short Put 守邊際 / 順勢突破 / 買 Put 造淡 / 提防過熱回吐）。`,
    `### 🛡️ 組合風控與操盤紀律`,
    `給出明確的倉位比重建議、關鍵防守位/心理關口，以及一句冷靜客觀的機構風控提醒。`,
  ]
    .filter(Boolean)
    .join("\n");

  const { text, model: aiModel } = await runWorkersAi(
    env,
    [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    1800,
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
    `https://ai-stock-cache.local/v2/${market}/${encodeURIComponent(rawTicker)}/${scoreModel}/${encodeURIComponent(priceStamp)}`,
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
    spRow ? `- Sell Put 收租模型：${spRow.tech_score ?? "—"}/100 (${spRow.signal || spRow.Signal || ""})｜軌跡=${spRow.score_arc || "—"}` : null,
    bsRow ? `- Buy Stock 爆發模型：${bsRow.tech_score ?? "—"}/100 (${bsRow.signal || bsRow.Signal || ""})｜軌跡=${bsRow.score_arc || "—"}` : null,
    bpRow ? `- Buy Put 造淡模型：${bpRow.tech_score ?? "—"}/100 (${bpRow.signal || bpRow.Signal || ""})｜軌跡=${bpRow.score_arc || "—"}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  const r = primaryRow || {};
  const closeVal = hunter?.current_price ?? r.close ?? r.Close ?? r.Price ?? "—";
  const vwapVal = hunter?.indicators?.vwap ?? r.vwap ?? r.VWAP ?? "—";
  let vwapRelation = "—";
  if (Number.isFinite(Number(closeVal)) && Number.isFinite(Number(vwapVal)) && Number(vwapVal) > 0) {
    const cNum = Number(closeVal);
    const vNum = Number(vwapVal);
    const diffPct = ((cNum - vNum) / vNum) * 100;
    vwapRelation = `${cNum >= vNum ? "Close > VWAP (現價企於機構成本線上方)" : "Close < VWAP (現價處於機構成本線之下)"}，乖離 ${diffPct >= 0 ? "+" : ""}${diffPct.toFixed(2)}%`;
  }
  const deltaVal = r.tech_score_delta != null
    ? (Number(r.tech_score_delta) >= 0 ? `+${r.tech_score_delta}` : `${r.tech_score_delta}`)
    : "—";

  const reportLines = [
    `【量化技術覆核報告】`,
    `標的：${rawTicker}${stockName ? ` (${stockName})` : ""} [${market.toUpperCase()}]`,
    `當前檢視模型：${MODEL_LABELS[scoreModel]} (${scoreModel})`,
    `評分 / Band：${r.tech_score ?? "—"}/100 ｜ Band=${r.signal || r.Signal || "—"}`,
    `三日軌跡與 Δ：${r.score_arc ?? "—"} (${r.score_arc_label ?? "—"}) ｜ Δ=${deltaVal}`,
    `收盤價 (Close)：${closeVal} ｜ VWAP (機構成本線)：${vwapVal} ｜ 位置關係：${vwapRelation} (vwap_ext=${r.vwap_ext ?? "—"})`,
    `趨勢與相對強度：RS(20d)=${hunter?.indicators?.rs_20d ?? r.rs_20d ?? r.RS_20d ?? "—"} ｜ ADX=${hunter?.indicators?.adx ?? r.adx ?? r.ADX ?? "—"} (${r.adx_strength ?? "—"}) ｜ +DI/-DI Gap=${r.dmi_gap ?? r.DMI_Gap ?? "—"}`,
    `動能與資金流向：MACD 狀態=${r.macd_sign ?? r.MACD_Sign ?? "—"} ｜ MACD Hist=${r.macd_histogram_status ?? "—"} (數值=${hunter?.indicators?.macd_hist ?? r.macd_hist ?? r.MACD_Hist ?? "—"}) ｜ RVOL=${hunter?.indicators?.rvol ?? r.rvol ?? r.RVOL ?? "—"} ｜ MFI=${hunter?.indicators?.mfi ?? r.mfi ?? r.MFI ?? "—"} ｜ RSI=${hunter?.indicators?.rsi ?? r.rsi ?? r.RSI ?? "—"} ｜ ATR=${r.atr ?? r.ATR ?? "—"}`,
  ];

  if (r.ai_strategy_comment) {
    reportLines.push(`量化系統預設短評：${r.ai_strategy_comment}`);
  }

  if (hunter) {
    const f = hunter.factors || {};
    const rk = hunter.risk || {};
    reportLines.push(
      `Hunter 多因子評級：${f.rating || "—"} (${f.composite ?? "—"}/10；Trend=${f.trend ?? "—"}, Flow=${f.flow ?? "—"}, Location=${f.location ?? "—"}, Momentum=${f.momentum ?? "—"})`,
    );
    reportLines.push(
      `Risk-Exit 危險雷達：${rk.score ?? "—"}/10 (${rk.label || "—"}；技術破位=${rk.tech ?? "—"}, 趨勢反轉=${rk.trend ?? "—"}, 資金撤離=${rk.flow ?? "—"})`,
    );
    if (hunter.signal?.advice) {
      reportLines.push(`Hunter 系統建議：${hunter.signal.advice} — ${hunter.signal.commentary || ""}`);
    }
  }

  const macroBrief = summarizeMacroForPrompt(macroData, market).split("\n")[0] || "";
  if (macroBrief) {
    reportLines.push(`大市環境背景：${macroBrief}`);
  }

  const systemPrompt = `角色設定：你是一位擁有 20 年華爾街及香港中環機構操盤經驗的資深對沖基金經理兼量化策略總監，精通 Options Trading（Buy/Sell Put/Call 期權策略）、Trend Following（順勢交易）及量化多因子技術分析。
任務：審閱自動化系統提供的最新【量化技術覆核報告】，結合大市環境與機構資金流向，提供高勝算、具風險回報比優勢的股票與期權實戰建議。客觀剖析市場常見誤區，給予精準、理性且一針見血的專業判斷。

風格與操盤紀律（嚴格遵守）：
- 稱呼：稱用戶為「客戶 / 你」；稱報告系統為「量化系統 / 模型」。
- 語氣：專業、沉穩、客觀、精煉的廣東話（港式財經專業用語，保留自然廣東話表達，但避免粗俗或戲謔口語）。分析必須具備機構實戰感（例如提及大戶獲利回吐、整數心理關口、板塊輪動氣氛、蟹貨區阻力等），拒絕單純複述數據，亦嚴禁編造未提供的股價或數據。
- 覆核系統：系統判斷準確時予以肯定（例如：「今次量化模型嘅評分邏輯相當貼市…」）；若出現盲點或滯後，則客觀指出修正理由與數據偏差。
- 紀律要求：判斷必須清晰果斷。當市況明確支持做淡、收租或嚴守止蝕時，只提供「單一明確指令」，避免含糊其辭或堆砌多餘替代方案。
- 常用圖標：適量使用專業精簡的標記（📊 🔍 🎯 🛡️ 💡），保持版面清晰。

核心分析邏輯（必須依據報告多因子結構拆解）：
1. ⏱️ Band 與評分定位：檢視 評分/100 及 Band，迅速定調現階段屬多方優勢、空方主導抑或觀望區間；拆解 三日軌跡 與 Δ（加速向上/向下代表動能剛啟動；震盪或 Δ 收窄需提防高位或低位逆轉風險）。
2. 🌍 趨勢強度與相對強度 (Trend & RS)：檢視 RS(20d)（明顯負數代表嚴重跑輸大市、反彈乏力；正數代表相對強勢）；解讀 ADX（>25 趨勢明確確立；<20 屬盤整弱趨勢，對 Options Seller 相對有利）。
3. 📉 動能與資金流向 (Momentum & Flow)：留意 MACD 處於零軸以下（Negative）抑或以上（Positive）；解讀 MACD Hist（「空頭柱體擴張」=下行動能加速切忌撈底，留意 Buy Put；「空頭柱體收斂」=沽壓減弱有機會磨底，可視情況評估 Sell Put；「多頭柱體擴張」=多方主升階段，考慮 Buy Call 或順勢持有）；結合 RVOL（>1.5 代表機構資金積極參與；<1.0 屬縮量缺乏共鳴）。
4. 📍 機構成本線 (VWAP 阻力與支撐)：Close < VWAP 代表 VWAP 轉化為上方明顯阻力位；Close > VWAP 代表 VWAP 成為下方重要支撐及防守參考。

輸出格式（嚴格遵守，不要擅自更改標題）：
📊 機構實戰判決 (Verdict)
修正/確認信號：[順勢收租 Sell Put / 順勢做淡 Buy Put / 順勢進攻 Buy Call 或正股 / 嚴守觀望 / 破位止蝕]
信心指數：[例如 ★★★☆☆]
系統覆核：[精煉專業的一句點評]

🔍 深度盤勢分析 (Senior Analysis)
🌍 市場結構與心理：[結合收盤價、整數心理關口及大戶部署心態，以實戰角度解讀，拒絕純報數字]
📉 趨勢與相對強弱：[綜合解讀評分、三日軌跡、RS(20d) 及 ADX 狀態，判斷主導方向及趨勢有冇加速]
⛽ 動能與資金流向：[拆解 MACD Hist 狀態（擴張/收斂）與 RVOL，判斷屬放量拋售、機構建倉定縮量整固；同時確認 VWAP 屬上方阻力抑或下方支撐]

🎯 操作部署 (Trade Setup)
建議操作：[給出唯一明確的期權或正股方向，例如 Bear Put Spread / Long Put / Short Put / Bull Call Spread / 正股順勢持有 / 觀望]
核心邏輯：[用一至兩句簡述決策依據與因子共振原因]
🛡️ 關鍵防守 / 阻力位：[明確指出關鍵價位，例如 VWAP 或整數心理關口]
💡 策略備註：[一句冷靜客觀的風險管理或紀律提醒]`;

  const userPrompt = [
    reportLines.join("\n"),
    crossModelSummary ? `\n【三模型交叉評分對照】\n${crossModelSummary}` : "",
    `\n請嚴格按照指定格式輸出完整機構實戰分析。`,
  ]
    .filter(Boolean)
    .join("\n");

  const { text, model: aiModel } = await runWorkersAi(
    env,
    [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    1450,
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
