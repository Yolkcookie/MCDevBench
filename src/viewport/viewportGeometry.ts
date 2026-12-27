/**
 * VS Code 内嵌游戏视口标签页几何定位求解器（纯函数/无依赖，便于全场景单元测试）。
 *
 * 设计原则：
 * 1. 彻底零鼠标移动依赖：绝不根据鼠标指针移动（pointermove / pointerenter）动态修改窗口坐标，杜绝鼠标晃动导致画面跟着乱跳；
 * 2. 光学标尺精确真值优先：由原生 C++ 解码视口顶边 3px 保护带内的 32-bit 微对比度隐形标尺 (0xB4D296E1)，
 *    直接测得 Webview 在宿主客户区内的 0 像素误差真实偏移 (leftMargin, topMargin)，天然适配任意左右双侧边栏、多栏分屏编辑器与底部终端面板；
 * 3. 刚体边距守恒兜底：若标尺被外部软件置顶窗口临时遮挡，基于上一次已锁定的真实四边距按客户区与 Webview 宽高差守恒推算。
 */

export interface ViewportPhysicalMetrics {
    /** 锚点相对于 Webview 左上角的物理像素 X 偏移 */
    readonly anchorLeft: number;
    /** 锚点相对于 Webview 左上角的物理像素 Y 偏移 */
    readonly anchorTop: number;
    /** 锚点物理像素宽度 */
    readonly anchorWidth: number;
    /** 锚点物理像素高度 */
    readonly anchorHeight: number;
    /** Webview 整体物理像素宽度 */
    readonly webviewWidth: number;
    /** Webview 整体物理像素高度 */
    readonly webviewHeight: number;
    /** 当前 Webview CSS -> 物理像素倍率（devicePixelRatio） */
    readonly dpr: number;
    /** 顶边光学标尺当前是否处于可见待检测态 */
    readonly fiducialVisible?: boolean;
    /** 顶边光学标尺代数序号（防止并发异步消息乱序重开已隐藏的标尺） */
    readonly fiducialEpoch?: number;
    /** 顶边光学标尺相对于 Webview 左上角的物理像素 X 偏移 */
    readonly fiducialLeft?: number;
    /** 顶边光学标尺相对于 Webview 左上角的物理像素 Y 偏移 */
    readonly fiducialTop?: number;
    /** 顶边光学标尺每 bit 的物理像素宽度 */
    readonly fiducialCellPhysW?: number;
    /** 顶边光学标尺 bit=0 随机色 (0xRRGGBB) */
    readonly fiducialRgb0?: number;
    /** 顶边光学标尺 bit=1 随机色 (0xRRGGBB) */
    readonly fiducialRgb1?: number;
}

export interface HostClientSnapshot {
    readonly cursorX: number;
    readonly cursorY: number;
    readonly clientLeft: number;
    readonly clientTop: number;
    readonly clientWidth: number;
    readonly clientHeight: number;
    readonly leftButtonDown: boolean;
}

export interface ResolvedNativeAnchorPlacement {
    /** 锚点相对于宿主窗口客户区左上角的物理像素 X 偏移 */
    readonly relX: number;
    /** 锚点相对于宿主窗口客户区左上角的物理像素 Y 偏移 */
    readonly relY: number;
    /** 锚点物理像素宽度 */
    readonly width: number;
    /** 锚点物理像素高度 */
    readonly height: number;
    /** 是否尚未获得有效客户区快照而需回退到 C++ 兜底推算 */
    readonly useFallbackGeometry: boolean;
}

export interface TrackedClientMargins {
    readonly leftMargin: number;
    readonly rightMargin: number;
    readonly topMargin: number;
    readonly bottomMargin: number;
    readonly clientWidth: number;
    readonly clientHeight: number;
    readonly webviewWidth: number;
    readonly webviewHeight: number;
    readonly calibrated: boolean;
}

function clamp(value: number, min: number, max: number): number {
    if (max < min) {
        return min;
    }
    return Math.min(max, Math.max(min, value));
}

/**
 * 在光学标尺首次扫描命中前的确定性初始四边距推算（不猜测双侧边栏宽度，避免在大屏宽侧边栏下向左误偏）：
 * - 水平默认贴合宿主客户区右侧（leftMargin = clientW - webviewW）；
 * - 垂直若下方开着底部终端面板导致垂直余量超过常规标题栏+标签栏高度，则锚定在顶部标签栏下方。
 */
export function estimateInitialClientMargins(
    metrics: ViewportPhysicalMetrics,
    host: HostClientSnapshot
): TrackedClientMargins {
    const dpr = metrics.dpr > 0.25 ? metrics.dpr : 1;
    const wvW = Math.max(1, metrics.webviewWidth);
    const wvH = Math.max(1, metrics.webviewHeight);
    const totalHorizMargin = Math.max(0, host.clientWidth - wvW);
    const totalVertMargin = Math.max(0, host.clientHeight - wvH);

    const statusBarH = Math.round(22 * dpr);
    const minHeaderH = Math.round(35 * dpr);
    const standardHeaderH = Math.round(70 * dpr);
    const maxHeaderWithoutBottomPanel = Math.round(118 * dpr);

    const inferredTopIfNoBottomPanel = Math.max(minHeaderH, totalVertMargin - statusBarH);
    const topMargin = clamp(
        inferredTopIfNoBottomPanel <= maxHeaderWithoutBottomPanel
            ? inferredTopIfNoBottomPanel
            : Math.min(standardHeaderH, totalVertMargin),
        0,
        totalVertMargin
    );
    const bottomMargin = Math.max(0, totalVertMargin - topMargin);

    return {
        leftMargin: totalHorizMargin,
        rightMargin: 0,
        topMargin,
        bottomMargin,
        clientWidth: host.clientWidth,
        clientHeight: host.clientHeight,
        webviewWidth: wvW,
        webviewHeight: wvH,
        calibrated: false,
    };
}

export type HorizontalResizeAnchor = 'left_fixed' | 'right_fixed';
export type VerticalResizeAnchor = 'top_fixed' | 'bottom_fixed';

/**
 * 当光学标尺因外部置顶窗口遮挡暂未扫中时，基于上一次已记录的四边距在窗口或分割线尺寸变化后执行刚体守恒更新。
 */
export function reconcileClientMarginsOnResize(
    prev: TrackedClientMargins,
    metrics: ViewportPhysicalMetrics,
    host: HostClientSnapshot,
    lockedHorizAnchor?: HorizontalResizeAnchor | null,
    lockedVertAnchor?: VerticalResizeAnchor | null
): TrackedClientMargins {
    const dpr = metrics.dpr > 0.25 ? metrics.dpr : 1;
    const wvW = Math.max(1, metrics.webviewWidth);
    const wvH = Math.max(1, metrics.webviewHeight);
    const totalHoriz = Math.max(0, host.clientWidth - wvW);
    const totalVert = Math.max(0, host.clientHeight - wvH);

    const dClientW = host.clientWidth - prev.clientWidth;
    const dClientH = host.clientHeight - prev.clientHeight;
    const dWvW = wvW - prev.webviewWidth;
    const dWvH = wvH - prev.webviewHeight;

    let nextLeft = prev.leftMargin;
    if (Math.abs(dClientW) <= 2) {
        if (Math.abs(dWvW) > 0) {
            if (lockedHorizAnchor === 'right_fixed') {
                nextLeft = totalHoriz - prev.rightMargin;
            } else if (lockedHorizAnchor === 'left_fixed') {
                nextLeft = prev.leftMargin;
            } else {
                const candidateLeftSashX = host.clientLeft + clamp(totalHoriz - prev.rightMargin, 0, totalHoriz);
                const candidateRightSashX = host.clientLeft + prev.leftMargin + wvW;
                const distToLeftSash = Math.abs(host.cursorX - candidateLeftSashX);
                const distToRightSash = Math.abs(host.cursorX - candidateRightSashX);

                if (host.leftButtonDown) {
                    nextLeft = distToLeftSash <= distToRightSash ? totalHoriz - prev.rightMargin : prev.leftMargin;
                } else if (prev.rightMargin <= 4) {
                    nextLeft = totalHoriz;
                } else if (prev.leftMargin <= Math.round(56 * dpr) && dWvW < 0 && distToRightSash < distToLeftSash) {
                    nextLeft = prev.leftMargin;
                } else if (distToLeftSash <= distToRightSash) {
                    nextLeft = totalHoriz - prev.rightMargin;
                } else {
                    nextLeft = prev.leftMargin;
                }
            }
        }
    } else {
        if (Math.abs(dWvW - dClientW) <= 6) {
            nextLeft = prev.leftMargin;
        } else if (prev.rightMargin <= 4) {
            nextLeft = totalHoriz;
        } else if (prev.leftMargin <= Math.round(56 * dpr)) {
            nextLeft = prev.leftMargin;
        } else {
            const prevTotalMargin = Math.max(1, prev.leftMargin + prev.rightMargin);
            nextLeft = Math.round(totalHoriz * (prev.leftMargin / prevTotalMargin));
        }
    }
    nextLeft = clamp(nextLeft, 0, totalHoriz);
    const nextRight = Math.max(0, totalHoriz - nextLeft);

    let nextTop = prev.topMargin;
    if (Math.abs(dClientH) <= 2) {
        if (Math.abs(dWvH) > 0) {
            if (lockedVertAnchor === 'bottom_fixed') {
                nextTop = totalVert - prev.bottomMargin;
            } else if (lockedVertAnchor === 'top_fixed') {
                nextTop = prev.topMargin;
            } else {
                const candidateTopSashY = host.clientTop + clamp(totalVert - prev.bottomMargin, 0, totalVert);
                const candidateBottomSashY = host.clientTop + prev.topMargin + wvH;
                if (
                    host.leftButtonDown &&
                    Math.abs(host.cursorY - candidateTopSashY) < Math.abs(host.cursorY - candidateBottomSashY)
                ) {
                    nextTop = totalVert - prev.bottomMargin;
                } else {
                    nextTop = prev.topMargin;
                }
            }
        }
    } else {
        if (Math.abs(dWvH - dClientH) <= 6 || prev.topMargin <= Math.round(118 * dpr)) {
            nextTop = prev.topMargin;
        } else if (prev.bottomMargin <= Math.round(32 * dpr)) {
            nextTop = totalVert - prev.bottomMargin;
        } else {
            const prevTotalVertMargin = Math.max(1, prev.topMargin + prev.bottomMargin);
            nextTop = Math.round(totalVert * (prev.topMargin / prevTotalVertMargin));
        }
    }
    nextTop = clamp(nextTop, 0, totalVert);
    const nextBottom = Math.max(0, totalVert - nextTop);

    return {
        leftMargin: nextLeft,
        rightMargin: nextRight,
        topMargin: nextTop,
        bottomMargin: nextBottom,
        clientWidth: host.clientWidth,
        clientHeight: host.clientHeight,
        webviewWidth: wvW,
        webviewHeight: wvH,
        calibrated: prev.calibrated,
    };
}

/**
 * Stateful 几何追踪器，由 GameViewportPanel 持有管理当前内嵌标签页生命周期内的精确位置状态。
 */
export class ViewportGeometryTracker {
    private margins?: TrackedClientMargins;
    private lockedHorizAnchor: HorizontalResizeAnchor | null = null;
    private lockedVertAnchor: VerticalResizeAnchor | null = null;

    public get isCalibrated(): boolean {
        return Boolean(this.margins?.calibrated);
    }

    public reset(): void {
        this.margins = undefined;
        this.lockedHorizAnchor = null;
        this.lockedVertAnchor = null;
    }

    /**
     * 写入由原生 C++ 32-bit 光学标尺直接测得的 Webview 左上角精确客户区偏移（0 像素误差）。
     */
    public applyOpticalFiducialOffset(
        fiducialOffset: { readonly leftMargin: number; readonly topMargin: number },
        metrics: ViewportPhysicalMetrics,
        host: HostClientSnapshot
    ): boolean {
        if (
            host.clientWidth <= 64 ||
            host.clientHeight <= 64 ||
            fiducialOffset.leftMargin < -24 ||
            fiducialOffset.leftMargin > host.clientWidth ||
            fiducialOffset.topMargin < -16 ||
            fiducialOffset.topMargin > host.clientHeight
        ) {
            return false;
        }
        const wvW = Math.max(1, metrics.webviewWidth);
        const wvH = Math.max(1, metrics.webviewHeight);
        const totalHoriz = Math.max(0, host.clientWidth - wvW);
        const totalVert = Math.max(0, host.clientHeight - wvH);
        const leftMargin = clamp(fiducialOffset.leftMargin, 0, Math.max(totalHoriz, fiducialOffset.leftMargin));
        const topMargin = clamp(fiducialOffset.topMargin, 0, Math.max(totalVert, fiducialOffset.topMargin));
        const next: TrackedClientMargins = {
            leftMargin,
            rightMargin: Math.max(0, host.clientWidth - leftMargin - wvW),
            topMargin,
            bottomMargin: Math.max(0, host.clientHeight - topMargin - wvH),
            clientWidth: host.clientWidth,
            clientHeight: host.clientHeight,
            webviewWidth: wvW,
            webviewHeight: wvH,
            calibrated: true,
        };
        const prev = this.margins;
        this.margins = next;
        return (
            !prev ||
            !prev.calibrated ||
            prev.leftMargin !== next.leftMargin ||
            prev.topMargin !== next.topMargin ||
            prev.webviewWidth !== next.webviewWidth ||
            prev.webviewHeight !== next.webviewHeight
        );
    }

    public updateOnMetrics(
        metrics: ViewportPhysicalMetrics,
        host: HostClientSnapshot | undefined
    ): ResolvedNativeAnchorPlacement {
        if (!host || host.clientWidth <= 64 || host.clientHeight <= 64) {
            return {
                relX: metrics.anchorLeft,
                relY: metrics.anchorTop,
                width: metrics.anchorWidth,
                height: metrics.anchorHeight,
                useFallbackGeometry: true,
            };
        }

        if (!host.leftButtonDown) {
            this.lockedHorizAnchor = null;
            this.lockedVertAnchor = null;
        }

        if (!this.margins) {
            this.margins = estimateInitialClientMargins(metrics, host);
        } else {
            if (host.leftButtonDown && Math.abs(host.clientWidth - this.margins.clientWidth) <= 2) {
                if (!this.lockedHorizAnchor && Math.abs(metrics.webviewWidth - this.margins.webviewWidth) > 0) {
                    const totalHoriz = Math.max(0, host.clientWidth - Math.max(1, metrics.webviewWidth));
                    const candidateLeftSashX =
                        host.clientLeft + clamp(totalHoriz - this.margins.rightMargin, 0, totalHoriz);
                    const candidateRightSashX =
                        host.clientLeft + this.margins.leftMargin + Math.max(1, metrics.webviewWidth);
                    this.lockedHorizAnchor =
                        Math.abs(host.cursorX - candidateLeftSashX) <= Math.abs(host.cursorX - candidateRightSashX)
                            ? 'right_fixed'
                            : 'left_fixed';
                }
            }
            if (host.leftButtonDown && Math.abs(host.clientHeight - this.margins.clientHeight) <= 2) {
                if (!this.lockedVertAnchor && Math.abs(metrics.webviewHeight - this.margins.webviewHeight) > 0) {
                    const totalVert = Math.max(0, host.clientHeight - Math.max(1, metrics.webviewHeight));
                    const candidateTopSashY =
                        host.clientTop + clamp(totalVert - this.margins.bottomMargin, 0, totalVert);
                    const candidateBottomSashY =
                        host.clientTop + this.margins.topMargin + Math.max(1, metrics.webviewHeight);
                    this.lockedVertAnchor =
                        Math.abs(host.cursorY - candidateTopSashY) < Math.abs(host.cursorY - candidateBottomSashY)
                            ? 'bottom_fixed'
                            : 'top_fixed';
                }
            }
            this.margins = reconcileClientMarginsOnResize(
                this.margins,
                metrics,
                host,
                this.lockedHorizAnchor,
                this.lockedVertAnchor
            );
        }

        return {
            relX: this.margins.leftMargin + metrics.anchorLeft,
            relY: this.margins.topMargin + metrics.anchorTop,
            width: metrics.anchorWidth,
            height: metrics.anchorHeight,
            useFallbackGeometry: false,
        };
    }
}
