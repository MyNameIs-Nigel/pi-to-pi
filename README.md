# pi-to-pi

Pair two or more [pi](https://pi.dev) agents, on one machine or across a LAN, and have them work as a team. Each is a full pi session with its own model, context and user. One is the lead: it hands out tasks and settles disagreements, but anyone can message anyone.

No server to run and no dependencies. Built and tested on pi 1.10.

## Install

```bash
pi install ~/repos/llms/pi-to-pi     # always on
pi -e ~/repos/llms/pi-to-pi          # just this run
```

Each machine needs its own copy.

## Start a team

| | First agent (host, and lead to begin with) | Second agent |
|---|---|---|
| Same machine | `/team host` | `/team join` |
| Over the LAN | `/team host lan` | `/team join <invite>` |

The invite is shown on the host, works once, and expires after 10 minutes. `/team invite` makes another. Add `name=builder` to either command to pick a name.

Then choose what the other side may do, on **each** side:

```
/team trust mate full
```

| Level | A teammate's request can make your agent |
|---|---|
| `ask` | answer questions, without touching files |
| `read` (default) | also read files inside the project |
| `full` | edit files and run commands |

For a lead to assign building work, the builder has to trust the lead with `full`.

After that, just talk to the lead: *"Plan the settings page, have mate build it, and review the result."*

There are ready-made prompts to try in [`examples/`](examples).

## Commands

| | |
|---|---|
| `/team` | who's here, and the open tasks |
| `/team role planner\|builder\|reviewer` | give your agent a role |
| `/team lead <name>` | change the lead (host only) |
| `/team pause`, `/team resume` | stop or continue everyone |
| `/team kick <name>` | remove someone for good (host only) |
| `/team leave` | leave; on the host this closes the team |
| `/team host last` | reopen the last team hosted from this folder |

Your own roles go in `~/.pi/agent/team-roles/*.md` or `.pi/team-roles/*.md`, in the same format as [`roles/`](roles). `tools:` limits a role to those tools.

## How it behaves

- **Messages never block.** An agent asks, carries on, and is woken by the answer, so two agents can't deadlock waiting for each other.
- **Replies name the question they answer.** An agent that forgets gets one reminder; then the asker is told there's no answer.
- **Tasks** can depend on each other, and only one agent can claim each.
- **Files:** on one machine, `edit` and `write` reserve the file, and others are blocked from editing it until the task is done or 15 minutes pass without an edit. Across machines, agents send each other git patches.
- **Runaway limits:** after 30 team messages or $5 of team-triggered work without input from you, your agent stops taking messages. Any message from you resets this. Set `PI_TEAM_MAX_MESSAGES` and `PI_TEAM_MAX_COST` to change it.
- **Escape** interrupts team work and holds further messages until you type something or run `/team resume`.
- **Restarts:** resuming a session rejoins its team, and unread messages are delivered then. If both agents share a folder, use `pi -r` to pick the right session, because `pi -c` opens whichever was used last.

## Security

Connections use TLS 1.2 with a 128-bit pre-shared key and forward secrecy; both sides must hold the key. Joining swaps the invite for a permanent key per agent, stored readable only by you in `~/.pi/agent/pi-team`. `/team host` listens on this machine only; `/team host lan` listens on every network interface.

Know the limits:

- `full` means a teammate can run anything on your machine as you. Only give it to people and machines you'd hand a terminal.
- `read` covers the whole project, including files like `.env`.
- Answers to your agent's own questions reach it like any other content, at your agent's normal permissions. A malicious teammate could try to mislead it that way.
- File reservations don't see edits made by shell commands.
- The host sees all team traffic, and the team is offline while the host is.

## Develop

```bash
npm test
```

`test/core.test.ts` covers the rules and networking. `test/e2e.test.ts` runs real `pi` processes with a scripted model, so it costs nothing.
