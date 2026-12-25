import React, { useId } from 'react';

interface IconProps {
  className?: string;
  size?: number | string;
}

/**
 * 安卓模拟器专属图标：
 * 1:1 保留官方 Codicon `device-mobile` 手机外框与底部横线，
 * 并在右下角通过镂空遮罩嵌入一枚尺寸更大、轮齿清晰分明的齿轮。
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
          <rect x="-2" y="-2" width="20" height="20" fill="#ffffff" />
          <circle cx="12.75" cy="12.55" r="3.65" fill="#000000" />
        </mask>
      </defs>
      {/* 手机外框与底部 Home 横线（横线完整避开遮罩区） */}
      <g mask={`url(#${maskId})`}>
        <path
          fillRule="evenodd"
          clipRule="evenodd"
          d="M4.5 1h8l.5.5v13l-.5.5h-8l-.5-.5v-13l.5-.5zM5 14h7V2H5v12zm2.1-2h2v1h-2v-1z"
        />
      </g>
      {/* 右下角放大版 6 齿清晰齿轮 */}
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M12.12 10.42L12.09 9.44L13.41 9.44L13.38 10.42A2.22 2.22 0 0 1 14.27 10.94L15.11 10.42L15.77 11.57L14.91 12.04A2.22 2.22 0 0 1 14.91 13.06L15.77 13.53L15.11 14.68L14.27 14.16A2.22 2.22 0 0 1 13.38 14.68L13.41 15.66L12.09 15.66L12.12 14.68A2.22 2.22 0 0 1 11.23 14.16L10.39 14.68L9.73 13.53L10.59 13.06A2.22 2.22 0 0 1 10.59 12.04L9.73 11.57L10.39 10.42L11.23 10.94A2.22 2.22 0 0 1 12.12 10.42ZM12.75 11.47a1.08 1.08 0 1 0 0 2.16a1.08 1.08 0 1 0 0-2.16z"
      />
    </svg>
  );
};
