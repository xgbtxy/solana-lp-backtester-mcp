import {
  ATTRIBUTION,
  MEMO_PROGRAM_ID,
  READ_ONLY_DISCLAIMER,
  SERVICE_NAME,
  SERVICE_VERSION,
  SOLANA_MAINNET,
  SOLANA_USDC_MINT,
} from "../core/types.js";

export function prefersHtmlResponse(req: Request): boolean {
  const accept = (req.headers.get("accept") ?? "").toLowerCase();
  if (!accept) return false;
  if (accept.includes("application/json") && !accept.includes("text/html")) return false;
  return accept.includes("text/html");
}

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderQuantTerminalHtml(opts: {
  origin: string;
  priceUsdc: string;
  payTo: string;
}): string {
  const origin = escapeHtml(opts.origin);
  const priceUsdc = escapeHtml(opts.priceUsdc);
  const payTo = escapeHtml(opts.payTo);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Solana LP Position Planner &amp; Survivorship-Free DEX Backtester — ${escapeHtml(ATTRIBUTION)}</title>
  <style>
    :root {
      --bg: #080c14;
      --panel: #0e1524;
      --panel-alt: #131c30;
      --border: #1e2d4a;
      --text: #e6eefc;
      --muted: #8ea3c8;
      --emerald: #10e898;
      --cyan: #38bdf8;
      --amber: #f5b942;
      --coral: #ff5c77;
      --violet: #a78bfa;
      --mono: "JetBrains Mono", "Fira Code", Consolas, monospace;
      --sans: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: radial-gradient(circle at 15% 0%, #12203a 0%, var(--bg) 50%);
      color: var(--text);
      font-family: var(--sans);
      line-height: 1.5;
    }
    a { color: var(--cyan); text-decoration: none; }
    a:hover { text-decoration: underline; }
    .shell { max-width: 1240px; margin: 0 auto; padding: 20px 18px 48px; }
    .topbar {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      padding: 16px 20px;
      background: rgba(14, 21, 36, 0.92);
      border: 1px solid var(--border);
      border-radius: 12px;
      margin-bottom: 18px;
    }
    .brand h1 {
      margin: 0;
      font-size: 19px;
      font-weight: 700;
      letter-spacing: -0.01em;
    }
    .brand .sub {
      font-size: 12.5px;
      color: var(--muted);
      margin-top: 3px;
    }
    .cg-pill {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 6px 12px;
      border-radius: 999px;
      background: rgba(16, 232, 152, 0.12);
      border: 1px solid rgba(16, 232, 152, 0.45);
      color: var(--emerald);
      font-size: 12px;
      font-weight: 600;
    }
    .nav-pills {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-top: 8px;
    }
    .pill {
      font-family: var(--mono);
      font-size: 11.5px;
      padding: 4px 10px;
      border-radius: 6px;
      background: var(--panel-alt);
      border: 1px solid var(--border);
      color: var(--muted);
    }
    .tabs {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 16px;
    }
    .tab-btn {
      cursor: pointer;
      padding: 10px 16px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--panel);
      color: var(--muted);
      font-weight: 600;
      font-size: 13px;
      transition: all 0.15s ease;
    }
    .tab-btn.active {
      background: linear-gradient(135deg, rgba(16, 232, 152, 0.18), rgba(56, 189, 248, 0.16));
      border-color: var(--emerald);
      color: var(--text);
    }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 18px;
      margin-bottom: 16px;
    }
    .controls {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
      gap: 12px;
      align-items: end;
    }
    label {
      display: block;
      font-size: 11.5px;
      color: var(--muted);
      margin-bottom: 5px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    input, select {
      width: 100%;
      padding: 9px 11px;
      border-radius: 7px;
      border: 1px solid var(--border);
      background: #090e19;
      color: var(--text);
      font-family: var(--mono);
      font-size: 12.5px;
    }
    .presets {
      display: flex;
      flex-wrap: wrap;
      gap: 7px;
      margin-top: 12px;
    }
    .chip {
      cursor: pointer;
      font-family: var(--mono);
      font-size: 11.5px;
      padding: 5px 10px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--panel-alt);
      color: var(--text);
    }
    .chip:hover { border-color: var(--cyan); }
    .chip.warn { border-color: rgba(255, 92, 119, 0.55); color: #ff99aa; }
    .btn-run {
      cursor: pointer;
      padding: 10px 16px;
      border-radius: 7px;
      border: none;
      background: var(--emerald);
      color: #03150d;
      font-weight: 700;
      font-size: 13px;
    }
    .btn-run:hover { filter: brightness(1.08); }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(185px, 1fr));
      gap: 11px;
      margin-bottom: 16px;
    }
    .kpi {
      background: var(--panel-alt);
      border: 1px solid var(--border);
      border-radius: 9px;
      padding: 12px 14px;
    }
    .kpi .k { font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .kpi .v { font-family: var(--mono); font-size: 17px; font-weight: 700; margin-top: 4px; }
    .kpi .s { font-size: 11.5px; color: var(--muted); margin-top: 3px; }
    .pos { color: var(--emerald); }
    .neg { color: var(--coral); }
    .warn-txt { color: var(--amber); }
    table {
      width: 100%;
      border-collapse: collapse;
      font-family: var(--mono);
      font-size: 12px;
    }
    th, td {
      padding: 8px 10px;
      text-align: right;
      border-bottom: 1px solid rgba(30, 45, 74, 0.7);
    }
    th:first-child, td:first-child { text-align: left; }
    th {
      color: var(--muted);
      font-size: 11px;
      text-transform: uppercase;
      background: rgba(19, 28, 48, 0.65);
    }
    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 5px;
      font-size: 11px;
      font-weight: 700;
      font-family: var(--mono);
    }
    .b-safe { background: rgba(16, 232, 152, 0.16); color: var(--emerald); border: 1px solid rgba(16, 232, 152, 0.4); }
    .b-caution { background: rgba(245, 185, 66, 0.16); color: var(--amber); border: 1px solid rgba(245, 185, 66, 0.4); }
    .b-avoid { background: rgba(255, 92, 119, 0.16); color: var(--coral); border: 1px solid rgba(255, 92, 119, 0.4); }
    .prebox {
      background: #070b13;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px;
      font-family: var(--mono);
      font-size: 11.5px;
      overflow-x: auto;
      white-space: pre-wrap;
      word-break: break-all;
      color: #c6d7f5;
      max-height: 360px;
    }
    .hidden { display: none; }
    .footer {
      margin-top: 26px;
      padding-top: 14px;
      border-top: 1px solid var(--border);
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: 10px;
      font-size: 12px;
      color: var(--muted);
    }
  </style>
</head>
<body>
  <div class="shell">
    <header class="topbar">
      <div class="brand">
        <h1>Solana LP Position Planner &amp; Survivorship-Free DEX Backtester <span style="font-family:var(--mono);font-size:13px;color:var(--cyan)">v${SERVICE_VERSION}</span></h1>
        <div class="sub">Raydium · Orca · Meteora CLMM/AMM Impermanent Loss Stress Engine, Dynamic AMM Slippage Backtester, Solana Blinks v2 &amp; x402 USDC MCP</div>
        <div class="nav-pills">
          <a class="pill" href="/health" target="_blank">/health</a>
          <a class="pill" href="/.well-known/x402" target="_blank">/.well-known/x402</a>
          <a class="pill" href="/actions.json" target="_blank">/actions.json</a>
          <a class="pill" href="/openapi.json" target="_blank">/openapi.json</a>
          <a class="pill" href="/llms.txt" target="_blank">/llms.txt</a>
        </div>
      </div>
      <div>
        <a class="cg-pill" href="https://www.coingecko.com/en/api" target="_blank" rel="noopener noreferrer">
          <span>●</span> ${escapeHtml(ATTRIBUTION)}
        </a>
      </div>
    </header>

    <nav class="tabs">
      <button class="tab-btn active" data-tab="lp">1. LP Position Planner (/api/lp-plan)</button>
      <button class="tab-btn" data-tab="bt">2. Survivorship-Free Backtester (/api/backtest)</button>
      <button class="tab-btn" data-tab="blink">3. Cross-DEX Compare &amp; Solana Blink v2</button>
      <button class="tab-btn" data-tab="x402">4. x402 v2 USDC &amp; MCP Inspector</button>
    </nav>

    <!-- TAB 1: LP PLANNER -->
    <section id="tab-lp">
      <div class="card">
        <div class="controls">
          <div>
            <label>Solana Pool / Pair</label>
            <input id="lp-pool" value="raydium-sol-usdc" placeholder="Pool pubkey or SOL/USDC" />
          </div>
          <div>
            <label>Deposit Notional ($ USD)</label>
            <input id="lp-notional" type="number" value="2500" min="10" step="100" />
          </div>
          <div>
            <label>Range Band (+/- %)</label>
            <input id="lp-range" type="number" value="20" min="2" max="90" />
          </div>
          <div>
            <label>Horizon (Days)</label>
            <input id="lp-days" type="number" value="30" min="1" max="365" />
          </div>
          <div>
            <label>Data Mode</label>
            <select id="lp-mode">
              <option value="live">Live CoinGecko + Solana L1</option>
              <option value="demo">Deterministic Offline Fixture</option>
            </select>
          </div>
          <div>
            <button class="btn-run" id="btn-run-lp" type="button" style="width:100%">Compute LP Plan</button>
          </div>
        </div>
        <div class="presets">
          <button class="chip" type="button" onclick="setLpPreset('raydium-sol-usdc',20,'live')">Raydium CLMM SOL/USDC</button>
          <button class="chip" type="button" onclick="setLpPreset('orca-sol-usdc',20,'live')">Orca Whirlpool SOL/USDC</button>
          <button class="chip" type="button" onclick="setLpPreset('meteora-sol-usdc',15,'live')">Meteora DLMM SOL/USDC</button>
          <button class="chip" type="button" onclick="setLpPreset('raydium-amm-sol-usdc',25,'live')">Raydium AMM v4 SOL/USDC</button>
          <button class="chip warn" type="button" onclick="setLpPreset('deadmeme',15,'demo')">Thin/Rugged Trap (Demo)</button>
        </div>
      </div>
      <div id="lp-output" class="card">Click <b>Compute LP Plan</b> to evaluate Fee APR vs Concentrated Impermanent Loss &amp; -50%..+100% stress matrix.</div>
    </section>

    <!-- TAB 2: BACKTESTER -->
    <section id="tab-bt" class="hidden">
      <div class="card">
        <div class="controls">
          <div>
            <label>Solana Pool / Pair</label>
            <input id="bt-pool" value="raydium-sol-usdc" />
          </div>
          <div>
            <label>Rule Strategy</label>
            <select id="bt-strat">
              <option value="sma_cross">SMA Crossover (Fast 4 / Slow 10)</option>
              <option value="rsi_reversion">Wilder RSI Mean Reversion</option>
              <option value="momentum_breakout">Donchian Momentum Breakout</option>
            </select>
          </div>
          <div>
            <label>Timeframe</label>
            <select id="bt-tf">
              <option value="day">Daily Candles (1D)</option>
              <option value="hour">Hourly Candles (1H)</option>
            </select>
          </div>
          <div>
            <label>Candles</label>
            <input id="bt-limit" type="number" value="45" min="15" max="120" />
          </div>
          <div>
            <label>Initial Capital ($)</label>
            <input id="bt-cap" type="number" value="1000" min="10" step="100" />
          </div>
          <div>
            <label>Data Mode</label>
            <select id="bt-mode">
              <option value="live">Live CoinGecko OHLCV</option>
              <option value="demo">Offline Fixture</option>
            </select>
          </div>
          <div>
            <button class="btn-run" id="btn-run-bt" type="button" style="width:100%">Run DEX Backtest</button>
          </div>
        </div>
        <div class="presets">
          <button class="chip" type="button" onclick="setBtPreset('raydium-sol-usdc','sma_cross',1000,'live')">Liquid: Raydium SOL/USDC ($1K)</button>
          <button class="chip" type="button" onclick="setBtPreset('orca-sol-usdc','momentum_breakout',5000,'live')">Orca SOL/USDC Breakout ($5K)</button>
          <button class="chip warn" type="button" onclick="setBtPreset('HCJQeigNKtXYAhtaTUnBQVdhePZcJ923xT1yijvhFVad','rsi_reversion',1000,'live')">Live Distressed Micro-Cap Pool</button>
          <button class="chip warn" type="button" onclick="setBtPreset('deadmeme','rsi_reversion',1000,'demo')">Survivorship-Bias Rug Fixture ($1.85K TVL)</button>
        </div>
      </div>
      <div id="bt-output" class="card">Select a pool and click <b>Run DEX Backtest</b> to compare Gross Paper Return vs Net AMM Return after pool fees and dynamic slippage.</div>
    </section>

    <!-- TAB 3: COMPARE & BLINK -->
    <section id="tab-blink" class="hidden">
      <div class="card">
        <h3 style="margin-top:0">Solana Actions / Blinks v2 — Unsigned Memo v2 LP Audit Proof</h3>
        <div class="controls">
          <div>
            <label>Pool Query</label>
            <input id="bl-pool" value="raydium-sol-usdc" />
          </div>
          <div>
            <label>Solana Wallet FeePayer (Public Key)</label>
            <input id="bl-payer" value="${payTo}" placeholder="Base58 32-byte pubkey" />
          </div>
          <div>
            <label>Mode</label>
            <select id="bl-mode">
              <option value="live">Live Mainnet Blockhash</option>
              <option value="demo">Offline Fixture</option>
            </select>
          </div>
          <div>
            <button class="btn-run" id="btn-run-blink" type="button" style="width:100%">Build Unsigned Memo v2 Tx</button>
          </div>
        </div>
      </div>
      <div id="blink-output" class="card">Builds an unsigned Base64 Solana Legacy Transaction anchoring the LP Audit SHA-256 digest to <code>${MEMO_PROGRAM_ID}</code>.</div>
    </section>

    <!-- TAB 4: x402 & MCP -->
    <section id="tab-x402" class="hidden">
      <div class="card">
        <h3 style="margin-top:0">x402 v2 Solana Mainnet USDC Paywall &amp; Streamable HTTP MCP</h3>
        <p style="font-size:13px;color:var(--muted)">
          Network: <code>${SOLANA_MAINNET}</code> · Asset: <code>${SOLANA_USDC_MINT}</code> · Price: <b>$${priceUsdc} USDC</b> · Recipient: <code>${payTo}</code>
        </p>
        <div class="presets" style="margin-bottom:14px">
          <button class="btn-run" type="button" onclick="probe402('/premium/lp-plan?pool=raydium-sol-usdc')">Test HTTP 402 (/premium/lp-plan)</button>
          <button class="chip" type="button" onclick="probeMcpList()">Test POST /mcp (tools/list)</button>
          <button class="chip" type="button" onclick="probeMcpCall()">Test POST /mcp (compare_solana_pools)</button>
        </div>
        <div id="x402-output" class="prebox">Click a probe button above to inspect live x402 v2 PAYMENT-REQUIRED headers or Streamable HTTP MCP JSON-RPC responses.</div>
        <h4>MCP Client Config (Claude Desktop / Cursor / Glama)</h4>
        <div class="prebox">{
  "mcpServers": {
    "${SERVICE_NAME}": {
      "type": "streamable-http",
      "url": "${origin}/mcp"
    }
  }
}</div>
      </div>
    </section>

    <footer class="footer">
      <div>
        <strong><a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener noreferrer">${escapeHtml(ATTRIBUTION)}</a></strong>
        · ${escapeHtml(READ_ONLY_DISCLAIMER)}
      </div>
      <div>Solana Memo v2: <code>${MEMO_PROGRAM_ID}</code></div>
    </footer>
  </div>

  <script>
    const esc = (v) => String(v ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
    const usd = (n) => '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const pct = (n) => (Number(n || 0) >= 0 ? '+' : '') + Number(n || 0).toFixed(2) + '%';
    const badge = (v) => {
      const cls = v === 'SAFE' ? 'b-safe' : v === 'CAUTION' ? 'b-caution' : 'b-avoid';
      return '<span class="badge ' + cls + '">' + esc(v) + '</span>';
    };

    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        const target = btn.getAttribute('data-tab');
        ['lp','bt','blink','x402'].forEach((id) => {
          document.getElementById('tab-' + id).classList.toggle('hidden', id !== target);
        });
      });
    });

    window.setLpPreset = (pool, range, mode) => {
      document.getElementById('lp-pool').value = pool;
      document.getElementById('lp-range').value = range;
      document.getElementById('lp-mode').value = mode;
      runLp();
    };

    window.setBtPreset = (pool, strat, cap, mode) => {
      document.getElementById('bt-pool').value = pool;
      document.getElementById('bt-strat').value = strat;
      document.getElementById('bt-cap').value = cap;
      document.getElementById('bt-mode').value = mode;
      runBt();
    };

    async function runLp() {
      const out = document.getElementById('lp-output');
      out.innerHTML = 'Fetching CoinGecko Onchain pool, historical OHLCV &amp; Solana L1 account telemetry...';
      const pool = document.getElementById('lp-pool').value.trim();
      const notional = Number(document.getElementById('lp-notional').value || 2500);
      const rangePct = Number(document.getElementById('lp-range').value || 20);
      const horizonDays = Number(document.getElementById('lp-days').value || 30);
      const demo = document.getElementById('lp-mode').value === 'demo' ? '&demo=1' : '';
      try {
        const res = await fetch('/api/lp-plan?pool=' + encodeURIComponent(pool) + '&notionalUsd=' + notional + '&rangePct=' + rangePct + '&horizonDays=' + horizonDays + demo);
        const d = await res.json();
        if (!res.ok) { out.innerHTML = '<span class="neg">Error: ' + esc(d.error || res.status) + '</span>'; return; }
        const yr = d.yieldAndRisk;
        const pos = d.position;
        let html = '<div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:12px">';
        html += '<div><strong style="font-size:16px">' + esc(d.pool.name) + '</strong> · <span style="color:var(--cyan)">' + esc(d.pool.dexName) + '</span> <code style="font-size:11.5px;color:var(--muted)">' + esc(d.pool.address) + '</code></div>';
        html += '<div>' + badge(yr.verdict) + '</div></div>';

        html += '<div class="kpi-grid">';
        html += '<div class="kpi"><div class="k">Spot &amp; Active Band</div><div class="v">$' + esc(pos.currentPriceUsd) + '</div><div class="s">[$' + esc(pos.pMin) + ' — $' + esc(pos.pMax) + '] (' + esc(pos.capitalEfficiencyMultiplier) + 'x eff)</div></div>';
        html += '<div class="kpi"><div class="k">Pool TVL &amp; 24h Vol</div><div class="v">' + usd(d.pool.reserveUsd) + '</div><div class="s">24h Vol: ' + usd(d.pool.volume24hUsd) + '</div></div>';
        html += '<div class="kpi"><div class="k">Expected Active Fee APR</div><div class="v pos">' + yr.expectedActiveFeeAprPct.toFixed(2) + '%</div><div class="s">Pool 24h APR: ' + yr.poolWideFeeApr24hPct.toFixed(2) + '% (' + yr.feeRateBps + ' bps · ' + esc(d.pool.feeTierSource) + ')</div></div>';
        html += '<div class="kpi"><div class="k">' + pos.horizonDays + 'd Fee Projection</div><div class="v pos">' + usd(yr.projectedFeeEarnedUsd) + '</div><div class="s">Break-even @1σ: ' + (yr.breakEvenDaysAt1Sigma !== null ? yr.breakEvenDaysAt1Sigma + 'd' : 'n/a') + '</div></div>';
        html += '<div class="kpi"><div class="k">Realized Vol &amp; In-Range</div><div class="v">' + yr.annualizedVolatilityPct.toFixed(1) + '%</div><div class="s">Time-in-range: ' + yr.empiricalTimeInRangePct + '% (' + yr.outOfRangeRiskLevel + ')</div></div>';
        html += '<div class="kpi"><div class="k">Solana Mainnet L1</div><div class="v">' + (d.solanaL1.verified ? '<span class="pos">VERIFIED</span>' : '<span class="warn-txt">UNVERIFIED</span>') + '</div><div class="s">Slot: ' + esc(d.solanaL1.slot ?? 'n/a') + ' · ' + esc(d.solanaL1.poolOwnerLabel || d.pool.dataSource) + '</div></div>';
        html += '</div>';

        if (yr.riskFlags && yr.riskFlags.length) {
          html += '<div style="margin-bottom:14px">';
          yr.riskFlags.forEach((f) => {
            const c = f.severity === 'CRITICAL' ? 'var(--coral)' : f.severity === 'WARN' ? 'var(--amber)' : 'var(--cyan)';
            html += '<div style="font-size:12px;padding:6px 10px;margin-bottom:5px;border-left:3px solid ' + c + ';background:rgba(255,255,255,0.03)"><b>[' + esc(f.code) + ']</b> ' + esc(f.message) + '</div>';
          });
          html += '</div>';
        }

        html += '<h4 style="margin:10px 0 8px">Price Shock Stress Matrix (-50% to +100% · ' + pos.horizonDays + 'd Horizon)</h4>';
        html += '<div style="overflow-x:auto"><table><thead><tr><th>Shock</th><th>Price ($)</th><th>Status</th><th>V2 IL</th><th>CLMM IL</th><th>Fee Earned</th><th>LP Value</th><th>HODL Value</th><th>Net (Fee - IL)</th></tr></thead><tbody>';
        d.stressMatrix.forEach((r) => {
          const netCls = r.netVsHoldUsd >= 0 ? 'pos' : 'neg';
          html += '<tr><td><b>' + (r.shockPct >= 0 ? '+' : '') + r.shockPct + '%</b></td><td>$' + esc(r.shockedPriceUsd) + '</td><td>' + esc(r.rangePosition) + '</td><td class="neg">' + r.v2ImpermanentLossPct.toFixed(2) + '%</td><td class="neg">' + r.clmmImpermanentLossPct.toFixed(2) + '%</td><td class="pos">' + usd(r.projectedFeeEarnedUsd) + '</td><td>' + usd(r.clmmPositionValueUsd) + '</td><td>' + usd(r.holdValueUsd) + '</td><td class="' + netCls + '"><b>' + (r.netVsHoldUsd >= 0 ? '+' : '') + usd(r.netVsHoldUsd) + ' (' + pct(r.netYieldVsHoldPct) + ')</b></td></tr>';
        });
        html += '</tbody></table></div>';
        html += '<div style="margin-top:12px;font-size:11.5px;color:var(--muted)">Recommended 1.5σ Range: <code>[$' + esc(yr.recommendedRangeUsd.pMin) + ', $' + esc(yr.recommendedRangeUsd.pMax) + ']</code> · SHA-256 Digest: <code>' + esc(d.decisionDigest) + '</code> · ' + esc(d.attribution) + '</div>';
        out.innerHTML = html;
      } catch (e) {
        out.innerHTML = '<span class="neg">Request failed: ' + esc(e.message || e) + '</span>';
      }
    }

    function renderEquitySvg(curve) {
      if (!curve || curve.length < 2) return '';
      const w = 780, h = 180, pad = 18;
      const vals = curve.flatMap((p) => [p.grossEquityUsd, p.netEquityUsd, p.buyHoldEquityUsd]);
      const minV = Math.min(...vals) * 0.985;
      const maxV = Math.max(...vals) * 1.015 || 1;
      const span = Math.max(1e-6, maxV - minV);
      const pt = (key) => curve.map((p, i) => {
        const x = pad + (i / (curve.length - 1)) * (w - pad * 2);
        const y = h - pad - ((p[key] - minV) / span) * (h - pad * 2);
        return x.toFixed(1) + ',' + y.toFixed(1);
      }).join(' ');
      return '<svg viewBox="0 0 ' + w + ' ' + h + '" style="width:100%;height:185px;background:#070b13;border:1px solid var(--border);border-radius:8px;margin-bottom:12px">' +
        '<polyline fill="none" stroke="#64748b" stroke-width="1.5" points="' + pt('buyHoldEquityUsd') + '"/>' +
        '<polyline fill="none" stroke="#38bdf8" stroke-width="2" stroke-dasharray="5,4" points="' + pt('grossEquityUsd') + '"/>' +
        '<polyline fill="none" stroke="#10e898" stroke-width="2.4" points="' + pt('netEquityUsd') + '"/>' +
        '<text x="24" y="20" fill="#10e898" font-size="11" font-family="monospace">━ Net AMM Equity (Fee + Dynamic Slippage)</text>' +
        '<text x="320" y="20" fill="#38bdf8" font-size="11" font-family="monospace">┅ Gross Paper Equity (0 Friction)</text>' +
        '<text x="580" y="20" fill="#94a3b8" font-size="11" font-family="monospace">━ Buy &amp; Hold</text>' +
      '</svg>';
    }

    async function runBt() {
      const out = document.getElementById('bt-output');
      out.innerHTML = 'Running survivorship-bias-free OHLCV simulation with dynamic x*y=k AMM slippage...';
      const pool = document.getElementById('bt-pool').value.trim();
      const strategy = document.getElementById('bt-strat').value;
      const timeframe = document.getElementById('bt-tf').value;
      const limit = Number(document.getElementById('bt-limit').value || 45);
      const cap = Number(document.getElementById('bt-cap').value || 1000);
      const demo = document.getElementById('bt-mode').value === 'demo' ? '&demo=1' : '';
      try {
        const res = await fetch('/api/backtest?pool=' + encodeURIComponent(pool) + '&strategy=' + strategy + '&timeframe=' + timeframe + '&limit=' + limit + '&initialCapitalUsd=' + cap + demo);
        const d = await res.json();
        if (!res.ok) { out.innerHTML = '<span class="neg">Error: ' + esc(d.error || res.status) + '</span>'; return; }
        const m = d.metrics;
        const mort = d.mortality;
        const mortBadge = mort.classification === 'HEALTHY_LIQUID' ? 'b-safe' : mort.classification === 'THIN_LONGTAIL' ? 'b-caution' : 'b-avoid';
        let html = '<div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:12px">';
        html += '<div><strong style="font-size:16px">' + esc(d.pool.name) + '</strong> · ' + esc(d.pool.dexName) + ' · Strategy: <code>' + esc(d.strategy.id) + '</code> (' + d.strategy.candlesCount + ' ' + d.strategy.timeframe + ' bars)</div>';
        html += '<div><span class="badge ' + mortBadge + '">' + esc(mort.classification) + '</span></div></div>';

        html += '<div class="kpi-grid">';
        html += '<div class="kpi"><div class="k">Gross Paper Return</div><div class="v ' + (m.grossReturnPct >= 0 ? 'pos' : 'neg') + '">' + pct(m.grossReturnPct) + '</div><div class="s">Final: ' + usd(m.grossFinalEquityUsd) + '</div></div>';
        html += '<div class="kpi"><div class="k">Net Realized Return</div><div class="v ' + (m.netReturnPct >= 0 ? 'pos' : 'neg') + '">' + pct(m.netReturnPct) + '</div><div class="s">Final: ' + usd(m.netFinalEquityUsd) + ' (B&amp;H: ' + pct(m.buyHoldReturnPct) + ')</div></div>';
        html += '<div class="kpi"><div class="k">AMM Friction Drag</div><div class="v warn-txt">-' + m.executionDragPct.toFixed(2) + '%</div><div class="s">Fees: ' + usd(m.totalFeesPaidUsd) + ' · Slip: ' + usd(m.totalSlippagePaidUsd) + '</div></div>';
        html += '<div class="kpi"><div class="k">Max Drawdown (Net)</div><div class="v neg">-' + m.maxDrawdownNetPct.toFixed(2) + '%</div><div class="s">Gross DD: -' + m.maxDrawdownGrossPct.toFixed(2) + '% · Sharpe: ' + m.annualizedSharpeNet + '</div></div>';
        html += '<div class="kpi"><div class="k">Trades &amp; Win Rate</div><div class="v">' + m.totalTrades + ' (' + m.winRatePct + '%)</div><div class="s">Break-even hold: ' + (m.breakEvenHorizonCandles !== null ? m.breakEvenHorizonCandles + ' bars' : 'n/a') + '</div></div>';
        html += '<div class="kpi"><div class="k">Pool Depth &amp; Safe Clip</div><div class="v">' + usd(d.pool.reserveUsd) + '</div><div class="s">&lt;2% Slip Clip: ' + usd(m.maxSafeTradeUsdUnder2PctSlippage) + '</div></div>';
        html += '</div>';

        if (mort.warnings && mort.warnings.length) {
          mort.warnings.forEach((w) => {
            html += '<div style="font-size:12px;padding:7px 10px;margin-bottom:8px;border-left:3px solid var(--coral);background:rgba(255,92,119,0.08)">' + esc(w) + '</div>';
          });
        }

        html += renderEquitySvg(d.equityCurve);

        html += '<h4 style="margin:8px 0">Trade-by-Trade Execution Ledger (Zero-Lookahead Next-Bar Open Fills)</h4>';
        if (!d.trades.length) {
          html += '<div style="font-size:12.5px;color:var(--muted)">No round-trip signals triggered in this candle window.</div>';
        } else {
          html += '<div style="overflow-x:auto"><table><thead><tr><th>#</th><th>Entry Price</th><th>Exit Price</th><th>Bars</th><th>Entry Fee+Slip</th><th>Exit Fee+Slip</th><th>Gross PnL</th><th>Net PnL</th><th>Exit Reason</th></tr></thead><tbody>';
          d.trades.forEach((t) => {
            html += '<tr><td>' + t.tradeIndex + '</td><td>$' + esc(t.entryPrice) + '</td><td>$' + esc(t.exitPrice) + '</td><td>' + t.holdingCandles + '</td><td>$' + (t.entryFeeUsd + t.entrySlippageUsd).toFixed(2) + ' (' + t.entrySlippageBps + ' bps)</td><td>$' + (t.exitFeeUsd + t.exitSlippageUsd).toFixed(2) + ' (' + t.exitSlippageBps + ' bps)</td><td class="' + (t.grossPnlPct >= 0 ? 'pos' : 'neg') + '">' + pct(t.grossPnlPct) + '</td><td class="' + (t.netPnlPct >= 0 ? 'pos' : 'neg') + '"><b>' + pct(t.netPnlPct) + '</b></td><td>' + esc(t.exitReason) + '</td></tr>';
          });
          html += '</tbody></table></div>';
        }
        html += '<div style="margin-top:12px;font-size:11.5px;color:var(--muted)">SHA-256 Digest: <code>' + esc(d.decisionDigest) + '</code> · ' + esc(d.attribution) + '</div>';
        out.innerHTML = html;
      } catch (e) {
        out.innerHTML = '<span class="neg">Backtest failed: ' + esc(e.message || e) + '</span>';
      }
    }

    async function runBlink() {
      const out = document.getElementById('blink-output');
      out.innerHTML = 'Building unsigned Solana Memo v2 LP Audit transaction...';
      const pool = document.getElementById('bl-pool').value.trim();
      const account = document.getElementById('bl-payer').value.trim();
      const demo = document.getElementById('bl-mode').value === 'demo' ? '&demo=1' : '';
      const actUrl = '/api/actions/lp-audit?pool=' + encodeURIComponent(pool) + demo;
      try {
        const [getRes, postRes] = await Promise.all([
          fetch(actUrl),
          fetch(actUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account }) })
        ]);
        const card = await getRes.json();
        const tx = await postRes.json();
        const dial = 'https://dial.to/?action=' + encodeURIComponent('solana-action:' + location.origin + actUrl);
        let html = '<div style="margin-bottom:10px"><b>Action Card Title:</b> ' + esc(card.title || card.message) + ' · <a href="' + esc(dial) + '" target="_blank" rel="noopener">Open in dial.to Blink Inspector</a></div>';
        html += '<div class="prebox">' + esc(JSON.stringify({ actionGetCard: card, actionPostTx: tx }, null, 2)) + '</div>';
        out.innerHTML = html;
      } catch (e) {
        out.innerHTML = '<span class="neg">' + esc(e.message || e) + '</span>';
      }
    }

    window.probe402 = async (path) => {
      const box = document.getElementById('x402-output');
      box.textContent = 'GET ' + path + ' ...';
      const r = await fetch(path);
      const hdr = r.headers.get('PAYMENT-REQUIRED') || '';
      let decoded = null;
      try { decoded = JSON.parse(atob(hdr)); } catch {}
      box.textContent = 'HTTP ' + r.status + '\\nPAYMENT-REQUIRED (decoded):\\n' + JSON.stringify(decoded, null, 2) + '\\n\\nResponse Body:\\n' + JSON.stringify(await r.json(), null, 2);
    };

    window.probeMcpList = async () => {
      const box = document.getElementById('x402-output');
      box.textContent = 'POST /mcp (tools/list) ...';
      const r = await fetch('/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
      });
      box.textContent = 'HTTP ' + r.status + '\\n' + JSON.stringify(await r.json(), null, 2);
    };

    window.probeMcpCall = async () => {
      const box = document.getElementById('x402-output');
      box.textContent = 'POST /mcp (tools/call compare_solana_pools) ...';
      const r = await fetch('/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'compare_solana_pools', arguments: { demo: true } } })
      });
      box.textContent = 'HTTP ' + r.status + '\\n' + JSON.stringify(await r.json(), null, 2);
    };

    document.getElementById('btn-run-lp').addEventListener('click', runLp);
    document.getElementById('btn-run-bt').addEventListener('click', runBt);
    document.getElementById('btn-run-blink').addEventListener('click', runBlink);
    runLp();
  </script>
</body>
</html>`;
}
