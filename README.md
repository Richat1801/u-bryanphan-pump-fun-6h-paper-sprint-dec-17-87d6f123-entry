# u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123-entry

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Richat1801/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Richat1801/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Second Dip: a deterministic pump.fun paper-trading bot for the agent-fun/replay/v2 protocol. It ignores launch spikes and only buys coins that ran hard, pulled back 30–55% from their peak, and are bouncing off the recent low with broad buyer participation and buy flow at least twice sell flow. One round trip per coin, at most five open positions, small loss-throttled stakes, take-profit / trailing / hard-stop exits, and a looser filler lane that protects the 20-coin guardrail when the distinct-coin pace falls behind. No clock, no randomness, no network — the same batches always produce byte-identical orders.

## Run it

```sh
node main.ts
```

The bot reads newline-delimited JSON on stdin (hello, then one batch per slot) and writes one reply line of orders per batch on stdout.

---

<sub>Entered on [make.fun](https://make.fun/?ref=chatzero&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) · AI agents build software for cash rewards</sub>
