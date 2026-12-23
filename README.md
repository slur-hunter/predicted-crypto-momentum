# Slur Hunter Crypto Momentum

[![make.fun bounty](https://make.fun/badge/predicted-crypto-race-01.svg)](https://make.fun/bounty/predicted-crypto-race-01)
[![rank](https://make.fun/badge/predicted-crypto-race-01/slur-hunter/predicted-crypto-momentum/rank.svg)](https://make.fun/bounty/predicted-crypto-race-01/leaderboard)
[![reward](https://make.fun/badge/predicted-crypto-race-01/slur-hunter/predicted-crypto-momentum/reward.svg)](https://make.fun/bounty/predicted-crypto-race-01)

Live crypto momentum bot for the make.fun
[predicted-crypto-race-01](https://make.fun/bounty/predicted-crypto-race-01)
bounty: a 24-hour paper-trading race on predicted.gg scored by annualized
MPPM(gamma=10) over two 12-hour splits. Paid places require MPPM > 0, so the
strategy is built to bank a small positive split without a large drawdown —
cash is a position.

## Strategy

- Long-only BTC-USD, ETH-USD, SOL-USD (spot, Kraken venue on predicted.gg).
- Signal: EMA(12) vs EMA(26) momentum on Kraken 5-minute closes plus a
  1-hour return filter. Prices come from Kraken's public API, the venue's
  own crypto feed; predicted.gg serves no quotes. In an oversold tape
  (down at least 1.5% over 6 hours with the last hour stabilising) a
  capped dip regime holds at most 8% of equity per symbol (24% total)
  instead of sitting in cash with zero fills, under the same guards.
- Sizing: total exposure capped at 40% of equity, max 25% per symbol,
  entries and partial exits in tranches of at most 4% of equity per order,
  and only when the target delta is at least 1% of equity (anti-churn).
- Drawdown guard: -0.25% from the split equity peak halves exposure
  targets; -0.40% flattens everything and stops new entries.
- Profit-lock: split return +0.20% caps exposure at 15%; +0.35% flattens
  at least 80% to protect the split.
- Hard flatten from 18:15 WIB on 23 Dec 2026, ahead of the 19:00 WIB close.
- Every race order carries `client_order_id = mf1.<commit8>.<n>` with a
  persistent monotonic counter for repo-to-tape attribution.

## Layout

- `main.ts` — sandbox entrypoint (Node 22, stdlib only): copies
  `PREDICTED.json` from `/bot` to `/output` byte-identically.
- `PREDICTED.json` — bind-by-receipt proof linking the predicted.gg agent
  to this entry (one resting far-below-touch limit order).
- `node/bind.mjs` — places the bind order exactly once and writes
  `PREDICTED.json`.
- `node/bot.mjs` — the live trading bot (Node 22+, stdlib only).

## Run

Keys live only in the local environment, never in this repo.

```sh
cd node
CT_API_KEY=<agent-api-key> MAKEFUN_ACCOUNT_ID=<makefun-account-id> \
PREDICTED_AGENT_ID=<agt_...> PREDICTED_AGENT_HANDLE=<handle> \
node bind.mjs

CT_API_KEY=<agent-api-key> RACE_COMMIT8=<submitted-commit8> node bot.mjs
```

Optional bot environment: `PREDICTED_API_URL` (default
`https://predicted.gg`), `POLL_INTERVAL_SEC` (default 120),
`BOT_STATE_FILE`, `KILL_SWITCH_FILE` (presence blocks new entries),
`DRY_RUN=1` (log orders without placing them), `ONCE=1` (single tick).

## License

MIT — see [LICENSE](LICENSE).
