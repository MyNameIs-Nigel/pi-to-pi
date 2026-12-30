Build a cron expression library in this folder with your teammate, with the code and the tests written separately from the same spec. You write the code. Your teammate writes the tests and must not read your code until step 4.

**The library**
- `parse(expression)` returns a parsed schedule, or throws an error that says which field is wrong and why.
- `next(expression, after, timeZone)` returns the next time it fires.
- `describe(expression)` returns plain English, such as "At 09:30, Monday to Friday".
- Standard five fields with `*`, lists, ranges, steps, and month and weekday names. Sunday is both 0 and 7.
- Correct across month ends, leap years and daylight saving changes. Impossible dates such as 30 February must not loop forever.

**Tech:** TypeScript that runs directly in Node.js 24, `node:test`, no dependencies.

**How to work**
1. Write `SPEC.md`: exact function signatures, and a decision for every ambiguous case. At minimum, decide what happens when both day-of-month and weekday are set, when a time is skipped or repeated by daylight saving, and when `after` is itself a match. Ask your teammate to find gaps in the spec, and fix them before anyone writes code.
2. In parallel: you write `src/`, working only from the spec. Your teammate writes `test/`, also only from the spec, including a slow but obviously correct minute-by-minute version of `next` to compare against on random expressions.
3. Run the tests. For each failure, decide together whether the code, the test or the spec is wrong, and quote the line of the spec that settles it. Never weaken a test just to make it pass.
4. Your teammate now reads the code and tries to break it with cases the tests missed.

**Done when** all tests pass, including at least 1,000 random comparisons, using a fixed seed so failures can be repeated. Report every disagreement you had, who was right, and what changed.
