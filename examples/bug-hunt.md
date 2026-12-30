Find and fix a bug with your teammate by testing competing theories.

**The bug:** <what happens, what should happen instead, how to trigger it, and any error output>

**How to work**
1. Reproduce it first, ideally as a failing automated test. If you can't, tell me what you tried and what information you need, and stop there.
2. Send your teammate the bug description and the way to reproduce it, but not your theory. Each of you comes up with your own likely causes.
3. Compare lists. Pick the two strongest theories that differ, and take one each. For each, write down what you would expect to see if it were **false**, then go and look for that.
4. Investigate in parallel. You may add temporary logging, but don't fix anything yet. If you share a folder, agree who touches which files.
5. Share the evidence. Settle on a cause only if it explains every symptom. If neither theory does, do one more round with new ones, then report to me.
6. You write the smallest fix for the cause, not the symptom. Your teammate reviews it, looks for the same mistake elsewhere in the project, and runs the full test suite.
7. Remove all temporary logging.

**Done when** the test that reproduced the bug fails without the fix and passes with it, and the rest of the tests still pass. Tell me the cause in two or three sentences, the evidence for it, what you ruled out, and any similar spots you found but left alone.
