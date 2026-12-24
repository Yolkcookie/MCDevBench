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
 * Query physical cursor position and host window top-left for zero-error pointer calibration.
 * out_coords receives [cursor_x, cursor_y, host_left, host_top] in physical screen pixels.
 * Returns 1 if both cursor and host HWND were resolved, 0 otherwise.
 */
MCDK_API_EXPORT int mcdk_api_viewport_query_calibration(
    const char* host_title_marker,
    int* out_coords
) MCDK_API_NOEXCEPT;

/*
 * Force re-detect host window, re-query UIAutomation anchor bounds, and re-apply borderless docking geometry.
 */
MCDK_API_EXPORT int mcdk_api_viewport_force_resync(void) MCDK_API_NOEXCEPT;

/*
 * Remove a exited game instance from tracking, gracefully close a running game window (hiding immediately and posting WM_CLOSE),
 * or shut down the viewport worker thread cleanly before DLL unload.
 */
MCDK_API_EXPORT int  mcdk_api_viewport_close_game(unsigned int game_or_mcdk_pid) MCDK_API_NOEXCEPT;
MCDK_API_EXPORT void mcdk_api_viewport_remove_game(unsigned int game_or_mcdk_pid) MCDK_API_NOEXCEPT;
MCDK_API_EXPORT void mcdk_api_viewport_shutdown(void) MCDK_API_NOEXCEPT;

#if defined(__cplusplus)
}
#endif

#endif
