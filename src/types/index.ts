import * as cp from 'child_process';

/** 调试会话信息 */
export interface DebugSessionInfo {
    pid: number;
    port: number;
    mcdbgProcess: cp.ChildProcess;
    sessionName: string;
}

/** Minecraft 进程信息 */
export interface MinecraftProcess {
    pid: number;
    name: string;
    title: string;
    elevated: boolean;  // 是否是管理员进程
}

/** mcdbg --list 返回的数据结构 */
export interface McdbgListResult {
    processes: MinecraftProcess[];
    error?: string;
}

/** MOD 目录配置 */
export interface ModDirConfig {
    path: string;
    hot_reload?: boolean;
    enabled?: boolean;
}

/** 扩展游戏规则配置（同步写入存档 level.dat） */
export interface McdevGameRules {
    bonus_chest?: boolean;
    start_with_map?: boolean;
    do_fire_tick?: boolean;
    do_tile_drops?: boolean;
    do_entity_drops?: boolean;
    tnt_explodes?: boolean;
    tnt_explosion_drop_decay?: boolean;
    respawn_blocks_explode?: boolean;
    do_mob_spawning?: boolean;
    do_mob_loot?: boolean;
    mob_griefing?: boolean;
    do_insomnia?: boolean;
    projectiles_can_break_blocks?: boolean;
    pvp?: boolean;
    natural_regeneration?: boolean;
    do_immediate_respawn?: boolean;
    fall_damage?: boolean;
    fire_damage?: boolean;
    drowning_damage?: boolean;
    freeze_damage?: boolean;
    recipes_unlock?: boolean;
    do_limited_crafting?: boolean;
    show_coordinates?: boolean;
    show_days_played?: boolean;
    show_death_messages?: boolean;
    show_recipe_messages?: boolean;
    show_tags?: boolean;
    show_border_effect?: boolean;
    locator_bar?: boolean;
    command_blocks_enabled?: boolean;
    command_block_output?: boolean;
    send_command_feedback?: boolean;
    random_tick_speed?: number;
    spawn_radius?: number;
    players_sleeping_percentage?: number;
    max_command_chain_length?: number;
    function_command_limit?: number;
}

/** .mcdev.json 当前魔改版指纹块内的纯业务配置结构 */
export interface McdevConfig {
    game_executable_path?: string;
    included_mod_dirs?: (string | ModDirConfig)[];
    log_protocol?: 0 | 1;
    world_name?: string;
    world_folder_name?: string;
    world_seed?: number | string | null;
    world_type?: number;
    game_mode?: number;
    reset_world?: boolean;
    auto_join_game?: boolean;
    include_debug_mod?: boolean;
    auto_hot_reload_mods?: boolean;
    auto_hot_reload_ui?: boolean;
    auto_hot_reload_shaders?: boolean;
    auto_hot_reload_materials?: boolean;
    auto_hot_reload_particles?: boolean;
    enable_cheats?: boolean;
    keep_inventory?: boolean;
    do_daylight_cycle?: boolean;
    do_weather_cycle?: boolean;
    game_rules?: McdevGameRules;
    user_name?: string;
    skin_info?: {
        slim?: boolean;
        skin?: string;
    };
    window_style?: {
        always_on_top?: boolean;
        hide_title_bar?: boolean;
        hide_taskbar_icon?: boolean;
        title_bar_color?: number[] | null;
        fixed_size?: number[] | null;
        fixed_position?: number[] | null;
        lock_corner?: number | null;
        opacity?: number | null;
    };
    debug_options?: {
        reload_key?: string;
        reload_world_key?: string;
        reload_addon_key?: string;
        reload_shaders_key?: string;
        reload_cross_platform_key?: string;
        reload_key_global?: boolean;
        modpc_debugger?: unknown;
        [key: string]: unknown;
    };
    mcp_server_config?: {
        enabled?: boolean;
        server_ip?: string;
        server_port?: number;
        auth_token?: string;
        [key: string]: unknown;
    };
    mcdev_tools?: {
        game_debugger?: {
            enabled?: boolean;
            close_log_on_exit?: boolean;
            [key: string]: unknown;
        };
        [key: string]: unknown;
    };
    [key: string]: unknown;
}
