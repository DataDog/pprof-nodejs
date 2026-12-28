# Microbenchmarks

The pipeline runs the [sirun](https://github.com/DataDog/sirun) benchmarks in
[`benchmark/sirun/`](../../benchmark/sirun/) on the Benchmarking Platform, one
`benchmarks` job per supported Node.js major version (18, 20, 22, 24, 25, 26),
and compares the candidate against a baseline branch to detect performance
regressions on every PR.

Files in this directory:

- **`steps/`**: the run, analyze, and report scripts the CI jobs call by name
  (via `PATH`). `config-benchmark-analyzer.sh` holds the analyzer settings.
- **`container/`**: Dockerfile for the benchmarks CI image (Node.js versions
  via nvm, plus sirun and the Benchmarking Platform tooling).

The CI jobs live in [`../benchmarks.yml`](../benchmarks.yml).

Execution flow on each PR:

1. Each `benchmarks` matrix job captures hardware and software info, clones
   the candidate and the baseline (`main`, resolved from the PR by
   `github-find-merge-into-branch`), and runs `benchmark/sirun/runall.sh` for
   its `MAJOR_NODE_VERSION` with sirun.
2. The `benchmarks-pr-comment` job aggregates the matrix jobs' reports,
   converts and analyzes them with `benchmark_analyzer`, uploads the reports
   to S3, and posts the comparison on the PR (the `Benchmarks` comment).

## How to Add a Benchmark

1. Create a directory under `benchmark/sirun/` with a `meta.json` (the sirun
   scenario config: run command, variants, iterations) and the scenario code.
   See `benchmark/sirun/wall-profiler/` for the shape.
2. Verify it runs locally (see below).

`runall.sh` runs every subdirectory of `benchmark/sirun/`, so no registration
is needed. Scenarios that don't exist on the baseline branch are skipped from
the baseline comparison on the first run.

## How to Update a Benchmark

Edit the scenario under `benchmark/sirun/`. The jobs run whatever is there,
so no config change is needed to add, edit, or remove a scenario. Edit
`steps/` only when the flow itself changes (fetch, run, analyze, upload), and
`container/` only when the toolchain changes (then rebuild and repin the CI
image, see below).

## How to Mark a Benchmark as Flaky

This suite has no per-scenario quarantine. The regression gate is
`FAIL_ON_REGRESSION_THRESHOLD` in
[`steps/config-benchmark-analyzer.sh`](steps/config-benchmark-analyzer.sh)
(20% by default): a pairwise regression above the threshold fails
`benchmarks-pr-comment`. While a flaky scenario is being investigated, raise
the threshold there temporarily and open a ticket to fix or remove the
scenario. Analyzer knobs (`UNCONFIDENCE_THRESHOLD`, `DISABLE_NHST`, ...) live
in the same file.

## How to Run a Benchmark Locally

The scenarios need [sirun](https://github.com/DataDog/sirun) (installed in the
CI image; locally download it from its releases) and
[nvm](https://github.com/nvm-sh/nvm). Then, from the repository root:

```bash
npm install
cd benchmark/sirun
MAJOR_NODE_VERSION=20 ./runall.sh
```

`runall.sh` installs and selects the Node.js version via nvm, runs every
scenario directory, and appends sirun's output to `results.ndjson`. The
aggregate/analyze steps need tools that only exist in the CI image
(`benchmark_analyzer`, `github-find-merge-into-branch`, `pr-commenter`).

## How to Rebuild the CI Image

`MICROBENCHMARKS_CI_IMAGE` (the image the benchmark jobs use) is built from
`container/`. Rebuild and repin it whenever `container/` changes.

1. Edit the files under `container/`. Push the branch.
2. On the pipeline, run the manual `build-benchmark-ci-images` job. It is
   defined by
   [`build-ci-images.template.yml`](https://github.com/DataDog/benchmarking-platform-tools/blob/main/images/templates/gitlab/build-ci-images.template.yml)
   and pushes `registry.ddbuild.io/ci/benchmarking-platform:pprof-nodejs-<pipeline id>`.
3. Copy the produced tag from the job log, and pin
   `MICROBENCHMARKS_CI_IMAGE` in [`../benchmarks.yml`](../benchmarks.yml) to
   it:

```yaml
MICROBENCHMARKS_CI_IMAGE: registry.ddbuild.io/ci/benchmarking-platform:pprof-nodejs-<pipeline id>
```

4. Push the update and verify a green pipeline before merging.
