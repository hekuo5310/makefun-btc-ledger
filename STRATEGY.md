# Strategy

A BTC-quoted momentum rotation over the three traded assets (ETH, SOL, RAY), one decision per 15-minute
candle, exactly as `main.ts` implements it.

## Signal

For each asset the bot keeps the history of its closes (prices in pBTC per whole unit) and computes the
return over the last **32 candles (8 hours)**: `close / close_32_steps_ago − 1`.

## Rules

- **Buy** — when an asset's 32-candle return passes **+1.5%**, it is the strongest of the three assets at
  that step, and at least 4 steps have passed since its last exit, buy **50% of total holdings** into it.
  Only one asset is held at a time. If 50% does not fit in the free BTC balance (net of other pending
  buys), the size steps down by 5% at a time to the largest whole percent that fits, never below the 20%
  minimum trade size.
- **Sell** — sell **100%** of the position when its 32-candle return falls under **+0.2%**, when another
  asset has taken the momentum lead while this asset is itself under the +1.5% entry bar, or when the
  close falls **2.5% under the highest close since entry** (a trailing stop).
- **Hold** — in every other case: no signal, position already in line with the rules, or a size that would
  fall under the 20% minimum.

## Why these shapes

- Orders fill at the *next* candle's open and every trade pays a 0.3% fee, so the bot trades rarely
  (a handful of round trips per 3-day window) instead of reacting to single candles.
- The score is final BTC × (1 − worst drawdown). Sizing entries at 50% of holdings rather than 100% halves
  the equity curve's exposure to a position's dip while keeping most of the upside of a real trend, and
  holding a single strongest asset avoids diluting the trend across laggards.
- Parameters were chosen on the kit's practice window (2026-12-01 → 2026-12-04) with the kit's own ledger
  engine, preferring a plateau of good settings (lookback 24–48, entry 1–1.5%) over a single spiked optimum,
  and sanity-checked on a mirrored, down-trending copy of the same window, where the exit rules bound the
  loss to a few percent instead of riding the decline.

## Accounting

The bot mirrors the replay's ledger exactly (BigInt balances and quantities, pending orders filling at
the next candle's open, the 0.3% fee) so every `pct` is sized against the same total holdings the replay
computes. Decisions are deterministic: no randomness, no clock, no network.
