# layerblame

**Git blame for Docker layers.** Find out which Dockerfile line keeps breaking your build cache, what breaks it, and how much a fix would have saved.

```bash
npx github:tathagata1010/layerblame
```

Run it inside any git repository with a Dockerfile. It needs Node 18.3 or later and git. It doesn't need Docker, an account, a config file or a previous build.

## What you get

This is [Excalidraw](https://github.com/excalidraw/excalidraw)'s Dockerfile, replayed over its last 200 commits in December 2026:

```text
Dockerfile, replayed over the last 200 commits

      stage 0
   3  WORKDIR /opt/node_app                                        0%
   8  RUN corepack enable                                          0%
  10  COPY . .                                       ██████████   98%  packages/ 187, excalidraw-app/ 32, scripts/ 8, 7 more
  17  RUN npm_config_target_arch=${TARGETARCH} pnpm… ██████████   98%  because of line 10
  24  RUN npm_config_target_arch=${TARGETARCH} pnpm… ██████████   98%  because of line 10
      stage 1
  28  COPY --from=build /opt/node_app/excalidraw-ap… ██████████  ≤98%  because of line 10

What would have helped
  1. Run the pnpm install above line 10, with only its manifests copied
     It ran again in 195 of 200 commits. The files it needs changed in 12.
     Your package.json has install scripts. Check they don't need other files.

Together: 390 RUN steps become 207 over these 200 commits.
```

That project softens the cost with a cache mount, which is a fair choice. The point is that you can see the cost at all.

## Why

Docker tells you *that* a step wasn't cached, never *why*. People have asked for the reason since [November 2014](https://github.com/moby/moby/issues/9294).

Other tools compare this build with the last one, so you have to be running them when the problem happens. layerblame uses the record you already have. Git stores every change to every file, and Docker's cache rules are predictable, so it can work out what each past commit would have rebuilt.

That also means it can test a fix against your real history before you make it. It only suggests changes that would have helped *your* project.

## Check a branch before you merge it

```bash
npx github:tathagata1010/layerblame --since main
```

```text
   3  COPY package*.json ./                          cached
   4  RUN npm ci                                     cached
   5  COPY . .                                       rebuild  src/api.js
   6  RUN npm run build                              rebuild  because of line 5
```

This includes changes you haven't committed yet, and edits to the Dockerfile itself.

## Keep it fixed in CI

```yaml
- uses: actions/checkout@v4
  with: { fetch-depth: 101 }
- run: npx github:tathagata1010/layerblame --max 60
```

The job fails if any `RUN` step would have rerun in more than 60% of recent commits.

## Options

| Option | What it does |
|---|---|
| `[context]` | Build context folder. Default: the current folder |
| `-f, --file` | Path to the Dockerfile |
| `-n, --commits` | How many commits to replay. Default: 100 |
| `--since <ref>` | Compare your working files with a branch, tag or commit |
| `--target <stage>` | Build target, as in `docker build --target` |
| `--build-arg <k=v>` | Build argument. Can be repeated |
| `--max <percent>` | Exit with code 1 if a `RUN` step reruns more often than this |
| `--json` | Machine-readable output |
| `-v, --version` | Show the version |

## How it works

1. It reads your Dockerfile into stages and steps, including here-documents, `--mount`, `--link`, `--exclude` and variables.
2. It reads the files each commit changed with one `git log` call. File contents are never opened, so it stays fast on large repositories.
3. For each commit, it drops files matched by `.dockerignore`, finds the first step that reads a changed file, and follows the miss down the stage and into later stages.
4. It repeats that with each possible fix applied, and reports the ones that make a real difference.

The rules are checked against real `docker build` runs in [test/docker.test.js](test/docker.test.js), which runs in CI.

## What it can't see

- **It uses today's Dockerfile for every commit.** The question it answers is "how does the file I have now behave?", not "what happened in March?".
- **It assumes one build per commit.** If you build less often, each build sees more changes, so real rates are higher.
- **`≤` means at most.** When a step copies from another stage, Docker compares the files. If the stage reran but produced the same output, the step is still reused.
- **`COPY --link` can look wrong in Docker's log.** When an earlier step changes, Docker reuses the copied files and only relinks them, but its log shows the step as run again. layerblame reports it as cached.
- **Base image updates and expired caches aren't counted.** Git doesn't know about them.
- **Generated files aren't counted.** If `dist/` or `node_modules/` is in your folder but not in git or `.dockerignore`, it can break the cache on your machine in ways git can't show.
- **Suggestions are suggestions.** Test the build after each one.

## Development

```bash
npm test                # unit tests, no Docker needed
npm run test:docker     # compares predictions with real builds
```

There are no dependencies to install. Bug reports are most useful with the Dockerfile attached.

MIT © Tathagata Nandi
