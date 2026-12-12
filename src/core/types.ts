export const SERVICE_NAME = "solana-lp-backtester-mcp";
export const SERVICE_VERSION = "0.1.0";
export const ATTRIBUTION = "Data powered by CoinGecko API";

export const SOLANA_MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
export const SOLANA_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const SOLANA_WSOL_MINT = "So11111111111111111111111111111111111111112";
export const MEMO_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
export const PLACEHOLDER_SOLANA_PAY_TO = "BZzBzvG71psSKW9GHovEQvdhoF6hRNVJe6yWEyjYP1k3";

export const READ_ONLY_DISCLAIMER =
  "Read-only quantitative analytics & backtesting; historical simulation does not guarantee future returns; zero server private keys.";

export const KNOWN_DEX_PROGRAMS: Record<string, string> = {
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8": "Raydium AMM v4",
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: "Raydium CLMM",
  CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C: "Raydium CPMM",
  whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: "Orca Whirlpool",
  LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo: "Meteora DLMM",
  Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB: "Meteora Pools",
  pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA: "PumpSwap AMM",
};

export type DataSource =
  | "coingecko-pro"
  | "coingecko-onchain"
  | "geckoterminal-v2"
  | "dexscreener-solana"
  | "raydium-v3"
  | "meteora-dlmm"
  | "coinbase-exchange"
  | "kraken-spot"
  | "dex-enrichment"
  | "offline-fixture";

export type PoolKind = "clmm" | "dlmm" | "amm_v2";

export type FeeTierSource =
  | "coingecko-pool-info"
  | "raydium-v3"
  | "orca-v2"
  | "meteora-dlmm"
  | "dex-default-tier";

export interface TokenRef {
  mint: string;
  symbol: string;
  name?: string | null;
}

export interface PoolSnapshot {
  address: string;
  name: string;
  dexId: string;
  dexName: string;
  poolKind: PoolKind;
  baseToken: TokenRef;
  quoteToken: TokenRef;
  basePriceUsd: number;
  quotePriceUsd: number;
  priceQuotePerBase: number;
  reserveUsd: number;
  volume24hUsd: number;
  volume6hUsd: number;
  volume1hUsd: number;
  buys24h: number;
  sells24h: number;
  priceChange24hPct: number;
  priceChange1hPct: number;
  fdvUsd: number | null;
  marketCapUsd: number | null;
  poolCreatedAt: string | null;
  feeRate: number; // e.g. 0.0004 for 4 bps, 0.0025 for 25 bps
  protocolFeeCut: number; // fraction of swap fee retained by protocol (0..0.5)
  dlmmBinStepBps?: number | null; // discrete bin step in bps for Meteora DLMM pools
  feeTierSource: FeeTierSource;
  dataSource: DataSource;
  endpoint: string;
}

export interface OhlcvCandle {
  timestamp: number; // unix seconds
  open: number;
  high: number;
  low: number;
  close: number;
  volumeUsd: number;
}

export interface LpPlanInput {
  poolAddress?: string;
  query?: string;
  notionalUsd?: number;
  pMin?: number;
  pMax?: number;
  rangePct?: number; // symmetric percentage around current price if pMin/pMax omitted (default 20 => +/-20%)
  horizonDays?: number; // default 30
  feeRateOverride?: number; // optional override e.g. 0.0025
  demo?: boolean;
}

export interface LpStressRow {
  shockPct: number;
  shockedPriceUsd: number;
  inRange: boolean;
  rangePosition: "BELOW_MIN" | "IN_RANGE" | "ABOVE_MAX";
  activeFeeCaptureFraction: number;
  v2ImpermanentLossPct: number;
  clmmImpermanentLossPct: number;
  clmmPositionValueUsd: number;
  holdValueUsd: number;
  pureImpermanentLossUsd: number; // clmmPositionValueUsd - holdValueUsd (shock-only IL without fees)
  projectedFeeEarnedUsd: number; // scenario-independent baseline horizon fee estimate
  netVsHoldUsd: number; // pureImpermanentLossUsd + projectedFeeEarnedUsd
  netYieldVsHoldPct: number;
  totalPnlVsInitialUsd: number; // (clmmPositionValueUsd + projectedFeeEarnedUsd) - notionalUsd
}

export interface LpRiskFlag {
  code:
    | "OUT_OF_RANGE_ALREADY"
    | "HIGH_OUT_OF_RANGE_RISK"
    | "LOW_TVL_ILLIQUID"
    | "EXTREME_TURNOVER_TRAP"
    | "VOLATILE_QUOTE_PAIR"
    | "FEE_TIER_ESTIMATED"
    | "SOLANA_L1_UNVERIFIED";
  severity: "INFO" | "WARN" | "CRITICAL";
  message: string;
}

export interface SolanaL1PoolVerification {
  checked: boolean;
  verified: boolean;
  rpcEndpoint: string | null;
  slot: number | null;
  poolExists: boolean;
  poolOwnerProgram: string | null;
  poolOwnerLabel: string | null;
  poolExecutable: boolean;
  baseMintExists: boolean;
  quoteMintExists: boolean;
  error?: string;
}

export interface MemoAttestation {
  schema: "solana-lp-backtester-memo-v1";
  decisionDigest: string;
  instruction: {
    programId: string;
    keys: [];
    dataUtf8: string;
    dataBase64: string;
    digestSha256: string;
  };
}

export interface LpPlanResult {
  schemaVersion: "1.0.0";
  attribution: string;
  generatedAt: string;
  pool: PoolSnapshot;
  candlesCount: number;
  candlesTimeframe: "day" | "hour";
  position: {
    valuationMode:
      | "full_range_amm_v2_ignores_bounds"
      | "concentrated_clmm_bounded"
      | "discrete_dlmm_uniform_bins_bounded";
    notionalUsd: number;
    horizonDays: number;
    currentPriceUsd: number;
    pMin: number;
    pMax: number;
    rangeWidthPct: number;
    startedInRange: boolean;
    initialBaseAmount: number;
    initialQuoteUsdValue: number;
    baseWeightPct: number;
    quoteWeightPct: number;
    capitalEfficiencyMultiplier: number;
    relativeConcentrationFactor: number;
  };
  yieldAndRisk: {
    feeProjectionModel: "heuristic_post_deposit_pro_rata_tvl_share";
    feeRateBps: number;
    protocolFeeCutPct: number;
    netLpFeeBps: number;
    poolWideFeeApr24hPct: number;
    poolWideFeeAprOhlcvAvgPct: number | null;
    expectedActiveFeeAprPct: number;
    projectedFeeEarnedUsd: number;
    annualizedVolatilityPct: number;
    horizonSigmaPct: number;
    empiricalTimeInRangePct: number;
    empiricalCloseInRangePct: number;
    outOfRangeBreaches: number;
    outOfRangeRiskLevel: "LOW" | "MODERATE" | "HIGH" | "CRITICAL";
    breakEvenDaysAt1Sigma: number | null;
    recommendedRangeUsd: { pMin: number; pMax: number; rationale: string };
    verdict: "SAFE" | "CAUTION" | "AVOID";
    riskFlags: LpRiskFlag[];
  };
  stressMatrix: LpStressRow[];
  solanaL1: SolanaL1PoolVerification;
  citations: string[];
  decisionDigest: string;
  attestation: MemoAttestation;
  disclaimer: string;
}

export type StrategyId = "sma_cross" | "rsi_reversion" | "momentum_breakout";

export interface BacktestInput {
  poolAddress?: string;
  query?: string;
  strategy?: StrategyId;
  timeframe?: "day" | "hour";
  limit?: number; // candles count (20..120)
  initialCapitalUsd?: number; // default 1000
  tradeSizeFraction?: number; // fraction of available quote cash (equal to equity when flat) deployed per entry (0.1..1.0, default 1.0)
  feeRateOverride?: number;
  fastPeriod?: number;
  slowPeriod?: number;
  rsiPeriod?: number;
  rsiOversold?: number;
  rsiOverbought?: number;
  breakoutLookback?: number;
  demo?: boolean;
}

export interface BacktestTrade {
  tradeIndex: number;
  entryTimestamp: number;
  entryIso: string;
  exitTimestamp: number;
  exitIso: string;
  entryPrice: number;
  exitPrice: number;
  grossCapitalInUsd: number;
  netCapitalInUsd: number;
  baseUnitsAcquired: number;
  entryFeeUsd: number;
  entrySlippageUsd: number;
  entrySlippageBps: number;
  exitFeeUsd: number;
  exitSlippageUsd: number;
  exitSlippageBps: number;
  grossCapitalOutUsd: number;
  netCapitalOutUsd: number;
  realizedGrossPnlUsd: number;
  realizedNetPnlUsd: number;
  grossPnlPct: number;
  netPnlPct: number;
  holdingCandles: number;
  exitReason: string;
}

export interface BacktestCurvePoint {
  timestamp: number;
  close: number;
  grossEquityUsd: number;
  netEquityUsd: number;
  buyHoldEquityUsd: number;
  inPosition: boolean;
}

export interface PoolMortalityDiagnostics {
  classification:
    | "HEALTHY_LIQUID"
    | "THIN_LONGTAIL"
    | "DISTRESSED_DECAYED"
    | "ZOMBIE_OR_RUGGED"
    | "INSUFFICIENT_DATA";
  survivorshipBiasIncluded: boolean;
  peakClosePrice: number;
  troughClosePrice: number;
  finalClosePrice: number;
  peakToFinalDrawdownPct: number;
  maxHistoricalDrawdownPct: number;
  currentReserveUsd: number;
  effectiveAmmHalfReserveUsd: number;
  avgCandleVolumeUsd: number;
  capitalToReservePct: number;
  warnings: string[];
}

export interface BacktestResult {
  schemaVersion: "1.0.0";
  attribution: string;
  generatedAt: string;
  pool: PoolSnapshot;
  strategy: {
    id: StrategyId;
    params: Record<string, number>;
    timeframe: "day" | "hour";
    candlesCount: number;
    executionModel: "next_bar_open_zero_lookahead";
    ammDepthModel: "constant_current_k_counterfactual_per_fill_depth";
    grossComparisonModel: "independent_zero_friction_compounding_portfolio_plus_direct_cost_ledger";
    initialCapitalUsd: number;
    tradeSizeFraction: number;
    feeRateBps: number;
  };
  metrics: {
    grossFinalEquityUsd: number;
    netFinalEquityUsd: number;
    buyHoldFinalEquityUsd: number;
    grossReturnPct: number;
    netReturnPct: number;
    buyHoldReturnPct: number;
    executionDragPct: number; // compounding portfolio return difference (grossReturnPct - netReturnPct)
    directExecutionCostUsd: number; // matched-fill direct fee + slippage USD sum across realized trades
    totalFeesPaidUsd: number;
    totalSlippagePaidUsd: number;
    maxDrawdownGrossPct: number;
    maxDrawdownNetPct: number;
    annualizedSharpeNet: number;
    totalTrades: number;
    winningTrades: number;
    losingTrades: number;
    winRatePct: number;
    profitFactorNet: number | null;
    avgRoundTripFrictionPct: number;
    /** Worst-case bar equilibrium-depth quote clip limit (min_t Y(P_t) / 49) guaranteeing <= 2% AMM price impact across all bars in the window. */
    maxSafeTradeUsdUnder2PctSlippage: number;
    breakEvenHorizonCandles: number | null;
  };
  mortality: PoolMortalityDiagnostics;
  trades: BacktestTrade[];
  equityCurve: BacktestCurvePoint[];
  solanaL1: SolanaL1PoolVerification;
  citations: string[];
  decisionDigest: string;
  attestation: MemoAttestation;
  disclaimer: string;
}

export interface PoolComparisonEntry {
  rank: number;
  address: string;
  name: string;
  dexName: string;
  poolKind: PoolKind;
  valuationMode:
    | "full_range_amm_v2_ignores_bounds"
    | "concentrated_clmm_bounded"
    | "discrete_dlmm_uniform_bins_bounded";
  priceUsd: number;
  reserveUsd: number;
  volume24hUsd: number;
  feeRateBps: number;
  poolWideFeeApr24hPct: number;
  expectedActiveFeeAprPct: number;
  annualizedVolatilityPct: number;
  empiricalTimeInRangePct: number;
  netYieldAtPlus25Pct: number;
  netYieldAtMinus20Pct: number;
  verdict: "SAFE" | "CAUTION" | "AVOID";
}

export interface PoolCompareResult {
  schemaVersion: "1.0.0";
  attribution: string;
  generatedAt: string;
  notionalUsd: number;
  rangePct: number;
  horizonDays: number;
  count: number;
  recommendedPool: PoolComparisonEntry | null;
  highestRiskPool: PoolComparisonEntry | null;
  entries: PoolComparisonEntry[];
  citations: string[];
  decisionDigest: string;
  attestation: MemoAttestation;
  disclaimer: string;
}
