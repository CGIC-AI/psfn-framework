# Thresholds that were changed

The plan started with numbers that nobody had measured yet. Where another one holds now, this says what was measured before and
why it was changed. Whoever changes one again adds a line and leaves the old one. "No number was kept" means just that.

| What | Planned | Now | Measured with the old one | Why |
| --- | --- | --- | --- | --- |
| Steps to catch up in one picture | 4 | 6 | No number was kept, only that hair swung differently at ten pictures a second | Ten pictures a second need six steps each. With four, two of every six are lost and she moves in slow motion. A picture of 250 ms now loses 9 of its 15 steps and not 11. The rest is left out and counted |
| Pictures a second on a phone | 30 | About 60, 90 on a screen of 90 Hz, 30 in a small stage | None on a real phone | A phone that manages 60 looks fluid, and one that does not draws less detail first. Half of 90 looks worse than 90. Not yet qualified on a device |
| When a phone draws less | Below 30 a second | Below 38 | In a simulated half hour a screen of 30 is below its first step for 1 to 1.5 % of the time | At 30 it is already visibly less fluid. A screen that never shows more than 30 keeps its detail |
| When a computer draws less | Below 60 a second | Below 50 | No number was kept | A short spell between 50 and 60 does not show, and every change of detail does |
| How long it has to be too slow | Two windows of five seconds | The same, but one second decides in the first 15 seconds and right after a step up | None. By its rule nothing happens for the first ten seconds | The start of a weak device is where it is slow, and a step up that was too much must go at once |
| When a small stage draws less | As any other | Below 25 a second | At its own 30 a second it always counted as slow and gave up detail for nothing | It draws 30 on purpose, so that is its pace and not a weakness |
| How long it has to be fluid before detail comes back | 30 s | 4 s during the start, then 30 s, and three times as long after each step that was too much | None | A strong device is at its full picture soon after the start. Whoever has been too slow once waits as planned |
| Passes of the solver in one step | 4, from the last result | Up to 20, from the motion | With four an easy reach stays 1.2 mm off, and far targets are reached 10 to 20 % less far. Under violent pulls the solver before missed a pin by 25.7 mm on average, and now it is 0.49 mm | The same step always gives the same pose. It stops early: 0.026 to 0.028 ms for an easy reach, 0.010 with four |
| How long standing up may take | 4 s | 6 s | She needs 3.5 s. On a busy computer it ended as `timeout` although she stood up | The deadline runs by the clock, and her body leaves out steps when pictures come too rarely. Six seconds hold down to seven pictures a second |
| How straight a limb may be | Fully, with a way to get out of it | 98.5 % of its length | No number was kept | It is never quite straight, so it always knows which way to bend |

The other numbers of the golden paths and of the long runs are those of the plan, or stricter.

Cloth may move 0.1 mm a step while nobody moves. Two to four seconds after she has stood up ours still moved 0.16 mm, because a
skirt swings on for a while. It is now measured six to eight seconds after, and there it moves 0.02 mm. `experiments/` measures it again.

What a run has to hold is in `bench/judge.mjs` for the long runs, and beside each number in `numbers/` for the golden paths.
