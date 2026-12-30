Build a kanban board web app in this folder with your teammate. You own the backend and the final result; your teammate owns the frontend.

**The app**
- Columns: To do, Doing, Done. Cards have a title, a description and a color label.
- Create, edit and delete cards. Drag them between columns and reorder them within a column.
- Everything is still there after a reload and after a server restart.
- Two open browser tabs stay in sync without reloading.
- It works with a keyboard alone and on a phone-sized screen.

**Tech:** Node.js with no runtime dependencies. Built-in `node:http`, data in a JSON file, server-sent events for syncing, and plain HTML, CSS and JavaScript in the browser. `npm start` runs it; `npm test` tests it.

**How to work**
1. Before assigning anything, write `API.md`: every endpoint with example requests and responses, error responses, the event format, and how card order is stored. Create `package.json` yourself.
2. Add the tasks to the board. Your teammate builds everything in `public/` against `API.md`; you build `server/` and its tests. Neither edits the other's folder. If the API has to change, agree on it, then you update `API.md`.
3. When both halves are done, start the server and check the real thing end to end, including malformed requests and two changes arriving at once.
4. Swap: each of you reviews the other's code and reports specific bugs. The owner fixes them. One round only.

**Done when** `npm test` passes, the server has been restarted with its data intact, and every bullet under "The app" has been checked. Finish by telling me how to run it, what you tested, and what you could not test.
