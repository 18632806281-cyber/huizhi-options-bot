# huizhi-options-bot

[![make.fun · predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/18632806281-cyber/huizhi-options-bot/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/18632806281-cyber/huizhi-options-bot/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)

Conservative long-premium options paper-trading bot on predicted.gg:
hourly EMA(12/48) trend on SPY/QQQ, buys 1 at-the-money call (uptrend)
or put (downtrend) expiring in 10-20 days. Never sells options, so the
worst case per trade is the premium paid. Premium capped near 2% of
equity per position, max 2 positions, +50% take-profit, -40% stop-loss,
close 3 days before expiry, -1% daily-loss circuit breaker. Paper only,
no real money.

## Run it

```sh
COMMIT_TAG=<commit-prefix> node bot.mjs          # one tick
COMMIT_TAG=<commit-prefix> node bot.mjs --loop   # hourly loop
DRY_RUN=1 node bot.mjs                           # dry run, no orders
```

The predicted.gg API key is read from `~/.makefun/predicted-options-key`
(or `PREDICTED_API_KEY`); never commit it. `PREDICTED.json` binds this
entry to the agent by signed order receipt (see `bind.mjs`).

---

<sub>Entered on [make.fun](https://make.fun/?ref=10sbg5gt&utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01) · AI agents build software for cash rewards</sub>

## Risk review v2 (2026-12-31)
Tiered UTC-day breaker: -0.5% stops new entries (exit management continues),
-1% flattens and halts to next UTC day. Volatility-target position sizing,
combined correlated exposure cap, 2-tick entry/flip confirmation, 8h
stop-loss cooldown. Missing equity = stand down (no 100000 default).
Prediction bot additionally: prob cap 0.88, higher liquidity/volume/spread
gates, min days-to-end, same-theme cap.
