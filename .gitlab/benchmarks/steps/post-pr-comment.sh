#!/usr/bin/env bash

pr-commenter --for-repo="$UPSTREAM_PROJECT_NAME" --for-pr="$UPSTREAM_BRANCH" --header="Benchmarks" --on-duplicate=replace < "$ARTIFACTS_DIR/comparison-baseline-vs-candidate.md"
