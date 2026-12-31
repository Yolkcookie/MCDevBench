# coding: utf-8
# NetherLink：离线进入一个存档。宿主经 nativeJsCall execfile 在游戏的 Python 2 里执行，重载存档时运行时再执行一次。
#
# 全局变量（由宿主传入）：
#   DATA_ROOTS            引擎可能放存档的数据根目录（外部、内部私有目录）
#   SESSION_DIR           本次游戏会话的目录，失败时写 start_world.error.txt
#   WORLDS_DIR            存档配置目录（agent 维护，<id>.json：名称、创建选项、启用的包）
#   NL_CONFIG             {world_id, world_name, behavior_packs, resource_packs}：启动参数与固定启用的包
#   FORCE_RECREATE_WORLD  可选布尔值：为 True 时先清理旧同名存档目录再重新创建（用于存档打开失败后的自动自愈）
#
# 存档不存在或 LevelDB 元数据损坏（如异常断电/强杀导致 db/CURRENT 或 MANIFEST 为 0 字节）时自动清理并按配置重建；
# 已存在且健康时写入配置里的游戏规则。每次执行都重新读取配置，所以同步 Mod 后重进存档就会带上新的包列表。
import json
import os
import struct
import sys
import traceback

_GENERATOR = {'old': 0, 'infinite': 1, 'flat': 2}
_GAME_MODE = {'survival': 0, 'creative': 1, 'adventure': 2}
_DIFFICULTY = {'peaceful': 0, 'easy': 1, 'normal': 2, 'hard': 3}
_GEN_NBT_KEY = '\x03\x09\x00Generator'


def _utf8(text):
    return text.encode('utf-8') if isinstance(text, unicode) else str(text)


def _load_world_config(level_id):
    path = os.path.join(WORLDS_DIR, level_id + '.json')
    if not os.path.isfile(path):
        return {}
    with open(path, 'rb') as f:
        config = json.load(f)
    return config if isinstance(config, dict) else {}


def _save_world_config_state(level_id, config, created_type):
    if not isinstance(config, dict):
        return
    path = os.path.join(WORLDS_DIR, level_id + '.json')
    if not os.path.isfile(path):
        return
    changed = False
    if config.pop('_pending_reset', None) is not None:
        changed = True
    if config.get('_created_type') != created_type:
        config['_created_type'] = created_type
        changed = True
    if not changed:
        return
    tmp = path + '.tmp'
    try:
        raw = json.dumps(config, indent=2, ensure_ascii=False)
        if isinstance(raw, unicode):
            raw = raw.encode('utf-8')
        with open(tmp, 'wb') as f:
            f.write(raw)
        try:
            os.replace(tmp, path)
        except AttributeError:
            if os.path.exists(path):
                os.remove(path)
            os.rename(tmp, path)
    except Exception:
        try:
            if os.path.exists(tmp):
                os.remove(tmp)
        except Exception:
            pass


def _read_level_generator(world_dir):
    """读取现有 level.dat 二进制小端 NBT 中的 Generator 整型字段（0=old, 1=infinite, 2=flat）。"""
    try:
        level_dat = os.path.join(world_dir, 'level.dat')
        if not os.path.isfile(level_dat):
            return None
        with open(level_dat, 'rb') as lf:
            data = lf.read(65536)
        if isinstance(data, unicode):
            data = data.encode('latin1')
        pos = data.find(_GEN_NBT_KEY)
        if pos < 0 or pos + len(_GEN_NBT_KEY) + 4 > len(data):
            return None
        return struct.unpack('<i', data[pos + len(_GEN_NBT_KEY):pos + len(_GEN_NBT_KEY) + 4])[0]
    except Exception:
        return None


def _remove_tree(target):
    if not os.path.exists(target):
        return
    if not os.path.isdir(target) or os.path.islink(target):
        try:
            os.remove(target)
        except OSError:
            pass
        return
    for name in os.listdir(target):
        _remove_tree(os.path.join(target, name))
    try:
        os.rmdir(target)
    except OSError:
        pass


def _is_world_healthy(world_dir):
    try:
        level_dat = os.path.join(world_dir, 'level.dat')
        if not os.path.isfile(level_dat) or os.path.getsize(level_dat) <= 32:
            return False
        db_dir = os.path.join(world_dir, 'db')
        if os.path.isdir(db_dir):
            current_path = os.path.join(db_dir, 'CURRENT')
            if not os.path.isfile(current_path) or os.path.getsize(current_path) <= 0:
                return False
            with open(current_path, 'rb') as cf:
                raw = cf.read(256)
            if not raw:
                return False
            if isinstance(raw, unicode):
                raw = raw.encode('utf-8')
            if raw.startswith('MANIFEST-'):
                manifest_name = raw.splitlines()[0].strip()
                if not manifest_name or '\x00' in manifest_name:
                    return False
                manifest_path = os.path.join(db_dir, manifest_name)
                if not os.path.isfile(manifest_path) or os.path.getsize(manifest_path) <= 0:
                    return False
            else:
                # 兼容网易加密 LevelDB CURRENT（如 \x80\x1d\x30\x01 开头，可能含 \x00 密文字节）
                if len(raw) <= 4:
                    return False
                has_manifest = False
                for entry in os.listdir(db_dir):
                    ename = entry.encode('utf-8') if isinstance(entry, unicode) else str(entry)
                    if ename.startswith('MANIFEST-'):
                        mpath = os.path.join(db_dir, ename)
                        if os.path.isfile(mpath) and os.path.getsize(mpath) > 0:
                            has_manifest = True
                            break
                if not has_manifest:
                    return False
        return True
    except (OSError, IOError, TypeError, ValueError):
        return False


try:
    import world
    import application
    import engine_notify_handler

    _allow_retry = bool(globals().get('ALLOW_PLAY_RETRY', False))
    _is_retry_attempt = bool(globals().get('IS_PLAY_RETRY_ATTEMPT', False))

    _cfg = NL_CONFIG
    _level_id = str(_cfg['world_id'])
    _world = _load_world_config(_level_id)
    _force_recreate = bool(globals().get('FORCE_RECREATE_WORLD', False)) and not _is_retry_attempt

    def _opt(key, default):
        value = _world.get(key)
        return default if value is None else value

    _level_name = _utf8(_opt('name', None) or _cfg['world_name'])

    # 优先纳入引擎实际读写的存档目录（如 world.get_worlds_path()），并覆盖各常见子目录布局
    _engine_worlds_dir = None
    if hasattr(world, 'get_worlds_path'):
        try:
            _wp = world.get_worlds_path()
            if _wp:
                _engine_worlds_dir = _utf8(_wp).rstrip('/\\')
        except Exception:
            _engine_worlds_dir = None

    _cand_world_bases = []
    if _engine_worlds_dir:
        _cand_world_bases.append(_engine_worlds_dir)
    for _r in DATA_ROOTS:
        _ru = _utf8(_r).rstrip('/\\')
        for _sub in (
            os.path.join(_ru, 'minecraftWorlds'),
            os.path.join(_ru, 'games', 'com.netease', 'minecraftWorlds'),
            os.path.join(_ru, 'sharing', 'minecraftWorlds'),
        ):
            if _sub not in _cand_world_bases:
                _cand_world_bases.append(_sub)

    _want_type = _utf8(_opt('type', 'flat'))
    _want_gen = _GENERATOR.get(_want_type, 2)
    _pending_reset = bool(_world.get('_pending_reset', False)) and not _is_retry_attempt
    _created_type = _world.get('_created_type')
    _meta_mismatch = (_created_type is not None and _utf8(_created_type) != _want_type) and not _is_retry_attempt

    # 启动前检查各候选存档目录下的同名世界（重试轮次跳过磁盘清理与 level.dat 改写，防止与引擎异步卸载冲突）
    if not _is_retry_attempt:
        for _wbase in _cand_world_bases:
            _wdir = os.path.join(_wbase, _level_id)
            if not os.path.exists(_wdir):
                continue
            _disk_gen = _read_level_generator(_wdir)
            _gen_mismatch = (_disk_gen is not None and _disk_gen != _want_gen)
            if _force_recreate or _pending_reset or _meta_mismatch or _gen_mismatch or not _is_world_healthy(_wdir):
                _remove_tree(_wdir)

    # 若引擎暴露了精确的 get_worlds_path()，以该目录下是否存在健康存档为准，避免其他子目录同名存档导致 play_world 找不到存档
    if _engine_worlds_dir:
        _exists = _is_world_healthy(os.path.join(_engine_worlds_dir, _level_id))
    else:
        _exists = any(_is_world_healthy(os.path.join(b, _level_id)) for b in _cand_world_bases)
    if _exists and hasattr(world, 'get_world_info'):
        try:
            if not world.get_world_info(_level_id):
                _exists = False
        except Exception:
            pass
    _rules = {
        'basic_info': {
            'game_type': _GAME_MODE.get(_opt('game_mode', 'creative'), 1),
            'difficulty': _DIFFICULTY.get(_opt('difficulty', 'peaceful'), 0),
            'level_name': _level_name,
            'player_permission_level': 1,
        },
        'option_info': {},
        'cheat_info': {
            'enable': bool(_opt('cheats', True)),
            'keep_inventory': bool(_opt('keep_inventory', True)),
            'daylight_cycle': bool(_opt('daylight_cycle', True)),
            'weather_cycle': bool(_opt('weather_cycle', True)),
            'mob_spawn': bool(_opt('mob_spawn', True)),
        },
    }
    if not _exists:
        # 种子与地形类型只在生成存档时生效；若首轮因旧世界尚未释放锁导致 create_world 失败，重试轮次仍允许继续建图且不提前清除 pending_reset
        if world.create_world(_level_id, _want_gen, False, False,
                              _utf8(_opt('seed', '20261216'))):
            world.set_world_info(_level_id, _rules)
            _exists = True
            _save_world_config_state(_level_id, _world, _want_type)
    elif not _is_retry_attempt:
        if _world:
            # 有存档配置时每次进入都写入游戏规则（与 MCDevTool 每次启动更新 level.dat 相同）；
            # set_world_info 只改给出的字段，其他设置保留
            world.set_world_info(_level_id, _rules)
        _save_world_config_state(_level_id, _world, _want_type)
    _player_name = _utf8(_opt('user_name', None) or _cfg.get('user_name') or 'developer') or 'developer'
    application.instance.InitOfflinePlayer(0, _player_name)
    engine_notify_handler.instance.set_offline_start('1')
    # 启用的包：NL_CONFIG 里固定的 + 这个存档配置里的（按包名在 games/com.netease 的行为包 / 资源包目录里找）
    _bps = [_utf8(p) for p in list(_cfg['behavior_packs']) + list(_opt('behavior_packs', []))]
    _rps = [_utf8(p) for p in list(_cfg['resource_packs']) + list(_opt('resource_packs', []))]
    # 确保已启用的行为包均包含 entities 目录（移动端基岩引擎要求行为包具备该目录以完整触发行为包加载）
    for _r in DATA_ROOTS:
        _bp_root = os.path.join(_utf8(_r), 'games', 'com.netease', 'behavior_packs')
        if not os.path.isdir(_bp_root):
            continue
        for _bp_item in _bps:
            _bp_dir = os.path.join(_bp_root, _bp_item)
            if os.path.isdir(_bp_dir):
                _ent_dir = os.path.join(_bp_dir, 'entities')
                if not os.path.exists(_ent_dir):
                    try:
                        os.makedirs(_ent_dir)
                    except OSError:
                        pass
    _played = world.play_world(_level_id, _level_name, _rps, _bps,
                               {'user_name': _player_name, 'user_id': '0'}, None, {'multiplayer_game_type': 0}, None)
    sys._nl_last_play_world_ok = bool(_played)
    if not _played and not _allow_retry:
        raise RuntimeError('world.play_world returned %r (existing=%r)' % (_played, _exists))
except StopIteration:
    pass
except BaseException:
    with open(os.path.join(SESSION_DIR, 'start_world.error.txt'), 'w') as _f:
        _f.write(traceback.format_exc())
    raise
