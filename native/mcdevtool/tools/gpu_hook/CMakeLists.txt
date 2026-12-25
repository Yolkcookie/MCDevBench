project(MCPERF_GPU_HOOK LANGUAGES C CXX)

if(WIN32 AND CMAKE_SIZEOF_VOID_P EQUAL 8)
    include(FetchContent)

    if(NOT MCDEV_DEPS_DOWNLOAD_CACHE)
        if(DEFINED ENV{MCDEV_DEPS_DOWNLOAD_CACHE} AND NOT "$ENV{MCDEV_DEPS_DOWNLOAD_CACHE}" STREQUAL "")
            set(_mcdev_default_download_cache "$ENV{MCDEV_DEPS_DOWNLOAD_CACHE}")
        else()
            set(_mcdev_default_download_cache "${CMAKE_SOURCE_DIR}/.cache/mcdev-deps/downloads")
        endif()
        set(
            MCDEV_DEPS_DOWNLOAD_CACHE
            "${_mcdev_default_download_cache}"
            CACHE PATH
            "Shared cache for immutable third-party source archives"
            FORCE
        )
    endif()
    file(MAKE_DIRECTORY "${MCDEV_DEPS_DOWNLOAD_CACHE}")
    set(FETCHCONTENT_UPDATES_DISCONNECTED ON)

    set(_mcdev_minhook_revision c3fcafdc10146beb5919319d0683e44e3c30d537)
    FetchContent_Declare(
        minhook
        URL https://github.com/TsudaKageyu/minhook/archive/${_mcdev_minhook_revision}.tar.gz
        URL_HASH SHA256=31757833475be039c16359d4e276e718db6ba2ba61a6b870053a112106015822
        DOWNLOAD_DIR "${MCDEV_DEPS_DOWNLOAD_CACHE}"
        DOWNLOAD_NAME "minhook-${_mcdev_minhook_revision}.tar.gz"
        DOWNLOAD_EXTRACT_TIMESTAMP FALSE
        SOURCE_SUBDIR mcdev-no-upstream-build
    )
    FetchContent_MakeAvailable(minhook)

    add_library(gpu_hook SHARED
        src/gpu_hook.cpp
        "${minhook_SOURCE_DIR}/src/buffer.c"
        "${minhook_SOURCE_DIR}/src/hook.c"
        "${minhook_SOURCE_DIR}/src/trampoline.c"
        "${minhook_SOURCE_DIR}/src/hde/hde64.c"
    )
    target_compile_features(gpu_hook PRIVATE cxx_std_20)
    target_include_directories(gpu_hook PRIVATE "${minhook_SOURCE_DIR}/include")
    target_compile_definitions(gpu_hook PRIVATE
        WIN32_LEAN_AND_MEAN
        NOMINMAX
        UNICODE
        _UNICODE
    )
    set_target_properties(gpu_hook PROPERTIES
        OUTPUT_NAME "gpu_hook"
        PREFIX ""
    )
    if(MSVC)
        set_target_properties(gpu_hook PROPERTIES MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
    endif()
    target_link_libraries(gpu_hook PRIVATE
        user32
        gdi32
        kernel32
    )
endif()
