#!/usr/bin/env bash
# deploy-watch-paths.sh - the Coolify `watch_paths` allow list, shared by the
# deploy scripts.  Source it; never run it.  It sets WATCH_PATHS and does
# nothing else.
#
# Coolify `watch_paths` on socratic-app is an ALLOW list: a push that touches
# none of these paths never creates a deployment, so no deployment is owed for
# it.  A commit that changed only `docs`, `ios`, `test` or `.github` is never
# live, and a script that waits for it reports a deploy gap that does not exist.
#
# This mirrors COOLIFY_WATCH_PATHS_LIVE in src/lib/deploy-image-impact.ts, which
# records the live value.  test/deploy-freshness-watch-paths.test.ts fails if the
# two drift, and fails if a script assigns WATCH_PATHS itself.  Do not PATCH the
# live list from a PR - it is applied out of band.
#
# Readers:
#   scripts/alert-deploy-freshness.sh  ages the watched commits in a deploy gap
#   scripts/verify-deploy-sha.sh        compares production with the newest
#                                       first-parent commit that touches one
#
# This is the TRIGGER list, not the image-difference list.  The repo has a
# second list, isImageNoopPath in src/lib/deploy-image-impact.ts, which answers
# a different question:  "if a build happens, would the image differ?"  It
# treats docs/benchmarks as image-relevant, because Next imports those JSON
# files at build time.  The two lists differ on purpose and
# test/rth-deploy-latch.test.ts asserts both halves of the difference:
# docs/** is OMITTED from the trigger, so a push that touches only
# docs/benchmarks never creates a deployment and none is owed, while the
# build-time latch still refuses to skip a build that some other watched path
# triggered, because the benchmark JSON is in that image.  Both readers ask
# whether a deployment was OWED, so both must use the trigger list.  Adding
# docs/benchmarks here would make them wait for a deployment Coolify never
# creates, which is the false-positive class ST-4575 removes.
#
# `--first-parent` is load-bearing wherever the list is used.  Without it a
# merge commit is compared against its first parent, which for a PR merge is
# the branch tip, so the merge looks like it changed every path main gained
# since the branch point and a docs-only PR is classified as image-affecting.
# On the first-parent chain each commit is a state of main and its own diff is
# what landed on main, which is exactly what decides whether Coolify owes a
# build.
#
# A git pathspec names a directory and everything under it, so `src` covers
# `src/**` and `app` covers `app/**`, exactly as the live list pairs them.  Git
# resolves a pathspec against the working directory: run it from the repository
# root, or the list matches nothing and git still exits 0.
#
# Keep this file pure ASCII (AGENTS.md: operator shell scripts, Apple bash 3.2).
# Consumers source this file and expand WATCH_PATHS in their own git commands, so
# ShellCheck SC2034 (appears unused) is true here and intentional.
# shellcheck disable=SC2034
WATCH_PATHS="Dockerfile .dockerignore package.json package-lock.json next.config.mjs postcss.config.mjs tsconfig.json middleware.ts instrumentation.ts instrumentation-client.ts sentry.server.config.ts sentry.edge.config.ts litestream.coolify.yml src app public scripts"
