# Recorded CLI output

What the real command-line agents print, byte for byte, so the parsers are tested against them and not against
what we remember them printing. Record again when a CLI changes its output; never edit one by hand.

- `agy-models.txt`: `agy models` (agy 1.5.21, 1-dic-2026). The ids and names depend on the account.
- `agy-effort-conflict.json`: agy asked for `--effort medium` on a model that carries its level in the id.
  It fails before any model call (0 tokens).
- `agy-quota.txt`: the error line agy gave two executors when their five-hour quota ran out (1-dic-2026).
