{
    "variables": {
        "address_sanitizer%": 0, # enable address + undefined behaviour sanitizer
        "thread_sanitizer%": 0, # enable thread sanitizer,
        "build_tests%": 0
    },
    "conditions": [
        [
            "build_tests != 'true'",
            {
                "targets": [
                    {
                        "target_name": "dd_pprof",
                        "sources": [
                            "bindings/profilers/heap.cc",
                            "bindings/profilers/near-oom.cc",
                            "bindings/profilers/sampling-heap-pruner.cc",
                            "bindings/profilers/wall.cc",
                            "bindings/per-isolate-data.cc",
                            "bindings/thread-cpu-clock.cc",
                            "bindings/translate-heap-profile.cc",
                            "bindings/translate-time-profile.cc",
                            "bindings/binding.cc",
                            "bindings/map-get.cc",
                            "bindings/allocation-profile.cc",
                            "bindings/otel-thread-ctx.cc"
                        ],
                        "include_dirs": [
                            "bindings",
                            "<!(node -e \"require('nan')\")"
                        ]
                    }
                ]
            }
        ],
        [
            "build_tests == 'true'",
            {
                "targets": [
                    {
                        "target_name": "test_dd_pprof",
                        "sources": [
                            "bindings/profilers/heap.cc",
                            "bindings/profilers/near-oom.cc",
                            "bindings/profilers/sampling-heap-pruner.cc",
                            "bindings/profilers/wall.cc",
                            "bindings/per-isolate-data.cc",
                            "bindings/thread-cpu-clock.cc",
                            "bindings/translate-heap-profile.cc",
                            "bindings/translate-time-profile.cc",
                            "bindings/test/binding.cc",
                            "bindings/allocation-profile.cc",
                            "bindings/otel-thread-ctx.cc"
                        ],
                        "include_dirs": [
                            "bindings",
                            "<!(node -e \"require('nan')\")"
                        ]
                    }
                ]
            }
        ]
    ],
    "target_defaults": {
        "conditions": [
            [
                'OS == "win"',
                {
                    "defines": [
                        "NOMINMAX",
                        "WIN32_LEAN_AND_MEAN"
                    ],
                    'msvs_settings': {
                        'VCCLCompilerTool': {
                            'AdditionalOptions': [
                                '/Zc:__cplusplus',
                                '-std:c++20',
                            ],
                        },
                    },
                },
            ],
            ["OS == 'linux'",
                {
                "cflags+":
                    ["-Wall", "-Wextra", "-Wno-unused-parameter", "-Wno-deprecated-declarations"],
                "cflags_cc!": ["-std=gnu++14", "-std=gnu++1y", "-std=gnu++20" ],
                "cflags_cc": ["-std=gnu++2a"],
                "conditions": [
                    # -mtls-dialect=gnu2 forces TLSDESC on x86_64 so the
                    # otel_thread_ctx_nodejs_v1 symbol is reachable per the
                    # OTEP-4947 spec. On arm64 TLSDESC is the only dynamic
                    # model, so no flag is needed there.
                    ['target_arch == "x64"', {
                        "cflags": ["-mtls-dialect=gnu2"],
                    }],
                ],
                }
            ],
            ["OS == 'mac'",
                {
                'xcode_settings': {
                    'MACOSX_DEPLOYMENT_TARGET': '11',
                    'CLANG_CXX_LANGUAGE_STANDARD': 'c++20',
                    'OTHER_CFLAGS+': [
                        "-Wall",
                        "-Wextra",
                        "-Wno-unused-parameter", # V8/Node headers have many unused parameters
                        "-Wno-deprecated-declarations",
                        "-Wno-cast-function-type-mismatch", # clang17 now warns about casts between incompatible function types and v8 has some of those
                        "-Wno-unknown-warning-option", # "-Wcast-function-type-mismatch" is not a valid warning option for clang < 17
                        ],
                    },
                }
            ],
            ["address_sanitizer != 'true' and thread_sanitizer != 'true'", {
                'xcode_settings': {
                    'GCC_GENERATE_DEBUGGING_SYMBOLS': 'NO',
                    'GCC_SYMBOLS_PRIVATE_EXTERN': 'YES', # -fvisibility=hidden
                    'GCC_INLINES_ARE_PRIVATE_EXTERN': 'YES',
                    'DEAD_CODE_STRIPPING': 'YES', # -dead_strip
                },
                "conditions": [
                    ["OS == 'linux'", {
                        "cflags": [
                            "-fvisibility=hidden",
                            "-ffunction-sections",
                            "-fdata-sections",
                        ],
                        "cflags_cc": ["-fvisibility-inlines-hidden"],
                        "ldflags": [ "-Wl,--gc-sections" ],
                    }],
                    ["OS == 'win'", {
                        'msvs_settings': {
                            'VCLinkerTool': { 'OptimizeReferences': 2 }, # /OPT:REF
                        },
                    }],
                ],
            }],
            ["address_sanitizer == 'true' and OS == 'mac'", {
                'xcode_settings': {
                    'OTHER_CFLAGS+': [
                        '-fno-omit-frame-pointer',
                        '-fsanitize=address,undefined',
                        '-O0',
                        '-g',
                    ],
                    'OTHER_CFLAGS!': [
                        '-fomit-frame-pointer',
                        '-O3',
                    ],
                },
                'target_conditions': [
                    ['_type!="static_library"', {
                        'xcode_settings': {'OTHER_LDFLAGS+': ['-fsanitize=address,undefined']},
                    }],
                ],
            }],
            ["address_sanitizer == 'true' and OS != 'mac'", {
                "cflags+": [
                "-fno-omit-frame-pointer",
                "-fsanitize=address,undefined",
                "-O0",
                "-g",
                ],
                "cflags!": [ "-fomit-frame-pointer", "-O3" ],
                "ldflags+": [ "-fsanitize=address,undefined" ],
            }],
            ["thread_sanitizer == 'true' and OS == 'mac'", {
                'xcode_settings': {
                    'OTHER_CFLAGS+': [
                        '-fno-omit-frame-pointer',
                        '-fsanitize=thread',
                    ],
                    'OTHER_CFLAGS!': [
                        '-fomit-frame-pointer',
                    ],
                },
                'target_conditions': [
                    ['_type!="static_library"', {
                        'xcode_settings': {'OTHER_LDFLAGS+': ['-fsanitize=thread']},
                    }],
                ],
            }],
            ["thread_sanitizer == 'true' and OS != 'mac'", {
                "cflags+": [
                "-fno-omit-frame-pointer",
                "-fsanitize=thread",
                ],
                "cflags!": [ "-fomit-frame-pointer" ],
                "ldflags+": [ "-fsanitize=thread" ],
            }]
        ],
    }
}
