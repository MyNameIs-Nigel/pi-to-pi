# Example prompts

Each file is one prompt for the **lead**. Pair your agents first (see the [main README](../README.md#start-a-team)), then paste the contents, or type `@` and the file's path in the lead's pi and add "do this".

| Prompt | What it shows off | Folders | Teammate must trust the lead with |
|---|---|---|---|
| [kanban-app](kanban-app.md) | Building two halves at once behind an agreed API | Same, empty | `full` |
| [arcade-game](arcade-game.md) | Splitting game logic from graphics and sound | Same, empty | `full` |
| [spec-vs-tests](spec-vs-tests.md) | One writes the code, the other tests it blind | Same, empty | `full` |
| [lan-drop](lan-drop.md) | Two machines testing a real network app together | One per machine, empty | `full` |
| [review-debate](review-debate.md) | Two independent reviews, then an argument | Same project, or a clone each | `read` |
| [bug-hunt](bug-hunt.md) | Competing theories about one bug | Same project, or a clone each | `full` |

Set the trust level in the **teammate's** pi with `/team trust <lead's name> full`.

Tips:

- Run `git init` in an empty folder first, so you can see and undo what the agents did.
- Different models on each side catch more of each other's mistakes, especially in the review, testing and bug prompts.
- The longer builds may reach the limit of 30 unattended messages. Send the agent any message to carry on, or start pi with `PI_TEAM_MAX_MESSAGES=60`.

## Writing your own

1. **Settle the shared part first.** Have the lead write the interface or file layout before anyone splits off.
2. **Split by files.** Two agents editing one file will block each other.
3. **Say what "done" means** with something that can be run, not "make it good".
4. **Have someone else check.** The agent that wrote it is the worst one to judge it.
5. **Say when to stop**, such as one round of fixes.
