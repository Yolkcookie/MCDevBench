# Win64 ARM64->x64 动态二进制转译器（nl_guest_dynarmic.dll + nl_apk_host.exe）
if(NOT WIN32 OR NOT MSVC OR NOT CMAKE_SIZEOF_VOID_P EQUAL 8)
    return()
endif()

set(DYNARMIC_DIR "" CACHE PATH "Pinned h-sumiya/dynarmic checkout directory")
if(NOT DYNARMIC_DIR OR NOT EXISTS "${DYNARMIC_DIR}/src/dynarmic/interface/A64/shared_code_cache.h")
    message(STATUS "Skipping nl_apk_host build (DYNARMIC_DIR not configured)")
    return()
endif()

enable_language(C)

# 动态转译与高频内存访问路径使用 /O2 /Ob2 速度优化，同时保持与工作区一致的静态 CRT
string(REPLACE "/O1" "/O2" CMAKE_CXX_FLAGS_RELEASE "${CMAKE_CXX_FLAGS_RELEASE}")
string(REPLACE "/Ob1" "/Ob2" CMAKE_CXX_FLAGS_RELEASE "${CMAKE_CXX_FLAGS_RELEASE}")
string(REPLACE "/O1" "/O2" CMAKE_C_FLAGS_RELEASE "${CMAKE_C_FLAGS_RELEASE}")

set(BUILD_SHARED_LIBS OFF)
set(ZYDIS_FEATURE_ENCODER OFF CACHE BOOL "" FORCE)
set(ZYDIS_BUILD_TESTS OFF CACHE BOOL "" FORCE)
set(DYNARMIC_FRONTENDS "A64" CACHE STRING "" FORCE)
set(DYNARMIC_TESTS OFF CACHE BOOL "" FORCE)
set(DYNARMIC_USE_LLVM OFF CACHE BOOL "" FORCE)
set(DYNARMIC_WARNINGS_AS_ERRORS OFF CACHE BOOL "" FORCE)
set(DYNARMIC_USE_BUNDLED_EXTERNALS ON CACHE BOOL "" FORCE)
set(CMAKE_POLICY_DEFAULT_CMP0167 OLD)
set(CMAKE_POLICY_VERSION_MINIMUM 3.5)
set(Boost_NO_BOOST_CMAKE ON)

add_subdirectory("${DYNARMIC_DIR}" "${CMAKE_CURRENT_BINARY_DIR}/dyn" EXCLUDE_FROM_ALL)

get_target_property(dyn_sources dynarmic SOURCES)
foreach(src IN LISTS dyn_sources)
    if(src MATCHES "(^|/)frontend/A32/.*[.]cpp$" AND NOT src MATCHES "/a32_types[.]cpp$")
        message(FATAL_ERROR "Unexpected A32 frontend: ${src}")
    endif()
    if(src MATCHES "(^|/)backend/(arm64|riscv|arm32)/|backend/x64/a32_.*[.]cpp$")
        message(FATAL_ERROR "Unexpected CPU backend: ${src}")
    endif()
endforeach()

option(NL_BASELINE_PAGES "Inline checked RW page accesses in the x64 baseline emitter" ON)
if(NL_BASELINE_PAGES)
    include(baseline.cmake)
endif()

option(NL_COUNTED_TRACES "Fuse forward A64 branches with precise exit budgets" ON)
if(NL_COUNTED_TRACES)
    include(traces.cmake)
endif()

add_library(nl_guest_dynarmic SHARED cpu.cpp)
if(NL_COUNTED_TRACES)
    target_compile_definitions(nl_guest_dynarmic PRIVATE NL_COUNTED_TRACES)
    target_include_directories(nl_guest_dynarmic BEFORE PRIVATE "${overlay}")
    set_property(SOURCE cpu.cpp APPEND PROPERTY OBJECT_DEPENDS "${overlay}/dynarmic/backend/x64/a64_shared_code_cache.h")
endif()
target_compile_features(nl_guest_dynarmic PRIVATE cxx_std_20)
target_link_libraries(nl_guest_dynarmic PRIVATE dynarmic)
target_compile_options(nl_guest_dynarmic PRIVATE /W4 /EHsc /utf-8)
target_link_options(nl_guest_dynarmic PRIVATE /OPT:REF /OPT:ICF)
set_target_properties(nl_guest_dynarmic PROPERTIES RUNTIME_OUTPUT_DIRECTORY "${CMAKE_CURRENT_BINARY_DIR}")

# 复用工作区内置 zlib-1.3.1 的解压与 CRC32 核心源码
set(NL_ZLIB_DIR "${PROJECT_SOURCE_DIR}/../mcdevtool/libs/nbt/libs/zlib-1.3.1")
if(NOT EXISTS "${NL_ZLIB_DIR}/zlib.h")
    message(FATAL_ERROR "Workspace zlib-1.3.1 not found at ${NL_ZLIB_DIR}")
endif()

add_library(nl_apk_inflate STATIC
    host/apk_inflate.c
    "${NL_ZLIB_DIR}/adler32.c"
    "${NL_ZLIB_DIR}/crc32.c"
    "${NL_ZLIB_DIR}/inffast.c"
    "${NL_ZLIB_DIR}/inflate.c"
    "${NL_ZLIB_DIR}/inftrees.c"
    "${NL_ZLIB_DIR}/zutil.c"
)
target_include_directories(nl_apk_inflate PRIVATE "${NL_ZLIB_DIR}")
target_compile_definitions(nl_apk_inflate PRIVATE _CRT_SECURE_NO_WARNINGS)
target_compile_features(nl_apk_inflate PRIVATE c_std_11)

add_library(nl_apk_files STATIC
    host/apk.cpp
    host/memory.cpp
    host/disk_storage.cpp
    host/program_cache.cpp
)
target_compile_features(nl_apk_files PUBLIC cxx_std_20)
target_compile_options(nl_apk_files PRIVATE /W4 /EHsc /utf-8)
target_link_libraries(nl_apk_files PRIVATE nl_apk_inflate)

set(NL_APK_WORLD_PY "${PROJECT_SOURCE_DIR}/android/app/src/main/resources/netherlink/nl_start_world.py")
set(NL_APK_AUTO_PY "${PROJECT_SOURCE_DIR}/android/app/src/main/resources/netherlink/nl_automation.py")
set(NL_APK_BRIDGE_PY "${CMAKE_CURRENT_SOURCE_DIR}/host/nl_apk_bridge.py")
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS
    "${NL_APK_WORLD_PY}" "${NL_APK_AUTO_PY}" "${NL_APK_BRIDGE_PY}"
)
file(READ "${NL_APK_WORLD_PY}" GUEST_SCRIPT)
file(READ "${NL_APK_AUTO_PY}" AUTOMATION_SCRIPT)
file(READ "${NL_APK_BRIDGE_PY}" BRIDGE_SCRIPT)
configure_file(host/launch.hpp.in "${CMAKE_CURRENT_BINARY_DIR}/launch.hpp" @ONLY)

add_executable(nl_apk_host
    host/main.cpp
    host/elf.cpp
    host/runtime.cpp
    host/guest_worker.cpp
    host/jni.cpp
    host/storage.cpp
    host/libc.cpp
    host/platform.cpp
    host/graphics.cpp
    host/window.cpp
    host/input.cpp
    host/textbox.cpp
    host/offline.cpp
    host/audio.cpp
    host/daemon_bridge.cpp
)
target_compile_features(nl_apk_host PRIVATE cxx_std_20)
target_compile_options(nl_apk_host PRIVATE /W4 /EHsc /utf-8)
target_compile_definitions(nl_apk_host PRIVATE NOMINMAX WIN32_LEAN_AND_MEAN)
target_include_directories(nl_apk_host PRIVATE "${CMAKE_CURRENT_BINARY_DIR}")
target_include_directories(nl_apk_host SYSTEM PRIVATE "${PROJECT_SOURCE_DIR}/third_party/khronos")
target_link_libraries(nl_apk_host PRIVATE
    nl_guest_dynarmic
    nl_apk_files
    NetherLink::json
    bcrypt
    crypt32
    ws2_32
    user32
    gdi32
    advapi32
    dwmapi
    imm32
    ole32
    oleaut32
    windowscodecs
)
target_link_options(nl_apk_host PRIVATE /OPT:REF /OPT:ICF)
set_target_properties(nl_apk_host PROPERTIES RUNTIME_OUTPUT_DIRECTORY "${CMAKE_CURRENT_BINARY_DIR}")

# 显式追踪多语言环境下可能被 Ninja /showIncludes 遗漏的核心头文件依赖
get_target_property(host_sources nl_apk_host SOURCES)
set_property(SOURCE ${host_sources} APPEND PROPERTY OBJECT_DEPENDS
    "${CMAKE_CURRENT_SOURCE_DIR}/host/game_clock.hpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/host/hotspots.hpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/host/trace_profile.hpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/host/guest_mutex.hpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/host/ndk_mutex.hpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/host/runtime.hpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/host/guest_worker.hpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/host/mappings.hpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/host/window.hpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/host/input.hpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/host/presentation.hpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/host/graphics.hpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/host/timing.hpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/host/audio.hpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/host/audio_resampler.hpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/host/daemon_bridge.hpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/cpu_api.hpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/thread_queries.hpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/guest_ops.hpp"
)
set_property(SOURCE cpu.cpp APPEND PROPERTY OBJECT_DEPENDS
    "${CMAKE_CURRENT_SOURCE_DIR}/cpu_api.hpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/thread_queries.hpp"
    "${CMAKE_CURRENT_SOURCE_DIR}/guest_ops.hpp"
)
set_property(SOURCE host/offline.cpp host/daemon_bridge.cpp APPEND PROPERTY OBJECT_DEPENDS
    "${CMAKE_CURRENT_BINARY_DIR}/launch.hpp"
)

if(NETHERLINK_BUILD_TESTS)
    add_executable(nl_apk_host_tests host/test.cpp host/window.cpp host/textbox.cpp)
    target_compile_features(nl_apk_host_tests PRIVATE cxx_std_20)
    target_compile_definitions(nl_apk_host_tests PRIVATE NOMINMAX WIN32_LEAN_AND_MEAN)
    target_compile_options(nl_apk_host_tests PRIVATE /W4 /EHsc /utf-8)
    target_link_libraries(nl_apk_host_tests PRIVATE nl_apk_files user32 gdi32 advapi32 dwmapi imm32)
    set_property(SOURCE host/test.cpp APPEND PROPERTY OBJECT_DEPENDS
        "${CMAKE_CURRENT_SOURCE_DIR}/host/trace_profile.hpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/cpu_api.hpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/host/mappings.hpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/host/window.hpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/host/input.hpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/host/presentation.hpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/host/textbox.hpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/host/storage.hpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/host/audio_resampler.hpp"
    )
    add_test(NAME netherlink.apk_files COMMAND nl_apk_host_tests)

    add_executable(nl_cpu_tests host/cpu_test.cpp host/guest_worker.cpp)
    target_compile_features(nl_cpu_tests PRIVATE cxx_std_20)
    target_compile_definitions(nl_cpu_tests PRIVATE NOMINMAX WIN32_LEAN_AND_MEAN)
    if(NL_COUNTED_TRACES)
        target_compile_definitions(nl_cpu_tests PRIVATE NL_COUNTED_TRACES)
    endif()
    target_compile_options(nl_cpu_tests PRIVATE /W4 /EHsc /utf-8)
    target_link_libraries(nl_cpu_tests PRIVATE nl_guest_dynarmic)
    set_property(SOURCE host/cpu_test.cpp APPEND PROPERTY OBJECT_DEPENDS
        "${CMAKE_CURRENT_SOURCE_DIR}/atomic_add.hpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/atomic_cas.hpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/host/guest_worker.hpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/host/game_clock.hpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/host/hotspots.hpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/host/trace_profile.hpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/host/guest_mutex.hpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/host/ndk_mutex.hpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/cpu_api.hpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/thread_queries.hpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/guest_ops.hpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/host/timing.hpp"
    )
    add_test(NAME netherlink.apk_cpu COMMAND nl_cpu_tests)
endif()
