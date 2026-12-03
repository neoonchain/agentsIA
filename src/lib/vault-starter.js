// The notes a new vault starts with, so the folder is worth opening in Obsidian on day one: a home note with the daily
// routine, concrete psychology rules, a pre-trade checklist, review templates, the memory note with a worked example,
// and a review of the paper tracks with their real numbers. Seeded only where a file does not exist yet.

export const START_HERE = `---
tags: [kairos, home]
---

# Start here

This folder is your trading journal. Every file is a plain note: read it, edit it, link it. The agents read what you write here before every decision.

## Your routine

**Before the first trade · 2 min**
- Read [[Pre-trade checklist]] and your limits in [[rules]].
- Open [[Your trades]] → Profile: the three habits that cost you most.

**After every trade · 1 min**
- Log it in Kairos (or copy the [[Trade]] template into Trades/).
- Write one honest line under *Went wrong*, even on a win. That line becomes the lesson.
- Tag the emotion: #fomo #revenge #bored #followed-plan.

**End of the day · 5 min**
- Copy [[Daily review]] into Log/. Three questions, nothing more.

**Sunday · 15 min**
- [[Weekly review]]: which tag cost the most, and one rule for next week.

## Where things live

| Folder | What is in it | Who writes it |
|---|---|---|
| Trades/ | One note per trade | You, and the paper tracks |
| Lessons/ | [[Your trades]] is your memory; one note per strategy | Kairos, after each trade |
| Strategies/ | The rules each agent follows | You; drafts from Analyse |
| [[rules]] | Marks and limits Brake enforces | Only you |
| Psychology/ | [[Anti-tilt rules]] and [[Pre-trade checklist]] | You |
| Insights/ | Analyses of your journal | Analyse |
| Chats/ | Your Ask conversations | Ask |
| Agents/ | The agents' paper trades | The agents |
| Log/ | What happened each day | Kairos and your daily review |

## Obsidian, used well
- **Tags pane:** click #fomo to see every FOMO trade side by side. Patterns jump out.
- **Search** (Cmd/Ctrl+Shift+F): "moved the stop", "tweet", "3am". Count how often.
- **Graph view** (Cmd/Ctrl+G): trades, lessons and strategies link to each other.
- **Pin this note** and open it every morning.

## Read first
[[Paper tracks review]]: what 233 real paper trades teach, in four lessons.
`;

export const TILT_V2 = `---
tags: [psychology, rules]
version: 2
---

# Anti-tilt rules

Written for the moments you trade worst. The agents read them before every decision; Brake enforces the limits in [[rules]].

## Hard stops
- **Two losses in a row: done for the day.** Close the app, not just the chart.
- **Daily loss limit hit: done for the day**, even if you "see the setup".
- **Never move a stop away from price.** Closer to lock profit, yes. Further, never.

## Triggers, and what to do instead

| Trigger | What it sounds like | Do this |
|---|---|---|
| A tweet or CT call pumps a coin | "I'm late, this goes 10x" | Wait for a 15-minute close above the range. Already up 20%? Skip it. |
| You just took a loss | "I'll make it back on the next one" | 30-minute timer. The next trade is half size. |
| A big win | "I can't lose today" | Same size as before. Write the trade up first. |
| Bored, no setup | "Let me just find something" | Write "no trade" in today's note. Flat is a position. |
| 1 to 4 am | "One more" | No entries outside your hours. The setup will be there tomorrow. |

## Sizing
- Risk per trade is fixed in [[rules]]. Size up only after 20 trades at the current size with a profit factor above 1.5.
`;

export const TILT_V1_BODY = `# Anti-tilt rules

- After 2 losses in a row, the day is over.
- No trades outside my hours.
- If the thesis says "it has to turn", I don't enter.`;

export const CHECKLIST = `---
tags: [psychology, checklist]
---

# Pre-trade checklist

Six questions before every entry. Two "no" answers: no trade.

1. **Can I say the setup in one sentence?** "SOL reclaimed the range high on rising volume." If it takes a paragraph, it is a hope.
2. **Where am I wrong?** The stop sits where the idea dies, not at a round number.
3. **Is there at least 2R to the next obvious level?**
4. **Is the market with me?** For longs on alts: BTC above its 50-day average.
5. **Am I calm?** Not after two losses, not within 5 minutes of a tweet, not at 3 am.
6. **Is it one of my best setups?** Check Patterns in [[Your trades]].
`;

export const DAILY = `---
date: "{{date}}"
tags: [review, daily]
---

# Daily review · {{date}}

**Trades:**  · **PnL:**  · **Rules broken:**

## The one trade to remember
Which one, and why?

## What I did when a trade went against me

## Tomorrow I will
-
`;

export const WEEKLY = `---
date: "{{date}}"
tags: [review, weekly]
---

# Weekly review · {{date}}

## Numbers
- Trades · win rate · profit factor · biggest loss in R

## What cost me the most
Open [[Your trades]] → Patterns and copy the worst line here.

## What worked
Same, the best line.

## One rule for next week
Add it to [[Anti-tilt rules]] as well, so the agents hold you to it.
`;

/** The memory note before any trade: the sections Kairos fills, and a worked example of what they become. */
export const MEMORY = `---
tags: [lessons, memory]
---

# Your trading · memory

Kairos reads each of your trades once, writes its lesson here, and keeps the profile below up to date. The agents read this note instead of your whole journal. Edit it freely: your edits are what they read.

## Profile
- (builds up as you log trades)

## Patterns
- (needs a few closed trades)

## Lessons

## Example: what this note becomes
_Delete this section whenever you like; the agents do not read it._

After a few weeks of logging, the profile reads like this:
- Best on SOL and LINK breakouts after a confirmed 15-minute close (9 of 12 won)
- Loses on entries within 5 minutes of a big tweet: −$640 over 8 trades
- Moves the stop on losers: 4 trades lost more than 1R
- The rule that works: done for the day after two losses

And each trade leaves a lesson like this one:

> **2026-11-21 PEPE long · −1.6R**
> - Setup: aped a CT call before the range broke
> - Lost more than the planned 1R (−1.6R): the stop was moved or not respected.
> - Tagged #fomo: an emotional trade, and it lost.
> - Why: no close above the range, and the volume faded within minutes.
> - Next time: wait for a 15-minute close above the range; if it already ran 20%, skip it.
`;

/** Real numbers from the paper tracks shipped with Kairos (Dip buyer, Trend rider, Pullback; $5,000 each). */
export const TRACKS_REVIEW = `---
tags: [insight, example]
---

# Paper tracks review

What the three paper tracks that ship with Kairos teach: 233 trades on real daily prices, $5,000 each. Analyse gives your own trades the same treatment.

## 1. A few trades make the year
Trend rider won only 29% of 129 trades, yet made +$4,645: 87% of all the profit. Three trades opened on 7 Nov 2024 (ADA +11.6R, DOGE +7.3R, LINK +5.7R) made $3,687 of it.
**Lesson:** with a trend system, cutting a winner early costs more than any loss.

## 2. A high win rate can still lose money
Dip buyer won 73% of 80 trades, but its average loss ($74) is almost twice its average win ($42). On DOGE, SOL and XRP it lost $523 in total; LINK (13 of 14 won) carried it.
**Lesson:** judge a setup by profit factor per coin, not by win rate.

## 3. The big month is followed by the give-back
November 2024: +$4,283. Then December −$1,123 and January −$426.
**Lesson:** after a big month, keep the same size.

## 4. Costs decide what works
Pullback (Nasdaq 100 and gold on Hyperliquid): 24 trades, profit factor 0.87, −$123. Holding a perp pays funding every hour, and a short-term edge has little room for it.
**Lesson:** count fees and funding before calling anything an edge.

## Try it on your own trades
Tag every trade with its setup, then ask Kairos: "Which setup has my best profit factor, per coin?"
`;
