import React, { useId } from 'react';

interface IconProps {
  className?: string;
  size?: number | string;
}

/**
 * 安卓模拟器专属图标：
 * 保留 Codicon `device-mobile` 手机外框与底部横线，
 * 并在右下角通过镂空遮罩嵌入大尺寸 6 齿清晰齿轮，小字号下依然醒目易辨。
 */
export const EmulatorMobileIcon: React.FC<IconProps> = ({ className, size = '1em' }) => {
  const maskId = useId();
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
      style={{
        display: 'inline-block',
        verticalAlign: 'middle',
        flexShrink: 0,
        overflow: 'visible',
      }}
    >
      <defs>
        <mask id={maskId}>
          <rect x="-3" y="-3" width="22" height="22" fill="#ffffff" />
          <circle cx="12.2" cy="11.95" r="4.9" fill="#000000" />
        </mask>
      </defs>
      {/* 手机外框与底部 Home 横线（横线完整避开右下角遮罩区） */}
      <g mask={`url(#${maskId})`}>
        <path
          fillRule="evenodd"
          clipRule="evenodd"
          d="M4 1h8l.5.5v13l-.5.5H4l-.5-.5v-13L4 1zm.5 13h7V2h-7v12zm1.6-2h1.7v1H6.1v-1z"
        />
      </g>
      {/* 右下角大尺寸 6 齿清晰齿轮 */}
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M11.44 9.10L11.35 7.79L13.05 7.79L12.96 9.10A2.95 2.95 0 0 1 14.29 9.86L15.38 9.13L16.23 10.60L15.05 11.19A2.95 2.95 0 0 1 15.05 12.71L16.23 13.30L15.38 14.77L14.29 14.04A2.95 2.95 0 0 1 12.96 14.80L13.05 16.11L11.35 16.11L11.44 14.80A2.95 2.95 0 0 1 10.11 14.04L9.02 14.77L8.17 13.30L9.35 12.71A2.95 2.95 0 0 1 9.35 11.19L8.17 10.60L9.02 9.13L10.11 9.86A2.95 2.95 0 0 1 11.44 9.10ZM12.20 10.53a1.42 1.42 0 1 0 0 2.84a1.42 1.42 0 1 0 0-2.84z"
      />
    </svg>
  );
};

const TRANSLATOR_BOLT_PATH =
  'M13.55 6.85L9.15 12.05H12.05L11.15 16.45L16.15 10.95H13.10L13.55 6.85Z';

/**
 * APK 动态转译器专属图标：
 * 保留 Codicon `device-mobile` 手机外框与底部横线，
 * 并在右下角通过贴合轮廓的镂空遮罩嵌入大尺寸闪电角标，直观区分于真机与安卓模拟器。
 */
export const TranslatorMobileIcon: React.FC<IconProps> = ({ className, size = '1em' }) => {
  const maskId = useId();
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
      style={{
        display: 'inline-block',
        verticalAlign: 'middle',
        flexShrink: 0,
        overflow: 'visible',
      }}
    >
      <defs>
        <mask id={maskId}>
          <rect x="-3" y="-3" width="22" height="22" fill="#ffffff" />
          <path
            d={TRANSLATOR_BOLT_PATH}
            fill="#000000"
            stroke="#000000"
            strokeWidth="2.15"
            strokeLinejoin="round"
          />
        </mask>
      </defs>
      {/* 手机外框与底部 Home 横线 */}
      <g mask={`url(#${maskId})`}>
        <path
          fillRule="evenodd"
          clipRule="evenodd"
          d="M4 1h8l.5.5v13l-.5.5H4l-.5-.5v-13L4 1zm.5 13h7V2h-7v12zm1.6-2h1.9v1H6.1v-1z"
        />
      </g>
      {/* 右下角大尺寸闪电动态转译角标 */}
      <path d={TRANSLATOR_BOLT_PATH} />
    </svg>
  );
};

/**
 * 标准关机电源图标（Codicon 线宽对齐）：用于停止模拟器与停止转译器按钮。
 */
export const PowerOffIcon: React.FC<IconProps> = ({ className, size = 12 }) => (
  <svg
    className={className}
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="none"
    aria-hidden="true"
    style={{
      display: 'inline-block',
      verticalAlign: 'middle',
      flexShrink: 0,
    }}
  >
    <path
      d="M11.31 4.81A5.15 5.15 0 1 1 4.69 4.81"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
    />
    <line
      x1="8"
      y1="2.1"
      x2="8"
      y2="8.2"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
    />
  </svg>
);

/**
 * 标准等轴测饱满立体立方体包裹图标（替代原版过于扁矮的 codicon-package）：
 * 用于「导出连接器 APK 文件」与「安装连接器」按钮。
 */
export const PackageCubeIcon: React.FC<IconProps> = ({ className, size = 12 }) => (
  <svg
    className={className}
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="none"
    aria-hidden="true"
    style={{
      display: 'inline-block',
      verticalAlign: 'middle',
      flexShrink: 0,
    }}
  >
    <path
      d="M8 2.1L13.4 5.05V10.95L8 13.9L2.6 10.95V5.05L8 2.1Z"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinejoin="round"
    />
    <path
      d="M2.6 5.05L8 8L13.4 5.05M8 8V13.9M5.3 3.58L10.7 6.52"
      stroke="currentColor"
      strokeWidth="1.15"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/**
 * 紧凑型 2x3 六圆点拖拽排序手柄图标：置于设备列表项最左侧，提示可按住上下拖动排序。
 */
export const DragGripIcon: React.FC<IconProps> = ({ className }) => (
  <svg
    className={className}
    width="8"
    height="14"
    viewBox="0 0 8 14"
    fill="currentColor"
    aria-hidden="true"
    style={{
      display: 'inline-block',
      verticalAlign: 'middle',
      flexShrink: 0,
    }}
  >
    <circle cx="2.2" cy="3" r="1.05" />
    <circle cx="5.8" cy="3" r="1.05" />
    <circle cx="2.2" cy="7" r="1.05" />
    <circle cx="5.8" cy="7" r="1.05" />
    <circle cx="2.2" cy="11" r="1.05" />
    <circle cx="5.8" cy="11" r="1.05" />
  </svg>
);
