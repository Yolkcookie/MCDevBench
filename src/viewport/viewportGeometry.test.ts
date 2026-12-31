import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { dynamicLibraryManager } from '../native/dynamicLibraryManager';
import {
    setEmulatorGameInputStateNative,
    shutdownEmulatorWindowsNative,
    waitEmulatorInputEventsNative,
} from '../emulator/nativeWindow';
import {
    NativeViewportDockMode,
    NativeViewportTargetKind,
    decodeNativeFiducialBgraForTest,
    isNativeViewportDockSupported,
    isNativeViewportPidDocked,
    pollNativeViewportActions,
    removeNativeViewportGame,
    setNativeViewportTargetMode,
    shutdownNativeViewportDock,
} from '../native/viewportDock';
import {
    HostClientSnapshot,
    ViewportGeometryTracker,
    ViewportPhysicalMetrics,
    estimateInitialClientMargins,
    reconcileClientMarginsOnResize,
} from './viewportGeometry';

const FIDUCIAL_PATTERN_32 = 0xb4d296e1 >>> 0;

function packRgb(r: number, g: number, b: number): number {
    return ((r & 0xff) << 16) | ((g & 0xff) << 8) | (b & 0xff);
}

function makeMetrics(webviewW: number, webviewH: number, pad = 3, topBar = 32, dpr = 1): ViewportPhysicalMetrics {
    const p = Math.round(pad * dpr);
    const tb = Math.round(topBar * dpr);
    return {
        anchorLeft: p,
        anchorTop: tb + p,
        anchorWidth: webviewW - p * 2,
        anchorHeight: webviewH - tb - p * 2,
        webviewWidth: webviewW,
        webviewHeight: webviewH,
        dpr,
    };
}

test('estimateInitialClientMargins aligns cleanly without leftward shift on 4K 200% wide sidebar and keeps top header with bottom terminal', () => {
    const metrics4k = makeMetrics(2710, 1862, 3, 32, 2);
    const host4k: HostClientSnapshot = {
        cursorX: 360,
        cursorY: 500,
        clientLeft: 0,
        clientTop: 0,
        clientWidth: 3840,
        clientHeight: 2064,
        leftButtonDown: false,
    };
    const est4k = estimateInitialClientMargins(metrics4k, host4k);
    assert.equal(est4k.leftMargin, 1130);
    assert.equal(est4k.rightMargin, 0);

    const metricsWithTerm = makeMetrics(1200, 620, 3, 32, 1);
    const hostWithTerm: HostClientSnapshot = {
        cursorX: 180,
        cursorY: 220,
        clientLeft: 0,
        clientTop: 0,
        clientWidth: 1920,
        clientHeight: 1040,
        leftButtonDown: false,
    };
    const estTerm = estimateInitialClientMargins(metricsWithTerm, hostWithTerm);
    assert.equal(estTerm.topMargin, 70);
    assert.equal(estTerm.bottomMargin, 350);

    const afterCloseTerminal = reconcileClientMarginsOnResize(
        estTerm,
        makeMetrics(1200, 948, 3, 32, 1),
        hostWithTerm
    );
    assert.equal(afterCloseTerminal.topMargin, 70);
});

test('ViewportGeometryTracker stays completely stationary on mouse movement and tracks sash/window resizes accurately', () => {
    const tracker = new ViewportGeometryTracker();
    const initialMetrics = makeMetrics(1120, 710);
    const baseHost: HostClientSnapshot = {
        cursorX: 600,
        cursorY: 288,
        clientLeft: 100,
        clientTop: 50,
        clientWidth: 1920,
        clientHeight: 1040,
        leftButtonDown: false,
    };

    const applied = tracker.applyOpticalFiducialOffset(
        { leftMargin: 350, topMargin: 70 },
        initialMetrics,
        baseHost
    );
    assert.equal(applied, true);
    assert.equal(tracker.isCalibrated, true);

    for (const [cx, cy] of [
        [0, 0],
        [180, 90],
        [950, 520],
        [1790, 980],
        [2400, 1200],
    ]) {
        const placement = tracker.updateOnMetrics(initialMetrics, {
            ...baseHost,
            cursorX: cx,
            cursorY: cy,
            leftButtonDown: false,
        });
        assert.equal(placement.relX, 350 + 3);
        assert.equal(placement.relY, 70 + 35);
        assert.equal(placement.useFallbackGeometry, false);
    }

    const afterLeftSash = tracker.updateOnMetrics(makeMetrics(920, 710), {
        ...baseHost,
        cursorX: 100 + 550,
        cursorY: 400,
        leftButtonDown: true,
    });
    assert.equal(afterLeftSash.relX, 550 + 3);
    assert.equal(afterLeftSash.width, 920 - 6);

    tracker.updateOnMetrics(makeMetrics(920, 710), {
        ...baseHost,
        cursorX: 100 + 550,
        leftButtonDown: false,
    });
    const afterRightSash = tracker.updateOnMetrics(makeMetrics(770, 710), {
        ...baseHost,
        cursorX: 100 + 550 + 770,
        leftButtonDown: true,
    });
    assert.equal(afterRightSash.relX, 550 + 3);
    assert.equal(afterRightSash.width, 770 - 6);
});

test('ViewportGeometryTracker locks active sash anchor across rapid back-and-forth dragging until mouse release', () => {
    const tracker = new ViewportGeometryTracker();
    const baseHost: HostClientSnapshot = {
        cursorX: 500,
        cursorY: 300,
        clientLeft: 100,
        clientTop: 40,
        clientWidth: 1800,
        clientHeight: 900,
        leftButtonDown: false,
    };
    tracker.applyOpticalFiducialOffset({ leftMargin: 300, topMargin: 70 }, makeMetrics(1000, 700), baseHost);

    const step1 = tracker.updateOnMetrics(makeMetrics(100, 700), {
        ...baseHost,
        cursorX: 1300,
        leftButtonDown: true,
    });
    assert.equal(step1.relX, 1200 + 3);

    const step2 = tracker.updateOnMetrics(makeMetrics(900, 700), {
        ...baseHost,
        cursorX: 1450,
        leftButtonDown: true,
    });
    assert.equal(step2.relX, 400 + 3);

    const settled = tracker.updateOnMetrics(makeMetrics(850, 700), {
        ...baseHost,
        cursorX: 550,
        leftButtonDown: false,
    });
    assert.equal(settled.relX, 450 + 3);
    assert.equal(settled.width, 850 - 6);
});

test('Native C++ 36-cell random-color optical fiducial decoder handles custom VS Code backgrounds and color rotation', async () => {
    if (!isNativeViewportDockSupported) {
        return;
    }
    const repoRoot = path.resolve(__dirname, '..', '..');
    for (const scenario of [
            // 随机青蓝 vs 亮橙 + 自定义紫色 VS Code 主题背景
            {
                cellW: 3,
                targetX: 88,
                targetY: 16,
                c0: [24, 92, 118] as const,
                c1: [232, 146, 42] as const,
                customBg: [78, 42, 112] as const,
                wallpaperBlend: 0,
            },
            // 4K 200% + 随机洋红 vs 翠绿 + 叠加 45% 自定义半透明壁纸插件混合干扰
            {
                cellW: 6,
                targetX: 204,
                targetY: 28,
                c0: [198, 48, 152] as const,
                c1: [32, 168, 86] as const,
                customBg: [245, 228, 210] as const,
                wallpaperBlend: 0.45,
            },
        ]) {
            const W = 680;
            const H = 80;
            const buf = new Uint8Array(W * H * 4);
            const blendWithBg = (c: readonly [number, number, number], x: number): [number, number, number] => {
                const a = scenario.wallpaperBlend;
                if (a <= 0) {
                    return [c[0], c[1], c[2]];
                }
                // 模拟壁纸水平渐变纹理叠加
                const wave = ((x % 37) - 18) * 1.2;
                const wr = Math.max(0, Math.min(255, scenario.customBg[0] + wave));
                const wg = Math.max(0, Math.min(255, scenario.customBg[1] - wave));
                const wb = scenario.customBg[2];
                return [
                    Math.round(c[0] * (1 - a) + wr * a),
                    Math.round(c[1] * (1 - a) + wg * a),
                    Math.round(c[2] * (1 - a) + wb * a),
                ];
            };
            const setPx = (x: number, y: number, r: number, g: number, b: number) => {
                const idx = (y * W + x) * 4;
                buf[idx] = b;
                buf[idx + 1] = g;
                buf[idx + 2] = r;
                buf[idx + 3] = 255;
            };

            // 填充用户自定义明亮/彩色 VS Code 背景
            for (let y = 0; y < H; y++) {
                for (let x = 0; x < W; x++) {
                    setPx(x, y, scenario.customBg[0], scenario.customBg[1], scenario.customBg[2]);
                }
            }
            // 上方 1px 任意主题边框干扰线
            for (let x = 0; x < W; x++) {
                setPx(x, scenario.targetY - 1, scenario.c1[0], scenario.c1[1], scenario.c1[2]);
            }
            // 绘制 36 格随机色标尺（左 2 格 c0 + 32 格 0xB4D296E1 + 右 2 格 c0）
            for (let dy = 0; dy < 3; dy++) {
                for (let cell = 0; cell < 36; cell++) {
                    const isOne =
                        cell >= 2 &&
                        cell < 34 &&
                        ((FIDUCIAL_PATTERN_32 >>> (31 - (cell - 2))) & 1) === 1;
                    const baseColor = isOne ? scenario.c1 : scenario.c0;
                    for (let dx = 0; dx < scenario.cellW; dx++) {
                        const px = scenario.targetX + cell * scenario.cellW + dx;
                        const mixed = blendWithBg(baseColor, px);
                        setPx(px, scenario.targetY + dy, mixed[0], mixed[1], mixed[2]);
                    }
                }
            }

            const rgb0 = packRgb(scenario.c0[0], scenario.c0[1], scenario.c0[2]);
            const rgb1 = packRgb(scenario.c1[0], scenario.c1[1], scenario.c1[2]);

            // 若颜色完全不匹配（例如被遮挡或极端滤镜反色），解码器必须干净返回 undefined 触发宿主自动换色重试
            const mismatched = await decodeNativeFiducialBgraForTest(
                repoRoot,
                buf,
                W,
                H,
                scenario.cellW,
                rgb1,
                rgb0
            );
            assert.equal(mismatched, undefined);

            // 使用匹配的随机双色精确解码到 36 格 <canvas> 左上角 (0 像素误差)
            const decoded = await decodeNativeFiducialBgraForTest(
                repoRoot,
                buf,
                W,
                H,
                scenario.cellW,
                rgb0,
                rgb1
            );
            assert.deepEqual(decoded, { x: scenario.targetX, y: scenario.targetY });
        }
});

test('原生窗口停靠引擎支持动态转译器与安卓模拟器多目标状态流转及防驱逐协同查询', async (t) => {
    if (!isNativeViewportDockSupported) {
        t.skip('仅在 Windows x64 本机直连宿主下校验原生 DLL 多目标停靠');
        return;
    }
    const repoRoot = path.resolve(__dirname, '..', '..');
    const fakeTranslatorPid = 999991;
    const fakeEmulatorPid = 999992;

    try {
        assert.equal(await isNativeViewportPidDocked(repoRoot, fakeTranslatorPid), false);
        assert.equal(await isNativeViewportPidDocked(repoRoot, fakeEmulatorPid), false);

        assert.equal(
            await setNativeViewportTargetMode(
                repoRoot,
                fakeTranslatorPid,
                NativeViewportDockMode.DockedActive,
                NativeViewportTargetKind.ApkTranslator
            ),
            true
        );
        assert.equal(await isNativeViewportPidDocked(repoRoot, fakeTranslatorPid), true);

        // 切换激活到安卓模拟器时，转译器自动转入 DockedHidden，但二者均处于非 Standalone 停靠接管态
        assert.equal(
            await setNativeViewportTargetMode(
                repoRoot,
                fakeEmulatorPid,
                NativeViewportDockMode.DockedActive,
                NativeViewportTargetKind.AndroidEmulator
            ),
            true
        );
        assert.equal(await isNativeViewportPidDocked(repoRoot, fakeEmulatorPid), true);
        assert.equal(await isNativeViewportPidDocked(repoRoot, fakeTranslatorPid), true);

        // 弹出安卓模拟器为独立窗口后，isPidDocked 立即返回 false 以交还给独立窗口控制器
        assert.equal(
            await setNativeViewportTargetMode(
                repoRoot,
                fakeEmulatorPid,
                NativeViewportDockMode.Standalone,
                NativeViewportTargetKind.AndroidEmulator
            ),
            true
        );
        assert.equal(await isNativeViewportPidDocked(repoRoot, fakeEmulatorPid), false);
        assert.equal(await isNativeViewportPidDocked(repoRoot, fakeTranslatorPid), true);

        await removeNativeViewportGame(repoRoot, fakeTranslatorPid);
        await removeNativeViewportGame(repoRoot, fakeEmulatorPid);
        assert.equal(await isNativeViewportPidDocked(repoRoot, fakeTranslatorPid), false);
    } finally {
        await shutdownNativeViewportDock(repoRoot);
    }
});

test('安卓模拟器原生键盘与输入法桥接状态同步及空闲事件等待优雅超时排空', async () => {
    if (!isNativeViewportDockSupported) {
        return;
    }
    const repoRoot = path.resolve(__dirname, '..', '..');
    try {
        await setEmulatorGameInputStateNative(repoRoot, true, false);
        const idleEvents = await waitEmulatorInputEventsNative(repoRoot, 25);
        assert.deepEqual(idleEvents, []);

        await setEmulatorGameInputStateNative(repoRoot, true, true);
        const editEvents = await waitEmulatorInputEventsNative(repoRoot, 20);
        assert.deepEqual(editEvents, []);

        await setEmulatorGameInputStateNative(repoRoot, false, false);
    } finally {
        await shutdownEmulatorWindowsNative(repoRoot);
    }
});

test('模拟 12 个多实例标签在运行日志与游戏视口窄宽下自动换行排列且内嵌锚点无漂移', () => {
    const repoRoot = path.resolve(__dirname, '..', '..');
    const appCss = fs.readFileSync(path.join(repoRoot, 'webview', 'src', 'App.css'), 'utf8');
    const gvCss = fs.readFileSync(path.join(repoRoot, 'webview', 'src', 'GameViewportApp.css'), 'utf8');

    const logTabsMatch = /\.inline-log-session-tabs\s*\{([^}]*)\}/.exec(appCss);
    assert.ok(logTabsMatch, 'App.css 应定义 .inline-log-session-tabs');
    assert.match(logTabsMatch[1], /flex-wrap:\s*wrap\s*;/);

    const gvBarMatch = /\.gv-bar\s*\{([^}]*)\}/.exec(gvCss);
    assert.ok(gvBarMatch, 'GameViewportApp.css 应定义 .gv-bar');
    assert.match(gvBarMatch[1], /flex-wrap:\s*wrap\s*;/);
    assert.match(gvBarMatch[1], /height:\s*auto\s*;/);

    const gvTabsMatch = /\.gv-tabs\s*\{([^}]*)\}/.exec(gvCss);
    assert.ok(gvTabsMatch, 'GameViewportApp.css 应定义 .gv-tabs');
    assert.match(gvTabsMatch[1], /flex-wrap:\s*wrap\s*;/);

    // 不启动任何真实游戏进程，纯内存模拟 12 个多平台会话标签在 520px 容器宽度下的自动换行排布
    const simulatedTabs = Array.from({ length: 12 }, (_, idx) => ({
        id: `mock-session-${idx + 1}`,
        label: `Minecraft 实例 #${idx + 1}`,
        widthPx: 132 + (idx % 3) * 14,
    }));
    const containerWidth = 520;
    const gapX = 4;
    const gapY = 4;
    const rowHeight = 23;
    const padY = 4;

    let curX = 0;
    let rowIndex = 0;
    for (const tab of simulatedTabs) {
        if (curX > 0 && curX + gapX + tab.widthPx > containerWidth) {
            rowIndex += 1;
            curX = 0;
        }
        const left = curX === 0 ? 0 : curX + gapX;
        assert.ok(left + tab.widthPx <= containerWidth, `标签 ${tab.id} 换行后不应超出容器右边界`);
        curX = left + tab.widthPx;
    }
    const totalRows = rowIndex + 1;
    assert.ok(totalRows >= 3, '12 个模拟标签在 520px 宽度下应自动换行为至少 3 行');

    // 验证游戏视口顶栏从单行 (32px) 自动换行扩展至多行高度时，内嵌锚点纵坐标精确下移且顶边距零漂移
    const tracker = new ViewportGeometryTracker();
    const baseHost: HostClientSnapshot = {
        cursorX: 480,
        cursorY: 320,
        clientLeft: 80,
        clientTop: 40,
        clientWidth: 1600,
        clientHeight: 960,
        leftButtonDown: false,
    };
    const singleRowMetrics = makeMetrics(960, 720, 3, 32, 1);
    tracker.applyOpticalFiducialOffset({ leftMargin: 320, topMargin: 68 }, singleRowMetrics, baseHost);

    const wrappedBarHeight = padY * 2 + totalRows * rowHeight + (totalRows - 1) * gapY;
    const wrappedMetrics = makeMetrics(960, 720, 3, wrappedBarHeight, 1);
    const placement = tracker.updateOnMetrics(wrappedMetrics, baseHost);

    assert.equal(placement.relX, 320 + 3);
    assert.equal(placement.relY, 68 + wrappedBarHeight + 3);
    assert.equal(placement.height, 720 - wrappedBarHeight - 6);
});

test('原生独立弹出窗口标题栏动作队列与后台音频捕获在无效 PID 下安全零阻塞返回', async () => {
    if (!isNativeViewportDockSupported) {
        return;
    }
    const repoRoot = path.resolve(__dirname, '..', '..');
    const { capturePcMinecraftWindowAudio, shutdownPcMinecraftWindowAudio } = await import(
        '../native/pcWindowStream'
    );
    try {
        const actions = await pollNativeViewportActions(repoRoot);
        assert.deepEqual(actions, []);

        const noAudio = await capturePcMinecraftWindowAudio(repoRoot, 999993);
        assert.equal(noAudio, null);
    } finally {
        await shutdownPcMinecraftWindowAudio(repoRoot);
        await shutdownNativeViewportDock(repoRoot);
    }
});

test.after(async () => {
    await dynamicLibraryManager.unloadAll();
});
