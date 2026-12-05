# Rules for agents

- Run `npm run lint` and `npm test` before every commit; CI runs the same two (`.github/workflows/ci.yml`). Model-dependent tests skip without the model, so a green run does not cover them.
- Commits follow Conventional Commits with a scope (`fix(hook): ...`, `feat(server): ...`). Pull requests are merged with a merge commit, so every commit on the branch stays in the history: make each one a whole step that passes lint and tests.
- The tool runs on other people's machines against their repositories. It parses code and never runs it, reads nothing outside the repository and its cache, and makes no network request except the pinned model download and registry tarballs checked against the lockfile's integrity. A change that widens any of that says so in the pull request title.
- `README.md` is the manual: a change to a command, an option, a threshold or the cache layout changes the README in the same commit (`docs/thresholds.md` records the measured thresholds).
- All text (code, comments, docs, commit messages, pull requests) is in English and written for a reader who knows nothing of the task.
