# Installing in a new directory / project

This library is self-contained: Node ≥ 23.6, **no build step, no runtime deps**.
"Installing" means (1) installing the two CLI commands globally, and (2) making
the opencode lead agent able to find and use them via the skill.

## 1. Install the CLI commands globally

From the `dynamic_workflow` directory:

```bash
cd /path/to/dynamic_workflow
npm install -g .        # registers `dynamic-workflow` and `dynamic-workflow-visualize`
```

This links the two commands into your global `bin` (no compile step — Node runs
the TypeScript directly). `npm install -g <folder>` **symlinks** the package, so
edits to the source are picked up by the global commands without reinstalling.
(You only need to re-run the command if you change `package.json`'s `bin` map.)

Verify the commands are on `PATH`:

```bash
which dynamic-workflow dynamic-workflow-visualize
```

Smoke-test:

```bash
dynamic-workflow-visualize examples/specs/program.json --format tree   # prints the tree
dynamic-workflow examples/specs/program.json                           # prints result JSON
npm test             # 15 tests, offline
```

## 2. Install the opencode skill

opencode discovers skills under `~/.config/opencode/skills/<name>/SKILL.md`
(global) or `<project>/.opencode/skills/<name>/SKILL.md` (per-project). The
existing skills on this machine are **symlinks**, so the simplest install is a
symlink — edits to the repo's `SKILL.md` stay live:

```bash
# global (available in every opencode session)
ln -s "$PWD/skills/dynamic-workflow" ~/.config/opencode/skills/dynamic-workflow

# OR per-project (only in that repo)
mkdir -p /path/to/your-project/.opencode/skills
ln -s "$PWD/skills/dynamic-workflow" /path/to/your-project/.opencode/skills/dynamic-workflow
```

Verify opencode sees it:

```bash
ls -l ~/.config/opencode/skills/        # dynamic-workflow -> .../skills/dynamic-workflow
```

The skill invokes the **globally installed** `dynamic-workflow` /
`dynamic-workflow-visualize` commands, so no `$LIB` env var is needed — just
make sure the commands are on the `PATH` of the environment the lead agent
launches (npm's global `bin` normally is).

## 3. Requirements for real runs (the `acp` / `pi` backends)

To run workers on opencode, the `opencode` CLI must be on `PATH`; to run workers
on pi, the `pi` CLI must be on `PATH`:

```bash
which opencode && opencode --version    # the acp backend spawns `opencode acp`
which pi && pi --version                # the pi backend spawns `pi --mode rpc`
```

No API key is needed for the `acp`, `pi`, or `mock` backends. The optional
`claude` backend needs `npm install @anthropic-ai/sdk` and `ANTHROPIC_API_KEY`.

## 4. Confirm the end-to-end path

```bash
# preview (read-only)
dynamic-workflow-visualize examples/specs/program.json --format tree

# dry run on the mock backend (no opencode needed)
dynamic-workflow examples/specs/program.json

# real run on opencode workers: edit a spec to "backend": "acp" and point
# workDir at an absolute path, then:
dynamic-workflow /path/to/your-spec.json

# real run on pi workers: same, but "backend": "pi"
dynamic-workflow /path/to/your-spec.json
```

Once the skill is installed and the commands are on `PATH`, just talk to
opencode or pi: when a job is large and splittable, the lead agent reads the
skill, designs a workflow, previews it, and runs it.

## The spec file `dynamic-workflow` runs

`dynamic-workflow <spec.json>` runs a JSON spec describing the workflow. The
minimal shape:

```json
{
  "mode": "program",
  "workDir": "/abs/path/to/work",
  "backend": "acp",
  "concurrency": 20,
  "agents": {
    "worker": { "name": "worker", "model": "deepseek/deepseek-v4-pro", "system": "…" }
  },
  "program": "return await step.workflow({ … });"
}
```

- `workDir` — the working directory each worker runs in (its `cwd`).
- `backend` — `acp` (opencode workers), `pi` (pi workers), `mock` (offline
  dry-run), or `claude`.
- `agents` — the worker agents the `program` may call by name.
- `program` — the body of an async function of `step` (the `step` DSL). See
  [`workflow-dsl.md`](./workflow-dsl.md) and [`skills/dynamic-workflow/SKILL.md`](../skills/dynamic-workflow/SKILL.md).

## Checklist

- [ ] `npm install -g .` succeeded; `dynamic-workflow` / `dynamic-workflow-visualize` resolve.
- [ ] `skills/dynamic-workflow` symlinked into opencode's skills dir.
- [ ] `opencode` on `PATH` (only needed for `backend: "acp"`).
- [ ] `pi` on `PATH` (only needed for `backend: "pi"`).
- [ ] `dynamic-workflow-visualize examples/specs/program.json --format tree` prints a tree.
