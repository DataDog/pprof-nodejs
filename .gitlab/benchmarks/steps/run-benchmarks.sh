#!/usr/bin/env bash

set -euxo pipefail

DEFAULT_BASELINE_BRANCH=main

# -- Candidate release

CANDIDATE_SRC="/app/candidate/"
CANDIDATE_BRANCH=$UPSTREAM_BRANCH
CANDIDATE_COMMIT_SHA=$UPSTREAM_COMMIT_SHA

# Clone your candidate release
git clone --branch "$CANDIDATE_BRANCH" https://github.com/DataDog/pprof-nodejs/ "$CANDIDATE_SRC" && \
  cd "$CANDIDATE_SRC" && \
  git checkout "$CANDIDATE_COMMIT_SHA"

# Run benchmarks for candidate release
cd "$CANDIDATE_SRC/benchmark/sirun"
CANDIDATE_COMMIT_DATE=$(git show -s --format=%ct "$CANDIDATE_COMMIT_SHA")
./runall.sh

# Save results to artifacts directory
cp results.ndjson "$ARTIFACTS_DIR/candidate.ndjson"

# -- Baseline release

BASELINE_SRC="/app/baseline/"
BASELINE_BRANCH=$(github-find-merge-into-branch --for-repo="$UPSTREAM_PROJECT_NAME" --for-pr="$UPSTREAM_BRANCH" || echo "$DEFAULT_BASELINE_BRANCH")

if [ -n "$BASELINE_BRANCH" ]; then
  cd "$CANDIDATE_SRC"
  BASELINE_COMMIT_SHA=$(git merge-base "origin/$BASELINE_BRANCH" "origin/$CANDIDATE_BRANCH")
  BASELINE_COMMIT_DATE=$(git show -s --format=%ct "$BASELINE_COMMIT_SHA")

  # Clone your baseline release
  git clone --branch "$BASELINE_BRANCH" https://github.com/DataDog/pprof-nodejs/ "$BASELINE_SRC" && \
    cd "$BASELINE_SRC" && \
    git checkout "$BASELINE_COMMIT_SHA"

  # Run benchmarks for baseline release
  cd "$BASELINE_SRC/benchmark/sirun"
  ./runall.sh

  # Save results to artifacts directory
  cp results.ndjson "$ARTIFACTS_DIR/baseline.ndjson"
fi

# save some env variables for analyze step (where git repos will not be available anymore)
cat << EOF > "$ARTIFACTS_DIR/.env"
export CANDIDATE_BRANCH=$CANDIDATE_BRANCH
export CANDIDATE_COMMIT_SHA=$CANDIDATE_COMMIT_SHA
export CANDIDATE_COMMIT_DATE=$CANDIDATE_COMMIT_DATE
export BASELINE_BRANCH=$BASELINE_BRANCH
export BASELINE_COMMIT_SHA=${BASELINE_COMMIT_SHA:-}
export BASELINE_COMMIT_DATE=${BASELINE_COMMIT_DATE:-} 
EOF
