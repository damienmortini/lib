# Contributing

## Setting up a worktree

A fresh worktree has no `node_modules`. From inside it:

```sh
node --run worktree:setup
```

That is a frozen `pnpm install`: the worktree gets an install of its own, made from the
branch's lockfile, so a dependency the branch adds is there too. It takes seconds, since the
packages come from pnpm's shared store. Everything this workspace links is inside the
repository, so no other checkout's files are touched; the install only sets the repository's
git hooks path again.

`node --run test` then needs no other step. It typechecks before it builds: the root
`tsconfig.json` maps a package's direct workspace dependencies to their `src`, and a build
made first could hide an import that still resolves to `dist`. It builds before the packages'
suites, because at runtime some packages resolve to `dist`, so it updates the `dist` of the
checkout it runs in. To run one package's suite alone,
run `pnpm run build` first when it imports one of those, and again after changing one.

`pnpm-workspace.yaml` sets `verifyDepsBeforeRun: false`, so `pnpm run` never installs by
itself: after changing a dependency, or pulling such a change, run `pnpm install`.

## TypeScript

Two compilers are installed side by side, which is why no `package.json` here names
`typescript` at a plain version:

```json
"@typescript/native": "npm:typescript@7.0.2",
"typescript": "npm:@typescript/typescript6@6.0.2"
```

`@typescript/native` is TypeScript 7 and owns the `tsc` that every `build` script and
`pnpm run typecheck` runs. The package *named* `typescript` is the TypeScript 6 compatibility
shim, kept only so that anything importing the compiler API has an API to import — TypeScript 7
ships none until 7.1, and without the shim `typescript-eslint` refuses to load and `eslint`
fails before linting a line. The shim's binary is `tsc6`, so the two never collide.

`syncpack` reads both aliases and reconciles the semver inside them, but `syncpack update`
skips aliased specifiers — `pnpm run upgrade` will never bump either one; move them by hand.
Both are pinned exactly for that reason: a range no tool here reviews is one an install could
drift silently.

Delete both aliases and go back to a plain `typescript` at TypeScript 7.1, when the real
compiler API lands.
