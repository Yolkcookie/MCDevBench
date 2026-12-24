project(MCPERF_GPU_HOOK LANGUAGES CXX)

if(WIN32)
    add_library(gpu_hook SHARED
        src/gpu_hook.cpp
    )
    target_compile_features(gpu_hook PRIVATE cxx_std_20)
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
    target_link_libraries(gpu_hook PRIVATE
        user32
        gdi32
        kernel32
    )
endif()
