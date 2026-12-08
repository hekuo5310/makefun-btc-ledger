// BTC Ledger bot: BTC-quoted momentum rotation over ETH, SOL and RAY.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way, nothing else on either stream:
//   - In: one closed 15-minute candle per line, quoted in BTC:
//       {"asset":"ETH","t":<close, ms since the epoch>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//     Prices are decimal integer strings in pBTC (10^-12 BTC) per whole unit; volume is always "0". Each step
//     sends one line per asset in the order ETH, SOL, RAY.
//   - Out: exactly one decision per input line, for that line's asset:
//       {"action":"hold"}  |  {"action":"buy","pct":N}  |  {"action":"sell","pct":N}   (N a whole number 20 to 100)
//     pct is the percent of total holdings the order trades. Any other answer counts as a hold.
//   - An order decided on a candle fills at the open of that asset's next candle, with a 0.3% fee; an order on
//     the last step, or whose asset has no candle at the next step, never fills. At the end every position is
//     sold at its latest close with the same fee. The score is the final BTC times one minus the worst drawdown
//     of the equity curve, so capital preservation matters as much as growth.
//
// The strategy (see STRATEGY.md): per asset, track the return of the close over the last 32 candles (8 hours).
// Buy 50 pct of total holdings into the asset with the strongest such momentum once its return passes
// +1.5%; hold only that one asset at a time; sell 100 pct when its 32-candle return falls under +0.2%, a
// stronger asset takes the lead while this one is under the entry bar, or the close falls 2.5% under the
// highest close since entry (a trailing stop that keeps a reversal from compounding the drawdown the score
// is multiplied by). After an exit, wait 4 steps before re-entering the same asset, so a flat market is not
// churned for fees.
//
// The bot keeps an exact internal replica of the ledger (BigInt balances, quantities, pending orders and
// fills at the next candle's open) so its pct decisions are sized against the same total holdings the replay
// will use. Prices feed the indicators as floats (ratios only); every amount is a BigInt.
//
// One file, no import, erasable TypeScript: the grader runs `node /bot/main.ts` with this directory at /bot.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const LOOKBACK = 32; // candles (8 hours)
const ENTRY = 0.015; // enter when the lookback return passes +1.5%
const EXIT = 0.002; // exit when it falls under +0.2%
const BUY_PCT = 50; // pct of total holdings bought on entry
const COOLDOWN = 4; // steps after an exit before the same asset may re-enter
const STOP = 0.025; // trailing stop: exit 2.5% under the highest close since entry
const HOLD = '{"action":"hold"}';

interface Pending {
  side: 'buy' | 'sell';
  amount: bigint; // a buy's spend in pBTC, or a sell's quantity in 10^-12 units
  t: number; // the close time of the candle the order was decided on
}

interface AssetState {
  closes: number[];
  lastExitStep: number;
  peak: number; // the highest close since the current position was filled (0 while flat)
}

let btc = PBTC;
const qty = new Map<string, bigint>();
const latest = new Map<string, bigint>();
const pending = new Map<string, Pending>();
const states = new Map<string, AssetState>();
const stepRets = new Map<string, number>();
let curT = -1;
let stepIdx = -1;

function stateOf(asset: string): AssetState {
  let s = states.get(asset);
  if (s === undefined) states.set(asset, (s = { closes: [], lastExitStep: -1_000_000, peak: 0 }));
  return s;
}

/** Total holdings: the BTC balance plus every position at its latest close, no fee — the replay's E. */
function equity(): bigint {
  let e = btc;
  for (const [a, q] of qty) if (q > 0n) e += (q * latest.get(a)!) / PBTC;
  return e;
}

function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (typeof asset !== 'string' || !Number.isSafeInteger(t) || typeof open !== 'string' || typeof close !== 'string' || !/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(close)) return HOLD;
  const s = stateOf(asset);
  const tt = t as number;
  if (tt !== curT) {
    curT = tt;
    stepIdx++;
    stepRets.clear();
  }
  const openB = BigInt(open);
  const closeB = BigInt(close);
  // The order decided on this asset's previous candle fills at this candle's open, but only when this candle
  // is the very next step; a later candle means the order was rejected (no candle at the next step).
  const pend = pending.get(asset);
  if (pend !== undefined) {
    pending.delete(asset);
    if (tt === pend.t + STEP_MS) {
      if (pend.side === 'buy') {
        const q = (((pend.amount * 9970n) / 10000n) * PBTC) / openB;
        if (q > 0n) {
          btc -= pend.amount;
          qty.set(asset, (qty.get(asset) ?? 0n) + q);
          s.peak = Number(closeB);
        }
      } else {
        const gross = (pend.amount * openB) / PBTC;
        btc += (gross * 9970n) / 10000n;
        qty.set(asset, (qty.get(asset) ?? 0n) - pend.amount);
      }
    }
  }
  latest.set(asset, closeB);
  const price = Number(closeB);
  s.closes.push(price);
  if (s.closes.length > 400) s.closes.shift();
  const n = s.closes.length;
  const ret = n > LOOKBACK ? price / s.closes[n - 1 - LOOKBACK] - 1 : 0;
  stepRets.set(asset, ret);
  const heldQ = qty.get(asset) ?? 0n;
  const isTop = [...stepRets.values()].every((r) => ret >= r);
  if (heldQ > 0n) {
    if (price > s.peak) s.peak = price;
    const stopHit = s.peak > 0 && price < s.peak * (1 - STOP);
    // Sell the whole position when momentum fades, a stronger asset leads and this one is weak, or the
    // trailing stop is hit.
    if (ret < EXIT || (!isTop && ret < ENTRY) || stopHit) {
      const want = (equity() * PBTC) / closeB; // the quantity 100 pct of holdings would sell
      const sellQ = want >= heldQ ? heldQ : want;
      if (sellQ > 0n) {
        pending.set(asset, { side: 'sell', amount: sellQ, t: tt });
        s.lastExitStep = stepIdx;
        s.peak = 0;
        return '{"action":"sell","pct":100}';
      }
    }
    return HOLD;
  }
  // Buy into the strongest asset once its momentum clears the entry bar and any cooldown has passed.
  if (ret > ENTRY && isTop && stepIdx - s.lastExitStep > COOLDOWN) {
    const e = equity();
    let waiting = 0n;
    for (const pd of pending.values()) if (pd.side === 'buy') waiting += pd.amount;
    let pct = BUY_PCT;
    while (pct >= 20 && (e * BigInt(pct)) / 100n > btc - waiting) pct -= 5;
    if (pct >= 20) {
      pending.set(asset, { side: 'buy', amount: (e * BigInt(pct)) / 100n, t: tt });
      return `{"action":"buy","pct":${pct}}`;
    }
  }
  return HOLD;
}

/** Every line of stdin, split on "\n" alone and decoded as UTF-8; a last line with no newline is yielded too. */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${decide(line)}\n`)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
