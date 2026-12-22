# 5. Local gitignored tickets updated after every task

Core specs, architecture contracts, safety rules, ADRs, and phase sheets are committed to git, while day-by-day execution tickets live locally in `docs/tickets/` and are `.gitignore`d so personal progress notes never clutter the repository. Every coding agent must update the active ticket (status, checked criteria, verification output, and commit hash if committed) at the end of every task.

## Consequences
- Gitignored tickets have no git history or backup and are invisible to fresh clones or cloud agents; back up `docs/tickets/` locally.
