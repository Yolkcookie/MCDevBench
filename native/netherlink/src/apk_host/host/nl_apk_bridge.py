# coding: utf-8
"""Win64 APK 动态转译宿主内嵌游戏桥接模块（兼容 Python 2.7 / Python 3，无 Socket 轮询模式）。"""
import ast
import imp
import json
import os
import sys
import time
import traceback
import types

try:
    import StringIO as _sio
except ImportError:
    import io as _sio

try:
    _STR_TYPES = basestring
    _UNICODE_TYPE = unicode
    _LONG_TYPE = long
except NameError:
    _STR_TYPES = str
    _UNICODE_TYPE = str
    _LONG_TYPE = int

_DATA_ROOTS = (
    '/sdcard/files',
    '/data/files',
    '/storage/emulated/0/Android/data/com.netease.x19/files',
    '/data/user/0/com.netease.x19/files',
)
_GENERAL_SETTINGS = 'mod.client.plugin.generalSetting.generalSettingsClientSystem'


def _offline_general_settings(system, ui_ready):
    if not getattr(system, '_hasCocos', False):
        return False
    import mod.client.extraClientApi as client_api
    system._hasCocos = False
    system._RegisterProxy()
    if ui_ready:
        system._RegisterUI()
    else:
        system.ListenForEvent(
            client_api.GetEngineNamespace(),
            client_api.GetEngineSystemName(),
            'UiInitFinished',
            system,
            system._RegisterUI
        )
    return True


def _patch_general_settings():
    try:
        module = __import__(_GENERAL_SETTINGS, fromlist=['GeneralSettingsClientSystem'])
        cls = module.GeneralSettingsClientSystem
    except Exception:
        return 'unavailable'
    if not getattr(cls, '_netherlink_offline', False):
        original_init = cls.__init__

        def __init__(self, namespace, system_name):
            original_init(self, namespace, system_name)
            try:
                _offline_general_settings(self, False)
            except Exception:
                traceback.print_exc()

        cls.__init__ = __init__
        cls._netherlink_offline = True
    try:
        from mod.client.plugin.generalSetting import SettingInst as _si_mod
        _SI = _si_mod.SettingInst
        if not getattr(_SI, '_nl_offline_notify_patched', False):
            _orig_notify = _SI._notifyUIRefresh

            def _nl_notify(self, key, value):
                _sys = getattr(self, '_clientSystem', None)
                if _sys is not None and not getattr(_sys, '_hasCocos', True):
                    _cb = getattr(self, '_dropDownOptionUpdateCallback', None)
                    if callable(_cb):
                        try:
                            _cb(key, value)
                        except Exception:
                            pass
                    return
                return _orig_notify(self, key, value)

            _SI._notifyUIRefresh = _nl_notify
            _SI._nl_offline_notify_patched = True
    except Exception:
        pass
    for _pm_name in ('mod.client.appmgr.pauseScreenMgr', 'client.appmgr.pauseScreenMgr'):
        try:
            _pm = __import__(_pm_name, fromlist=['PauseScreenMgr'])
            _PSM = getattr(_pm, 'PauseScreenMgr', None)
            if _PSM is not None and not getattr(_PSM, '_nl_offline_pause_patched', False):
                _orig_create_ps = getattr(_PSM, '_createPauseScreenNode', None)
                if callable(_orig_create_ps):
                    def _mk_ps(_orig):
                        def _nl_create_ps(self, *a, **kw):
                            try:
                                _r = _orig(self, *a, **kw)
                            except AttributeError as _ae:
                                if 'local_game_mgr' in str(_ae):
                                    return None
                                raise
                            try:
                                _nd = getattr(self, 'mNode', None)
                                if _nd is not None:
                                    for _attr in ('mComponentBtnPath', 'mComponentBtnPaddingPath'):
                                        _cp = getattr(self, _attr, None)
                                        if _cp:
                                            _ctrl = _nd.GetBaseUIControl(_cp)
                                            if _ctrl is not None:
                                                _ctrl.SetVisible(False)
                            except Exception:
                                pass
                            return _r
                        return _nl_create_ps
                    _PSM._createPauseScreenNode = _mk_ps(_orig_create_ps)
                _PSM._nl_offline_pause_patched = True
        except Exception:
            pass
    return 'patched'


def _ensure_offline_general_settings():
    _patch_general_settings()
    try:
        import mod.client.extraClientApi as client_api
        system = client_api.GetSystem('Minecraft', 'GeneralSetting')
        if system is not None:
            _offline_general_settings(system, True)
    except Exception:
        pass


def _suppress_offline_launcher_ui():
    """离线沙盒启动时提前切换离线标记并隐藏启动器界面，防止联网请求失败弹窗阻断或触发退出。"""
    try:
        enh_mod = sys.modules.get('engine_notify_handler')
        if enh_mod is None:
            enh_mod = __import__('engine_notify_handler')
        enh_inst = getattr(enh_mod, 'instance', None)
        if enh_inst is not None and hasattr(enh_inst, 'set_offline_start'):
            enh_inst.set_offline_start('1')
    except Exception:
        pass
    try:
        lmod = sys.modules.get('launcher.launcher')
        if lmod is not None:
            scene = getattr(lmod, 'base_scene', None)
            if scene is not None and hasattr(scene, 'setVisible'):
                scene.setVisible(False)
            for holder in (lmod, getattr(lmod, 'instance', None)):
                if holder is None or getattr(holder, '_nl_tip_muted', False):
                    continue
                try:
                    setattr(holder, '_nl_tip_muted', True)
                    for fn_name in ('show_tip_window', 'show_patch_loading_ui'):
                        if hasattr(holder, fn_name):
                            setattr(holder, fn_name, lambda *a, **kw: None)
                except Exception:
                    pass
    except Exception:
        pass


class _StdFdTee(object):
    """将游戏内 Python print 与异常输出实时镜像到 POSIX fd 1/2，供宿主运行日志捕获。"""
    netherlink_tee = True

    def __init__(self, inner, fd):
        self.inner = inner
        self.fd = fd

    def write(self, text):
        if self.inner is not None:
            try:
                self.inner.write(text)
            except Exception:
                pass
        if not text:
            return
        try:
            if isinstance(text, _UNICODE_TYPE) and not isinstance(text, str):
                raw = text.encode('utf-8', 'replace')
            else:
                raw = str(text)
            os.write(self.fd, raw)
        except Exception:
            pass

    def writelines(self, lines):
        for line in lines:
            self.write(line)

    def flush(self):
        if self.inner is not None:
            try:
                self.inner.flush()
            except Exception:
                pass

    def __getattr__(self, name):
        return getattr(self.inner, name)


def _install_stdio_tee():
    if not getattr(sys.stdout, 'netherlink_tee', False):
        sys.stdout = _StdFdTee(sys.stdout, 1)
    if not getattr(sys.stderr, 'netherlink_tee', False):
        sys.stderr = _StdFdTee(sys.stderr, 2)


def _normalize_py_source(src_bytes):
    if src_bytes.startswith(b'\xef\xbb\xbf'):
        src_bytes = src_bytes[3:]
    src_bytes = src_bytes.replace(b'\r\n', b'\n').replace(b'\r', b'\n')
    if src_bytes and not src_bytes.endswith(b'\n'):
        src_bytes += b'\n'
    return src_bytes


class _DevPlainPyModuleLoader(object):
    def __init__(self, fp, is_pkg, pkg_dir):
        self._fp = fp
        self._is_pkg = is_pkg
        self._pkg_dir = pkg_dir

    def is_package(self, fullname):
        return self._is_pkg

    def get_source(self, fullname):
        with open(self._fp, 'rb') as _f:
            return _f.read()

    def load_module(self, fullname):
        _install_stdio_tee()
        is_reload = fullname in sys.modules
        mod = sys.modules[fullname] if is_reload else imp.new_module(fullname)
        mod.__file__ = self._fp
        mod.__loader__ = self
        if self._is_pkg:
            mod.__path__ = [self._pkg_dir]
            mod.__package__ = fullname
        else:
            mod.__package__ = fullname.rpartition('.')[0]
        sys.modules[fullname] = mod
        if isinstance(getattr(sys, 'module_paths', None), dict):
            sys.module_paths[self._fp] = self._fp
        try:
            with open(self._fp, 'rb') as _f:
                src = _normalize_py_source(_f.read())
            code = compile(src, self._fp, 'exec')
            exec(code, mod.__dict__)
        except BaseException:
            if not is_reload:
                sys.modules.pop(fullname, None)
            raise
        return sys.modules.get(fullname, mod)


class _DevPlainPyImporter(object):
    """sys.path_hooks 导入器：优先兼容加密 .mcs (McpImporter)，同时支持行为包内明文 .py 双端加载与热重载。"""
    def __init__(self, path):
        if not isinstance(path, _STR_TYPES):
            raise ImportError(path)
        clean = path.rstrip('/\\') or '/'
        if not os.path.isdir(clean):
            raise ImportError(path)
        self.path = clean
        self._norm = clean.rstrip('/\\') + '/'
        self._mcs = None
        self._mcs_tried = False
        try:
            import redirect
            self._mcs_tried = True
            _mi = getattr(redirect, 'McpImporter', None)
            if _mi is not None:
                self._mcs = _mi(self._norm)
        except Exception:
            pass

    def _candidate_dirs(self, fullname, path):
        dirs = []
        if path:
            for _d in path:
                if isinstance(_d, _STR_TYPES) and _d:
                    _cd = _d.rstrip('/\\') or '/'
                    if os.path.isdir(_cd) and _cd not in dirs:
                        dirs.append(_cd)
        if '.' in fullname:
            _parts = fullname.split('.')[:-1]
            _sub = os.path.join(self.path, *_parts)
            if os.path.basename(self.path) == _parts[-1]:
                if self.path not in dirs:
                    dirs.append(self.path)
                if os.path.isdir(_sub) and _sub not in dirs:
                    dirs.append(_sub)
            else:
                if os.path.isdir(_sub) and _sub not in dirs:
                    dirs.append(_sub)
                if self.path not in dirs:
                    dirs.append(self.path)
        elif self.path not in dirs:
            dirs.append(self.path)
        return dirs

    def _locate(self, fullname, path=None):
        tail = fullname.rsplit('.', 1)[-1]
        for _base in self._candidate_dirs(fullname, path):
            pkg_dir = os.path.join(_base, tail)
            pkg_init = os.path.join(pkg_dir, '__init__.py')
            if os.path.isfile(pkg_init):
                return pkg_init, True, pkg_dir
            mod_file = os.path.join(_base, tail + '.py')
            if os.path.isfile(mod_file):
                return mod_file, False, _base
        return None, False, None

    def find_module(self, fullname, path=None):
        _install_stdio_tee()
        if not self._mcs_tried and 'redirect' in sys.modules:
            self._mcs_tried = True
            try:
                _mi = getattr(sys.modules['redirect'], 'McpImporter', None)
                if _mi is not None:
                    self._mcs = _mi(self._norm)
            except Exception:
                pass
        if self._mcs is not None:
            try:
                _ldr = self._mcs.find_module(fullname, path)
                if _ldr is not None:
                    return _ldr
            except Exception:
                pass
        fp, is_pkg, pkg_dir = self._locate(fullname, path)
        return _DevPlainPyModuleLoader(fp, is_pkg, pkg_dir) if fp is not None else None


class _PyImporter(object):
    """sys.meta_path 兜底导入器：扫描 sys.path 中含 behavior_packs 的行为包目录加载明文 .py。"""
    netherlink = True

    def _locate(self, fullname):
        relative = fullname.replace('.', '/')
        for base in sys.path:
            if not isinstance(base, _STR_TYPES) or 'behavior_packs' not in base:
                continue
            clean_base = base.rstrip('/\\') or '/'
            package = os.path.join(clean_base, relative, '__init__.py')
            if os.path.isfile(package):
                return package, True
            module = os.path.join(clean_base, relative + '.py')
            if os.path.isfile(module):
                return module, False
        return None, False

    def find_module(self, fullname, path=None):
        _install_stdio_tee()
        return self if self._locate(fullname)[0] else None

    def load_module(self, fullname):
        path, is_package = self._locate(fullname)
        if path is None:
            raise ImportError('No module named %s' % fullname)
        module = sys.modules.get(fullname)
        created = module is None
        if created:
            module = types.ModuleType(fullname)
            sys.modules[fullname] = module
        module.__file__ = path
        module.__loader__ = self
        if is_package:
            module.__path__ = [os.path.dirname(path)]
            module.__package__ = fullname
        else:
            module.__package__ = fullname.rpartition('.')[0]
        if isinstance(getattr(sys, 'module_paths', None), dict):
            sys.module_paths[path] = path
        try:
            with open(path, 'rb') as source:
                src_bytes = _normalize_py_source(source.read())
                code = compile(src_bytes, path, 'exec')
            exec(code, module.__dict__)
        except BaseException:
            if created:
                sys.modules.pop(fullname, None)
            raise
        return sys.modules.get(fullname, module)


def _nl_iid_from_path(p):
    if not isinstance(p, _STR_TYPES) or not p:
        return ''
    parts = [x for x in p.replace('\\', '/').split('/') if x]
    anchors = ('behavior_packs', 'resource_packs', 'development_behavior_packs', 'development_resource_packs')
    for idx, seg in enumerate(parts):
        if seg in anchors and idx + 1 < len(parts):
            return parts[idx + 1]
    for seg in parts:
        if len(seg) >= 10 and seg.isdigit():
            return seg
    return parts[-1] if parts else ''


def _nl_is_windows():
    for _gm in ('common.game_ruler', 'mod.common.game_ruler', 'game_ruler'):
        try:
            _m = __import__(_gm, fromlist=['is_windows'])
            if callable(getattr(_m, 'is_windows', None)):
                return bool(_m.is_windows())
        except Exception:
            pass
    return False


def _nl_is_server_mod():
    for _cm in ('common.gameConfig', 'mod.common.gameConfig'):
        try:
            _m = __import__(_cm, fromlist=['B_SERVER_MOD'])
            if hasattr(_m, 'B_SERVER_MOD'):
                return bool(getattr(_m, 'B_SERVER_MOD'))
        except Exception:
            pass
    return False


def _nl_add_runtime_path(rp):
    for _nm in ('notify', 'common.notify', 'mod.common.notify'):
        try:
            _m = __import__(_nm, fromlist=['add_mod_runtime_path'])
            _fn = getattr(_m, 'add_mod_runtime_path', None)
            if callable(_fn):
                _fn(rp)
                return
        except Exception:
            pass


def _patch_server_plain_py_mod_loader():
    """修补移动端 MinecraftMod.load_mod：开发态行为包不含 .mcp 加密包时，直接按明文 mod_main_path_list 加载服务端 Mod。"""
    for _mm_name in ('mod.common.minecraftMod', 'common.minecraftMod'):
        try:
            _cmm = __import__(_mm_name, fromlist=['MinecraftMod'])
            _MCMod = getattr(_cmm, 'MinecraftMod', None)
            if _MCMod is None or getattr(_MCMod, '_nl_plain_py_hooked', False):
                continue
            _orig_load = getattr(_MCMod, 'load_mod', None)
            if callable(_orig_load):
                def _mk_load(_orig):
                    def _w_load_mod(self, addon_path, mod_main_path_list, mcp_file_path_list, *a, **kw):
                        if (not _nl_is_windows()) and (not mcp_file_path_list) and mod_main_path_list:
                            if not _nl_is_server_mod() and callable(getattr(self, 'ResetHideGui', None)):
                                try:
                                    self.ResetHideGui()
                                except Exception:
                                    pass
                            clean_addon = addon_path.rstrip('/\\')
                            runtime_path = clean_addon + '/'
                            _nl_add_runtime_path(runtime_path)
                            if runtime_path not in sys.path:
                                sys.path.insert(0, runtime_path)
                            sys.path_importer_cache.pop(runtime_path, None)
                            sys.path_importer_cache.pop(clean_addon, None)
                            sys.path_importer_cache.pop(addon_path, None)
                            _srp = getattr(self, 'serverModRuntimePaths', None)
                            if isinstance(_srp, list) and runtime_path not in _srp:
                                _srp.append(runtime_path)
                            elif isinstance(_srp, set):
                                _srp.add(runtime_path)
                            if callable(getattr(self, 'LoadMoblieAddonPy', None)):
                                return self.LoadMoblieAddonPy(mod_main_path_list, 'InitServer')
                        return _orig(self, addon_path, mod_main_path_list, mcp_file_path_list, *a, **kw)
                    return _w_load_mod
                _MCMod.load_mod = _mk_load(_orig_load)

            _raw_iid = _MCMod.__dict__.get('GetIIDByMcp')
            _orig_iid = getattr(_MCMod, 'GetIIDByMcp', None)
            if callable(_orig_iid):
                def _mk_iid(_orig):
                    def _w_get_iid(*a, **kw):
                        _r = _orig(*a, **kw)
                        if _r:
                            return _r
                        for _x in a:
                            if isinstance(_x, _STR_TYPES) and _x:
                                _fb = _nl_iid_from_path(_x)
                                if _fb:
                                    return _fb
                        return _r
                    return _w_get_iid
                _w_iid = _mk_iid(_orig_iid)
                if isinstance(_raw_iid, staticmethod):
                    _MCMod.GetIIDByMcp = staticmethod(_w_iid)
                elif isinstance(_raw_iid, classmethod):
                    def _mk_cls(_f):
                        def _w_cls(cls, *a, **kw):
                            return _f(*a, **kw)
                        return _w_cls
                    _MCMod.GetIIDByMcp = classmethod(_mk_cls(_w_iid))
                else:
                    _MCMod.GetIIDByMcp = _w_iid
            _MCMod._nl_plain_py_hooked = True
        except Exception:
            pass

    for _log_mod_name in ('mcp_mod_log', 'common.mcp_mod_log', 'mod.common.mcp_mod_log'):
        try:
            _lm = __import__(_log_mod_name, fromlist=['DetectMcpName'])
            _orig_det = getattr(_lm, 'DetectMcpName', None)
            if callable(_orig_det) and not getattr(_lm, '_nl_plain_det_hooked', False):
                def _mk_det(_f):
                    def _w_det(*a, **kw):
                        _r = _f(*a, **kw)
                        if _r:
                            return _r
                        for _x in a:
                            if isinstance(_x, _STR_TYPES) and _x:
                                _fb = _nl_iid_from_path(_x)
                                if _fb:
                                    return _fb
                        return _r
                    return _w_det
                _lm.DetectMcpName = _mk_det(_orig_det)
                _lm._nl_plain_det_hooked = True
        except Exception:
            pass

    try:
        module = __import__(_GENERAL_SETTINGS, fromlist=['GeneralSettingsClientSystem'])
        _cls = getattr(module, 'GeneralSettingsClientSystem', None)
        if _cls is not None and not getattr(_cls, '_nl_plain_iid_hooked', False):
            _orig_gid = getattr(_cls, '_getItemId', None)
            if callable(_orig_gid):
                def _mk_gid(_f):
                    def _w_gid(self, *a, **kw):
                        _r = _f(self, *a, **kw)
                        if _r:
                            return _r
                        for _x in a:
                            _fp = getattr(sys.modules.get(getattr(_x, '__module__', '')), '__file__', '')
                            _fb = _nl_iid_from_path(_fp or (_x if isinstance(_x, _STR_TYPES) else ''))
                            if _fb:
                                return _fb
                        return _r
                    return _w_gid
                _cls._getItemId = _mk_gid(_orig_gid)
            _cls._nl_plain_iid_hooked = True
    except Exception:
        pass


def _install_py_importer():
    if not any(getattr(_h, '__name__', '') == '_DevPlainPyImporter' for _h in sys.path_hooks):
        sys.path_hooks.insert(0, _DevPlainPyImporter)
        for _k in list(sys.path_importer_cache.keys()):
            if isinstance(_k, _STR_TYPES):
                _ck = _k.rstrip('/\\') or '/'
                if os.path.isdir(_ck):
                    sys.path_importer_cache.pop(_k, None)
    if not any(getattr(item, 'netherlink', False) for item in sys.meta_path):
        sys.meta_path.append(_PyImporter())
    _patch_server_plain_py_mod_loader()


def _safe_repr(val):
    try:
        return repr(val)
    except Exception:
        return '<repr failed>'


def _type_name(val):
    try:
        return type(val).__name__
    except Exception:
        return 'unknown'


def _safe_json_value(value, depth=0):
    if depth > 8:
        return {'__type__': _type_name(value), '__repr__': _safe_repr(value)}
    if value is None or isinstance(value, (bool, int, _LONG_TYPE, float)):
        return value
    if isinstance(value, _UNICODE_TYPE):
        return value
    if isinstance(value, str):
        try:
            return value.decode('utf-8')
        except Exception:
            return {'__type__': 'bytes', '__repr__': _safe_repr(value)}
    if isinstance(value, (list, tuple, set, frozenset)):
        return [_safe_json_value(item, depth + 1) for item in value]
    if isinstance(value, dict):
        out = {}
        for k, v in value.items():
            if not isinstance(k, _UNICODE_TYPE):
                k = k.decode('utf-8', 'replace') if isinstance(k, str) else _safe_repr(k)
            out[k] = _safe_json_value(v, depth + 1)
        return out
    return {'__type__': _type_name(value), '__repr__': _safe_repr(value)}


def _exec_with_tail_eval(src, filename, ns):
    """兼容 _result 显式赋值与多语句末尾表达式自动求值。"""
    ns.pop('_result', None)
    ns.pop('__result__', None)
    try:
        tree = ast.parse(src, filename, 'exec')
    except Exception:
        compiled = compile(src, filename, 'exec')
        exec(compiled, ns, ns)
        return ns.pop('_result', ns.pop('__result__', None))

    if tree.body and isinstance(tree.body[-1], ast.Expr):
        last_expr = tree.body[-1].value
        prefix_body = tree.body[:-1]
        if prefix_body:
            try:
                mod_node = ast.Module(body=prefix_body, type_ignores=[])
            except TypeError:
                mod_node = ast.Module(body=prefix_body)
            ast.fix_missing_locations(mod_node)
            exec(compile(mod_node, filename, 'exec'), ns, ns)
        expr_node = ast.Expression(body=last_expr)
        ast.fix_missing_locations(expr_node)
        tail_val = eval(compile(expr_node, filename, 'eval'), ns, ns)
        if '_result' in ns:
            return ns.pop('_result')
        if '__result__' in ns:
            return ns.pop('__result__')
        return tail_val

    compiled = compile(src, filename, 'exec')
    exec(compiled, ns, ns)
    return ns.pop('_result', ns.pop('__result__', None))


try:
    import thread as _py_thread
except ImportError:
    import _thread as _py_thread


class _ThreadCaptureProxy(object):
    """仅捕获发起当前 _run_code 线程的写输出，避免双路并行 JIT 下另一线程的引擎日志串入本次 exec 结果。"""
    def __init__(self, outer, buf, tid):
        self._outer = outer
        self._buf = buf
        self._tid = tid

    def write(self, text):
        if _py_thread.get_ident() == self._tid:
            self._buf.write(text)
        elif self._outer is not None:
            self._outer.write(text)

    def writelines(self, lines):
        for line in lines:
            self.write(line)

    def flush(self):
        if _py_thread.get_ident() == self._tid:
            self._buf.flush()
        elif self._outer is not None:
            self._outer.flush()

    def __getattr__(self, name):
        return getattr(self._outer, name)


def _run_code(code_text, ns, side_name):
    t0 = time.time()
    out_buf = _sio.StringIO()
    err_buf = _sio.StringIO()
    old_out, old_err = sys.stdout, sys.stderr
    cur_tid = _py_thread.get_ident()
    res = {
        'side': side_name,
        'ok': True,
        'value': None,
        'repr': 'None',
        'type': 'NoneType',
        'stdout': '',
        'stderr': '',
        'output_truncated': False,
        'exception': None,
        'duration_ms': 0,
    }
    try:
        if isinstance(code_text, _UNICODE_TYPE) and not isinstance(code_text, str):
            src = code_text.encode('utf-8')
        else:
            src = str(code_text)
        src = src.replace('\r\n', '\n')
        filename = '<netherlink:%s>' % side_name
        sys.stdout = _ThreadCaptureProxy(old_out, out_buf, cur_tid)
        sys.stderr = _ThreadCaptureProxy(old_err, err_buf, cur_tid)
        try:
            compiled = compile(src, filename, 'eval')
            val = eval(compiled, ns, ns)
        except SyntaxError:
            val = _exec_with_tail_eval(src, filename, ns)
        res['repr'] = _safe_repr(val)
        res['type'] = _type_name(val)
        res['value'] = _safe_json_value(val)
    except BaseException:
        ei = sys.exc_info()
        res['ok'] = False
        res['exception'] = {
            'type': ei[0].__name__ if ei[0] else 'Exception',
            'message': str(ei[1]),
            'traceback': ''.join(traceback.format_exception(ei[0], ei[1], ei[2])),
        }
    finally:
        sys.stdout, sys.stderr = old_out, old_err
        out_val = out_buf.getvalue()
        err_val = err_buf.getvalue()
        res['stdout'] = out_val
        res['stderr'] = err_val
        res['duration_ms'] = int(max(0.0, (time.time() - t0) * 1000.0))
        if out_val:
            try:
                old_out.write(out_val)
            except Exception:
                pass
        if err_val:
            try:
                old_err.write(err_val)
            except Exception:
                pass
    return res


def _discover_pack_dirs():
    dirs = []
    for root in _DATA_ROOTS:
        for base in (os.path.join(root, 'games', 'com.netease'), root):
            parents = [
                os.path.join(base, 'behavior_packs'),
                os.path.join(base, 'development_behavior_packs'),
            ]
            worlds = os.path.join(base, 'minecraftWorlds')
            if os.path.isdir(worlds):
                try:
                    for w in os.listdir(worlds):
                        parents.append(os.path.join(worlds, w, 'behavior_packs'))
                except Exception:
                    pass
            for parent in parents:
                if os.path.isdir(parent):
                    try:
                        for name in os.listdir(parent):
                            full = os.path.join(parent, name)
                            if os.path.isdir(full) and full not in dirs:
                                dirs.append(full)
                    except Exception:
                        pass
    return dirs


def _resolve_module_source(name, module, pack_dirs):
    path = getattr(module, '__file__', None)
    if not path:
        return None
    if path.endswith(('.pyc', '.pyo')):
        path = path[:-1]
    if os.path.isabs(path):
        return path if os.path.isfile(path) else None
    relative = path if path.endswith('.py') else path.replace('.', '/') + '.py'
    for candidate in (relative, name.replace('.', '/') + '.py'):
        for pack in pack_dirs:
            full = os.path.join(pack, candidate)
            if os.path.isfile(full):
                return full
    return None


class _TickBinder(object):
    def __init__(self, hub):
        self._hub = hub

    def on_server_tick(self, args=None):
        self._hub.pump_server()


class _BridgeHub(object):
    def __init__(self):
        self.client_ns = {'__name__': '__nlk_client__'}
        self.server_ns = {'__name__': '__nlk_server__'}
        self.server_queue = []
        self.server_results = {}
        self.server_hooked = False
        self.binder = _TickBinder(self)
        self.auto_mod = None
        self.auto_job = None
        self.reload_since_client = time.time()
        self.reload_since_server = time.time()

    def ensure_server_hook(self):
        if self.server_hooked:
            return
        try:
            event_util = __import__('common.eventUtil', fromlist=['instance'])
            event_util.instance.ListenForEngineServer('OnScriptTickServer', self.binder, self.binder.on_server_tick)
            self.server_hooked = True
        except Exception:
            pass

    def reload_side(self, modules, side_attr):
        started = time.time()
        since = getattr(self, side_attr, 0.0)
        try:
            from common.utils import xupdate
        except Exception:
            xupdate = None
        try:
            builtin_reload = reload
        except NameError:
            import importlib
            builtin_reload = importlib.reload

        pack_dirs = _discover_pack_dirs()
        targets = []
        not_loaded = []
        latest = since
        if modules:
            for name in modules:
                name_str = name.encode('utf-8') if (isinstance(name, _UNICODE_TYPE) and not isinstance(name, str)) else str(name)
                mod = sys.modules.get(name_str)
                if mod is None:
                    not_loaded.append(name_str)
                else:
                    targets.append((name_str, _resolve_module_source(name_str, mod, pack_dirs)))
        else:
            for name, mod in list(sys.modules.items()):
                if mod is None or name in ('__main__', '_netherlink', '_nl_win64_bridge', '_nl_win64_automation'):
                    continue
                path = _resolve_module_source(name, mod, pack_dirs)
                if path is None:
                    continue
                try:
                    mtime = os.stat(path).st_mtime
                except OSError:
                    continue
                if mtime > since:
                    targets.append((name, path))
                    if mtime > latest:
                        latest = mtime

        updated = []
        failed = []
        for name, path in sorted(targets):
            try:
                if xupdate is not None:
                    xupdate.update(name)
                else:
                    builtin_reload(sys.modules[name])
                updated.append({'module': name, 'file': path})
            except BaseException as exc:
                failed.append({
                    'module': name,
                    'file': path,
                    'type': _type_name(exc),
                    'message': _safe_repr(exc),
                    'traceback': traceback.format_exc(),
                })
        setattr(self, side_attr, max(latest, started))
        return {
            'updated': updated,
            'failed': failed,
            'not_loaded': not_loaded,
            'engine': 'xupdate' if xupdate is not None else 'reload',
        }

    def pump_server(self):
        for _ in range(8):
            if not self.server_queue:
                break
            req_id, kind, payload = self.server_queue.pop(0)
            if kind == 'exec':
                self.server_results[req_id] = _run_code(payload, self.server_ns, 'server')
            elif kind == 'reload':
                self.server_results[req_id] = self.reload_side(payload, 'reload_since_server')

    def load_automation(self):
        if self.auto_mod is not None:
            return self.auto_mod
        auto_path = '/data/files/nl/win64/nl_automation.py'
        if not os.path.isfile(auto_path):
            for _cand in (
                '/data/user/0/com.netease.x19/files/nl/nemc/nl_automation.py',
                '/data/files/nl/nemc/nl_automation.py',
            ):
                if os.path.isfile(_cand):
                    auto_path = _cand
                    break
        mod = imp.new_module('_nl_win64_automation')
        mod.__file__ = auto_path
        with open(auto_path, 'rb') as f:
            src = f.read().replace(b'\r\n', b'\n')
            exec(compile(src, auto_path, 'exec'), mod.__dict__)
        sys.modules['_nl_win64_automation'] = mod
        self.auto_mod = mod
        return mod

    def exec_client_json(self, code_text):
        _install_stdio_tee()
        self.ensure_server_hook()
        _ensure_offline_general_settings()
        return json.dumps(_run_code(code_text, self.client_ns, 'client'))

    def submit_server_json(self, req_id, code_text):
        self.ensure_server_hook()
        self.server_queue.append((str(req_id), 'exec', code_text))
        return json.dumps({'queued': True})

    def poll_server_json(self, req_id):
        key = str(req_id)
        if key not in self.server_results:
            return ''
        return json.dumps(self.server_results.pop(key))

    def reload_python_json(self, req_id, modules_json='[]'):
        self.ensure_server_hook()
        _install_py_importer()
        _ensure_offline_general_settings()
        try:
            modules = json.loads(modules_json) if modules_json else []
            if not isinstance(modules, list):
                modules = []
        except Exception:
            modules = []
        c_res = self.reload_side(modules, 'reload_since_client')
        self.server_queue.append((str(req_id), 'reload', modules))
        return json.dumps(c_res)

    def automation_call_json(self, params_json):
        auto = self.load_automation()
        try:
            params = json.loads(params_json)
            op = params.get('op', '')
            if op == 'cancel':
                was_active = self.auto_job is not None
                if self.auto_job is not None:
                    try:
                        self.auto_job.cleanup()
                    except Exception:
                        pass
                    self.auto_job = None
                return json.dumps({'ok': True, 'data': {'cancelled': was_active}})
            eng = auto.Engine()
            if op in ('observe', 'list', 'tree', 'find', 'inspect'):
                return json.dumps({'ok': True, 'data': auto.query(eng, params)})
            if op == 'act':
                if self.auto_job is not None:
                    return json.dumps({'ok': False, 'error': {'code': 'invalid_argument', 'message': 'Another automation job is running'}})
                timeout_s = max(1.0, min(60.0, float(params.get('timeout_ms', 15000)) / 1000.0))
                self.auto_job = auto.Job(eng, params.get('actions', []), time.time() + timeout_s)
                done = self.auto_job.tick(time.time())
                if done is not None:
                    self.auto_job = None
                    if 'error' in done:
                        return json.dumps({'ok': False, 'error': done['error'], 'data': done})
                    return json.dumps({'ok': True, 'data': done})
                return json.dumps({'pending': True})
            return json.dumps({'ok': False, 'error': {'code': 'invalid_argument', 'message': 'Unsupported automation op: ' + str(op)}})
        except Exception as exc:
            err = auto.failure(exc)
            return json.dumps({'ok': False, 'error': err})

    def automation_tick_json(self):
        if self.auto_job is None:
            return json.dumps({'ok': True, 'data': {'completed': 0, 'steps': []}})
        auto = self.load_automation()
        try:
            done = self.auto_job.tick(time.time())
            if done is None:
                return ''
            self.auto_job = None
            if 'error' in done:
                return json.dumps({'ok': False, 'error': done['error'], 'data': done})
            return json.dumps({'ok': True, 'data': done})
        except Exception as exc:
            self.auto_job = None
            return json.dumps({'ok': False, 'error': auto.failure(exc)})


_install_stdio_tee()
_install_py_importer()
_patch_general_settings()
_suppress_offline_launcher_ui()
_existing = sys.modules.get('_nl_win64_bridge')
if _existing is None or not hasattr(_existing, 'HUB'):
    _mod = types.ModuleType('_nl_win64_bridge')
    _mod.HUB = _BridgeHub()
    _mod.exec_client = _mod.HUB.exec_client_json
    _mod.submit_server = _mod.HUB.submit_server_json
    _mod.poll_server = _mod.HUB.poll_server_json
    _mod.reload_python = _mod.HUB.reload_python_json
    _mod.automation_call = _mod.HUB.automation_call_json
    _mod.automation_tick = _mod.HUB.automation_tick_json
    sys.modules['_nl_win64_bridge'] = _mod
else:
    _existing.HUB.ensure_server_hook()
