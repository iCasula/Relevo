# Changelog

Notable changes to Relevo, newest first. Versions are the host's (`Host/VERSION`); every one is a
[GitHub release](https://github.com/iCasula/Relevo/releases). The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## 0.7.113 — 2026-12-18

### Fixed

- **The orchestrator no longer reads the auditor's review cut short.** Reviews and answers were cut at 7,000
  characters with only a trailing «…» to show it, so a review of 16 points could reach it only to the third. Each is now
  kept whole in the project's `.relevo/auditorias/`, and the orchestrator gets its index instead: the conclusion and one
  line per section, taken from the review's own headings, with the path of the file and the rule to read a point whole
  there before giving an opinion on it, asking for work or changing the plan, and the whole file for an opinion on all
  of it. The auditor is asked to head each section. An answer to the orchestrator's question up to 6,000 characters
  still comes whole. What is left in the outside auditor's mailbox (cut at 12,000 before, or 6,000 when an agent left
  it) and a message given again after an empty turn now go whole up to 100,000 characters, and past that with a notice
  and where to read them whole.

## 0.7.112 — 2026-12-18

### Added

- **One agent of a team can be paused, to save quota, without taking it out of the team.** From the team menu on the
  computer, or by swiping the agent in the iPhone's team sheet. The orchestrator can't give it anything (Relevo turns
  the order down and names who is available), and it starts no turn of its own; a turn it is in goes on to its end.
  The orchestrator sees who is paused and how many are available, and hears at once when you resume the only one it
  had. Hosts that offer it say so with the new capability `teamMemberPause`.

## 0.7.111 — 2026-12-17

### Added

- **Text files can be attached to a message.** A patch, a log, a script or a table goes in as an image does: dropped,
  pasted or chosen with the new clip in the composer, up to 10 MB each. The host keeps it as plain data and the message
  names its path; it is never opened or run. What isn't text is refused by what is in it, whatever its name says. The
  iPhone still attaches images only.
- **The orchestrator can ask to hear of a command only if it fails.** With `avisa="si falla"` in `<relevo:ejecutar>`, a
  run that goes well doesn't start a turn: its result waits, through a restart too, and comes with the orchestrator's
  next message. A failure, a refusal or a run that was cut still reaches it at once.
- **Agents can run on a Mac with the same host as on Windows and Linux.** `Host/deploy/install-mac.sh` installs it as a
  service that starts when you sign in and comes back on its own if it stops, with no administrator rights. Run again,
  it keeps your settings; `--uninstall` takes it away and leaves the data.

### Changed

- **A team's task says how much of what it cost was read from cache.** The report of a task and the warnings about a
  long one gave a single figure, of which nine tenths can be cached tokens that count far less against a
  subscription. Now the two parts are told apart.
- **The orchestrator's own model calls count in the team's spend.** Each member's figure for the day adds up its
  calls, turns that were stopped included, with the cached part; it shows on the agent's chip and in the day's
  summary.
- **An executor or researcher starts with the pinned decisions only, and where to read the rest.** The whole list was
  some 17,000 characters that every model call read again. The orchestrator keeps it all, and so does everyone when
  no decision is pinned or there is no file to look them up in. One pinned later reaches each member with its next
  message.

### Fixed

- **A code block inside a team order reaches the agent.** The orchestrator's order was read without its code blocks, so
  a task that carried the exact command in one arrived with a gap in its place, and commands to run written in a block
  were turned down as empty. A tag shown in a block is still only an example. Orders already sent aren't sent again
  after updating.
- **The guard now judges every action of an Antigravity agent, before it runs.** With agy 1.5.28 it judged none: agy
  says only that it denied «a command», not which one, so Relevo let it through, and the step ran again with every
  permission for the rest of the turn. Now agy asks Relevo before each action and waits: an ordinary one goes on at
  once, and a mass deletion or a write outside the project is held, wherever it comes in the turn. Reading files
  outside the project with agy's own tools is held too, as with the other agents.
- **An Antigravity agent no longer issues its first command twice.** Nothing is denied and run again in full access:
  the turn goes on in the same process. With an agy that doesn't run Relevo's hook it works as before, and the thread
  says what that leaves unchecked.
- **The Mac app also runs one Antigravity reply at a time per thread.** A step allowed while another turn ran could cut
  that turn's reply short or lose it. It now waits for the turn to end, and is dropped if the turn is cut or fails. It
  comes with the next build of the app.
- **Usage no longer overstates the cache of agents that speak ACP** (Gemini CLI, Grok Build and others): the cached
  share was worked out over the input and then applied to the whole turn.

## 0.7.110 — 2026-12-17

### Fixed

- **One broken model no longer leaves the iPhone on «Connecting…».** A subscription's model saved without its id made
  the app drop everything the host sent, with no error shown. The host now repairs such a list when it starts and
  never sends a model without an id.
- **The iPhone and Mac apps leave out only what they can't read.** One model, account, project or thread that doesn't
  decode is skipped and the rest is shown. It comes with the next build of each app.

## 0.7.109 — 2026-12-16

### Fixed

- **Two Antigravity replies no longer land spliced in one message.** When agy ended its turn at a step it was denied,
  the next message in the queue could start while Relevo let that step through, so two agy processes answered the
  same conversation into the same message, a team's orders included. Only one runs per thread now: the allowed step
  goes on in the same turn, before the queue, and a permission given while another turn runs waits for that turn to
  end.
- **A turn that was cut leaves nothing in the next one.** What it still prints is neither shown nor run as orders,
  the steps it was denied are not retried, and a failure in the turn after it is reported instead of being taken for
  the cut.

## 0.7.108 — 2026-12-16

0.7.107 was tagged but never released: its version file was empty.

### Changed

- **A team's long task is no longer cut for what it costs.** When a member's task has processed many tokens, the
  orchestrator is now told to check whether it moves on (new commits, another step, a different error) and to leave
  it alone if it does; only a task that repeats the same failure is stopped. The old notice asked it to close the
  task and split the rest, which could stop one whose code was already done. It comes at 10 M tokens for an
  executor, whose code tasks ordinarily cost 3.5 to 5 M, and stays at 5 M for a researcher.
- **An agent that compacts its context twice in one task is asked to read less and go on.** The orchestrator splits
  the task only if it is stuck.

## 0.7.106 — 2026-12-15

### Fixed

- **Messages waiting in a queue go out in the order they arrived.** While Relevo waited to restart for an update,
  or every agent was already working, what reached a thread (an orchestrator's team reports, for example) went out
  newest first, so the first report was read last. Now the oldest goes first. A message the queue hands out that
  still can't start keeps its place at the front, and one sent to go now still goes ahead of the rest.

### Removed

- **OpenCode.** Relevo no longer offers OpenCode as a subscription: Settings › Subscriptions › + doesn't list it,
  and an OpenCode account already added is no longer shown or used: its threads, team members included, move to
  the first subscription in your list. `relevo-host login opencode` is gone too.

## 0.7.105 — 2026-12-15

### Fixed

- **A Gemini CLI account with an API key shows its models.** Its check (Check, Refresh list, and the periodic one)
  now asks Gemini CLI for the models it offers with the key: it authenticates and opens a session without a prompt,
  which spends nothing. Until now the list stayed empty until a thread used the account. The key field also hints at
  the AQ.… keys Google AI Studio gives now. Its spend and remaining credits can't be read with an API key (Google
  shows them only in AI Studio and in the Cloud console), so the Spend section still doesn't show them.

## 0.7.104 — 2026-12-15

### Added

- **Gemini CLI with a Gemini API key.** Settings › Subscriptions › + › Gemini API · Gemini CLI (API key) adds Gemini
  CLI running on a key from [Google AI Studio](https://aistudio.google.com/apikey), paid per use by the billing
  account of the key's Google Cloud project (and any credits it has). The account keeps Gemini CLI's settings in a
  folder of its own on the host (`GEMINI_CLI_HOME`) and authenticates with the key's method there, so the Gemini CLI
  sign-in in your own `~/.gemini` stays as it is (switching methods there would sign you out). It never takes a
  `GEMINI_API_KEY` or `GOOGLE_API_KEY` from the host's environment. Its check asks the Gemini API whether the key
  works (that spends nothing), and a key Google doesn't accept shows as a sign-in problem. The Gemini CLI account
  without a key runs as before.

## 0.7.103 — 2026-12-15

### Fixed

- **A tag that is only named is not taken for an order.** When an agent named a tag in a code span
  (`` `<relevo:pedir>` ``) and gave the real order further on, the mention was read as the order's start and
  swallowed everything up to the real closing tag: the request, task or command went out with the prose in
  between as its text, and an order in between (a decision, a record) was lost. Tags in one-line code spans now
  stay text, as those in code blocks already did, for the host, the desktop and web interface and the iPhone app.
  The notice about an order that doesn't exist leaves them alone too.

## 0.7.102 — 2026-12-15

### Fixed

- **An order that doesn't exist is no longer dropped in silence.** When a team's orchestrator writes a tag that is
  not one of Relevo's orders (`<relevo:encargar>`, `<relevo:asignar>`, `<relevo:responder>`), Relevo tells it in
  that same turn that nothing was done with it, that what it carried reached nobody, and which order to use
  instead (`<relevo:tarea para="…">`, `<relevo:respuesta para="…">`, `<relevo:urgente para="…">`), or the list of
  orders when it can't tell which one was meant. Until now the member it was for waited, idle, until someone
  noticed. Orders written inside a code block, or only mentioned without being closed, are still not read.

## 0.7.101 — 2026-12-13

### Added

- **OpenCode as a provider.** A host can run [OpenCode](https://opencode.ai) with your own plan (OpenCode Go, say)
  as one more subscription: add it in Settings › Subscriptions and sign in with `relevo-host login opencode` in a
  terminal on the host. Relevo talks to it only over `opencode acp`, for its sessions, its check and its sign-in
  (`opencode acp --login`), and runs no other command or provider's CLI for it. The account keeps its sign-in and
  sessions in its own folder, apart from the OpenCode you use yourself. Its check opens a session without a prompt,
  so nothing is spent: the models it offers, with each one's effort levels, are the ones you pick for a thread or a
  team member, for example as the team's auditor in Edit team › Auditor. OpenCode doesn't report its quota to
  other programs, so Relevo can't show it. Install it with `npm install -g @opencode/cli`.

### Fixed

- **An ACP agent's mode and effort apply.** An agent that gives its modes and effort levels as session options
  (OpenCode's build and plan agents, its models' variants) kept its defaults: plan mode, which keeps the auditor
  read-only, and the effort you chose were ignored. They now apply before the session's first prompt, and the
  auditor may read with an ACP agent's search and fetch tools.

## 0.7.100 — 2026-12-12

### Fixed

- **An Antigravity agent no longer says it compacted when it didn't.** When a team member got a new task with a
  big context, Relevo asked agy for `/compact`; an agy that hands it to the model as a message got an answer ("I
  can't run /compact") and Relevo still said «Contexto compactado», so the session kept growing task after task.
  A compaction now counts only when agy reports it. If agy took the command as a message, no session on that
  subscription asks again until the host restarts, and the new task starts in a fresh session after a handoff
  note instead of going into the big one.

## 0.7.99 — 2026-12-12

### Fixed

- **An inquiry starts in the session the orchestrator asks for.** `sesion="limpia"`, `"nueva"` and `"sigue"` on
  `<relevo:investigar>` were ignored: the researcher always went on in its old session, which could already be
  compacted and lose the task it was given. They now work as they do on a task.

## 0.7.98 — 2026-12-11

### Fixed

- **A long message you opened folds again.** A message from Relevo or another agent (a run's result, a report)
  folded again only from a small arrow at the far end of its header, out of sight once you had read down a long
  one. Its whole header folds it now, and so does «Plegar» at its end, which brings the header back into view.

## 0.7.97 — 2026-12-11

### Added

- **Model suggestions turn off from the suggestion itself.** «Desactivar» on the desktop's suggestion card, «Turn
  off» on the Mac's and «Turn off suggestions» in the iPhone card's menu stop Relevo suggesting a model as you type,
  in every thread at once. The iPhone's Settings now has «Relevo suggests» too, to turn them back on.
- **Threads in your own order.** Drag a project's threads in the desktop's sidebar, or use Reorder on the iPhone:
  the host keeps the order and every client shows it, a team moving as one. A new thread still comes first, and
  «Sort threads by recent activity» in the project's menu goes back to the usual order. Hosts and apps that don't
  know of it ignore it.
- **A team can be edited from the iPhone.** Edit in the team's sheet changes the goal, each agent's name,
  subscription, model, reasoning and instructions, who is in the team, the daily budget, the guardrail and whether
  the orchestrator decides permissions. The plan for when the quota runs out, the auditor and periodic tasks stay
  on the desktop.

### Changed

- **A team's requests to you fold on the desktop.** The pinned requests fold to one line with the newest, and stay
  folded until a new one comes.
- **Commands and their output fit the iPhone's screen.** An order to run commands shows them one per line,
  numbered as its result names them, with where and over what they run. Code blocks wrap in a smaller font (↔
  scrolls them sideways again), and a long one shows its first and last lines, where a failure is.

## 0.7.96 — 2026-12-10

### Added

- **The orchestrator hears of a command that hangs.** A member's command that never ended (a search over a whole
  disk, a wait for a process that wouldn't finish) held its task for 23 to 44 minutes, and the orchestrator only
  noticed by the clock. After 10 minutes in one command with no end and no output, it now hears which command it
  is and decides whether to stop it; once per command, not for a permission being asked
  (`RELEVO_TOOL_STALL` changes the time).

### Fixed

- **An Antigravity member's steps say what they do.** agy names a command `CommandLine` (and a search `Query`, a
  file `AbsolutePath` or `TargetFile`), so every command showed only as «run_command» and nobody could tell which
  one had hung. Steps now show the command, the search or the file, and a command counts as one everywhere else.

## 0.7.95 — 2026-12-10

### Added

- **An upload doesn't wait behind a build.** A team's command runs went one at a time, so an FTP upload the
  orchestrator ordered waited for a build of 20 minutes to end. An order marked `pesada="sí"` (a build, QEMU,
  tests that compile) now goes in a queue of its own, also one at a time, and the rest run beside it.
- **Relevo knows which tasks are heavy, and heavy work goes one thing at a time.** The orchestrator marks a task
  `pesada="sí"` too: a long order waits while an executor builds or its task's check runs, and a heavy task given
  while something heavy goes on is kept, through a restart too, and handed over when that ends, with the
  orchestrator told in its next message. A task still in progress after two hours isn't waited for: the orchestrator
  hears why, and an executor that's waiting or blocked isn't counted as building. After a restart, an order that
  never got to start is told apart from one that was cut while it ran.

### Changed

- **The orchestrator hears sooner of a task that runs away.** It heard of a task past 10 M tokens; one executor
  read whole files and logs, compacted its context every four minutes and got there in half an hour. It now hears
  past 5 M tokens, and as soon as a member's agent compacts its context by itself twice in one task (Antigravity,
  Claude Code or Codex), with what the task has cost so far, and again each time either doubles.

## 0.7.94 — 2026-12-09

### Added

- **A command run can go in any folder of the project.** `<relevo:ejecutar en="…">` took only a member, for its
  own worktree, so a team whose main branch lives in a worktree no member has as its own (one shared for
  integrating) couldn't build there, and `commit="…"` checked the project folder instead. `en=` now also takes a
  folder of the project, relative or absolute (`en=".relevo/worktrees/t12"`); one outside it, even through a
  link, runs nothing.

## 0.7.93 — 2026-12-09

### Added

- **Commands a team needs no model for, run by Relevo.** The orchestrator writes `<relevo:ejecutar>` with one
  command per line: an upload, a listing, a project script it already knows in full. Relevo runs them in turn in
  the project folder (or an executor's worktree, `en="…"`), with PowerShell on Windows and `sh` elsewhere, stops
  at the first that fails and tells the orchestrator each one's exit code and last lines, with the whole log in
  `.relevo/ejecuciones/`, and the branch and commit the folder was at, with any changes not committed. With
  `commit="…"` (a commit or a branch) nothing runs unless the folder is at exactly that commit with nothing
  changed over it, so a build or an upload can't go out of another tree, as some had on one host. A line the
  guard would hold runs nothing and goes to an executor instead. On one host
  an agent that only uploaded files by FTP went through 3.5 M tokens in a day on 82 commands it was handed word
  for word.
- **A task is checked when it's done.** With `<relevo:comprobar>`, the orchestrator sets a check (`{tarea}` is the
  task's number) that Relevo runs where the executor worked each time it reports a task done; the report reaches
  the orchestrator with the result and the branch and commit it ran over, so it neither asks for the check nor
  takes the agent's word, and sees a task done on another branch or with its work not committed. A task can carry
  its own (`comprobar="…"`) or none (`comprobar="no"`).

### Changed

- **A team's long tasks stop rereading huge sessions.** Every model call of a turn rereads the whole session,
  and Claude Code compacts only near the window it knows for the model: a million tokens for one it doesn't
  know, like DeepSeek's. On one host two executors on DeepSeek went through a night of tasks at about 205 k
  tokens a step, with sessions of 320–490 k before anything compacted them, some 285 M tokens. A team member's
  Claude Code now compacts inside a turn at 200 k (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`), keeps a command's output
  to 15,000 characters and a file read to 12,000 tokens; an Antigravity executor or researcher compacts at 150 k
  instead of 200 k. The host's environment still sets any of them.
- **The orchestrator sees what a task costs.** Relevo adds up what each model call of a member's task processed:
  the report says it («Ha costado 1,5 M tokens en 37 llamadas al modelo»), and past 10 M tokens, and each time
  that doubles, the orchestrator is told while the task still runs, to cut it or split it. One task of 127 steps
  had gone through 25 M tokens unnoticed.
- **Executors wait for a long build in one go.** Their instructions say so: each check of something still
  running is a step that rereads the whole session.

### Fixed

- **A request the orchestrator withdraws no longer looks like one for you.** `<relevo:pedir quitar="7"/>` showed
  in the colour of a request, open, on the desktop and the iPhone, as if it asked you something; it is grey and
  folded now, «Ya no te pide».
- **A relay goes only to a model its account offers.** A plan made before an account's list changed could name
  a model the account no longer takes: three of a team's members had Codex · gpt-6.1-sol as their fallback on a
  ChatGPT sign-in that doesn't list it, so every message failed on the relay and the agent went back and forth.
  Relevo now checks the account's list, goes to that account's strongest model when the plan's one is gone, and
  says so. When an account refuses a model anyway («not supported when using Codex with a ChatGPT account»),
  Relevo doesn't try it there again for a day: a relayed thread goes on with another model of the account, and a
  thread on a model you chose tells you which ones the account offers.
- **Claude Code on a server of your own compacts before the server's window inside a turn too**, in a team or
  not: the renewal at 75 % of it came only between turns, and a long turn could still outgrow what the server
  takes.
- **An orchestrator waiting for your answer isn't woken to say so again.** A team with nothing to do is
  reminded after 15 minutes, unless the orchestrator's last words were a question; one that asked you with
  `<relevo:pedir>` was woken anyway, and spent a turn rereading its session to answer that it was waiting.

## 0.7.92 — 2026-12-07

### Fixed

- **A session on a server of your own is renewed before the server's context is full.** Claude Code doesn't know
  the size of a model it doesn't know and reports a window of 1M tokens, so a session on a local llama.cpp server
  started with `-c 131072` was renewed only at 400 k, long after the server had stopped taking its requests. For an
  «Anthropic-compatible API» account with an address of its own, Relevo now asks the server how much context it
  gives a request (llama.cpp's `/props`, vLLM's `/v1/models`) and counts the session against that: it's renewed
  at 75 % of it, whatever renewal the thread has, and the thread shows the server's size. A server not reached yet
  (still loading its model) is asked again at most once a minute.

## 0.7.91 — 2026-12-06

### Fixed

- **Claude Code on a server of your own keeps working through a long task.** Since Claude Code 2.1.304 its tool
  search is on behind any Anthropic-compatible server too: some tools come only after a search, whose answer
  carries a `tool_reference` block that only Anthropic's API takes. A local llama.cpp server's chat template refuses
  it with a 500, and Claude Code drops the block only after a 400 or 422, so every later request of that session
  failed the same way until it was replaced. An API account on another provider's server now runs Claude Code
  without tool search (all its tools come upfront), and one on a server of your own without pre-release fields
  either; the host's environment can still set both.
- **A session the server no longer takes starts over.** When a server refuses something already in a session,
  Relevo leaves that session with a notice, and the next message starts a new one with the thread's context,
  instead of failing every request after it.
- **A turn Relevo cut is not an error.** When you stop a Claude Code agent, or an urgent message interrupts it,
  Claude Code ends the turn as an error during execution, and Relevo showed it as one. It's what was asked.

## 0.7.90 — 2026-12-06

### Fixed

- **A team's Antigravity agents report as soon as their turn ends.** Since 0.7.87 agy goes on in a second run after
  the first command Relevo lets through, and on a long thread Relevo lost track of where that second part began: a
  thread keeps only its newest 1,500 items when it's saved, and Relevo remembered a position in that list. An
  executor's or the researcher's report came out empty and reached the orchestrator about a minute later, from the
  safety net; an orchestrator on Antigravity was told its turn had ended without an answer, and answered the same
  message twice. Relevo now remembers the last item it reported, not its position.
- **Back in its own session, an agent hears what happened while it was away.** Coming back to a provider's session
  within 12 hours, what it was told was counted from a position in the thread's list, which saving had moved, so it
  could hear nothing of what happened meanwhile. It's now counted from the time it left.

## 0.7.89 — 2026-12-06

### Changed

- **A team member starts a new task light.** When an executor or the researcher gets a task once its last one is
  done, with 60 k tokens of context or more, its agent compacts that context first (one call, and a summary of
  what it did stays), or writes its handoff note and starts the task in a fresh session where it can't compact.
  Every model call of a task rereads the whole session: on one host an Antigravity executor carried 85 k tokens
  into a task of about 45 calls, some 4 M of its 6.9 M tokens. Not for an urgent task or an agent on an API key;
  the orchestrator keeps the session as it is with `sesion="sigue"`.
- **Executors and the researcher are told to keep their sessions small:** each step rereads everything, so they
  filter what commands print and read only the parts of files and pages they need.

## 0.7.88 — 2026-12-06

### Added

- **Hide threads and projects.** «Hide thread» and «Hide project» in their menus on the desktop (right click),
  and on the iPhone (swipe a thread; touch and hold a project's +). Nothing is deleted or stopped: a hidden thread
  keeps working and comes back to the list while it needs you (a question, a permission). «Show hidden», at the
  end of the list, shows them dimmed, where «Show thread» and «Show project» bring them back; searching on the
  iPhone finds them too. Adding a hidden project again shows it. The host keeps what you hid, so every app sees
  the same list.

## 0.7.87 — 2026-12-06

### Fixed

- **Antigravity agents in full access run their commands outside agy's sandbox, for real this time.** The
  setting 0.7.86 passed (`enableTerminalSandbox: false`) didn't do it: since agy 1.5.7 a headless run starts in
  Auto mode, which runs every command in the sandbox whatever that setting says. In full access agy now runs in its
  Default mode (`agentMode: ""`), as before agy changed its default: a command runs outside the sandbox, and under the
  guard the first one in a turn comes to Relevo, which lets it through and goes on without asking again in that
  turn.

## 0.7.86 — 2026-12-06

### Fixed

- **Antigravity agents in full access can run commands on Windows again.** agy ran every command in its own
  terminal sandbox, which on some Windows hosts can't start any program (exit code -1073741502,
  STATUS_DLL_INIT_FAILED). Only some models (Gemini 4 Neon) get the parameter that steps out of it, so an agent on
  Gemini 4 Hydrogen couldn't run a single command. In full access agy now runs its commands outside that sandbox,
  as Codex does (`enableTerminalSandbox: false`, passed with `--settings` for each run and never saved). The other
  modes keep it, and an agy without that setting goes on as before.

## 0.7.85 — 2026-12-06

### Added

- **A clean session, with nothing handed over.** «Start a new session» in a thread's model menu (desktop and
  iPhone) starts the agent over at once: no handoff note turn, no summary and no trace, so it costs nothing. What
  was said stays in the thread for you, and no agent is told of it again, not even after a switch. «Switch to this
  model in a new session» does the same with another model or provider. In a team, the agent gets the team's
  instructions and memory and its task, and the orchestrator can ask for it with `sesion="limpia"` on a task.
- **Native compaction before a handoff note.** A long session of an agent whose CLI can compact its own context
  (Claude Code's `/compact`, Codex's `thread/compact/start`, Antigravity's `/compact`) is compacted in place, with
  no note turn and nothing handed over; the turn isn't reported to the team, and what waits goes right after it.
  If it can't, or the context is still too big a few minutes later, the handoff note and the fresh session follow
  as before. A renewal you ask for always writes the note.
- **Antigravity runs as Relevo's own agent**, without the tools a coding agent here doesn't use (a browser driven
  pixel by pixel, image generation, the plugin marketplace, subagents): each model call carries about 5 k tokens
  fewer. It is written to agy's global agents folder; an agy that refuses it gets the same turn again with its
  own agent, and `RELEVO_AGY_ALL_TOOLS=1` in the host's environment keeps agy's default.

### Changed

- **Shorter handoffs for team members.** A renewed member already gets its note, its task, the decisions and your
  latest messages with the team's instructions; the handoff now adds only the git state and its last exchange
  (about 6,000 characters at most, from 14,000). The trace file a renewed session gets holds only the session
  that ended, and names the trace of the one before.
- **Idle renewal waits for the provider's cache.** With «Renew when idle too» on, an agent on Claude Code with a
  subscription (an hour of prompt cache) is compacted or renewed shortly before the hour, not after four minutes.

### Fixed

- **A message to Antigravity that starts with a slash is no longer run as a command.** agy ran it («/clear …»
  would empty the conversation, «/usage es…» failed); Relevo's messages, and yours in the Mac app, now go as
  text (`--disable-slash-commands`).

- **Antigravity agents spend less quota rereading.** agy compacts a conversation at 200 k tokens instead of near
  the model's window (a million with Gemini 4), so no model call rereads more than that; a threshold you set in
  the host's environment (`AGY_CLI_AUTO_COMPACT_OVERRIDE`) still wins. Relevo now knows the context of an
  Antigravity session (from each model call's usage, which agy reports), so it renews it like any other: a task
  the orchestrator gives in a fresh session (`sesion="nueva"`) gets one. Before, Relevo never knew the size,
  ignored that request, and executors piled task after task into one conversation that every step reread.
- **A fresh session the orchestrator asks for is no longer skipped when the size of the agent's context is
  unknown** (no model call yet since the host started, or a CLI that doesn't say it): an agent with a session
  writes its handoff note and takes the task in a new one.
- **What an Antigravity turn spends counts what the model read from its prompt cache.** agy leaves the cache out
  of `input_tokens` and `total_tokens`, and Relevo took it as already in: a turn of 30 steps that reread
  millions of tokens showed a few thousand, with the cache always at 100 %. The Mac app also added the whole
  conversation's running total to every turn; it now counts each model call once.

## 0.7.84 — 2026-12-06

### Added

- **The orchestrator keeps the plan tidy itself.** `<relevo:hito quitar="7,8">why</relevo:hito>` removes
  milestones that no longer serve, with their sub-milestones, and writes what they said to the log; one with
  open tasks under it stays until they are closed or moved. `<relevo:hito editar="7" padre="2">text</relevo:hito>`
  rewrites a milestone or hangs it, with its sub-milestones, from another one (`padre="0"`: top level), within
  the three levels. Before, it could only mark milestones reached, and asked you to remove the rest by hand.
- **The orchestrator can rewrite the team's goal** with `<relevo:objetivo>…</relevo:objetivo>`, when you ask for
  it or approve the text. Every goal change, also yours from the apps, keeps the previous goal in the log.

### Fixed

- **The Milestones tab of the team's memory opens again in the Mac app.** Since 0.7.76 it used a name it no
  longer defined, so drawing it failed and clicking the tab did nothing while the other tabs worked.

## 0.7.83 — 2026-12-05

### Fixed

- **A warning from git is not an uncommitted change.** Relevo read what git writes to stderr as part of the
  list of changed files, so a warning (a malformed `safe.directory` in the global git config, for one) made a
  clean worktree look like it had a change, and integrating its task was refused.

## 0.7.82 — 2026-12-05

### Added

- **Grok Build.** SpaceXSI's coding agent CLI (`grok`) as a provider, over its ACP interface (`grok agent stdio`),
  on the host and in the Mac app: your own Grok plan signed in with `grok login` in a terminal on the host
  (one per host, like every subscription), or a Grok API key that pays per use. The README notes what Grok's
  terms ask of its use.

### Changed

- **One subscription per provider.** The host refuses a second subscription of the same provider, and never
  starts a turn on one or moves work to one that exists from before. Pay-per-use API keys can still be added
  next to a subscription.
- **A Claude account signs in only in Claude Code's own flow**, in a terminal on the host: the apps show the
  command to run. Nothing typed in an app is passed to a CLI's sign-in any more.
- The project is released under the MIT License.
- **English and Spanish.** The desktop app, the host's messages, the Mac app, Relevo Hosts and the iPhone app
  follow the system's language. The desktop app can also be set to one in its Settings, and a host writes its
  messages in the language set with `RELEVO_LANG`. Instructions and tags that agents exchange are unchanged.
- The Windows installer is now `Install-Relevo.cmd`, and its messages follow the system's language.
- The repository's documentation was reorganised: a short README, and separate pages for the architecture,
  teams, the Mac app and the iPhone app.
- Added contribution, security and conduct guidelines, issue and pull request templates, third-party notices
  and a CI workflow that runs the host's tests and builds the macOS apps.
- Tests and the orchestrator's instructions use neutral examples.

### Removed

- Unused helpers in the desktop page and the Mac app.

### Fixed

- **A deletion run from code is held for what it deletes.** A `python -c` that removed a folder under `/tmp`
  while only reading a disk root (to check free space, say) went to you as a deletion on that disk's root, and
  was denied when nobody answered. Now the notice names the folder the code removes and the orchestrator
  decides it; a root or a whole work folder that the code really removes still goes to you, and a target that
  is only known when the code runs is said so.

## 0.7.81 — 2026-12-04

- You choose what notifies you, per host: a switch per kind of notification in Settings (iPhone and desktop).
  On by default: the orchestrator asks you for something, an agent needs your permission or an answer, and the
  team has stopped. Off by default: milestones reached, periodic audits and a cut orchestrator turn.
- A team paused by its budget now notifies you.

## 0.7.80 — 2026-12-04

- The auditor no longer notifies you: its reviews and answers go to the orchestrator, which asks you for what
  it needs.
- A consultation whose model runs out of quota is still answered as a consultation after moving to another
  model.
- Notifications no longer pile up on the iPhone: a thread's new one replaces its previous one.

## 0.7.79 — 2026-12-03

- The orchestrator receives permission requests in the middle of a long turn, so they no longer expire unseen.
- A handoff-note turn that has its note and doesn't advance is closed after a minute.
- The guard no longer mistakes a relative output path in a Python script for a write to a disk's root.
- Notices about old branches arrive once, in one line when there are many.

## 0.7.78 — 2026-12-03

- An agent that stops with its task in progress is noticed: after ten idle minutes the orchestrator is told, so
  it can ask the agent to carry on or give the task to someone else.

## 0.7.77 — 2026-12-03

- The orchestrator can close, pause or resume many tasks with one order without it being taken for a loop.

## 0.7.76 — 2026-12-03

- The orchestrator is told the number of each milestone it creates, search finds milestones, and the board
  expands the ones with open tasks.

## 0.7.75 — 2026-12-03

- With the app closed, the iPhone Live Activity changes only when there is something you should know.

## 0.7.74 — 2026-12-03

- Relevo hosts keep the iPhone Live Activity up to date with the app closed, using your own APNs key.

## 0.7.73 — 2026-12-03

- Push notifications are no longer blocked by renewing Apple's provider token too often.

## 0.7.72 — 2026-12-03

- What the orchestrator asks you is numbered (P1, P2…) and pinned at the top of its chat, on the desktop and
  the iPhone, until you answer it, mark it done or dismiss it.

## 0.7.71 — 2026-12-02

- No permission request of a team is left waiting: one that isn't decided within two minutes is denied, and the
  agent looks for another way.

## 0.7.70 — 2026-12-02

- Orders that carry only a number show what they refer to: the decision, milestone or task appears under them.

## Earlier releases

See the [releases page](https://github.com/iCasula/Relevo/releases) for every version since 0.2.0.
