/*
 * Copyright 2023 Datadog, Inc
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

#include <cstdlib>
#include <limits>
#include <memory>
#include <sstream>
#include <string>
#include <unordered_map>
#include <vector>

#include "allocation-profile.hh"
#include "nan.h"
#include "node.h"
#include "node_version.h"
#include "profilers/sampling-heap-pruner.hh"
#include "tap.h"
#include "translate-heap-profile.hh"
#include "v8.h"

namespace {
v8::AllocationProfile::Sample MakeAllocationSample(uint32_t node_id,
                                                   size_t size,
                                                   unsigned int count,
                                                   uint64_t sample_id,
                                                   bool is_live) {
#if NODE_MAJOR_VERSION >= 26
  return {node_id, size, count, sample_id, is_live};
#else
  (void)is_live;
  return {node_id, size, count, sample_id};
#endif
}

void TestBuildAllocationStatsByNodeId(Tap& t) {
  std::vector<v8::AllocationProfile::Sample> samples = {
      MakeAllocationSample(1, 100, 3, 1, true),
      MakeAllocationSample(1, 100, 2, 2, false),
      MakeAllocationSample(1, 50, 5, 3, true),
      MakeAllocationSample(2, 100, 7, 4, true),
  };

  auto stats_by_node_id = dd::BuildAllocationStatsByNodeId(samples);
  t.equal(stats_by_node_id.size(), static_cast<size_t>(2));

  const auto& node1_size100 = stats_by_node_id.at(1).at(100);
  t.equal(node1_size100.alloc_objects, static_cast<uint64_t>(5));
  t.equal(node1_size100.alloc_space_bytes, static_cast<uint64_t>(500));
#if NODE_MAJOR_VERSION >= 26
  t.equal(node1_size100.inuse_objects, static_cast<uint64_t>(3));
  t.equal(node1_size100.inuse_space_bytes, static_cast<uint64_t>(300));
#else
  t.equal(node1_size100.inuse_objects, static_cast<uint64_t>(5));
  t.equal(node1_size100.inuse_space_bytes, static_cast<uint64_t>(500));
#endif

  const auto& node1_size50 = stats_by_node_id.at(1).at(50);
  t.equal(node1_size50.alloc_objects, static_cast<uint64_t>(5));
  t.equal(node1_size50.alloc_space_bytes, static_cast<uint64_t>(250));

  const auto& node2_size100 = stats_by_node_id.at(2).at(100);
  t.equal(node2_size100.alloc_objects, static_cast<uint64_t>(7));
  t.equal(node2_size100.alloc_space_bytes, static_cast<uint64_t>(700));

  // Verify 64-bit byte accumulation does not overflow 32-bit multiplication.
  constexpr size_t kLargeSize = 1024 * 1024;
  constexpr unsigned int kLargeCount = 5000;
  std::vector<v8::AllocationProfile::Sample> large_samples = {
      MakeAllocationSample(3, kLargeSize, kLargeCount, 5, true),
  };
  auto large_stats = dd::BuildAllocationStatsByNodeId(large_samples);
  const auto& node3 = large_stats.at(3).at(kLargeSize);
  const uint64_t expected_bytes =
      static_cast<uint64_t>(kLargeSize) * static_cast<uint64_t>(kLargeCount);
  t.equal(expected_bytes > std::numeric_limits<uint32_t>::max(), true);
  t.equal(node3.alloc_space_bytes, expected_bytes);
  t.equal(node3.inuse_space_bytes, expected_bytes);
}

void TestBuildAllocationStatsWithWatermark(Tap& t) {
  // Window 1: start from watermark = 0; exercise live and dead samples.
  uint64_t watermark = 0;
  size_t dead_count = 999;
  std::vector<v8::AllocationProfile::Sample> window1 = {
      MakeAllocationSample(1, 100, 3, 10, true),   // new + live
      MakeAllocationSample(1, 100, 2, 12, false),  // new + dead
      MakeAllocationSample(2, 64, 4, 15, false),   // new + dead only
  };

  auto stats1 =
      dd::BuildAllocationStatsByNodeId(window1, &watermark, &dead_count);
  t.equal(watermark, static_cast<uint64_t>(15));
  t.equal(stats1.size(), static_cast<size_t>(2));
  t.equal(stats1.at(1).at(100).alloc_objects, static_cast<uint64_t>(5));
  t.equal(stats1.at(1).at(100).alloc_space_bytes, static_cast<uint64_t>(500));
  t.equal(stats1.at(2).at(64).alloc_objects, static_cast<uint64_t>(4));
  t.equal(stats1.at(2).at(64).alloc_space_bytes, static_cast<uint64_t>(256));
#if NODE_MAJOR_VERSION >= 26
  t.equal(dead_count, static_cast<size_t>(2));
  t.equal(stats1.at(1).at(100).inuse_objects, static_cast<uint64_t>(3));
  t.equal(stats1.at(1).at(100).inuse_space_bytes, static_cast<uint64_t>(300));
  t.equal(stats1.at(2).at(64).inuse_objects, static_cast<uint64_t>(0));
  t.equal(stats1.at(2).at(64).inuse_space_bytes, static_cast<uint64_t>(0));
#else
  t.equal(dead_count, static_cast<size_t>(0));
  t.equal(stats1.at(1).at(100).inuse_objects, static_cast<uint64_t>(5));
  t.equal(stats1.at(1).at(100).inuse_space_bytes, static_cast<uint64_t>(500));
#endif

  // Window 2: all 4 (is_live, sample_id > watermark) quadrants + out-of-order.
  std::vector<v8::AllocationProfile::Sample> window2 = {
      MakeAllocationSample(1, 100, 3, 10, true),   // old + live -> inuse only
      MakeAllocationSample(1, 100, 2, 12, false),  // old + dead -> skipped
      MakeAllocationSample(1, 100, 4, 25, true),   // new + live -> both
      MakeAllocationSample(1, 100, 5, 20, false),  // new + dead -> alloc only
      MakeAllocationSample(3, 32, 6, 14, false),   // old + dead -> omitted
  };

  auto stats2 =
      dd::BuildAllocationStatsByNodeId(window2, &watermark, &dead_count);
  t.equal(watermark, static_cast<uint64_t>(25));
#if NODE_MAJOR_VERSION >= 26
  t.equal(dead_count, static_cast<size_t>(3));
  // Node 3 only had an old dead sample, so it must be omitted entirely.
  t.equal(stats2.size(), static_cast<size_t>(1));
  t.equal(stats2.count(3), static_cast<size_t>(0));
  const auto& n1 = stats2.at(1).at(100);
  t.equal(n1.inuse_objects, static_cast<uint64_t>(7));        // 3 + 4
  t.equal(n1.inuse_space_bytes, static_cast<uint64_t>(700));  // 7 * 100
  t.equal(n1.alloc_objects, static_cast<uint64_t>(9));        // 4 + 5
  t.equal(n1.alloc_space_bytes, static_cast<uint64_t>(900));  // 9 * 100
#else
  t.equal(dead_count, static_cast<size_t>(0));
  t.equal(stats2.size(), static_cast<size_t>(2));
  const auto& n1 = stats2.at(1).at(100);
  t.equal(n1.inuse_objects, static_cast<uint64_t>(14));
  t.equal(n1.alloc_objects, static_cast<uint64_t>(9));
#endif

  // Window 3: non-regression when all sample_ids <= watermark, including exact
  // sample_id == watermark with is_live == true, and empty input.
  std::vector<v8::AllocationProfile::Sample> window3 = {
      MakeAllocationSample(1, 100, 3, 25, true),  // exact == watermark + live
      MakeAllocationSample(1, 100, 1, 25, false),
  };
  auto stats3 =
      dd::BuildAllocationStatsByNodeId(window3, &watermark, &dead_count);
  t.equal(watermark, static_cast<uint64_t>(25));
#if NODE_MAJOR_VERSION >= 26
  t.equal(dead_count, static_cast<size_t>(1));
  t.equal(stats3.at(1).at(100).inuse_objects, static_cast<uint64_t>(3));
  t.equal(stats3.at(1).at(100).inuse_space_bytes, static_cast<uint64_t>(300));
  t.equal(stats3.at(1).at(100).alloc_objects, static_cast<uint64_t>(0));
  t.equal(stats3.at(1).at(100).alloc_space_bytes, static_cast<uint64_t>(0));
#else
  t.equal(stats3.at(1).at(100).inuse_objects, static_cast<uint64_t>(4));
  t.equal(stats3.at(1).at(100).alloc_objects, static_cast<uint64_t>(0));
#endif

  // 64-bit multiplication: count * size > UINT32_MAX must not overflow.
  constexpr size_t kLargeSize = 1024 * 1024;
  constexpr unsigned int kLargeCount = 5000;
  constexpr uint64_t kExpectedBytes =
      static_cast<uint64_t>(kLargeCount) * static_cast<uint64_t>(kLargeSize);
  static_assert(kExpectedBytes > std::numeric_limits<uint32_t>::max(),
                "Expected 64-bit byte product > UINT32_MAX");
  std::vector<v8::AllocationProfile::Sample> large_samples = {
      MakeAllocationSample(9, kLargeSize, kLargeCount, 30, true),
  };
  auto stats_large =
      dd::BuildAllocationStatsByNodeId(large_samples, &watermark, &dead_count);
  t.equal(watermark, static_cast<uint64_t>(30));
  t.equal(stats_large.at(9).at(kLargeSize).inuse_space_bytes, kExpectedBytes);
  t.equal(stats_large.at(9).at(kLargeSize).alloc_space_bytes, kExpectedBytes);

  std::vector<v8::AllocationProfile::Sample> empty;
  auto stats4 =
      dd::BuildAllocationStatsByNodeId(empty, &watermark, &dead_count);
  t.equal(watermark, static_cast<uint64_t>(30));
  t.equal(dead_count, static_cast<size_t>(0));
  t.equal(stats4.size(), static_cast<size_t>(0));

  // live_only = true omits dead-only nodes and size buckets from the map.
  std::vector<v8::AllocationProfile::Sample> mixed = {
      MakeAllocationSample(1, 100, 3, 1, true),
      MakeAllocationSample(1, 100, 2, 2, false),
      MakeAllocationSample(1, 200, 5, 3, false),
      MakeAllocationSample(2, 64, 4, 4, false),
  };
  auto live_only_stats = dd::BuildAllocationStatsByNodeId(
      mixed, nullptr, nullptr, /*live_only=*/true);
#if NODE_MAJOR_VERSION >= 26
  t.equal(live_only_stats.size(), static_cast<size_t>(1));
  t.equal(live_only_stats.count(2), static_cast<size_t>(0));
  t.equal(live_only_stats.at(1).size(), static_cast<size_t>(1));
  t.equal(live_only_stats.at(1).count(200), static_cast<size_t>(0));
  t.equal(live_only_stats.at(1).at(100).inuse_objects,
          static_cast<uint64_t>(3));
  t.equal(live_only_stats.at(1).at(100).inuse_space_bytes,
          static_cast<uint64_t>(300));
#else
  t.equal(live_only_stats.size(), static_cast<size_t>(2));
#endif
}

void TestTranslateAllocationStats(Tap& t) {
  auto* isolate = v8::Isolate::GetCurrent();
  auto context = isolate->GetCurrentContext();

  auto get_num = [&](v8::Local<v8::Object> obj, const char* key) -> double {
    auto k = v8::String::NewFromUtf8(isolate, key).ToLocalChecked();
    return obj->Get(context, k)
        .ToLocalChecked()
        ->NumberValue(context)
        .FromJust();
  };

  auto null_arr = dd::TranslateAllocationStats(isolate, nullptr);
  t.equal(null_arr->Length(), static_cast<uint32_t>(0));

  dd::AllocationProfileSizeStatsMap empty_map;
  auto empty_arr = dd::TranslateAllocationStats(isolate, &empty_map);
  t.equal(empty_arr->Length(), static_cast<uint32_t>(0));

  // Single-bucket fast path (size() == 1).
  dd::AllocationProfileSizeStatsMap single_map;
  single_map[128] = {3, 7, 384, 896};
  auto single_arr = dd::TranslateAllocationStats(isolate, &single_map);
  t.equal(single_arr->Length(), static_cast<uint32_t>(1));
  auto single_obj =
      single_arr->Get(context, 0).ToLocalChecked().As<v8::Object>();
  t.equal(get_num(single_obj, "inuseObjects"), 3.0);
  t.equal(get_num(single_obj, "inuseSpaceBytes"), 384.0);
  t.equal(get_num(single_obj, "allocObjects"), 7.0);
  t.equal(get_num(single_obj, "allocSpaceBytes"), 896.0);

  // Multi-bucket ascending sort by size, with explicit AllocationStatKeys.
  dd::AllocationProfileSizeStatsMap multi_map;
  multi_map[512] = {3, 30, 1536, 15360};
  multi_map[32] = {1, 10, 32, 320};
  multi_map[128] = {2, 20, 256, 2560};
  const dd::AllocationStatKeys keys(isolate);
  auto multi_arr = dd::TranslateAllocationStats(isolate, &multi_map, &keys);
  t.equal(multi_arr->Length(), static_cast<uint32_t>(3));

  auto obj0 = multi_arr->Get(context, 0).ToLocalChecked().As<v8::Object>();
  auto obj1 = multi_arr->Get(context, 1).ToLocalChecked().As<v8::Object>();
  auto obj2 = multi_arr->Get(context, 2).ToLocalChecked().As<v8::Object>();
  t.equal(get_num(obj0, "inuseObjects"), 1.0);
  t.equal(get_num(obj0, "inuseSpaceBytes"), 32.0);
  t.equal(get_num(obj1, "inuseObjects"), 2.0);
  t.equal(get_num(obj1, "inuseSpaceBytes"), 256.0);
  t.equal(get_num(obj2, "inuseObjects"), 3.0);
  t.equal(get_num(obj2, "inuseSpaceBytes"), 1536.0);
}

void TestSamplingHeapPrunerDowngrade(Tap& t) {
  auto* isolate = v8::Isolate::GetCurrent();
  auto* hp = isolate->GetHeapProfiler();

  // interval == 0 must not start V8 or activate the pruner.
  dd::SamplingHeapPruner pruner;
  pruner.Start(isolate, 0, 64);
  t.equal(pruner.IsActive(), false);
  std::unique_ptr<v8::AllocationProfile> no_profile(hp->GetAllocationProfile());
  t.equal(no_profile.get() == nullptr, true);

#if !defined(_WIN32) && NODE_MAJOR_VERSION == 26
  // Start -> second Start() is a no-op -> BuildStats with mismatched synthetic
  // sample count -> detaches and schedules pending downgrade -> Prune()
  // downgrades V8 to live-only mode.
  pruner.Start(isolate, 64 * 1024, 32);
  t.equal(pruner.IsActive(), true);
  pruner.Start(isolate, 64 * 1024, 32);
  t.equal(pruner.IsActive(), true);

  std::vector<v8::AllocationProfile::Sample> synthetic = {
      MakeAllocationSample(1, 64, 1, 1, true),
  };
  auto stats = pruner.BuildStats(synthetic);
  t.equal(pruner.IsActive(), false);
  t.equal(stats.at(1).at(64).inuse_objects, static_cast<uint64_t>(1));

  pruner.Prune(isolate);
  t.equal(pruner.IsActive(), false);
  std::unique_ptr<v8::AllocationProfile> downgraded_profile(
      hp->GetAllocationProfile());
  t.equal(downgraded_profile.get() != nullptr, true);
  downgraded_profile.reset();
  pruner.Reset();
  hp->StopSamplingHeapProfiler();

  // Start() when V8's sampler is already running must leave IsActive() false.
  t.equal(hp->StartSamplingHeapProfiler(
              64 * 1024, 32, v8::HeapProfiler::kSamplingNoFlags),
          true);
  pruner.Start(isolate, 64 * 1024, 32);
  t.equal(pruner.IsActive(), false);
  hp->StopSamplingHeapProfiler();
#endif
}

void TestTranslateAllocationProfileToCpp(Tap& t) {
  auto* isolate = v8::Isolate::GetCurrent();
  auto context = isolate->GetCurrentContext();

  auto v8_str = [&](const char* str, int len = -1) {
    return v8::String::NewFromUtf8(
               isolate, str, v8::NewStringType::kNormal, len)
        .ToLocalChecked();
  };

  const std::string long_path =
      "/workspace/" + std::string(1500, 'a') + "/bundle.js";
  const uint16_t orphan_units[] = {
      'b', 'a', 'd', 0xD800, 'm', 'i', 'd', 0xDC00, 'e', 'n', 'd'};
  auto orphan_str =
      v8::String::NewFromTwoByte(
          isolate,
          orphan_units,
          v8::NewStringType::kNormal,
          static_cast<int>(sizeof(orphan_units) / sizeof(uint16_t)))
          .ToLocalChecked();
  const std::string expected_orphan = "bad\xEF\xBF\xBD"
                                      "mid\xEF\xBF\xBD"
                                      "end";
  const std::string embedded_nul("fn\0tail", 7);

  v8::AllocationProfile::Node child_empty_handles{};
  child_empty_handles.script_id = 1;
  child_empty_handles.line_number = 10;
  child_empty_handles.column_number = 2;
  child_empty_handles.node_id = 2;

  v8::AllocationProfile::Node child_ascii{};
  child_ascii.name = v8_str("handleRequest");
  child_ascii.script_name = v8_str("/app/src/server.js");
  child_ascii.script_id = 2;
  child_ascii.line_number = 42;
  child_ascii.column_number = 7;
  child_ascii.node_id = 3;
  child_ascii.allocations.push_back({128, 4});

  v8::AllocationProfile::Node child_unicode{};
  child_unicode.name =
      v8_str("caf\xC3\xA9_\xE9\x96\xA2\xE6\x95\xB0_\xF0\x9F\x9A\x80");
  child_unicode.script_name = orphan_str;
  child_unicode.script_id = 3;
  child_unicode.line_number = 100;
  child_unicode.column_number = 0;
  child_unicode.node_id = 4;

  v8::AllocationProfile::Node child_long{};
  child_long.name =
      v8_str(embedded_nul.data(), static_cast<int>(embedded_nul.size()));
  child_long.script_name =
      v8_str(long_path.data(), static_cast<int>(long_path.size()));
  child_long.script_id = 4;
  child_long.line_number = 7;
  child_long.column_number = 3;
  child_long.node_id = 5;

  v8::AllocationProfile::Node root{};
  root.name = v8::String::Empty(isolate);
  root.script_name = v8::String::Empty(isolate);
  root.script_id = 0;
  root.line_number = 0;
  root.column_number = 0;
  root.node_id = 1;
  root.children = {
      &child_empty_handles, &child_ascii, &child_unicode, &child_long};

  const int handles_before = v8::HandleScope::NumberOfHandles(isolate);
  auto cpp_root = dd::TranslateAllocationProfileToCpp(&root);
  const int handles_after = v8::HandleScope::NumberOfHandles(isolate);
  t.equal(handles_after, handles_before);

  auto cons_str = v8::String::Concat(isolate,
                                     v8_str(std::string(500, 'x').c_str()),
                                     v8_str(std::string(500, 'y').c_str()));
  v8::AllocationProfile::Node cons_node{};
  cons_node.name = cons_str;
  cons_node.script_name = cons_str;
  const int handles_before_cons = v8::HandleScope::NumberOfHandles(isolate);
  auto cpp_cons = dd::TranslateAllocationProfileToCpp(&cons_node);
  const int handles_after_cons = v8::HandleScope::NumberOfHandles(isolate);
  t.equal(handles_after_cons, handles_before_cons);
  t.equal(cpp_cons->name.size(), static_cast<size_t>(1000));
  t.equal(cpp_root->name, std::string(""));
  t.equal(cpp_root->script_name, std::string(""));
  t.equal(cpp_root->children.size(), static_cast<size_t>(4));

  t.equal(cpp_root->children[0]->name, std::string(""));
  t.equal(cpp_root->children[0]->script_name, std::string(""));

  t.equal(cpp_root->children[1]->name, std::string("handleRequest"));
  t.equal(cpp_root->children[1]->script_name,
          std::string("/app/src/server.js"));
  t.equal(cpp_root->children[1]->line_number, 42);
  t.equal(cpp_root->children[1]->column_number, 7);
  t.equal(cpp_root->children[1]->allocations.size(), static_cast<size_t>(1));
  t.equal(cpp_root->children[1]->allocations[0].size, static_cast<size_t>(128));
  t.equal(cpp_root->children[1]->allocations[0].count, 4u);

  t.equal(cpp_root->children[2]->name,
          std::string("caf\xC3\xA9_\xE9\x96\xA2\xE6\x95\xB0_\xF0\x9F\x9A\x80"));
  t.equal(cpp_root->children[2]->script_name, expected_orphan);

  t.equal(cpp_root->children[3]->name, embedded_nul);
  t.equal(cpp_root->children[3]->script_name, long_path);

  auto js_root =
      dd::TranslateAllocationProfile(cpp_root.get()).As<v8::Object>();
  auto js_children = js_root->Get(context, v8_str("children"))
                         .ToLocalChecked()
                         .As<v8::Array>();
  t.equal(js_children->Length(), static_cast<uint32_t>(4));

  auto js_child1 =
      js_children->Get(context, 1).ToLocalChecked().As<v8::Object>();
  v8::String::Utf8Value rt_name(
      isolate, js_child1->Get(context, v8_str("name")).ToLocalChecked());
  t.equal(std::string(*rt_name, rt_name.length()),
          std::string("handleRequest"));

  auto js_child3 =
      js_children->Get(context, 3).ToLocalChecked().As<v8::Object>();
  auto rt_nul_val =
      js_child3->Get(context, v8_str("name")).ToLocalChecked().As<v8::String>();
  t.equal(rt_nul_val->Length(), 7);
  v8::String::Utf8Value rt_nul(isolate, rt_nul_val);
  t.equal(std::string(*rt_nul, rt_nul.length()), embedded_nul);
  v8::String::Utf8Value rt_long(
      isolate, js_child3->Get(context, v8_str("scriptName")).ToLocalChecked());
  t.equal(std::string(*rt_long, rt_long.length()), long_path);
}
}  // namespace

#if defined(__GNUC__) && !defined(__clang__)
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wcast-function-type"
#endif
NODE_MODULE_INIT(/* exports, module, context */) {
#if defined(__GNUC__) && !defined(__clang__)
#pragma GCC diagnostic pop
#endif

  Tap t;
  const char* env_var = std::getenv("TEST");
  std::string name(env_var == nullptr ? "" : env_var);

  std::unordered_map<std::string, std::function<void(Tap&)>> tests = {
      {"BuildAllocationStatsByNodeId", TestBuildAllocationStatsByNodeId},
      {"BuildAllocationStatsWithWatermark",
       TestBuildAllocationStatsWithWatermark},
      {"TranslateAllocationStats", TestTranslateAllocationStats},
      {"SamplingHeapPrunerDowngrade", TestSamplingHeapPrunerDowngrade},
      {"TranslateAllocationProfileToCpp", TestTranslateAllocationProfileToCpp},
  };

  if (name.empty()) {
    t.plan(tests.size());
    for (auto test : tests) {
      t.test(test.first, test.second);
    }
  } else {
    t.plan(1);
    if (tests.count(name)) {
      t.test(name, tests[name]);
    } else {
      std::ostringstream s;
      s << "Unknown test: " << name;
      t.fail(s.str());
    }
  }

  // End test and set `process.exitCode`
  int exitCode = t.end();
  auto processKey = Nan::New<v8::String>("process").ToLocalChecked();
  auto process = Nan::Get(context->Global(), processKey).ToLocalChecked();
  Nan::Set(process.As<v8::Object>(),
           Nan::New<v8::String>("exitCode").ToLocalChecked(),
           Nan::New<v8::Number>(exitCode));
}
