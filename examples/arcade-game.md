Make a small, polished browser arcade game in this folder with your teammate: a one-screen asteroid survival game that is fun within ten seconds. You own the game logic; your teammate owns how it looks and sounds.

**The game**
- The ship turns, thrusts and drifts. Asteroids split when shot. Waves get harder.
- Three power-ups that change how you play, not just bigger numbers.
- Score, a combo multiplier, a saved high score, pause and instant restart.
- Pick one distinctive visual style and commit to it. Draw everything in code on a canvas and synthesize all sound with Web Audio; no image or audio files.

**Tech:** Plain JavaScript modules, no dependencies and no build step. It must run from a simple static file server.

**How to work**
1. Write `DESIGN.md` first: the game state's exact shape, the list of events the logic emits (such as `asteroidDestroyed` with position and size), and who owns which files.
2. The logic in `src/game/` must not touch the canvas, audio, clock or `Math.random` directly; pass in time and a seeded random source. That lets you test it in Node while your teammate builds `src/view/` against a hand-written sample state.
3. Work in parallel, then connect the two in `src/main.js`, which you own.
4. Your teammate then plays the role of a picky player: read through the logic, simulate several minutes of play with a script, and send you the three changes that would improve the feel most. Make the ones you agree with and explain any you reject.

**Done when** the logic tests pass, a simulated ten-minute game runs without errors or growing memory use, and the page loads without console errors if you have a way to check that. Tell me how to play it, and be clear about anything only a human can judge.
