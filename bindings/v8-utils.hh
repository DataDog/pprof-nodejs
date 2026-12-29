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

#pragma once

#include <node_version.h>
#include <v8.h>
#include <string>

namespace dd {

inline std::string ToStdString(v8::Isolate* isolate,
                               v8::Local<v8::String> str) {
  if (str.IsEmpty() || str->Length() == 0) {
    return {};
  }
#if NODE_MAJOR_VERSION >= 24
  const size_t len = str->Utf8LengthV2(isolate);
  std::string out(len, '\0');
  const size_t written = str->WriteUtf8V2(
      isolate, out.data(), len, v8::String::WriteFlags::kReplaceInvalidUtf8);
  out.resize(written);
#else
  const int len = str->Utf8Length(isolate);
  if (len <= 0) {
    return {};
  }
  std::string out(static_cast<size_t>(len), '\0');
  const int written = str->WriteUtf8(
      isolate,
      out.data(),
      len,
      nullptr,
      v8::String::NO_NULL_TERMINATION | v8::String::REPLACE_INVALID_UTF8);
  out.resize(written > 0 ? static_cast<size_t>(written) : 0);
#endif
  return out;
}

}  // namespace dd
