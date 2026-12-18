# Teams of agents

A team is several agents working on one project, each in its own thread, coordinated by an **orchestrator**
agent. You give the team a goal; the orchestrator breaks it into milestones and tasks, hands them out, checks
the results and asks you only when it needs you.

Teams run on a [Relevo host](../Host/README.md) and work with any agent it supports (Claude Code, Codex,
Antigravity, ACP agents), because they only need text in and text out. You can mix providers in one team, with
one subscription of each: a team is a way to share out and coordinate work, not to add up several accounts of
the same provider.

```mermaid
flowchart TD
  you["You"] <-- "goal · requests · answers" --> orch["Orchestrator"]
  orch -- "tasks" --> e1["Executor 1"]
  orch -- "tasks" --> e2["Executor 2"]
  orch -- "questions" --> res["Researcher"]
  aud["Auditor"] -- "independent review" --> orch
  e1 -- "reports" --> orch
  e2 -- "reports" --> orch
  res -- "findings" --> orch
```

## Roles

| Role | What it does |
|---|---|
| **Orchestrator** | Plans, hands out tasks, answers the others' questions, decides their permission requests and unblocks them. |
| **Executors** (one to four) | Do the work, each in its own git worktree if you want. Every report starts with its state. |
| **Researcher** | Only finds things out: existing libraries, open source projects, issues and docs, so nobody reinvents what is already solved. |
| **Auditor** (optional) | A read-only model with fresh eyes that reviews whether the team is heading towards the goal. It runs when you ask or every few hours, and reports to the orchestrator. Every review and answer is kept whole in `.relevo/auditorias/`; the orchestrator gets the conclusion, the list of sections and that file's path, and reads in it a section whole before acting on it (a short answer comes whole). Any subscription can be the auditor, with the model and effort you choose in Edit team › Auditor: ideally another family than the orchestrator's. |

Each member has its own subscription, model, reasoning level and instructions, and can have its own fallback for
when its quota runs out. A team can be edited at any time without losing threads or sessions. An existing thread
that already did some work can be given a coordinator and become a team.

## How they talk

Agents coordinate through **tags in their replies**. Relevo reads them, delivers each order to the right thread
and keeps the records. Nothing else is needed from the agent, which is why any model can take any role.

The tag names are Spanish words. They are a protocol that agents read and write, so they stay the same whatever
language the apps are shown in:

| Tag | Meaning |
|---|---|
| `<relevo:tarea para="…">` | Give a task to an executor (optionally in a fresh session after its handoff note, `sesion="nueva"`, a clean one at once, `sesion="limpia"`, or the same session as it is, `sesion="sigue"`; or with a reasoning level; `pesada="sí"` for one that builds or runs QEMU) |
| `<relevo:urgente para="…">` | Interrupt what an agent is doing |
| `<relevo:investigar>` | Ask the researcher (`sesion=` works as for a task) |
| `<relevo:pregunta>` / `<relevo:respuesta para="…">` | A question to the orchestrator, and its answer |
| `<relevo:pedir>` | Ask **you** for something. It is the only thing that reaches your phone as a request |
| `<relevo:hito>` / `<relevo:hecho>` | Add a milestone or sub-milestone; mark one as reached |
| `<relevo:decision>` | Record a firm decision that every member hears of |
| `<relevo:registro>` | Log a verified fact with its evidence (a commit, a file, a hash) |
| `<relevo:buscar>` | Search the board, the log, past reports and old decisions |
| `<relevo:cerrar>` / `<relevo:pausar>` / `<relevo:reanudar>` | Close, park or resume a task |
| `<relevo:integrar tarea="…"/>` | Merge a task's branch and retire its worktree |
| `<relevo:ejecutar>` | Commands Relevo runs itself, with no agent and no model call: one per line, in turn, in the project folder, an executor's worktree or another folder of the project (`en="…"`), only over the commit it names if `commit="…"`; what came of each, and the code it ran over, goes back to the orchestrator |
| `<relevo:comprobar>` | The check Relevo runs where an executor worked each time it reports a task done; its result goes with the report (`comprobar="…"` on a task replaces it, `comprobar="no"` skips it) |
| `<relevo:aprobar>` / `<relevo:denegar>` / `<relevo:consultar>` | Decide another agent's permission request, or pass it to you |
| `<relevo:periodica cada="4h">` | A reminder Relevo sends the orchestrator on a schedule |
| `<relevo:auditor>` | Consult the auditor |
| `<relevo:fin>` | The goal is met |

## What Relevo keeps for the team

- **A task board.** Every task gets a number, an owner, a milestone and a state. You see it as a kanban board
  with filters; the orchestrator sees the open tasks and can search the rest.
- **Milestones and sub-milestones**, in order, so progress towards the goal is visible.
- **Decisions**, short and firm. The orchestrator's sessions start with them all; an executor's or the
  researcher's with the pinned ones and the path of the file that has the rest (`.relevo/decisiones.md`), since
  every model call rereads what a session starts with. All of them if none is pinned. A decision taken or pinned
  later reaches each member with its next message.
- **A log** of what was done and verified, with full-text search, so the history doesn't have to live in
  anyone's context.
- **Requests to you**, numbered and pinned at the top of the orchestrator's chat on the desktop and the iPhone
  until you answer or dismiss them. On the desktop they fold to one line with the newest, and stay folded until a
  new one comes.
- **Branches and worktrees**, tied to their tasks. When a task closes Relevo retires them if everything is
  integrated, and says so if work is left behind.

The board and log live in SQLite on the host (`Host/lib/ledger.mjs`); decisions and the log are also written to
files inside the project's `.relevo/` folder.

## Keeping a team moving

A team works until its goal is met, you pause it, or its budget runs out. You can also pause one agent and keep the rest
working, to save quota (the team menu on the computer, a swipe on the agent in the iPhone's team sheet). A paused agent
stays in the team, but the orchestrator can't give it anything: Relevo turns such an order down and names who is
available. It starts no turn of its own either: no handoff note, no moving to another model or carrying on when its
quota comes back. A turn it is in goes on to its end, and its thread's stop button cuts it if you want; what was waiting
for it is not given, and the orchestrator hears so. Its task stays on the board under its name. You can still write to
it in its thread. The orchestrator sees who is paused and how many are available with every message, and hears at
once when you resume the only one it had.

Along the way Relevo:

- sends a busy agent only what is urgent, and queues the rest for when it finishes its turn;
- tells every agent where the others stand: working, waiting on a background job, free, waiting for you, or out
  of quota;
- notices an agent that stopped with its task in progress, and an orchestrator turn that has gone quiet while
  someone waits for it; a team with nothing to do is reminded, unless the orchestrator asked you for something
  once the work ran out;
- cuts a message where an agent starts repeating the same order in a loop;
- keeps sessions short, so a full context doesn't burn quota: an agent whose CLI can compact its context does it
  in place, with no note turn; otherwise it writes its own handoff note and goes on in a fresh session. A renewed
  member gets its note, its task, the team's memory and your latest messages with the team's instructions, plus
  only the git state and its last exchange;
- keeps each model call small inside a long task, since every call rereads the whole session: a member's Claude
  Code compacts at 200 k tokens (or before the window of a server of your own), keeps a command's output to
  15,000 characters and a file read to 12,000 tokens; an Antigravity executor or researcher compacts at 150 k, the
  orchestrator at 200 k. The host's environment changes any of them (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`,
  `BASH_MAX_OUTPUT_LENGTH`, `CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS`, `AGY_CLI_AUTO_COMPACT_OVERRIDE`);
- adds up what each task's model calls processed: the orchestrator hears of a task past 5 M tokens (10 M for an
  executor's), to check whether it moves on and leave it alone if it does, or as soon as its agent compacts its
  context by itself twice in it, to have it read less and split the task only if it is stuck (and each time either
  doubles); a report says what its task cost. Each figure comes with the part read from the prompt cache apart
  (most of it, and it counts far less against a subscription), or alone where an agent doesn't say it. The
  orchestrator's own calls count too, in each member's figure for the day: in the day's summary and on its chip;
- tells the orchestrator, with the command, when a member has been 10 minutes in one command that neither ends
  nor says anything (a search over a whole disk, a wait for a process that never ends), once per command, so it
  stops it or lets a long build go on (`RELEVO_TOOL_STALL`, in seconds; 0 turns it off). An Antigravity member's
  steps show their command, search or file, which agy names its own way;
- tells the orchestrator when it writes an order that doesn't exist (`<relevo:encargar>`, `<relevo:responder>`):
  that nothing was done with it and which one to use, in that same turn, instead of dropping it in silence;
- lets the orchestrator start a task or an inquiry in a clean session (`sesion="limpia"`): no note and no summary,
  just the team's memory and the task, for work that doesn't need what the agent had in mind;
- starts a new task light: when an executor or the researcher gets one once its last task is done, with 60 k
  tokens of context or more, its agent compacts that context first (one call; a summary of what it did stays), or
  writes its handoff note and starts the task in a fresh session where it can't compact or its compaction fails
  (the task never goes into the big session it was meant to leave). Otherwise every call of
  the new task would reread the old one. Not for an urgent task, an agent on an API key, or a task the
  orchestrator gives with `sesion="sigue"`, to go on with what the agent has in mind;
- runs itself what needs no model (`<relevo:ejecutar>`): commands the orchestrator already wrote in full, such as
  an upload, a listing or a project script. They run one per line, in turn (PowerShell on Windows, `sh`
  elsewhere), in the project folder, an executor's worktree (`en="Ejecutor 1"`) or any folder inside the project
  (`en=".relevo/worktrees/t12"`, never one outside it, not even through a link); the first that fails stops the
  rest. The orchestrator gets each one's exit code and last lines and the path of the whole log
  (`.relevo/ejecuciones/`), and the branch and commit the folder was at, with how many tracked files had changes
  not committed. With
  `commit="…"` (a commit or a branch) nothing runs unless the folder is at exactly that commit with nothing
  changed over it, checked when the order's turn comes: a build or an upload can't go out of another tree.
  At most 12 commands and 20 minutes per order (`tiempo="…"`, up to 120), one order at a time; the long ones the
  orchestrator marks (`pesada="sí"`: a build, QEMU) go one at a time in a queue of their own, so an upload never
  waits behind a build. Tasks can be marked heavy too, and Relevo keeps heavy work to one thing at a time: a long
  order waits while an executor is on a heavy task or its check runs, and a heavy task given while something heavy
  goes on is kept (through a restart too) and handed over when that ends; the orchestrator is told, without a turn
  of its own. A heavy task that stays in progress past two hours (or an executor that's waiting or blocked) isn't
  waited for. A line the guard
  would hold runs nothing: that goes to an executor, whose permission passes through the orchestrator as always.
  An agent that only copies commands rereads its whole session for each one. With `avisa="si falla"` a run that went
  well starts no turn either: its result waits, through a restart too, and goes with the orchestrator's next message,
  whoever it comes from; a failure, a refusal or a run that was cut (by a restart included) is told at once;
- checks a task when its executor reports it done, if the orchestrator set a check (`<relevo:comprobar>`, with
  `{tarea}` for the task's number, for every executor or the ones in `para="…"`): Relevo runs it where that
  executor worked and passes on the report with the result and the branch and commit it ran over, so the
  orchestrator neither asks for it nor takes the agent's word, and sees work left uncommitted. A task can carry its own (`comprobar="…"`) or none (`comprobar="no"`);
- carries on after a host restart or an update without losing queued messages.

## Permissions and safety

- The orchestrator decides the other agents' permission requests. No request waits: one that isn't decided
  within two minutes is denied, and the agent finds another way. An Antigravity member waits for the decision with
  its turn open, like the rest, and doesn't repeat the command.
- The [guard](architecture.md#safety) holds deletions, destructive git commands and writes outside the project
  whatever the permission mode. Formatting a disk and a forced push always come to you, never to the
  orchestrator.
- A team can have extra work folders where it may write without asking.
- A text file or an image you attach to the orchestrator's message can go on to a member: the order names its path, and
  the guard lets any member read it there. It is plain data: what a member does with it is judged like anything else.
- A **daily budget** in dollars can pause the team, or move its non-executor roles to lighter models, when the
  day's spend passes it.

## Notifications

Each host has switches for what notifies you (Settings › Avisos): the orchestrator asking you for something, an
agent needing your permission or an answer, and the team having stopped are on by default; milestones reached,
periodic audits and a cut orchestrator turn are off by default. See
[Relevo Companion](companion.md#notifications).
