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

inline void ThrowError(v8::Isolate* isolate, const char* msg) {
  isolate->ThrowException(v8::Exception::Error(
      v8::String::NewFromUtf8(isolate, msg).ToLocalChecked()));
}

inline void ThrowTypeError(v8::Isolate* isolate, const char* msg) {
  isolate->ThrowException(v8::Exception::TypeError(
      v8::String::NewFromUtf8(isolate, msg).ToLocalChecked()));
}

inline void ThrowRangeError(v8::Isolate* isolate, const char* msg) {
  isolate->ThrowException(v8::Exception::RangeError(
      v8::String::NewFromUtf8(isolate, msg).ToLocalChecked()));
}

inline std::string ToStdString(v8::Isolate* isolate,
                               v8::Local<v8::String> str) {
  // Match Nan::Utf8String on empty handles (e.g. unloaded scripts).
  if (str.IsEmpty() || str->Length() == 0) {
    return {};
  }
  v8::HandleScope scope(isolate);
#if NODE_MAJOR_VERSION >= 24
  std::string out(str->Utf8LengthV2(isolate), '\0');
  str->WriteUtf8V2(isolate,
                   out.data(),
                   out.size(),
                   v8::String::WriteFlags::kReplaceInvalidUtf8);
#else
  std::string out(static_cast<size_t>(str->Utf8Length(isolate)), '\0');
  str->WriteUtf8(
      isolate,
      out.data(),
      static_cast<int>(out.size()),
      nullptr,
      v8::String::NO_NULL_TERMINATION | v8::String::REPLACE_INVALID_UTF8);
#endif
  return out;
}

}  // namespace dd
