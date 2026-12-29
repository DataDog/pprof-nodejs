/*
 * Copyright 2026 Datadog, Inc
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

#include "near-oom.hh"

#include "allocation-profile.hh"
#include "defer.hh"
#include "heap.hh"
#include "per-isolate-data.hh"
#include "translate-heap-profile.hh"
#include "v8-utils.hh"

#include <algorithm>
#include <cstring>
#include <limits>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

#include <node.h>
#include <node_version.h>
#include <v8-profiler.h>

namespace dd {

static void dumpAllocationProfile(FILE* file,
                                  Node* node,
                                  std::string& cur_stack) {
  auto initial_len = cur_stack.size();
  char buf[256];

  (void)snprintf(buf,
                 sizeof(buf),
                 "%s%s:%s:%d",
                 cur_stack.empty() ? "" : ";",
                 node->script_name.empty() ? "_" : node->script_name.c_str(),
                 node->name.empty() ? "(anonymous)" : node->name.c_str(),
                 node->line_number);
  cur_stack += buf;
  for (const auto& allocation : node->allocations) {
    if (allocation.count == 0) {
      continue;
    }
    (void)fprintf(file,
                  "%s %u %zu\n",
                  cur_stack.c_str(),
                  allocation.count,
                  static_cast<size_t>(allocation.count) * allocation.size);
  }
  for (auto& child : node->children) {
    dumpAllocationProfile(file, child.get(), cur_stack);
  }
  cur_stack.resize(initial_len);
}

static void dumpAllocationProfile(FILE* file, Node* node) {
  std::string stack;
  dumpAllocationProfile(file, node, stack);
}

namespace {
class UvFileWriter {
 public:
  UvFileWriter(uv_loop_t* loop, uv_file fd) : loop_(loop), fd_(fd) {}

  void Write(const char* data, size_t len) {
    if (failed_ || len == 0) {
      return;
    }
    if (len > sizeof(buf_) - pos_) {
      Flush();
      if (failed_) {
        return;
      }
      if (len >= sizeof(buf_)) {
        WriteAll(data, len);
        return;
      }
    }
    std::memcpy(buf_ + pos_, data, len);
    pos_ += len;
  }

  void Write(std::string_view sv) { Write(sv.data(), sv.size()); }

  void WriteChar(char c) { Write(&c, 1); }

  bool Flush() {
    if (failed_) {
      return false;
    }
    if (pos_ > 0) {
      WriteAll(buf_, pos_);
      pos_ = 0;
    }
    return !failed_;
  }

 private:
  void WriteAll(const char* data, size_t len) {
    size_t offset = 0;
    while (offset < len) {
      uv_buf_t uv_buf = uv_buf_init(
          const_cast<char*>(data + offset),
          static_cast<unsigned int>(std::min<size_t>(
              len - offset, std::numeric_limits<unsigned int>::max())));
      uv_fs_t req{};
      int r = uv_fs_write(loop_, &req, fd_, &uv_buf, 1, -1, nullptr);
      uv_fs_req_cleanup(&req);
      if (r <= 0) {
        (void)fprintf(stderr,
                      "Failed to write temp file: %s\n",
                      r < 0 ? uv_strerror(r) : "short write");
        failed_ = true;
        return;
      }
      offset += static_cast<size_t>(r);
    }
  }

  uv_loop_t* loop_;
  uv_file fd_;
  size_t pos_ = 0;
  bool failed_ = false;
  char buf_[32 * 1024];
};
}  // namespace

static void WriteJsonString(UvFileWriter& writer, const std::string& str) {
  writer.WriteChar('"');
  size_t run_start = 0;
  for (size_t i = 0; i < str.size(); ++i) {
    const unsigned char c = static_cast<unsigned char>(str[i]);
    const char* esc = nullptr;
    char unicode_buf[7];
    switch (c) {
      case '"':
        esc = "\\\"";
        break;
      case '\\':
        esc = "\\\\";
        break;
      case '\b':
        esc = "\\b";
        break;
      case '\f':
        esc = "\\f";
        break;
      case '\n':
        esc = "\\n";
        break;
      case '\r':
        esc = "\\r";
        break;
      case '\t':
        esc = "\\t";
        break;
      default:
        if (c < 0x20) {
          (void)snprintf(unicode_buf, sizeof(unicode_buf), "\\u%04x", c);
          esc = unicode_buf;
        }
        break;
    }
    if (esc) {
      if (i > run_start) {
        writer.Write(str.data() + run_start, i - run_start);
      }
      writer.Write(esc, std::strlen(esc));
      run_start = i + 1;
    }
  }
  if (str.size() > run_start) {
    writer.Write(str.data() + run_start, str.size() - run_start);
  }
  writer.WriteChar('"');
}

static void dumpAllocationProfileAsJSON(UvFileWriter& writer, Node* node) {
  writer.Write(R"({"name":)");
  WriteJsonString(writer, node->name);
  writer.Write(R"(,"scriptName":)");
  WriteJsonString(writer, node->script_name);
  char header_buf[128];
  int header_len = snprintf(
      header_buf,
      sizeof(header_buf),
      R"(,"scriptId":%d,"lineNumber":%d,"columnNumber":%d,"children":[)",
      node->script_id,
      node->line_number,
      node->column_number);
  if (header_len > 0) {
    writer.Write(header_buf,
                 std::min<size_t>(static_cast<size_t>(header_len),
                                  sizeof(header_buf) - 1));
  }

  bool first = true;
  for (auto& child : node->children) {
    if (!first) {
      writer.WriteChar(',');
    } else {
      first = false;
    }
    dumpAllocationProfileAsJSON(writer, child.get());
  }
  writer.Write(R"(],"allocations":[)");
  first = true;
  for (const auto& allocation : node->allocations) {
    if (allocation.count == 0) {
      continue;
    }
    char alloc_buf[96];
    int alloc_len = snprintf(alloc_buf,
                             sizeof(alloc_buf),
                             R"(%s{"sizeBytes":%zu,"count":%u})",
                             first ? "" : ",",
                             allocation.size,
                             allocation.count);
    if (alloc_len > 0) {
      writer.Write(alloc_buf,
                   std::min<size_t>(static_cast<size_t>(alloc_len),
                                    sizeof(alloc_buf) - 1));
    }
    first = false;
  }
  writer.Write("]}");
}

static void OnExit(uv_process_t* req, int64_t, int) {
  if (req->data) {
    uv_timer_stop(reinterpret_cast<uv_timer_t*>(req->data));
  }
  uv_close((uv_handle_t*)req, nullptr);
}

static void CloseLoop(uv_loop_t& loop) {
  uv_run(&loop, UV_RUN_DEFAULT);
  uv_walk(
      &loop,
      [](uv_handle_t* handle, void* arg) {
        if (!uv_is_closing(handle)) {
          uv_close(handle, nullptr);
        }
      },
      nullptr);
  int r;
  do {
    r = uv_run(&loop, UV_RUN_ONCE);
  } while (r != 0);

  if (uv_loop_close(&loop)) {
    (void)fprintf(stderr, "Failed to close event loop\n");
  }
}

static uv_file CreateTempFile(uv_loop_t& loop, std::string& filepath) {
  char buf[PATH_MAX];
  size_t sz = sizeof(buf);
  int r;
  if ((r = uv_os_tmpdir(buf, &sz)) != 0) {
    (void)fprintf(
        stderr, "Failed to retrieve temp directory: %s\n", uv_strerror(r));
    return -1;
  }

  std::string tpl(buf, sz);
  if (!tpl.empty() && tpl.back() != '/' && tpl.back() != '\\') {
    tpl.push_back('/');
  }
  tpl += "heap_profile_XXXXXX";

  uv_fs_t fs_req{};
  uv_file fd = uv_fs_mkstemp(&loop, &fs_req, tpl.c_str(), nullptr);
  if (fd < 0) {
    (void)fprintf(stderr, "Failed to create temp file: %s\n", uv_strerror(fd));
    uv_fs_req_cleanup(&fs_req);
    return -1;
  }
  if (fs_req.path) {
    filepath = fs_req.path;
  }
  uv_fs_req_cleanup(&fs_req);
  return fd;
}

static void ExportProfile(HeapProfilerState& state) {
  const int64_t timeoutMs = 15000;
  uv_loop_t loop;
  // Keep handles alive until CloseLoop(loop) finishes walking/closing them.
  uv_process_t child_req{};
  uv_timer_t timer{};
  int r;

  if ((r = uv_loop_init(&loop)) != 0) {
    (void)fprintf(
        stderr, "Failed to init new event loop: %s\n", uv_strerror(r));
    return;
  }

  defer {
    CloseLoop(loop);
  };

  std::string filepath;
  uv_file fd = CreateTempFile(loop, filepath);
  if (fd < 0) {
    return;
  }
  defer {
    uv_fs_t fs_req{};
    uv_fs_unlink(&loop, &fs_req, filepath.c_str(), nullptr);
    uv_fs_req_cleanup(&fs_req);
  };
  bool write_ok = false;
  {
    UvFileWriter writer(&loop, fd);
    dumpAllocationProfileAsJSON(writer, state.profile.get());
    write_ok = writer.Flush();
  }
  {
    uv_fs_t close_req{};
    uv_fs_close(&loop, &close_req, fd, nullptr);
    uv_fs_req_cleanup(&close_req);
  }
  if (!write_ok) {
    return;
  }
  std::vector<char*> args;
  args.reserve(state.export_command.size() + 2);
  for (auto& arg : state.export_command) {
    args.push_back(const_cast<char*>(arg.data()));
  }
  args.push_back(&filepath[0]);
  args.push_back(nullptr);
  uv_process_options_t options = {};
  options.flags = UV_PROCESS_DETACHED;
  options.file = args[0];
  options.args = args.data();
  options.exit_cb = &OnExit;
  uv_stdio_container_t child_stdio[3];
  child_stdio[0].flags = UV_IGNORE;
  child_stdio[1].flags = UV_INHERIT_FD;
  child_stdio[1].data.fd = 2;
  child_stdio[2].flags = UV_INHERIT_FD;
  child_stdio[2].data.fd = 2;
  options.stdio = child_stdio;
  options.stdio_count = 3;
  timer.data = &child_req;
  child_req.data = &timer;

  (void)fprintf(stderr, "Spawning export process:");
  for (auto arg : args) {
    (void)fprintf(stderr, " %s", arg ? arg : "\n");
  }
  if ((r = uv_spawn(&loop, &child_req, &options))) {
    (void)fprintf(
        stderr, "Failed to spawn export process: %s\n", uv_strerror(r));
    return;
  }
  if ((r = uv_timer_init(&loop, &timer)) != 0) {
    (void)fprintf(stderr, "Failed to init timer: %s\n", uv_strerror(r));
    child_req.data = nullptr;
  } else if ((r = uv_timer_start(
                  &timer,
                  [](uv_timer_t* handle) {
                    uv_process_kill(
                        reinterpret_cast<uv_process_t*>(handle->data), SIGKILL);
                  },
                  timeoutMs,
                  0)) != 0) {
    (void)fprintf(stderr, "Failed to start timer: %s\n", uv_strerror(r));
    child_req.data = nullptr;
    uv_close(reinterpret_cast<uv_handle_t*>(&timer), nullptr);
  }
  uv_run(&loop, UV_RUN_DEFAULT);
}

// V8 only raises the limit when the returned value is strictly greater than
// current_heap_limit, and clamps it to its own allocator maximum, so
// saturating is enough to stay well-defined in the extreme case.
static size_t ExtendedHeapLimit(size_t current_heap_limit, size_t extension) {
  return extension > std::numeric_limits<size_t>::max() - current_heap_limit
             ? std::numeric_limits<size_t>::max()
             : current_heap_limit + extension;
}

static void CaptureProfile(v8::Isolate* isolate,
                           const std::shared_ptr<HeapProfilerState>& state) {
  // Drop the superseded capture before v8 allocates the next one.
  state->profile.reset();
  // GetAllocationProfile returns null when V8's sampling heap profiler isn't
  // running (for instance if an external caller stopped it while this callback
  // remained installed).
  std::unique_ptr<v8::AllocationProfile> profile{
      isolate->GetHeapProfiler()->GetAllocationProfile()};
  if (!profile) {
    (void)fprintf(stderr,
                  "NearHeapLimit: heap profiler is not enabled, no allocation "
                  "profile to report\n");
    return;
  }

#if NODE_MAJOR_VERSION >= 26
  const auto& samples = profile->GetSamples();
  if (state->pruner.IsActive()) {
    if (!state->callback.IsEmpty()) {
      // Build 4-field allocation stats without mutating the pruner's watermark
      // or pruning inside NearHeapLimit; if the process survives, those alloc_*
      // samples intentionally appear again in the next regular heap.profile().
      // Stderr dump and JSON export still use only the live count field.
      const auto stats = state->pruner.BuildStatsReadOnly(samples);
      state->profile = TranslateAllocationProfileToCpp(
          profile->GetRootNode(), &stats, /*with_allocation_stats=*/true);
    } else {
      const auto live_stats = BuildAllocationStatsByNodeId(
          samples, nullptr, nullptr, /*live_only=*/true);
      state->profile = TranslateAllocationProfileToCpp(
          profile->GetRootNode(), &live_stats, /*with_allocation_stats=*/false);
    }
  } else {
    const bool has_dead = std::any_of(samples.begin(),
                                      samples.end(),
                                      [](const auto& s) { return !s.is_live; });
    if (has_dead) {
      // Foreign sampler retained dead samples in node->allocations; derive
      // live-only counts from GetSamples().
      const auto live_stats = BuildAllocationStatsByNodeId(
          samples, nullptr, nullptr, /*live_only=*/true);
      state->profile = TranslateAllocationProfileToCpp(
          profile->GetRootNode(), &live_stats, /*with_allocation_stats=*/false);
    } else {
      state->profile = TranslateAllocationProfileToCpp(profile->GetRootNode());
    }
  }
#else
  state->profile = TranslateAllocationProfileToCpp(profile->GetRootNode());
#endif

  if (state->dumpProfileOnStderr) {
    dumpAllocationProfile(stderr, state->profile.get());
  }
  if (!state->export_command.empty()) {
    ExportProfile(*state);
  }

  if (state->callback.IsEmpty()) {
    state->profile.reset();
    return;
  }
  if (state->callbackMode & kInterruptCallback) {
    isolate->RequestInterrupt(InterruptCallback, nullptr);
  }
  if (state->callbackMode & kAsyncCallback) {
    uv_async_send(state->async);
  }
}

size_t NearHeapLimit(void* data,
                     size_t current_heap_limit,
                     size_t initial_heap_limit) {
  auto isolate = v8::Isolate::GetCurrent();
  auto state = PerIsolateData::For(isolate)->GetHeapProfilerState();

  if (!state) {
    // StopSamplingHeapProfiler uninstalls us before dropping the state, so
    // normally this cannot happen. The gap is the other destruction path: a
    // shared_ptr copy taken by an in-flight NearHeapLimit or InterruptCallback
    // can outlive the per-isolate slot — the OOM JS callback calling
    // process.exit() erases PerIsolateData while InterruptCallback still holds
    // a reference, so ~HeapProfilerState never runs to uninstall us. Decline
    // and let V8 do its normal OOM handling.
    //
    // Deliberately no RemoveNearHeapLimitCallback here: the state that tracked
    // the installation is already unreachable, so callbackInstalled cannot be
    // cleared, and the only way to get here is a process on its way out.
    return current_heap_limit;
  }

  size_t extension = state->heap_extension_size;
  if (state->automatic_heap_extension) {
    if (!state->automatic_heap_extension_size.has_value()) {
      // Grant at most one young generation, as Node.js does for its near-OOM
      // heap snapshot callback. In current V8, heap_size_limit() is the
      // old-generation limit this callback was handed plus the maximum
      // young-generation size, so the delta is that young generation. It is
      // fixed for the isolate, so sample it once and reuse it.
      v8::HeapStatistics heap_statistics;
      isolate->GetHeapStatistics(&heap_statistics);
      const size_t total_heap_limit = heap_statistics.heap_size_limit();
      // Only cache a usable sample: a degenerate one must not disable
      // automatic sizing for the rest of the isolate's lifetime.
      if (total_heap_limit > current_heap_limit) {
        state->automatic_heap_extension_size =
            total_heap_limit - current_heap_limit;
      }
    }
    extension = state->automatic_heap_extension_size.value_or(0);
  }

  if (state->insideCallback) {
    // Reentrant call: GetAllocationProfile() allocated its way back into us.
    // The in-progress capture still needs room to finish, so rescue it even
    // when the caller asked for no top-level extension at all.
    constexpr size_t kReentrantRescueExtension = size_t{10} * 1024 * 1024;
    return ExtendedHeapLimit(
        current_heap_limit,
        extension != 0 ? extension : kReentrantRescueExtension);
  }
  state->insideCallback = true;
  defer {
    state->insideCallback = false;
  };

  ++state->current_heap_extension_count;
  (void)fprintf(stderr,
                "NearHeapLimit(count=%d): current_heap_limit=%zu, "
                "initial_heap_limit=%zu\n",
                state->current_heap_extension_count,
                current_heap_limit,
                initial_heap_limit);

  auto n = isolate->NumberOfTrackedHeapObjectTypes();
  v8::HeapObjectStatistics stats;

  for (size_t i = 0; i < n; ++i) {
    if (isolate->GetHeapObjectStatisticsAtLastGC(&stats, i) &&
        stats.object_count() > 0) {
      (void)fprintf(
          stderr,
          "HeapObjectStats: type=%s, subtype=%s, size=%zu, count=%zu\n",
          stats.object_type(),
          stats.object_sub_type(),
          stats.object_size(),
          stats.object_count());
    }
  }
  // Capture now; the event loop may never run. insideCallback guards re-entry.
  CaptureProfile(isolate, state);

  if (!state->isMainThread) {
    // In worker thread, OOM is not fatal to the whole process and will only
    // terminate the worker.
    // This is done by a callback registered by node, that's why we remove our
    // callback and then call LowMemoryNotification() here to trigger another
    // garbage collection, which will eventually call the callback registered by
    // node.
    state->UninstallNearHeapLimitCallback();
    isolate->LowMemoryNotification();
    // use the same value as node plus 1
    constexpr size_t kExtraHeapAllowance = size_t{16} * 1024 * 1024;
    return current_heap_limit + kExtraHeapAllowance + 1;
  }

  if (state->current_heap_extension_count >= state->max_heap_extension_count) {
    // On Node 14, NearLimitCallback is sometimes called many times, without the
    // process aborting, even when returned limit is not increased. Disable
    // callback until next call to GetAllocationProfile()
    state->UninstallNearHeapLimitCallback();
  }
  return state->current_heap_extension_count <= state->max_heap_extension_count
             ? ExtendedHeapLimit(current_heap_limit, extension)
             : current_heap_limit;
}

void HeapProfiler::MonitorOutOfMemory(
    const v8::FunctionCallbackInfo<v8::Value>& info) {
  auto* isolate = info.GetIsolate();
  if (info.Length() != 8) {
    return ThrowTypeError(isolate,
                          "MonitorOOMCondition must have 8 arguments.");
  }
  if (!info[0]->IsUint32()) {
    return ThrowTypeError(isolate,
                          "Heap limit extension size must be a uint32.");
  }
  if (!info[1]->IsUint32()) {
    return ThrowTypeError(isolate,
                          "Max heap limit extension count must be a uint32.");
  }
  if (!info[2]->IsBoolean()) {
    return ThrowTypeError(isolate,
                          "DumpHeapProfileOnStdErr must be a boolean.");
  }
  if (!info[3]->IsArray()) {
    return ThrowTypeError(isolate, "Export command must be a string array.");
  }
  if (!info[4]->IsNullOrUndefined() && !info[4]->IsFunction()) {
    return ThrowTypeError(isolate, "Callback name must be a function.");
  }
  if (!info[5]->IsUint32()) {
    return ThrowTypeError(isolate, "CallbackMode must be a uint32.");
  }
  if (!info[6]->IsBoolean()) {
    return ThrowTypeError(isolate, "IsMainThread must be a boolean.");
  }
  if (!info[7]->IsBoolean()) {
    return ThrowTypeError(isolate,
                          "AutomaticHeapLimitExtension must be a boolean.");
  }

  auto context = isolate->GetCurrentContext();
  auto commands = info[3].As<v8::Array>();
  std::vector<std::string> export_command;
  for (uint32_t i = 0; i < commands->Length(); ++i) {
    v8::Local<v8::Value> value;
    if (!commands->Get(context, i).ToLocal(&value)) {
      return;
    }
    if (value->IsString()) {
      export_command.push_back(ToStdString(isolate, value.As<v8::String>()));
    }
  }

  // Reuse existing state if present so sample_interval/allocations set by
  // StartSamplingHeapProfiler survive. Only OOM-owned fields are reset below.
  auto& state = PerIsolateData::For(isolate)->GetHeapProfilerState();
  if (!state) {
    state = std::make_shared<HeapProfilerState>(isolate);
  }

  // Uninstall while reconfiguring: a hit here would see a half-applied config.
  state->UninstallNearHeapLimitCallback();

  state->current_heap_extension_count = 0;
  state->automatic_heap_extension_size.reset();
  state->profile.reset();
  state->export_command = std::move(export_command);
  state->callback.Reset();

  state->heap_extension_size = info[0].As<v8::Integer>()->Value();
  state->max_heap_extension_count = info[1].As<v8::Integer>()->Value();
  state->dumpProfileOnStderr = info[2].As<v8::Boolean>()->Value();
  state->callbackMode = info[5].As<v8::Integer>()->Value();
  state->isMainThread = info[6].As<v8::Boolean>()->Value();
  state->automatic_heap_extension = info[7].As<v8::Boolean>()->Value();
  if (!info[4]->IsNullOrUndefined() && state->callbackMode != kNoCallback) {
    state->callback.Reset(isolate, info[4].As<v8::Function>());
  }

  if (!state->callback.IsEmpty() && (state->callbackMode & kAsyncCallback)) {
    state->RegisterAsyncCallback();
  }
  state->InstallNearHeapLimitCallback();
}

void InterruptCallback(v8::Isolate* isolate, void* data) {
  v8::HandleScope scope(isolate);
  auto state = PerIsolateData::For(isolate)->GetHeapProfilerState();
  // The interrupt is requested from NearHeapLimit but runs later, so
  // StopSamplingHeapProfiler() may have dropped the state in between.
  if (!state || !state->profile || state->callback.IsEmpty()) {
    return;
  }
  // Own it first: translating and the callback can re-enter NearHeapLimit.
  auto profile = std::move(state->profile);

  v8::Local<v8::Value> argv[1] = {
      dd::TranslateAllocationProfile(profile.get())};
  node::AsyncResource resource(
      isolate, v8::Object::New(isolate), "NearHeapLimit");
  (void)resource.MakeCallback(state->callback.Get(isolate), 1, argv);
}

void AsyncCallback(uv_async_t* handle) {
  InterruptCallback(static_cast<v8::Isolate*>(handle->data), nullptr);
}

}  // namespace dd
