# Contributing & Gitflow

This repository uses **Gitflow** to keep production releases isolated from day-to-day changes.

## Branches

### Long-lived branches

- **`main`** — production-ready state. Every merge to `main` represents a release and should be tagged as `vX.Y.Z`. Never commit directly to `main`.
- **`develop`** — integration branch containing completed changes queued for the next release.

### Supporting branches

- **`feature/<name>`** — new functionality. Branch from `develop`, merge back into `develop` with `--no-ff`.
- **`fix/<name>`** — non-urgent bug fixes and security hardening. Branch from `develop`, merge back into `develop` with `--no-ff`.
- **`docs/<name>`** — documentation-only changes. Branch from `develop`, merge back into `develop` with `--no-ff`.
- **`chore/<name>`** — tooling, dependencies, metadata, or repository maintenance. Branch from `develop`, merge back into `develop` with `--no-ff`.
- **`release/<X.Y.Z>`** — release stabilization (version bumps, changelog, final fixes). Branch from `develop`, merge into both `main` (tagged `vX.Y.Z`) and `develop` with `--no-ff`.
- **`hotfix/<name>`** — urgent production fixes. Branch from `main`, merge into both `main` (tagged `vX.Y.Z`) and `develop` with `--no-ff`.

## Typical workflow

```bash
# Start a new fix or feature
git checkout develop
git checkout -b fix/short-description

# Commit logically grouped changes and run tests
npm test
git add -A
git commit -m "fix: short imperative summary"

# Merge back to develop preserving branch history
git checkout develop
git merge --no-ff fix/short-description -m "merge: fix/short-description into develop"
git branch -d fix/short-description
```

### Cutting a release

```bash
git checkout develop
git checkout -b release/1.1.0
# Update package.json version, verify tests
npm test

git checkout main
git merge --no-ff release/1.1.0 -m "release: v1.1.0"
git tag -a v1.1.0 -m "Release v1.1.0"

git checkout develop
git merge --no-ff release/1.1.0 -m "merge: release/1.1.0 back into develop"
git branch -d release/1.1.0
```

## Commits & Verification

- Follow Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`, `test:`, `refactor:`).
- Keep commits scoped to a single logical change.
- Run `npm test` before merging any supporting branch into `develop` or `main`.
