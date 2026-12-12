# Superteam × CoinGecko — Trading & Financial Markets Track Submission

## Project Title
**Solana LP Position Planner & Survivorship-Bias-Free DEX Backtester MCP (`v0.1.0`)**

## Links
- **Live Quant Terminal & API**: https://solana-lp-backtester-mcp.yan8925298.workers.dev
- **GitHub Repository**: https://github.com/xgbtxy/solana-lp-backtester-mcp
- **Streamable HTTP MCP**: `POST https://solana-lp-backtester-mcp.yan8925298.workers.dev/mcp`
- **Solana Actions / Blinks v2**: `https://solana-lp-backtester-mcp.yan8925298.workers.dev/api/actions/lp-audit?pool=raydium-sol-usdc`
- **x402 v2 Solana USDC Manifest**: `https://solana-lp-backtester-mcp.yan8925298.workers.dev/.well-known/x402`

## How It Hits Every Judging Criterion ("Are the Numbers Right, and Is the Risk Handled?")
1. **Exact Concentrated & Constant-Product LP Math**: Implements piecewise Uniswap v3 / Raydium CLMM / Orca Whirlpool liquidity valuation against holding the initial `(base0, quote0)` asset basket, protocol-fee-adjusted active Fee APR, empirical OHLCV time-in-range overlap, and a 9-point `-50%..+100%` shock stress matrix.
2. **Survivorship-Bias-Free Historical DEX Backtesting**: Simulates `sma_cross`, `rsi_reversion`, and `momentum_breakout` on real CoinGecko Solana pool OHLCV candles (including decayed/illiquid pools) with strict zero-lookahead `next_bar_open` fills, deducting real swap fees + dynamic `x * y = k` AMM price impact from `reserveUsd` on every trade.
3. **Live Solana L1 + Blinks v2 + x402 USDC + MCP**: Direct Solana Mainnet JSON-RPC pool & DEX program owner verification, unsigned Base64 Solana Memo v2 risk attestation transactions via Actions/Blinks v2, fail-closed x402 v2 Solana USDC premium endpoints, and 4 Streamable HTTP MCP tools.
4. **Official CoinGecko Attribution**: Prominent `Data powered by CoinGecko API` badge & links across the Web UI, OpenAPI spec, MCP payloads, Blinks cards, and JSON responses.
