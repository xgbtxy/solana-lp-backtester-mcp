# Solana LP Position Planner & Survivorship-Bias-Free DEX Backtester MCP (`v0.1.0`)

> **[Data powered by CoinGecko API](https://www.coingecko.com/en/api)** · Live Cloudflare Workers Quant Terminal, Streamable HTTP MCP Server, Solana Actions / Blinks v2 & x402 v2 Solana Mainnet USDC Engine

- **Live Quant Terminal & API**: `https://solana-lp-backtester-mcp.yan8925298.workers.dev`
- **Streamable HTTP MCP**: `POST https://solana-lp-backtester-mcp.yan8925298.workers.dev/mcp`
- **Solana Actions / Blinks v2**: `GET https://solana-lp-backtester-mcp.yan8925298.workers.dev/actions.json` & `GET/POST /api/actions/lp-audit`
- **x402 v2 Solana USDC Discovery**: `GET https://solana-lp-backtester-mcp.yan8925298.workers.dev/.well-known/x402`

---

## Why This Exists ("Are the Numbers Right, and Is the Risk Handled?")

Retail LP calculators and naive crypto backtesters systematically overstate yields in two fatal ways:
1. **Concentrated Liquidity (CLMM) APR Illusion**: Projecting 24h swap fees multiplied by raw tick concentration without accounting for protocol fee cuts, existing pool concentration, empirical time-in-range, or asymmetric out-of-range Impermanent Loss (`IL`).
2. **Survivorship & Zero-Slippage Backtest Bias**: Simulating technical indicators (`SMA`, `RSI`, `Breakout`) only on surviving liquid tokens with zero swap fees and zero AMM price impact—turning dead-cat bounces on `$1,800` reserve pools into fake paper profits.

`solana-lp-backtester-mcp` solves both problems directly on real historical and real-time Solana DEX pools (**Raydium CLMM / AMM v4**, **Orca Whirlpools**, **Meteora DLMM**) powered by the **[CoinGecko Onchain API](https://www.coingecko.com/en/api)** and live **Solana Mainnet-Beta L1 JSON-RPC**.

---

## Quantitative Core & Mathematical Specification

### Module A — Raydium / Orca / Meteora LP Position Planner (`GET/POST /api/lp-plan`)
- **Exact Constant-Product (`x * y = k`) Impermanent Loss**:
  $$\text{IL}_{v2}(r) = \frac{2\sqrt{r}}{1 + r} - 1 \le 0, \quad r = \frac{P_1}{P_0}$$
- **Exact Concentrated-Liquidity (`[pMin, pMax]`) Piecewise Valuation**:
  - Below range ($P \le P_a$): $x = L\left(\frac{1}{\sqrt{P_a}} - \frac{1}{\sqrt{P_b}}\right), \; y = 0$
  - In range ($P_a < P < P_b$): $x = L\left(\frac{1}{\sqrt{P}} - \frac{1}{\sqrt{P_b}}\right), \; y = L\left(\sqrt{P} - \sqrt{P_a}\right)$
  - Above range ($P \ge P_b$): $x = 0, \; y = L\left(\sqrt{P_b} - \sqrt{P_a}\right)$
  - Exact CLMM IL against holding the initial $(x_0, y_0)$ deposit basket: $\text{IL}_{\text{CLMM}}(P_1) = \frac{V_{\text{LP}}(P_1)}{x_0 P_1 + y_0} - 1$.
- **Protocol-Fee & Active-Range Adjusted Fee APR**:
  - Cross-verifies CoinGecko Onchain `pool_fee_percentage`, `volume_usd.h24`, `reserve_in_usd`, and multi-day OHLCV volume against native Raydium v3, Orca v2, and Meteora DLMM fee tiers and protocol fee cuts (`12%–16%`).
  - Dampens single-day wash-volume spikes against multi-day OHLCV average volume and discounts projected fees by empirical historical OHLCV time-in-range overlap and directional shock range-exit traversal.
- **`-50%` to `+100%` Price Shock Stress Matrix**:
  - 9-point shock grid (`-50%, -35%, -20%, -10%, 0%, +10%, +25%, +50%, +100%`) comparing V2 IL, CLMM IL, active fee capture, LP USD value, HODL USD value, and `Net Yield (Fee - |IL|)`.

### Module B — Survivorship-Bias-Free DEX Backtester (`GET/POST /api/backtest`)
- **Zero-Lookahead Execution (`next_bar_open_zero_lookahead`)**:
  - Signals (`sma_cross`, `rsi_reversion`, `momentum_breakout`) are computed strictly from causal closes `[0..t]` and filled at bar `t + 1` open.
- **Exact Value-Conserving `x * y = k` AMM Execution Friction**:
  - Every entry and exit deducts both pool swap fee $f$ and dynamic AMM price impact against real pool half-reserve $R_q = \text{reserveUsd} / 2$:
    $$\text{afterFee} = Q_{\text{in}}(1 - f), \quad \text{slippage} = \text{afterFee} \cdot \frac{\text{afterFee}}{R_q + \text{afterFee}}, \quad Q_{\text{out}} = \text{afterFee} - \text{slippage}$$
  - Exact conservation on every trade: `inputUsd === feeUsd + slippageUsd + netOutputUsd`.
- **Pool Mortality & Survivorship Diagnostics**:
  - Classifies pools into `HEALTHY_LIQUID`, `THIN_LONGTAIL`, `DISTRESSED_DECAYED`, or `ZOMBIE_OR_RUGGED`, exposing how `$1,000` clips on decayed pools suffer `>50%` AMM slippage drag even when paper Gross Returns appear positive.

### Module C — Live Solana L1 + Actions / Blinks v2 + Fail-Closed x402 USDC + MCP
- **Solana Mainnet L1 Account Proof**: `getMultipleAccounts` verifies pool account existence, lamports, and DEX owner program (`Raydium CLMM`, `Raydium AMM v4`, `Orca Whirlpool`, `Meteora DLMM`) alongside base/quote SPL mints and live slot.
- **Solana Actions / Blinks v2**: `/actions.json` + `GET/POST /api/actions/lp-audit` serializes an **unsigned Base64 Solana Legacy Transaction** anchoring the SHA-256 LP audit digest via **Solana Memo v2** (`MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`) with zero server private keys.
- **Fail-Closed x402 v2 Solana USDC**: `/premium/lp-plan` & `/premium/backtest` enforce `HTTP 402 Payment Required` (`solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`, USDC `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`), strict pre-facilitator input validation, fail-closed `/verify` + `/settle`, and zero settlement on upstream errors.
- **Streamable HTTP MCP (`POST /mcp`)**: Exposes `plan_solana_lp`, `backtest_dex_strategy`, `compare_solana_pools`, and `get_lp_audit_blink`.

---

## How CoinGecko API is Used

`solana-lp-backtester-mcp` uses **[CoinGecko Onchain API](https://www.coingecko.com/en/api)** (`pro-api.coingecko.com/api/v3/onchain` when `COINGECKO_API_KEY` is configured, with automatic fallback to public `api.coingecko.com/api/v3/onchain` and GeckoTerminal v2) as the primary market-data backbone across all LP planning, comparison, and historical backtesting workflows:
- **Pool Discovery & Screening (`/onchain/pools/megafilter`, `/networks/solana/pools`)**: Ranks Solana Raydium, Orca, and Meteora liquidity pools by `reserve_in_usd` and 24h USD volume.
- **Pool & Token Resolution (`/networks/solana/pools/{pool}`, `/networks/solana/tokens/{mint}/pools`, `/search/pools`)**: Resolves pool snapshots, `base_token_price_usd`, `quote_token_price_usd`, `reserve_in_usd`, `volume_usd.h24`, and `pool_fee_percentage`.
- **Empirical OHLCV Volatility, Time-in-Range & Backtest Candles (`/networks/solana/pools/{pool}/ohlcv/{day|hour}`)**: Supplies real historical Solana DEX candles (including decayed/thin pools) to compute historical time-in-range overlap, directional price-shock risks, and strict `next_bar_open` backtests without survivorship bias.
- **Attribution**: Every UI banner, OpenAPI spec, MCP payload, Blinks card, and JSON endpoint prominently displays `Data powered by CoinGecko API`.

## How Solana is Used

- **Solana Mainnet-Beta L1 Verification (`src/core/solana.ts`)**: Queries live Solana JSON-RPC (`getMultipleAccounts`, `getSlot`) to verify pool account existence, lamports, and DEX program ownership (`Raydium CLMM`, `Raydium AMM v4`, `Raydium CPMM`, `Orca Whirlpool`, `Meteora DLMM`, `Meteora Pools`, `PumpSwap AMM`).
- **Solana Actions & Blinks v2 (`GET /actions.json`, `GET/POST /api/actions/lp-audit`)**: Constructs spec-compliant (`X-Action-Version: 2.1.3`) **unsigned Base64 Solana Legacy Transactions** invoking SPL Memo v2 (`MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`) to anchor SHA-256 LP audit proofs on-chain with zero server private keys.
- **Native Solana USDC x402 v2 Paywall (`POST/GET /premium/lp-plan`, `/premium/backtest`)**: Enforces fail-closed `HTTP 402 Payment Required` on Solana Mainnet (`solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`, USDC `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`) via `/.well-known/x402`.

---

## Quick Start & Live Deployment

- **Live Quant Terminal**: `https://solana-lp-backtester-mcp.yan8925298.workers.dev`
- **Health & Discovery**: `GET /health` · `GET /.well-known/x402` · `GET /openapi.json` · `GET /llms.txt`
- **Free Quant Endpoints**: `GET /api/pools` · `GET/POST /api/lp-plan` · `GET/POST /api/backtest` · `GET/POST /api/compare`
- **Paid x402 v2 Endpoints**: `GET/POST /premium/lp-plan` · `GET/POST /premium/backtest`
- **Streamable HTTP MCP**: `POST https://solana-lp-backtester-mcp.yan8925298.workers.dev/mcp` (`plan_solana_lp`, `backtest_dex_strategy`, `compare_solana_pools`, `get_lp_audit_blink`)

```bash
cp .env.example .env
npm install
npm run typecheck
npm test
npx wrangler dev
```

### Connect via MCP (Claude Desktop / Cursor / Windsurf)

```json
{
  "mcpServers": {
    "solana-lp-backtester-mcp": {
      "type": "streamable-http",
      "url": "https://solana-lp-backtester-mcp.yan8925298.workers.dev/mcp"
    }
  }
}
```

---

## Screenshots & Demo

Walkthrough script: [DEMO_SCRIPT.md](./DEMO_SCRIPT.md)

1. **Concentrated Liquidity LP Position Planner & `-50%..+100%` Stress Matrix (`/api/lp-plan`)**
   ![LP Position Planner & Stress Matrix](./docs/screenshots/01-lp-planner-stress-matrix.png)
2. **Survivorship-Bias-Free DEX Backtester & Mortality Trap Detection (`/api/backtest`)**
   ![Survivorship-Free Backtester](./docs/screenshots/02-backtester-survivorship-trap.png)
3. **x402 v2 Solana Mainnet USDC Paywall & Streamable HTTP MCP Inspector (`/mcp`)**
   ![x402 & MCP Inspector](./docs/screenshots/03-x402-mcp-inspector.png)

---

## Attribution & Disclaimer

- **[Data powered by CoinGecko API](https://www.coingecko.com/en/api)**
- Read-only quantitative analytics and historical simulation; not financial advice; zero private keys stored or handled.
