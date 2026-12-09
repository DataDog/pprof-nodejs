# In-Place Sampling Heap Pruner — Technical Design

> **Issue:** [DataDog/dd-trace-js#11122](https://github.com/DataDog/dd-trace-js/issues/11122)  
> **Target:** Node.js 26 (V8 14.6), Unix (`!defined(_WIN32)`)  
> **Scope:** Allocation profiling mode (`allocations = true`)

---

## 1. State of the Art & Problem Statement

### How V8's `SamplingHeapProfiler` Works

V8's `v8::HeapProfiler::StartSamplingHeapProfiler(sample_interval, stack_depth, flags)` installs a Poisson-sampled allocation observer (`SamplingAllocationObserver`) on the isolate's heap. Each sampled allocation creates a `SamplingHeapProfiler::Sample` containing:

- `size`: sampled allocation size
- `owner`: pointer to its `AllocationNode` in the call tree
- `global`: a weak `v8::Global<v8::Value>` handle pointing to the allocated JS object, registered with `SamplingHeapProfiler::OnWeakCallback`
- `sample_id`: strictly monotonically increasing 64-bit counter (`++last_sample_id_`)

Behavior depends on `flags`:

| Mode | `SamplingFlags` | On GC of a Sampled Object (`OnWeakCallback`) | Public Snapshot (`v8::AllocationProfile`) |
|---|---|---|---|
| **Live-only** | `kSamplingNoFlags` (`0`) | Immediately deletes `Sample` from `samples_`, decrements `owner->allocations_`, prunes empty `AllocationNode` parents, and frees memory. | Contains only currently live objects (`inuse`). |
| **Allocation mode** (Node 26+ / V8 14.6+) | `kSamplingIncludeObjectsCollectedByMajorGC \| kSamplingIncludeObjectsCollectedByMinorGC` | V8 clears the weak handle (`global.IsEmpty() == true`), then `OnWeakCallback` sees the GC-retention flags and **returns early without freeing the `Sample`**. | Contains both live (`sample.is_live == true`) and GC'd (`sample.is_live == false`) samples. |

### The Problem (`#11122`)

V8's public API provides **no mechanism to prune or drain GC'd samples** from an active `SamplingHeapProfiler` session. With only the public API, allocation mode faces a binary tradeoff:

1. **Never stop the profiler:** Every GC'd sample stays permanently in `SamplingHeapProfiler::samples_` and keeps its `AllocationNode` path pinned in memory → unbounded native memory growth proportional to cumulative allocation volume.
2. **Restart the profiler every upload window (current `main` behavior):** Calling `StopSamplingHeapProfiler()` + `StartSamplingHeapProfiler()` after each upload clears dead samples, **but destroys all surviving live samples** allocated in earlier windows. Any long-lived object (startup caches, connection pools, slow memory leaks) disappears from `inuse_space` on the next upload → ~90% live-heap under-reporting and broken leak detection.

---

## 2. Why Public-API Alternatives Were Rejected

### 2.1 Upstream V8 API Change (Declined)

The cleanest architectural fix would be a public V8 API on `v8::HeapProfiler` (e.g., pruning collected samples up to a `sample_id` watermark or resetting dead samples in place while preserving live handles). That approach was proposed/explored upstream in V8 and declined, leaving embedders without a public primitive to flush only dead samples.

### 2.2 Short-Interval Polling (Live Mode)

Running V8 in live-only mode (`kSamplingNoFlags`) and polling `GetAllocationProfile()` at a high frequency to approximate total allocations:

- **Systematic blind spot:** Any object allocated and scavenged between two polls is completely invisible. High-churn young-generation allocations—the primary signal allocation profiling exists to capture—are systematically missed.
- **Unacceptable CPU & latency overhead:** `GetAllocationProfile()` traverses the entire `AllocationNode` tree and sample set synchronously on the JS thread. Polling fast enough to reduce blind spots adds continuous JS-thread stall and translation overhead on large heaps.

### 2.3 GC Prologue / Epilogue Hooks

Registering `v8::Isolate::AddGCPrologueCallback` / `AddGCEpilogueCallback` to snapshot or diff samples right before GC collects objects:

- **Severe GC pause amplification:** Scavenge (MinorGC) runs tens to hundreds of times per second under allocation load. Taking/walking a heap profile inside every GC prologue directly inflates stop-the-world GC pause times and p99 latency.
- **Reentrancy and safety constraints:** GC callbacks execute while the heap is in a GC state where JS allocations are forbidden, and incremental/concurrent marking interleaves with mutator allocations—making accurate per-object liveness accounting complex and brittle.
- **Unnecessary work on every GC:** Allocation profiles are only uploaded once per collection window (e.g., every 60 seconds), whereas GC hooks pay overhead on every single collection cycle.

---

## 3. In-Place Pruning Inside V8: Why and How

### Why Internal Access Is Needed

Inside V8, everything required to prune dead samples **already exists**:

1. Every `SamplingHeapProfiler::Sample` already tracks liveness via its weak handle (`global.IsEmpty() == true` once GC collects the object) and its creation order via `sample_id`.
2. `SamplingHeapProfiler::OnWeakCallback` already implements the exact removal logic: removing the entry from `samples_`, updating `owner->allocations_`, deleting empty `AllocationNode` ancestors, and freeing the `Sample` with V8's own allocator.
3. The *only* reason `OnWeakCallback` does not delete the sample in allocation mode is its check on `SamplingHeapProfiler::flags_`.

Rather than re-implementing V8's container mutations or deleting V8-owned memory from our addon, we keep our access **almost entirely read-only** and delegate every deletion to V8's own `OnWeakCallback`.

### Internal Layout Mirrors (Node 26 / V8 14.6)

Because Node.js headers do not ship V8's internal `src/profiler/sampling-heap-profiler.h` or `GlobalHandles::Node`, [sampling-heap-pruner.cc](../bindings/profilers/sampling-heap-pruner.cc) defines five read-only mirror structs matching V8 14.6 layout:

- `V8Node`: `std::map<int, int> allocations_, children_` (same `sizeof` as any `std::map<K, V>` in both `libc++` and `libstdc++`), `parent_`, `script_id_`, `script_position_`, `name_`, `id_`, `pinned_`
- `V8Sample`: `size`, `owner`, `v8::Global<v8::Value> global`, `profiler`, `sample_id`
- `V8Observer`: `vtable_`, `step_size_`, `profiler_`, `heap_`, `random_`, `rate_`
- `V8Profiler`: `isolate_`, `heap_`, `last_sample_id_`, `last_node_id_`, `observer_`, `names_`, `root_`, `std::unordered_map<void*, void*> samples_`, `stack_depth_`, `interval_`, `flags_`
- `V8GlobalNode`: `object_`, `class_id_`, `index_`, `flags_`, `parameter_`, `weak_callback_`

We **never** insert into, erase from, or allocate/free elements of V8's `std::map` / `std::unordered_map`. We only iterate `samples_` read-only, read scalar/pointer fields, and briefly toggle `flags_` around `OnWeakCallback`.

### Step-by-Step Mechanism

#### 1. Read-Only Discovery & Structural Verification (`SamplingHeapPruner::Start`)

`void Start(v8::Isolate* isolate, uint64_t sample_interval, int stack_depth)` leaves `IsActive() == true` when in-place allocation mode is attached, or `false` when downgraded/fallback to live-only mode:

1. Return immediately if already active (`if (IsActive()) return;`); otherwise reset any prior state (`Reset()`) and return early if `sample_interval == 0` (`heap.cc` also rejects `sample_interval == 0` with a `RangeError` at the JS boundary).
2. On `#else` platforms (Windows / Node `!= 26`; note Node `< 26` already throws in `heap.cc` when `allocations == true`), start V8 directly in **live-only mode** (`kSamplingNoFlags`) — never enabling `MajorGC | MinorGC` and leaving `IsActive() == false`.
3. `std::memcpy` the first `kScanSlots = 12` pointer-sized slots (96 bytes) of `v8::HeapProfiler*` into `before[kScanSlots]` (in Node 26 / V8 14.6 Release, `sampling_heap_profiler_` sits at `kExpectedSlot = 9`).
4. Call V8's public `hp->StartSamplingHeapProfiler(sample_interval, stack_depth, kAllocationFlags)` (where `kAllocationFlags` is `kSamplingIncludeObjectsCollectedByMajorGC | kSamplingIncludeObjectsCollectedByMinorGC`) and check its `bool` return value:
   - **`false`:** V8 sampling was already active (e.g., an external inspector session); return immediately without stopping it, leaving `IsActive() == false` (live-only accounting).
   - **`true`:** record `interval_` and `stack_depth_`, then proceed to slot diff and validation.
5. `std::memcpy` the same 12 slots into `after[kScanSlots]` and count slots transitioning from `0` to a non-zero pointer-aligned address:
   - **`changed == 1 && idx == kExpectedSlot`:** validate scalar and pointer fields on `V8Profiler* p` in **strictly ascending offset order** before dereferencing `root_.name_` (so a smaller STL layout fails early in-bounds): `isolate_`, `last_sample_id_ == 0`, `last_node_id_ == 1`, `observer_.profiler_ == p`, `observer_.rate_ == sample_interval`, `root_.parent_ == nullptr`, `root_.name_ != nullptr`, `root_.id_ == 1`, `!root_.pinned_`, `samples_.empty()`, `stack_depth_`, `interval_`, `flags_ == kAllocationFlags`, followed by `std::strcmp(p->root_.name_, "(root)") == 0`. Requiring `idx == kExpectedSlot` prevents dereferencing an unrelated non-pointer word if a future V8 shifts `sampling_heap_profiler_`. If all match, store `slot_` and `profiler_` and return. **`Start()` performs zero writes to V8 memory.**
   - **Layout mismatch (`changed != 1`, unexpected slot, or field check failed):** call `DowngradeToLive(isolate)` — immediately stops the `MajorGC | MinorGC` session we just started and restarts V8 in live-only mode (`kSamplingNoFlags`), leaving `IsActive() == false`.

#### 2. Session Verification & Watermark Accounting (`SamplingHeapPruner::BuildStats`)

Called inside `GetAllocationProfile()` when `state && state->pruner.IsActive()`:

1. Reset `pending_downgrade_ = false` and `last_dead_count_ = 0`.
2. If `IsActive()`, run O(1) continuity and container-ABI checks:
   - Verify `CurrentProfiler(slot_, profiler_, interval_, stack_depth_)` (`std::memcpy` from `slot_` still equals `profiler_`, and `p->interval_`, `p->stack_depth_`, `p->flags_ == kAllocationFlags` still match), `p->last_sample_id_ >= watermark_` (V8's monotonic ID counter has not reset backwards), and `p->samples_.size() == samples.size()` (STL container layout agrees with V8's snapshot).
   - On session mismatch (`!p || p->last_sample_id_ < watermark_`), detach `slot_`, `profiler_`, and zero `watermark_` (preserving `interval_` and `stack_depth_`) and set `pending_downgrade_ = true`.
   - On container layout mismatch (`p->samples_.size() != samples.size()`), the session is still ours so public `sample_id`s remain valid: detach `slot_` and `profiler_` and set `pending_downgrade_ = true`, but keep `watermark_` for this final build so retained samples are not re-reported as new allocations. `Prune()` then downgrades V8 cleanly to live-only mode after `profile.reset()` without entering a per-upload restart loop.
3. Delegate to `BuildAllocationStatsByNodeId(samples, IsActive() ? &watermark_ : nullptr, IsActive() ? &last_dead_count_ : nullptr)` ([allocation-profile.cc](../bindings/allocation-profile.cc)):
   - Single-pass branchless accumulation: computes `inuse_objects`, `inuse_space_bytes`, `alloc_objects`, and `alloc_space_bytes` inline (no second pass).
   - `inuse` counts every sample with `sample.is_live == true` (old and new).
   - `alloc` counts every sample with `sample.sample_id > watermark_` (or all samples if `watermark` is `nullptr`, i.e., detached).
   - Tracks `dead += !live` into `*dead_count` (`last_dead_count_`) during the same loop.
   - Samples with `!live && !is_new_alloc` are skipped without touching the map.
   - Advances `watermark_` to `max(watermark_, max sample.sample_id)`.

| Sample State | `sample.is_live` | `sample_id > watermark_` | Counted in `inuse` | Counted in `alloc` | Pruned in `Prune()` |
|---|:---:|:---:|:---:|:---:|:---:|
| Retained from previous window | `true` | `false` | Yes | No | No |
| GC'd from previous window | `false` | `false` | No | No | Yes |
| Allocated this window, still live | `true` | `true` | Yes | Yes | No |
| Allocated & GC'd this window | `false` | `true` | No | Yes | Yes |
| Allocated during `TranslateAllocationProfile` | either | `> watermark_` | Next window | Next window | No |

#### 3. Fast-Path Check, Validated Scan & Delegated Deletion (`SamplingHeapPruner::Prune`)

`void Prune(v8::Isolate* isolate)` is called synchronously on the JS thread right after `TranslateAllocationProfile()`, `allocation_stats` destruction, and `profile.reset()` (guarded in `heap.cc` by `allocations && state == PerIsolateData::For(isolate)->GetHeapProfilerState()` — intentionally **not** skipped when `isolate->HasPendingException()` is set, because `Prune()` is pure C++ and never runs JS or allocates on the V8 heap, ensuring a `pending_downgrade_` is never stranded):

1. Handle deferred downgrade recorded by `BuildStats()`: if `pending_downgrade_`, call `DowngradeToLive(isolate)` and return.
2. Re-verify `auto* p = CurrentProfiler(slot_, profiler_)` at entry; if `!p`, call `DowngradeToLive(isolate)` (when `interval_ != 0`) and return.
3. Load cached `&SamplingHeapProfiler::OnWeakCallback` from process-wide `static std::atomic<WeakCallback> cached_cb` (`std::memory_order_relaxed`).
4. **Zero-work fast path:** if `p->samples_.empty() || (last_dead_count_ == 0 && on_weak_callback)`, return immediately without iterating `p->samples_` or allocating a temporary vector.
5. Hoist `const uint64_t last_sample_id = p->last_sample_id_` and `const uint64_t watermark = watermark_`, allocate `std::vector<void*> dead` with exact reservation `dead.reserve(last_dead_count_)`, and perform one read-only pass over `p->samples_`:
   - Validate map entry and `V8Sample` invariants: `entry.first == entry.second && entry.second != nullptr`, `s->profiler == p`, and `s->sample_id != 0 && s->sample_id <= last_sample_id`. On mismatch, call `DowngradeToLive(isolate)` and return.
   - If `s->global.IsEmpty()`: if `s->sample_id <= watermark`, append `entry.second` (`Sample*`) to `dead`.
   - Else (live sample) if `!on_weak_callback`: copy `s->global` into `const V8GlobalNode* n` via `AsGlobalNode()` (`static_assert(sizeof(v8::Global<v8::Value>) == sizeof(void*))`), verify `n && n->parameter_ == s && n->weak_callback_`, and cache `n->weak_callback_` in `cached_cb` (`std::memory_order_relaxed`). On mismatch, call `DowngradeToLive(isolate)` immediately and return (permanent downgrade to live-only, zero retry loop).
6. If `dead.empty()`, return. If `!on_weak_callback` (an initial dead-only window before any live handle has ever been observed), run a 5-line inline bootstrap restart (`Reset()`, then if `interval != 0`, `StopSamplingHeapProfiler()` + `Start(isolate, interval, depth)`) to flush `dead` cleanly (0 live bytes lost) and re-attach.
7. Toggle `p->flags_` with a `defer` RAII guard and invoke V8's callback synchronously:
   ```cpp
   const auto saved_flags = p->flags_;
   p->flags_ = v8::HeapProfiler::kSamplingNoFlags;
   defer {
     p->flags_ = saved_flags;
   };
   void* embedder_fields[v8::kEmbedderFieldsInWeakCallback] = {};
   WeakCallback second_pass = nullptr;
   for (void* sample : dead) {
     v8::WeakCallbackInfo<void> info(
         isolate, sample, embedder_fields, &second_pass);
     on_weak_callback(info);
   }
   ```
   No JS heap allocation occurs inside this loop, so GC cannot trigger while `flags_ == 0`. V8 itself removes each `Sample` from `samples_`, decrements `owner->allocations_`, prunes empty call-tree nodes, and frees memory using V8's allocator.

---

## 4. Architecture & Lifecycle

### Component Responsibilities

| File | Responsibility |
|---|---|
| [`ts/src/heap-profiler.ts`](../ts/src/heap-profiler.ts) & [`heap-profiler-bindings.ts`](../ts/src/heap-profiler-bindings.ts) | Thin JS wrapper with zero restart/recovery orchestration. `isAllocationMode()` syncs `startedWithAllocations` from `usesInPlacePruner()` and is shared by `v8Profile()` and `collectProfile()`. `collectProfile()` snapshots `isAllocationMode()`, calls `v8Profile()`, and returns `{root, allocations: hasAllocationStats(root) ?? allocations}` for `profile()` / `capture()`. `addExternalMemoryNode()` attaches `(external)` with `allocObjects: 0, allocSpaceBytes: 0` in allocation mode (live gauge only). Public 5-arg `convertProfile()` inspects nodes via `hasAllocationStats()`; `monitorOutOfMemory()` passes `allocations = false` when converting live-only near-OOM profiles. |
| [`bindings/profilers/heap.cc`](../bindings/profilers/heap.cc), [`near-oom.hh`](../bindings/profilers/near-oom.hh) & [`near-oom.cc`](../bindings/profilers/near-oom.cc) | Owns per-isolate `std::shared_ptr<HeapProfilerState>` inside `PerIsolateData` (whose existing Node environment cleanup hook erases the isolate entry during `Environment::RunCleanup()`, running `~HeapProfilerState()` automatically — no separate cleanup hook). Uses **`state->pruner.IsActive()` as the single source of truth**. `StartSamplingHeapProfiler` rejects `sample_interval == 0` with `RangeError` and guards raw double-starts while `state->pruner.IsActive()` is true. `GetAllocationProfile()` scopes `allocation_stats` before `profile.reset()` → `Prune()` (always runs when `allocations && state == PerIsolateData::For(isolate)->GetHeapProfilerState()`, even on a pending JS exception). `NearHeapLimit` filters active allocation-mode profiles to live-only counts via `BuildAllocationStatsByNodeId(..., /*live_only=*/true)` + `TranslateAllocationProfileToCpp(root, &live_stats)` without mutating `watermark_` or pruning inside near-OOM. |
| [`bindings/allocation-profile.hh`](../bindings/allocation-profile.hh)/[`.cc`](../bindings/allocation-profile.cc), [`translate-heap-profile.hh`](../bindings/translate-heap-profile.hh)/[`.cc`](../bindings/translate-heap-profile.cc) & [`profile-translator.hh`](../bindings/profile-translator.hh) | Single-pass branchless `BuildAllocationStatsByNodeId(samples, sample_id_watermark, dead_count, live_only)` aggregating `inuse`/`alloc` object and byte totals inline while updating `*sample_id_watermark` and `*dead_count`. `HeapProfileTranslator` hoists `AllocationStatKeys` (`kInternalized` literals) once per tree, wraps each node in `v8::EscapableHandleScope`, and writes via `CreateDataProperty`. `TranslateAllocationStats()` uses a single-bucket fast path (skipping `std::vector` and `std::sort`), sorts `SizeEntry` values by size on multi-bucket nodes, wraps each element in an inner `v8::HandleScope`, and uses `CreateDataProperty`. `TranslateAllocationProfileToCpp()` accepts optional `live_stats` to emit `inuse_objects > 0` buckets and prune dead subtrees for near-OOM capture. |
| [`bindings/profilers/sampling-heap-pruner.hh`](../bindings/profilers/sampling-heap-pruner.hh) & [`.cc`](../bindings/profilers/sampling-heap-pruner.cc) | Self-contained pruner behind a single `#if !defined(_WIN32) && NODE_MAJOR_VERSION == 26` gate. Owns `slot_`, `profiler_`, `watermark_`, `last_dead_count_`, `interval_`, `stack_depth_`, and `pending_downgrade_` (no `flags_` member); exposes `void Start`, `BuildStats`, `void Prune`, `Reset`, and `IsActive`, plus private 1-arg `DowngradeToLive(isolate)`. |

### Request & Collection Sequence

```mermaid
sequenceDiagram
  participant TS as heap-profiler.ts
  participant Heap as heap.cc
  participant Pruner as SamplingHeapPruner
  participant Stats as allocation-profile.cc
  participant V8 as V8 HeapProfiler

  Note over TS,V8: Start (startup failure -> immediate live-only, zero restarts)
  TS->>Heap: startSamplingHeapProfiler(interval, depth, true)
  Heap->>Heap: Validate sample_interval > 0, get/create PerIsolateData HeapProfilerState
  Heap->>Pruner: Start(isolate, interval, depth)
  alt Supported & StartSamplingHeapProfiler(kAllocationFlags) returns true
    Pruner->>V8: 12-slot diff + ascending-offset read-only V8Profiler validation
    alt changed == 1 & idx == 9 & fields match
      Note over Pruner: Active (pruner.IsActive() == true)
    else changed != 1 or idx != 9 or field mismatch
      Pruner->>V8: DowngradeToLive(isolate) -> Stop + Start(kSamplingNoFlags)
    end
  else Foreign sampler active (StartSamplingHeapProfiler returns false)
    Note over Pruner: Leave foreign sampler untouched (IsActive() == false)
  else Unsupported platform/version (Windows / Node != 26)
    Pruner->>V8: StartSamplingHeapProfiler(kSamplingNoFlags) directly
  end
  TS->>Heap: usesInPlacePruner() -> sync startedWithAllocations

  Note over TS,V8: Collection (all pruning & downgrade owned by C++)
  TS->>Heap: getAllocationProfile()
  Heap->>V8: GetAllocationProfile() -> unique_ptr profile
  Heap->>Pruner: BuildStats(profile->GetSamples())
  Pruner->>V8: Check slot_, interval_/depth_/flags_, last_sample_id_ >= watermark_, samples_.size()
  Note over Pruner: Mismatch -> detach & pending_downgrade_ = true (keep watermark_ on samples_.size mismatch)
  Pruner->>Stats: BuildAllocationStatsByNodeId(samples, &watermark_, &last_dead_count_)
  Stats-->>Heap: AllocationProfileNodeStatsMap (watermark_ & last_dead_count_ updated)
  Heap->>Heap: OnNewProfile() -> TranslateAllocationProfile() -> drop stats & profile.reset()
  Heap->>Pruner: Prune(isolate) [if allocations && state unchanged]
  alt pending_downgrade_ or !CurrentProfiler
    Pruner->>V8: DowngradeToLive(isolate) -> Stop + Start(kSamplingNoFlags)
  else last_dead_count_ == 0 && cached_cb != nullptr
    Note over Pruner: Zero-work fast path (no samples_ scan)
  else Normal prune
    Pruner->>V8: Validate V8Sample/V8GlobalNode + collect dead (reserve last_dead_count_)
    alt dead non-empty && !on_weak_callback (dead-only bootstrap)
      Pruner->>V8: Inline Reset() + Stop + Start(isolate, interval, depth)
    else dead non-empty && on_weak_callback resolved
      Pruner->>V8: flags_ = 0 (defer restore) -> on_weak_callback(dead)
    end
  end
  Heap-->>TS: AllocationProfileNodeWithStats
  TS->>Heap: isAllocationMode() -> flip startedWithAllocations = false if downgraded
```

### Ownership, Threading & Teardown Invariants

- **Per-isolate ownership (`worker_threads` safe):** Each `v8::Isolate` (main thread and every worker thread) has its own `PerIsolateData` → `std::shared_ptr<HeapProfilerState>` → `SamplingHeapPruner`. Every method runs synchronously on that isolate's JS thread.
- **Single process-wide atomic:** Only `cached_cb` (`std::atomic<WeakCallback>`, accessed with `memory_order_relaxed`) is shared across isolates; it holds the immutable code address of `SamplingHeapProfiler::OnWeakCallback` inside the Node binary. No global mutable kill-switch is needed.
- **Single source of truth:** Allocation mode is active if and only if `state->pruner.IsActive()` (there is no duplicate `HeapProfilerState::allocations` boolean), exposed via `usesInPlacePruner()`. Raw double-calls to `StartSamplingHeapProfiler` return early when `state->pruner.IsActive()` is already true so an active `MajorGC | MinorGC` session is never orphaned.
- **Automatic teardown via `PerIsolateData`:** `PerIsolateData::For(isolate)` registers a single `node::AddEnvironmentCleanupHook` that erases the isolate's entry during `Environment::RunCleanup()`, releasing `std::shared_ptr<HeapProfilerState>` and running `~HeapProfilerState()` automatically (uninstalling `NearHeapLimit`, calling `pruner.Reset()` before `StopSamplingHeapProfiler()`, and closing `uv_async_t`). `StopSamplingHeapProfiler` performs explicit uninstall/reset/stop up front so hooks are detached even if an in-flight OOM callback holds a `shared_ptr` copy.
- **Snapshot lifetime & re-entrancy safety:** In `GetAllocationProfile()`, `state` is captured as a by-value `std::shared_ptr<HeapProfilerState>`, `allocation_stats` is scoped so it is freed before `profile.reset()` destroys `std::unique_ptr<v8::AllocationProfile>`, and both `ProfileTranslator::Set()` and `TranslateAllocationStats()` use `CreateDataProperty` (immune to `Object.prototype` / `Array.prototype` setters). `Prune()` runs whenever `allocations && state == PerIsolateData::For(isolate)->GetHeapProfilerState()` — intentionally even if `isolate->HasPendingException()` is set, since `Prune()` is pure C++ and never invokes JS or allocates on the V8 heap (preventing a `pending_downgrade_` from being stranded) — and re-verifies `CurrentProfiler(slot_, profiler_)` at entry.
- **No dangling non-owning pointers:** Because `slot_` and `profiler_` do not own V8's `SamplingHeapProfiler`, `pruner.Reset()` is called **before** every `StopSamplingHeapProfiler()` across all teardown/reset paths (`StartSamplingHeapProfiler`, `StopSamplingHeapProfiler`, `~HeapProfilerState`, `DowngradeToLive`, and `Prune`'s inline dead-only bootstrap restart).
- **OOM monitoring preservation & live-only filtering:** Because `DowngradeToLive()` and the inline dead-only bootstrap restart only stop/start V8's `SamplingHeapProfiler` without touching `HeapProfilerState`, `NearHeapLimit` callbacks and heap extension counters stay attached automatically. During a near-OOM event on Node 26+ while `state->pruner.IsActive()`, `NearHeapLimit` filters V8's retained allocation-mode samples down to live objects via `BuildAllocationStatsByNodeId(profile->GetSamples())` + `TranslateAllocationProfileToCpp(root, &live_stats)` (emitting only `inuse_objects > 0` buckets and pruning dead subtrees) without advancing `watermark_` or calling `Prune()`. In TypeScript, `monitorOutOfMemory()` converts the callback's live-only profile with `convertProfileWithMode(profile, false)`.
- **Foreign sampler policy:** If an external tool starts V8 sampling without calling `pprof.start()`, `GetAllocationProfile()` sees `state == nullptr`, sets `allocations = false`, and skips `BuildStats()`, `OnNewProfile()`, and `Prune()`. If a foreign sampler is already running when `pprof.start(..., true)` runs, `Start()` detects `hp->StartSamplingHeapProfiler(...) == false` and leaves that foreign sampler untouched (`IsActive() == false`). Once our pruner *does* own the session (`IsActive() == true`), if an external tool stops or replaces V8's sampler mid-session, `BuildStats()` / `Prune()` detects the mismatch and calls `DowngradeToLive()` to reclaim V8's sampler into continuous live-only mode (`kSamplingNoFlags`) — matching `main`'s behavior where collection restarted the sampler, and preventing dead-sample leaks.

### Fallback State Machine

Startup failures and runtime session/ABI mismatches degrade immediately to **live-only mode** via `DowngradeToLive(isolate)` (avoiding `#11122`'s periodic restarts completely). Only an initial dead-only window before `cached_cb` is resolved performs a single inline bootstrap restart inside `Prune()` (losing 0 live bytes):

```mermaid
stateDiagram-v2
  [*] --> LiveOnly: Startup failure (Windows / Node != 26 / foreign sampler / layout mismatch)
  [*] --> ActiveAlloc: Start() located slot & validated V8Profiler

  ActiveAlloc --> ActiveAlloc: BuildStats() verified + Prune() succeeded (or 0-dead fast path)
  ActiveAlloc --> ActiveAlloc: Dead-only first window (!cached_cb) -> inline bootstrap restart re-attached
  ActiveAlloc --> LiveOnly: Session/ABI mismatch (!p / last_sample_id_ < watermark_ / samples_.size / V8Sample / V8GlobalNode) -> DowngradeToLive()
  ActiveAlloc --> LiveOnly: Dead-only bootstrap restart failed -> Start() downgraded to live-only
```

---

## 5. Why This Approach Is Safe in Practice

1. **Low-churn V8 subsystem:** `v8::internal::SamplingHeapProfiler` is a small, mature, self-contained V8 component whose core memory layout has remained remarkably stable over recent years (verified consistent across V8 14.6–15.8).
2. **Minimal mutation surface & zero cross-allocator frees:** `Start()` is 100% read-only. The only mutation to V8 memory is the `< 1 ms` `flags_` toggle inside `Prune()` (guarded by `defer`) while no JS or GC can run. V8's own `OnWeakCallback` performs every container erase, call-tree prune, and `delete` using V8's own allocator.
3. **Controlled, single-consumer scope:** This code is exclusively invoked by Datadog's allocation profiler in `pprof-nodejs`—not exposed as a general-purpose V8 hook or public API.
4. **Strict gradual Node.js major-version rollout:** The entire pruner implementation is behind a single compile gate:
   ```cpp
   #if !defined(_WIN32) && NODE_MAJOR_VERSION == 26
   ```
   Unsupported platforms and future Node.js majors (Node 27, 28, …) compile directly to the `#else` path, which starts V8 in **live-only mode (`kSamplingNoFlags`)** and leaves `IsActive() == false` — never enabling `MajorGC | MinorGC` and never restarting on every upload (Node `< 26` continues to throw on `allocations = true` in `heap.cc`). Each new Node.js major is only added to the allowlist after verifying V8 struct layout and passing full CI + ASAN/TSAN suites.
5. **Fail-closed runtime guards:** Startup failures and runtime session or ABI incompatibilities degrade permanently to accurate **live-only** profiling (`inuse_objects`, `inuse_space`) via `DowngradeToLive()`, while an initial dead-only window before `OnWeakCallback` is resolved flushes cleanly in one inline bootstrap restart—never falling into a periodic restart loop.

---

## 6. Known Tradeoffs & Limitations

| Tradeoff / Limitation | Impact | Mitigation / Rationale |
|---|---|---|
| **Allocation profiling requires the pruner** | Unsupported platforms/Node majors (Windows, Node 27+) and layout mismatches fall back to **live-only** profiling (`inuse_objects`, `inuse_space`) rather than running periodic restart-allocation mode. | Deliberate choice: periodic restart-allocation mode corrupts `inuse_space` (`#11122`), whereas live-only mode delivers accurate continuous live-heap profiles with zero leaks and zero restarts. |
| **External sampler same-address (ABA) replacement** | If an external tool (e.g., Chrome DevTools / `node:inspector`) stops and restarts V8's sampler behind our back, the allocator reuses the **exact same address** for `SamplingHeapProfiler`, the replacement happens to use the **exact same `interval_`, `stack_depth_`, and `kAllocationFlags`**, *and* it allocates `>= watermark_` samples before our next upload, `CurrentProfiler()` and `last_sample_id_ >= watermark_` both pass—causing allocations with `sample_id <= watermark_` in that single window to be skipped. | Different-address replacements and different parameters (`interval_`, `stack_depth_`, `flags_`, e.g., inspector's `kSamplingNoFlags` or different interval/depth) are caught immediately by `CurrentProfiler()`, and same-address replacements with `< watermark_` samples are caught by `last_sample_id_ < watermark_`. We intentionally accept this residual ABA edge case rather than mutating V8's `last_sample_id_` counter, keeping `Start()` 100% read-only and leaving V8 sample IDs untouched for external tools. |
| **Per-Node-major maintenance** | Each new Node.js major release requires checking V8's `SamplingHeapProfiler` / `GlobalHandles::Node` layout before opting it into the compile gate. | Safe by default: unverified Node majors compile the `#else` path and run continuous live-only mode until explicitly validated and allowlisted. |
| **Windows currently excluded** | Windows degrades to live-only mode (`!defined(_WIN32)`). | Intentional until MSVC Release STL layout and tests are validated in Windows CI on Node 26 (can be enabled in a follow-up without changing the design, since V8 frees its own memory via `OnWeakCallback`). |
| **Non-standard / Debug C++ stdlib Node builds** | Read-only iteration of `V8Profiler::samples_` (`std::unordered_map`) assumes ABI-compatible STL layout with the Node binary (`libc++` on macOS, `libstdc++` on Linux). | Matches official Node.js binaries and Datadog prebuilds across Linux glibc, Alpine musl, and macOS. Mismatched or Debug STL builds fail structural checks in `Start()` / `BuildStats()` / `Prune()` and call `DowngradeToLive()` to degrade cleanly to live-only mode. |
| **`HeapProfiler::names_` (`StringsStorage`) lifetime retention** | `OnWeakCallback` frees `Sample` structs and empty `AllocationNode`s, but V8's `HeapProfiler::names_` (`StringsStorage`) is append-only for the lifetime of the session, retaining ~90–150 B per unique dynamic function name (e.g., distinct `eval`/`new Function` names). | Identical behavior to V8's built-in live-only mode (`allocations = false`), which also runs continuously without restarting. Restarting V8 to flush `StringsStorage` would erase surviving live samples and re-introduce `#11122`. |
| **`p->samples_` peak `bucket_count()` retention** | `std::unordered_map` never shrinks its bucket pointer array after erasing dead samples, retaining ~8–16 B per peak concurrent sample (proportional to the high-water mark of simultaneously retained samples in a single window, not cumulative allocations). | Bounded by peak single-window sample count rather than process uptime (e.g., 100k peak samples ≈ 0.8–1.6 MB), and `std::unordered_map` iteration traverses the linked node list in `O(size())` time rather than scanning empty buckets (`O(bucket_count())`). |
| **Direct `v8Profile()` calls advance `watermark_`** | Calling `v8Profile()` directly in allocation mode advances `watermark_` and prunes dead samples in place, consuming the current allocation window. | Keeps `getAllocationProfile()` zero-argument with no extra JS-side commit protocol; production callers use `profile()` / `capture()`, and live objects remain preserved across all calls. |

---

## 7. Measured Results (Node 26.3.0, Apple Silicon)

Benchmarked across 6 representative workloads (2 interleaved rounds; **Alloc Accuracy** = profiled `alloc_space` / `v8.getHeapStatistics().total_allocated_bytes`):

| Workload | Live-Only CPU | `main` (Restart) CPU / Live Cache | **In-Place Pruner CPU / Live Cache** | Alloc Accuracy | Upload Avg (`main` → New) |
|---|---:|---:|---:|---:|---:|
| **16 MB + High Churn** | +7.1% | +5.0% / `15 → 0 MB` | **+4.4% / `14 → 14 MB`** | 97.0% | 0.71 → 1.10 ms |
| **128 MB API + Leak** | -0.1% | -0.5% / `137 → 0 MB` | **-0.5% / `126 → 126 MB`** | 98.8% | 0.28 → 0.45 ms |
| **512 MB + High Churn** | +4.3% | +3.0% / `511 → 0 MB` | **+3.4% / `518 → 518 MB`** | 97.3% | 0.67 → 1.11 ms |
| **1.5 GB Live Heap** | +5.5% | +7.2% / `1523 → 0 MB` | **+5.7% / `1490 → 1490 MB`** | 95.4% | 1.19 → 2.28 ms |
| **5,000 Dynamic Fns** | +2.8% | +7.8% / `66 → 0 MB` | **+8.2% / `68 → 68 MB`** | 96.1% | 17.05 → 17.77 ms |
| **Deep Stacks (40)** | +18.7% | +18.1% / `68 → 0 MB` | **+14.8% / `67 → 67 MB`** | 96.1% | 0.78 → 1.16 ms |

- **Live-heap continuity:** 100% preserved across all 6 workloads (including slow leak tracking on `128 MB API + Leak`: `11.5 MB` detected vs `1.8 MB` on `main`), with `95.4%–98.8%` allocation accuracy.
- **CPU & upload overhead:** Steady-state CPU overhead matches or beats `main` in 4 of 6 workloads; upload time increases by `+0.17–1.09 ms` once per window (~28 ns per dead sample inside `OnWeakCallback`), independent of live heap size.
