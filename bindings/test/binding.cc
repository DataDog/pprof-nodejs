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
#include "node.h"
#include "profilers/sampling-heap-pruner.hh"
#include "tap.h"
#include "translate-heap-profile.hh"
#include "v8-compat.hh"
#include "v8.h"

namespace {
v8::AllocationProfile::Sample MakeAllocationSample(uint32_t node_id,
                                                   size_t size,
                                                   unsigned int count,
                                                   uint64_t sample_id,
                                                   bool is_live) {
#if DD_V8_HAS_ALLOCATION_SAMPLE_LIVENESS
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
#if DD_V8_HAS_ALLOCATION_SAMPLE_LIVENESS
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
#if DD_V8_HAS_ALLOCATION_SAMPLE_LIVENESS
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
#if DD_V8_HAS_ALLOCATION_SAMPLE_LIVENESS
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
#if DD_V8_HAS_ALLOCATION_SAMPLE_LIVENESS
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
#if DD_V8_HAS_ALLOCATION_SAMPLE_LIVENESS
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

#if DD_USE_SAMPLING_HEAP_PRUNER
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

  const uint16_t orphan_units[] = {
      'b', 'a', 'd', 0xD800, 'm', 'i', 'd', 0xDC00, 'e', 'n', 'd'};
  const std::string expected_orphan = "bad\xEF\xBF\xBD"
                                      "mid\xEF\xBF\xBD"
                                      "end";
  const std::string unicode =
      "caf\xC3\xA9_\xE9\x96\xA2\xE6\x95\xB0_\xF0\x9F\x9A\x80";
  const std::string embedded_nul("fn\0tail", 7);
  const std::string part_a(800, 'x');
  const std::string part_b(800, 'y');

  v8::AllocationProfile::Node child_unicode{};
  child_unicode.name = v8_str(unicode.c_str());
  child_unicode.script_name =
      v8::String::NewFromTwoByte(
          isolate,
          orphan_units,
          v8::NewStringType::kNormal,
          static_cast<int>(sizeof(orphan_units) / sizeof(uint16_t)))
          .ToLocalChecked();

  v8::AllocationProfile::Node child_nul_and_cons{};
  child_nul_and_cons.name =
      v8_str(embedded_nul.data(), static_cast<int>(embedded_nul.size()));
  child_nul_and_cons.script_name = v8::String::Concat(
      isolate, v8_str(part_a.c_str()), v8_str(part_b.c_str()));

  v8::AllocationProfile::Node root{};
  root.name = v8_str(nullptr, 0);
  // root.script_name left as empty handle
  root.children = {&child_unicode, &child_nul_and_cons};

  const int handles_before = v8::HandleScope::NumberOfHandles(isolate);
  auto cpp_root = dd::TranslateAllocationProfileToCpp(&root);
  t.equal(v8::HandleScope::NumberOfHandles(isolate), handles_before);

  t.equal(cpp_root->name, std::string(""));
  t.equal(cpp_root->script_name, std::string(""));
  t.equal(cpp_root->children[0]->name, unicode);
  t.equal(cpp_root->children[0]->script_name, expected_orphan);
  t.equal(cpp_root->children[1]->name, embedded_nul);
  t.equal(cpp_root->children[1]->script_name, part_a + part_b);

  auto js_root =
      dd::TranslateAllocationProfile(cpp_root.get()).As<v8::Object>();
  t.equal(js_root->Get(context, v8_str("name"))
              .ToLocalChecked()
              .As<v8::String>()
              ->Length(),
          0);
  auto js_children = js_root->Get(context, v8_str("children"))
                         .ToLocalChecked()
                         .As<v8::Array>();
  auto rt_nul_val = js_children->Get(context, 1)
                        .ToLocalChecked()
                        .As<v8::Object>()
                        ->Get(context, v8_str("name"))
                        .ToLocalChecked()
                        .As<v8::String>();
  v8::String::Utf8Value rt_nul(isolate, rt_nul_val);
  t.equal(std::string(*rt_nul, rt_nul.length()), embedded_nul);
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
  v8::Isolate* isolate = v8::Isolate::GetCurrent();
  auto processKey = v8::String::NewFromUtf8Literal(isolate, "process");
  auto process = context->Global()->Get(context, processKey).ToLocalChecked();
  process.As<v8::Object>()
      ->Set(context,
            v8::String::NewFromUtf8Literal(isolate, "exitCode"),
            v8::Number::New(isolate, exitCode))
      .Check();
}
