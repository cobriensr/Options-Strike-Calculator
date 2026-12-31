# Case studies

Write-ups of parts of this repo, one per kind of engineering work, each in the first person and each standing on its own. The full-stack row points at the main README, which covers the whole system.

| Kind of work   | Page                                                                                                                                                                                                                               |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent harness  | [Checking agents' work](agent-harness.md): the hooks, gates and reviewer agents around the Claude Code agents that build this repo, and how I check whether agent behavior changed after a rule was written                        |
| AI engineering | [An LLM in a trading loop](ai-engineering.md): how far replays of past days are kept from seeing the future, a prompt cache that can break quietly, a model that grades itself, and Python-trained scores reproduced in TypeScript |
| Data platform  | [A licensed market feed](data-platform.md): a websocket feed that drops and never replays, writes that are safe to repeat, a database left to sleep at night, and keeping licensed data behind a login                             |
| Full stack     | [The README](../../README.md): what the system is, its architecture, and four hard problems                                                                                                                                        |
