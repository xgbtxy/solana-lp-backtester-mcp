# Demo Script (< 90s) — Solana LP Position Planner & Survivorship-Bias-Free DEX Backtester MCP

- **Live Terminal**: https://solana-lp-backtester-mcp.yan8925298.workers.dev
- **Repository**: https://github.com/xgbtxy/solana-lp-backtester-mcp
- **Data Attribution**: Data powered by CoinGecko API

---

## Scene 1 (0:00 – 0:25) — Concentrated Liquidity LP Position Planner (`/api/lp-plan`)
1. Open the live Quant Terminal (`https://solana-lp-backtester-mcp.yan8925298.workers.dev`).
2. Keep **Tab 1: LP Position Planner (`/api/lp-plan`)** selected with `raydium-sol-usdc`, `$2,500` deposit notional, `±20%` range, `30` days, and **Live CoinGecko + Solana L1** mode.
3. Click **Compute LP Plan** to fetch live CoinGecko Onchain pool metrics + OHLCV candles, Raydium v3 fee tier (`4 bps`, `16%` protocol cut), and Solana Mainnet `getMultipleAccounts` L1 proof.
4. Highlight:
   - Exact CLMM initial asset split (`baseWeightPct` / `quoteWeightPct`), capital efficiency multiplier, and empirical historical OHLCV time-in-range overlap.
   - The **9-point `-50%` to `+100%` Price Shock Stress Matrix** showing V2 IL vs CLMM IL, Fee Earned, and Net Yield (`Fee - |IL|`), plus the SHA-256 `decisionDigest`.

## Scene 2 (0:25 – 0:55) — Survivorship-Bias-Free DEX Backtester (`/api/backtest`)
1. Switch to **Tab 2: Survivorship-Free Backtester (`/api/backtest`)**.
2. Click the **Survivorship-Bias Rug Fixture (`$1.85K` TVL)** preset (or run live `raydium-sol-usdc` first, then `deadmeme`) and click **Run DEX Backtest**.
3. Highlight:
   - Causal `next_bar_open_zero_lookahead` execution on historical CoinGecko OHLCV candles.
   - How **Gross Paper Return** vs **Net AMM Return** diverges dramatically on thin/decayed pools once pool swap fees and dynamic constant-product (`x * y = k`) price impact are deducted per fill, triggering `ZOMBIE_OR_RUGGED` mortality diagnostics and `maxSafeTradeUsdUnder2PctSlippage`.

## Scene 3 (0:55 – 1:25) — Solana Blinks v2 Memo Proof, x402 v2 USDC & Streamable HTTP MCP
1. Switch to **Tab 3: Cross-DEX Compare & Solana Blink v2** and click **Build Unsigned Memo v2 Tx** to generate an unsigned Base64 Solana Legacy Transaction anchoring the SHA-256 LP audit digest via SPL Memo v2 (`MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`) with zero server private keys.
2. Switch to **Tab 4: x402 v2 USDC & MCP Inspector** and run **Test HTTP 402 (`/premium/lp-plan`)** and **Test POST `/mcp` (`tools/list`)**, demonstrating fail-closed Solana Mainnet USDC (`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`) `PAYMENT-REQUIRED` headers and the 4 registered MCP tools (`plan_solana_lp`, `backtest_dex_strategy`, `compare_solana_pools`, `get_lp_audit_blink`).
