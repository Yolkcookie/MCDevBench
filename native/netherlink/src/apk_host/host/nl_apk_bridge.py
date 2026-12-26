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
    if getattr(cls, '_netherlink_offline', False):
        return 'patched'
    original_init = cls.__init__

    def __init__(self, namespace, system_name):
        original_init(self, namespace, system_name)
        try:
            _offline_general_settings(self, False)
        except Exception:
            traceback.print_exc()

    cls.__init__ = __init__
    cls._netherlink_offline = True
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


class _PyImporter(object):
    """允许安卓开发者包加载 behavior_packs 中同步进来的未加密 .py 脚本并支持 xupdate 热更新。"""
    netherlink = True

    def _locate(self, fullname):
        relative = fullname.replace('.', '/')
        for base in sys.path:
            if not isinstance(base, _STR_TYPES) or 'behavior_packs' not in base:
                continue
            package = os.path.join(base, relative, '__init__.py')
            if os.path.isfile(package):
                return package, True
            module = os.path.join(base, relative + '.py')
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
        try:
            with open(path, 'rb') as source:
                src_bytes = source.read().replace(b'\r\n', b'\n')
                code = compile(src_bytes, path, 'exec')
            exec(code, module.__dict__)
        except BaseException:
            if created:
                sys.modules.pop(fullname, None)
            raise
        return sys.modules.get(fullname, module)


def _install_py_importer():
    for item in sys.meta_path:
        if getattr(item, 'netherlink', False):
            return
    sys.meta_path.append(_PyImporter())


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


def _run_code(code_text, ns, side_name):
    t0 = time.time()
    out_buf = _sio.StringIO()
    err_buf = _sio.StringIO()
    old_out, old_err = sys.stdout, sys.stderr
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
        sys.stdout, sys.stderr = out_buf, err_buf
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
