# Local extension evaluations

Playwright runs ten fixtures three times each with a fresh browser profile per attempt.
The runner starts the fixture server on localhost port 5173 and the eval-only API on
127.0.0.1 port 8000. Stop other servers on those ports first. Use a dedicated test
database and the unpacked extension's fixed origin from backend/.env.example.
Only synthetic profile values belong in profile.json.

From the repository root, set DATABASE_URL and EXTENSION_ORIGIN in the environment
or backend/.env. Install the usual backend and extension dependencies, then run

```sh
(cd backend && uv run python scripts/init_db.py)
(cd evals && pnpm install --frozen-lockfile && pnpm exec playwright install chromium)
(cd extension && EVAL_MODE=1 pnpm build)
(cd evals && pnpm test)
(cd extension && pnpm build)
```

Set CHROME_PATH to an installed Chrome for Testing executable to use it instead of
the bundled Chromium download. Set EVAL_PYTHON to an absolute Python executable
if the backend virtual environment is outside backend/.venv.

The default uses scripted FakeLLMProvider actions. For a budgeted live milestone
with configured credentials, run `EVAL_LIVE=1 pnpm test` from evals after the fake
suite passes. Use only the local fixtures. Each trial writes an eval_runs row with
its model names, step count, usage and summed step latency. Cost is unknown unless
both LLM_INPUT_USD_PER_MTOK and LLM_OUTPUT_USD_PER_MTOK are configured.
A fixture requires two passes out of three, except fixture 10 which requires all
three. The milestone target is eight fixtures. Keep any failed results for review.

The test-only worker hook is restricted to the fixture origin. Always rebuild
normally before loading the extension for everyday use.
