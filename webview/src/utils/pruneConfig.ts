import { EXPERIMENT_DEFAULT_VALUES } from '../hooks/useExperimentDefaults';
import { EXTENDED_RULE_DEFAULTS } from '../components/GameRules';
import { isValidCrossPlatformWorldId, sanitizeWorldFolderName } from '../components/WorldSettings';
import { McdevData, McdevGameRules } from '../types';

const TOP_LEVEL_SCALAR_DEFAULTS: Record<string, unknown> = {
  log_protocol: 0,
  world_seed: null,
  world_type: 2,
  game_mode: 1,
  reset_world: true,
  auto_join_game: true,
  include_debug_mod: true,
  enable_cheats: true,
  keep_inventory: true,
  do_daylight_cycle: true,
  do_weather_cycle: true,
  auto_hot_reload_mods: true,
  auto_hot_reload_ui: true,
  auto_hot_reload_shaders: true,
  auto_hot_reload_materials: true,
  auto_hot_reload_particles: true,
};

function isPlainObject(val: unknown): val is Record<string, any> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function isDefaultIncludedModDirs(dirs: unknown): boolean {
  if (!Array.isArray(dirs) || dirs.length !== 1) {
    return false;
  }
  const first = dirs[0];
  if (typeof first === 'string') {
    const normalized = first.trim().replace(/\\/g, '/');
    return normalized === './' || normalized === '.';
  }
  if (isPlainObject(first)) {
    const normalized = typeof first.path === 'string' ? first.path.trim().replace(/\\/g, '/') : '';
    const hotReload = first.hot_reload !== false;
    const enabled = first.enabled !== false;
    return (normalized === './' || normalized === '.') && hotReload && enabled;
  }
  return false;
}

/**
 * 清理配置对象中的所有默认值与空嵌套对象，保持 .mcdev.json 极致精简（全默认时为 {}）
 */
export function pruneDefaultConfig(raw: McdevData, defaultWorldName = 'MC_DEV_WORLD'): McdevData {
  const result: Record<string, any> = { ...raw };

  // 1. 清理默认模组目录 ['./']
  if (result.included_mod_dirs === undefined || isDefaultIncludedModDirs(result.included_mod_dirs)) {
    delete result.included_mod_dirs;
  }

  // 2. 清理留空或与当前打开文件夹名称一致的世界名称与世界文件夹，同时保留用户已有的合法 ASCII 文件夹名
  const rawWorldName = typeof result.world_name === 'string' ? result.world_name.trim() : '';
  const rawWorldFolder = typeof result.world_folder_name === 'string' ? result.world_folder_name.trim() : '';
  const effectiveName = rawWorldName || rawWorldFolder;
  if (!effectiveName || (effectiveName === defaultWorldName && (!rawWorldFolder || rawWorldFolder === defaultWorldName))) {
    delete result.world_name;
    delete result.world_folder_name;
  } else {
    if (effectiveName === defaultWorldName) {
      delete result.world_name;
    } else {
      result.world_name = effectiveName;
    }
    const folder = isValidCrossPlatformWorldId(rawWorldFolder)
      ? rawWorldFolder
      : sanitizeWorldFolderName(effectiveName, defaultWorldName);
    if (folder === defaultWorldName) {
      delete result.world_folder_name;
    } else {
      result.world_folder_name = folder;
    }
  }

  // 3. 清理为空的字符串路径与玩家名称
  if (typeof result.game_executable_path !== 'string' || !result.game_executable_path.trim()) {
    delete result.game_executable_path;
  } else {
    result.game_executable_path = result.game_executable_path.trim();
  }

  if (typeof result.user_name !== 'string' || !result.user_name.trim()) {
    delete result.user_name;
  }

  // 4. 清理顶层标量默认值
  for (const [key, defaultVal] of Object.entries(TOP_LEVEL_SCALAR_DEFAULTS)) {
    const current = result[key];
    if (
      current === undefined ||
      current === defaultVal ||
      (typeof current === 'number' && Number.isNaN(current))
    ) {
      delete result[key];
    }
  }

  // 5. 清理实验性选项默认值
  if (isPlainObject(result.experiment_options)) {
    const exp: Record<string, any> = { ...result.experiment_options };
    for (const [key, defaultVal] of Object.entries(EXPERIMENT_DEFAULT_VALUES)) {
      if (exp[key] === undefined || exp[key] === defaultVal) {
        delete exp[key];
      }
    }
    if (Object.keys(exp).length === 0) {
      delete result.experiment_options;
    } else {
      result.experiment_options = exp;
    }
  } else {
    delete result.experiment_options;
  }

  // 6. 清理扩展世界规则默认值
  if (isPlainObject(result.game_rules)) {
    const rules: Record<string, any> = { ...result.game_rules };
    for (const [key, defaultVal] of Object.entries(EXTENDED_RULE_DEFAULTS) as [keyof McdevGameRules, boolean | number][]) {
      if (rules[key] === undefined || rules[key] === null || rules[key] === defaultVal) {
        delete rules[key];
      }
    }
    if (Object.keys(rules).length === 0) {
      delete result.game_rules;
    } else {
      result.game_rules = rules;
    }
  } else {
    delete result.game_rules;
  }

  // 7. 清理皮肤设置默认值
  if (isPlainObject(result.skin_info)) {
    const slim = result.skin_info.slim === true;
    const skin = typeof result.skin_info.skin === 'string' ? result.skin_info.skin.trim() : '';
    if (!slim && !skin) {
      delete result.skin_info;
    } else {
      const nextSkin: Record<string, any> = {};
      if (slim) nextSkin.slim = true;
      if (skin) nextSkin.skin = skin;
      result.skin_info = nextSkin;
    }
  } else {
    delete result.skin_info;
  }

  // 8. 清理窗口样式默认值
  if (isPlainObject(result.window_style)) {
    const ws: Record<string, any> = { ...result.window_style };
    if (!ws.always_on_top) delete ws.always_on_top;
    if (!ws.hide_title_bar) delete ws.hide_title_bar;
    if (!ws.hide_taskbar_icon) delete ws.hide_taskbar_icon;
    if (ws.title_bar_color === null || ws.title_bar_color === undefined) delete ws.title_bar_color;
    if (ws.fixed_size === null || ws.fixed_size === undefined) delete ws.fixed_size;
    if (ws.fixed_position === null || ws.fixed_position === undefined) delete ws.fixed_position;
    if (ws.lock_corner === null || ws.lock_corner === undefined || ws.lock_corner === 0) delete ws.lock_corner;
    if (ws.opacity === null || ws.opacity === undefined) delete ws.opacity;

    if (Object.keys(ws).length === 0) {
      delete result.window_style;
    } else {
      result.window_style = ws;
    }
  } else {
    delete result.window_style;
  }

  // 9. 清理调试按键绑定（重载按键已全部迁移至 VS Code 全局设置持久化，不再写入项目 .mcdev.json）
  if (isPlainObject(result.debug_options)) {
    const dbg: Record<string, any> = { ...result.debug_options };
    for (const key of [
      'reload_key',
      'reload_world_key',
      'reload_addon_key',
      'reload_shaders_key',
      'reload_cross_platform_key',
      'reload_key_global',
    ]) {
      delete dbg[key];
    }
    if (Object.keys(dbg).length === 0) {
      delete result.debug_options;
    } else {
      result.debug_options = dbg;
    }
  } else {
    delete result.debug_options;
  }

  // 10. 裁剪完全等同于默认 localhost:19133 的 MCP 服务器字段，但完整保留用户的非默认端口、主机或鉴权令牌等自定义配置
  if (isPlainObject(result.mcp_server_config)) {
    const mcp: Record<string, any> = { ...result.mcp_server_config };
    if (mcp.enabled === true) {
      delete mcp.enabled;
    }
    if (mcp.server_ip === 'localhost') {
      delete mcp.server_ip;
    }
    if (mcp.server_port === 19133) {
      delete mcp.server_port;
    }
    for (const k of Object.keys(mcp)) {
      if (mcp[k] === undefined || mcp[k] === '') {
        delete mcp[k];
      }
    }
    if (Object.keys(mcp).length === 0) {
      delete result.mcp_server_config;
    } else {
      result.mcp_server_config = mcp;
    }
  } else {
    delete result.mcp_server_config;
  }

  // 11. 清理 mcdev_tools 旧字段（game_debugger 相关选项已全部内置，不再持久化到 .mcdev.json）
  if (isPlainObject(result.mcdev_tools)) {
    const tools: Record<string, any> = { ...result.mcdev_tools };
    delete tools.game_debugger;

    if (Object.keys(tools).length === 0) {
      delete result.mcdev_tools;
    } else {
      result.mcdev_tools = tools;
    }
  } else {
    delete result.mcdev_tools;
  }

  // 12. 剥离可能残留的旧版扁平 version_fingerprint 字段，使前端脏状态对比仅针对纯业务配置字段
  delete (result as Record<string, unknown>).version_fingerprint;

  return result as McdevData;
}
