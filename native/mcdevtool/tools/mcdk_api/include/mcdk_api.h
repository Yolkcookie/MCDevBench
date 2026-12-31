#ifndef MCDK_API_H
#define MCDK_API_H

#include <stddef.h>

#if defined(_WIN32)
#    if defined(MCDK_API_BUILD)
#        define MCDK_API_EXPORT __declspec(dllexport)
#    else
#        define MCDK_API_EXPORT __declspec(dllimport)
#    endif
#elif defined(__GNUC__) || defined(__clang__)
#    define MCDK_API_EXPORT __attribute__((visibility("default")))
#else
#    define MCDK_API_EXPORT
#endif

#if defined(__cplusplus)
#    define MCDK_API_NOEXCEPT noexcept
extern "C" {
#else
#    define MCDK_API_NOEXCEPT
#endif

/*
 * Returns all discovered executable paths as null-terminated UTF-8 strings.
 */
MCDK_API_EXPORT const char* const* mcdk_api_get_game_exe_paths(size_t* count) MCDK_API_NOEXCEPT;

/*
 * Returns all local fixed logical drive roots (DRIVE_FIXED only, excluding network/CD-ROM/unmounted drives)
 * as a UTF-8 JSON array string, e.g. ["C:\\","D:\\"].
 */
MCDK_API_EXPORT const char* mcdk_api_get_fixed_drives_json(void) MCDK_API_NOEXCEPT;

/*
 * Query running Minecraft.Windows.exe and mcdk.exe processes directly via Win32 Toolhelp snapshot
 * without spawning PowerShell/WMI subprocesses. Returns a thread-local UTF-8 JSON string:
 * {"minecraft":[{"pid":123,"path":"...","startedAt":"..."}],"mcdkPids":[456]}
 */
MCDK_API_EXPORT const char* mcdk_api_query_processes_json(void) MCDK_API_NOEXCEPT;

/*
 * Update the VS Code host window identifier and target viewport geometry (in physical pixels).
 * - host_title_marker: UTF-8 zero-width or text marker embedded in the tab title to identify host HWND.
 * - rel_x, rel_y: physical pixel offset of the viewport anchor from host HWND top-left (or from webview top-left when use_fallback_geometry != 0).
 * - width, height: physical pixel size of the viewport anchor.
 * - webview_w, webview_h: physical pixel size of the webview iframe (used for fallback & UIA verification).
 * - dpr: devicePixelRatio reported by webview.
 * - use_fallback_geometry: 1 before pointer/UIA calibration is locked, 0 once exact host-relative offset is calibrated.
 * - visible: 1 when the viewport tab is visible in VS Code, 0 when user switched to another tab.
 */
MCDK_API_EXPORT int mcdk_api_viewport_update_layout(
    const char* host_title_marker,
    int rel_x,
    int rel_y,
    int width,
    int height,
    int webview_w,
    int webview_h,
    double dpr,
    int use_fallback_geometry,
    int visible
) MCDK_API_NOEXCEPT;

/*
 * Set docking mode for a game instance (identified by mcdk.exe PID or Minecraft.Windows.exe PID).
 * mode:
 *   0 = Standalone floating window (restores original window border, title bar, and taskbar icon)
 *   1 = Active docked in VS Code viewport tab
 *   2 = Background docked (hidden while another instance tab is active in the viewport)
 */
MCDK_API_EXPORT int mcdk_api_viewport_set_game_mode(
    unsigned int game_or_mcdk_pid,
    int mode
) MCDK_API_NOEXCEPT;

/*
 * Set docking mode for a local PC game, APK dynamic translator, or Android emulator window.
 * target_kind:
 *   0 = Local PC Minecraft (Minecraft.Windows.exe / mcdk.exe)
 *   1 = APK Dynamic Translator (nl_apk_host.exe / nemc-dev-runner.exe)
 *   2 = Android Emulator (qemu-system-*.exe)
 */
MCDK_API_EXPORT int mcdk_api_viewport_set_target_mode(
    unsigned int target_pid,
    int mode,
    int target_kind
) MCDK_API_NOEXCEPT;

/*
 * Return 1 if target_pid is currently managed in non-Standalone docked mode (active or hidden) by ViewportDockManager.
 */
MCDK_API_EXPORT int mcdk_api_viewport_is_pid_docked(
    unsigned int target_pid
) MCDK_API_NOEXCEPT;

/*
 * Query physical cursor position and host window top-left for zero-error pointer calibration.
 * out_coords receives [cursor_x, cursor_y, host_left, host_top] in physical screen pixels.
 * Returns 1 if both cursor and host HWND were resolved, 0 otherwise.
 */
MCDK_API_EXPORT int mcdk_api_viewport_query_calibration(
    const char* host_title_marker,
    int* out_coords
) MCDK_API_NOEXCEPT;

/*
 * Query host client-area screen origin/size, physical cursor position, left mouse button state, and window DPI.
 * out_state receives 8 ints:
 *   [cursor_x, cursor_y, client_screen_left, client_screen_top, client_width, client_height, left_button_down, host_dpi]
 * Returns 1 if host HWND and client rect were resolved, 0 otherwise.
 */
MCDK_API_EXPORT int mcdk_api_viewport_query_host_state(
    const char* host_title_marker,
    int* out_state
) MCDK_API_NOEXCEPT;

/*
 * Decode the 36-cell (2 left guard0 + 32-bit 0xB4D296E1 + 2 right guard0) random-color optical fiducial barcode
 * from a top-down 32-bpp BGRA pixel buffer using signed chromatic vector projection (resilient to custom VS Code backgrounds).
 * rgb0 / rgb1 are 24-bit 0xRRGGBB colors for bit-0 and bit-1.
 * out_xy receives [exact_x, exact_y] of the 36-cell canvas top-left physical pixel inside the buffer.
 * Returns 1 if found, 0 otherwise.
 */
MCDK_API_EXPORT int mcdk_api_viewport_decode_fiducial_bgra(
    const unsigned char* bgra_pixels,
    int buf_width,
    int buf_height,
    int cell_phys_w,
    int rgb0,
    int rgb1,
    int* out_xy
) MCDK_API_NOEXCEPT;

/*
 * Locate the random-color optical fiducial barcode rendered in the top margin of the viewport tab on screen
 * (verifying via WindowFromPoint that the pixel belongs to the host VS Code window) and output
 * [webview_left_margin, webview_top_margin] relative to the host client-area origin in physical pixels.
 * Returns 1 if located, 0 otherwise.
 */
MCDK_API_EXPORT int mcdk_api_viewport_locate_fiducial(
    const char* host_title_marker,
    int fid_in_webview_x,
    int fid_in_webview_y,
    int cell_phys_w,
    int rgb0,
    int rgb1,
    int webview_w,
    int webview_h,
    int* out_webview_client_xy
) MCDK_API_NOEXCEPT;

/*
 * Force re-detect host window, re-query UIAutomation anchor bounds, and re-apply borderless docking geometry.
 */
MCDK_API_EXPORT int mcdk_api_viewport_force_resync(void) MCDK_API_NOEXCEPT;

/*
 * Poll and consume user button actions clicked on standalone native game window title-bar overlays.
 * Returns a thread-local UTF-8 JSON array string, e.g. [{"pid":1234,"kind":0,"action":"dock"}] or "[]".
 */
MCDK_API_EXPORT const char* mcdk_api_viewport_poll_actions_json(void) MCDK_API_NOEXCEPT;

/*
 * Remove a exited game instance from tracking, gracefully close a running game window (hiding immediately and posting WM_CLOSE),
 * or shut down the viewport worker thread cleanly before DLL unload.
 */
MCDK_API_EXPORT int  mcdk_api_viewport_close_game(unsigned int game_or_mcdk_pid) MCDK_API_NOEXCEPT;
MCDK_API_EXPORT void mcdk_api_viewport_remove_game(unsigned int game_or_mcdk_pid) MCDK_API_NOEXCEPT;
MCDK_API_EXPORT void mcdk_api_viewport_shutdown(void) MCDK_API_NOEXCEPT;

/*
 * Scan running Minecraft.Windows.exe and Android Emulator (qemu-system-*.exe) processes
 * with real-time CPU%, GPU% (PDH), Private Memory bytes, IO Read/Write B/s and active limit states.
 * Returns a thread-local UTF-8 JSON object string.
 */
MCDK_API_EXPORT const char* mcdk_api_perf_scan_processes_json(void) MCDK_API_NOEXCEPT;

/*
 * Apply or update performance limits on target process PID:
 * - cpu_pct: -1 unchanged, 0 remove limit, 1..99 limit CPU core affinity ratio
 * - gpu_pct: -1 unchanged, 0 remove limit, 1..99 inject gpu_hook.dll and throttle GPU compute %
 * - mem_mb:  -1 unchanged, 0 remove limit, >0 limit process committed memory via Win32 Job Object
 * - io_low:  -1 unchanged, 0 normal IO priority, 1 very-low IO priority
 * Returns a thread-local UTF-8 JSON object string with per-subsystem results.
 */
MCDK_API_EXPORT const char* mcdk_api_perf_set_limit_json(
    unsigned int pid,
    int          cpu_pct,
    int          gpu_pct,
    long long    mem_mb,
    int          io_low
) MCDK_API_NOEXCEPT;

/*
 * Remove all performance limits (CPU, GPU, Memory, IO) for a single PID, or all PIDs on shutdown.
 */
MCDK_API_EXPORT int  mcdk_api_perf_remove_limit(unsigned int pid) MCDK_API_NOEXCEPT;
MCDK_API_EXPORT void mcdk_api_perf_shutdown(void) MCDK_API_NOEXCEPT;

/*
 * Suppress console black windows and Qt floating toolbars owned by processes inside runtime_root_utf8,
 * and park (hide_main_window != 0) or restore (hide_main_window == 0) the Android Emulator main window
 * without stopping VSYNC rendering. Returns a thread-local UTF-8 JSON object string.
 */
MCDK_API_EXPORT const char* mcdk_api_emu_manage_windows_json(
    const char* runtime_root_utf8,
    int         hide_main_window
) MCDK_API_NOEXCEPT;

MCDK_API_EXPORT void mcdk_api_emu_set_loading_status(
    const char* status_utf8
) MCDK_API_NOEXCEPT;

/*
 * Synchronize Android Emulator in-game keyboard & IME bridge state:
 * - game_in_world: 1 when Minecraft is actively running in world on the emulator, 0 otherwise.
 * - text_input_active: 1 when an in-game text box (chat/command/sign) is focused, 0 during normal gameplay.
 * Suppresses Windows IME popup during WASD gameplay while routing true physical key down/up events,
 * and enables full Windows IME composition / clipboard paste when text_input_active != 0.
 */
MCDK_API_EXPORT void mcdk_api_emu_set_game_input_state(
    int game_in_world,
    int text_input_active
) MCDK_API_NOEXCEPT;

/*
 * Wait up to wait_timeout_ms for pending emulator keyboard/IME input events captured by the native bridge.
 * Returns a thread-local UTF-8 JSON array string (e.g. [{"kind":"key","key":"w","action":"down"}, ...]) or "[]".
 */
MCDK_API_EXPORT const char* mcdk_api_emu_wait_input_events_json(
    int wait_timeout_ms
) MCDK_API_NOEXCEPT;

MCDK_API_EXPORT void mcdk_api_emu_shutdown(void) MCDK_API_NOEXCEPT;

/*
 * Capture a single occluded/background PC Minecraft client-area JPEG frame via WGC/DWM for real-time WebSocket streaming.
 * - game_or_mcdk_pid: target Minecraft.Windows.exe PID or parent mcdk.exe PID.
 * - max_height: target maximum frame height in pixels (e.g. 540..1080).
 * - out_buf / buf_capacity: caller-owned output buffer for raw JPEG bytes.
 * - out_dims: caller-owned int[4] receiving [frame_width, frame_height, client_full_width, client_full_height].
 * Returns JPEG byte length (> 0) on success, -2 if buf_capacity is too small, or <= 0 when window is unavailable.
 */
MCDK_API_EXPORT int mcdk_api_pc_capture_jpeg(
    unsigned int   game_or_mcdk_pid,
    unsigned int   max_height,
    unsigned char* out_buf,
    size_t         buf_capacity,
    int*           out_dims
) MCDK_API_NOEXCEPT;

/*
 * Post silent background mouse/keyboard input to a PC Minecraft window (delivery=Post, focus=Keep)
 * without stealing foreground focus or physical cursor.
 * Returns 1 on success, 0 on failure.
 */
MCDK_API_EXPORT int mcdk_api_pc_post_input_json(
    unsigned int game_or_mcdk_pid,
    const char*  cmd_json_utf8
) MCDK_API_NOEXCEPT;

/*
 * Poll an IMA-ADPCM encoded stereo audio packet (~20ms) captured from the target PC Minecraft process tree
 * via Windows WASAPI Process Loopback (falling back to default render endpoint loopback on older Windows builds).
 * - out_buf / buf_capacity: caller-owned buffer (at least 1024 bytes recommended).
 * - out_meta: caller-owned int[3] receiving [sample_rate, channels, sample_frames].
 * Returns encoded byte length (> 0) when an audio packet is ready, 0 if no new audio is available, or < 0 on error.
 */
MCDK_API_EXPORT int mcdk_api_pc_capture_audio_adpcm(
    unsigned int   game_or_mcdk_pid,
    unsigned char* out_buf,
    size_t         buf_capacity,
    int*           out_meta
) MCDK_API_NOEXCEPT;

MCDK_API_EXPORT void mcdk_api_pc_audio_shutdown(void) MCDK_API_NOEXCEPT;

#if defined(__cplusplus)
}
#endif

#endif
