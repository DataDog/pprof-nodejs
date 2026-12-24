#!/usr/bin/env bash

set -euxo pipefail

# Aggregate benchmark runs of several CI jobs located in subdirs of $ARTIFACTS_DIR
find "${ARTIFACTS_DIR}" -type d -mindepth 1 -print0 | while IFS= read -r -d '' dir; do
    cp "$dir"/*.txt "${ARTIFACTS_DIR}"/
    cp "$dir/.env" "${ARTIFACTS_DIR}"/
    for res_file in "$dir"/*.ndjson; do
        cat "$res_file" >> "${ARTIFACTS_DIR}/${res_file##*/}"
    done
    rm -rf "$dir"
done
