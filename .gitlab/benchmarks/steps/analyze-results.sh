#!/usr/bin/env bash
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

set -euxo pipefail

# Benchmark analyzer config

source "$SCRIPT_DIR"/config-benchmark-analyzer.sh

CPU_MODEL=$(grep -Eo 'Model name: .*' "$ARTIFACTS_DIR/lscpu.txt" | sed 's/Model name://' | awk '{$1=$1;print}')
CI_JOB_DATE=$(date +%s)

if [ -z "$CPU_MODEL" ]; then
  echo "FAIL! Failed to extract CPU_MODEL from lscpu.txt"
  exit 1
fi

# Analyze candidate branch results

CANDIDATE_RESULTS="$ARTIFACTS_DIR/candidate.ndjson"

benchmark_analyzer convert \
  --extra-params="{\
  \"config\":\"candidate\", \
  \"cpu_model\":\"$CPU_MODEL\", \
  \"ci_job_date\":\"$CI_JOB_DATE\", \
  \"ci_job_id\":\"$CI_JOB_ID\", \
  \"ci_pipeline_id\":\"$CI_PIPELINE_ID\", \
  \"git_commit_sha\":\"$CANDIDATE_COMMIT_SHA\", \
  \"git_commit_date\":\"$CANDIDATE_COMMIT_DATE\", \
  \"git_branch\":\"$CANDIDATE_BRANCH\"\
  }" \
  --framework=Sirun \
  --outpath="$ARTIFACTS_DIR/candidate.converted.json" \
  "$CANDIDATE_RESULTS"

benchmark_analyzer analyze \
  --format=md \
  --outpath="$ARTIFACTS_DIR/candidate-analysis.md" \
 "$ARTIFACTS_DIR/candidate.converted.json"

# -- Analyze baseline branch results

if [ -n "$BASELINE_BRANCH" ]; then
  BASELINE_RESULTS="$ARTIFACTS_DIR/baseline.ndjson"

  benchmark_analyzer convert \
    --extra-params="{\
    \"config\":\"baseline\", \
    \"cpu_model\":\"$CPU_MODEL\", \
    \"ci_job_date\":\"$CI_JOB_DATE\", \
    \"ci_job_id\":\"$CI_JOB_ID\", \
    \"ci_pipeline_id\":\"$CI_PIPELINE_ID\", \
    \"git_commit_sha\":\"$BASELINE_COMMIT_SHA\", \
    \"git_commit_date\":\"$BASELINE_COMMIT_DATE\", \
    \"git_branch\":\"$BASELINE_BRANCH\"\
    }" \
    --framework=Sirun \
    --outpath="$ARTIFACTS_DIR/baseline.converted.json" \
    "$BASELINE_RESULTS"

  benchmark_analyzer analyze \
    --format=md \
    --outpath="$ARTIFACTS_DIR/baseline-analysis.md" \
   "$ARTIFACTS_DIR/baseline.converted.json"
fi

# -- Compare results between baseline and candidate branches

if [ -n "$BASELINE_BRANCH" ]; then
  benchmark_analyzer compare pairwise \
    --baseline='{"config":"baseline"}' \
    --candidate='{"config":"candidate"}' \
    --format=md-nodejs \
    --fail_on_regression \
    --outpath="$ARTIFACTS_DIR/comparison-baseline-vs-candidate.md" \
   "$ARTIFACTS_DIR/baseline.converted.json" "$ARTIFACTS_DIR/candidate.converted.json"
fi
