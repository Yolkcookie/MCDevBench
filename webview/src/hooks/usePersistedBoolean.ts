import { useCallback, useState } from 'react';
import { vscode } from '../vscode';

interface SidebarUiState {
  expandedPanels?: Record<string, boolean>;
  [key: string]: unknown;
}

function readPersistedExpanded(panelKey: string, defaultValue: boolean): boolean {
  try {
    const state = vscode.getState() as SidebarUiState | undefined;
    if (typeof state?.expandedPanels?.[panelKey] === 'boolean') {
      return state.expandedPanels[panelKey];
    }
  } catch {
    // 忽略状态读取异常
  }
  return defaultValue;
}

function writePersistedExpanded(panelKey: string, expanded: boolean): void {
  try {
    const current = (vscode.getState() as SidebarUiState | undefined) ?? {};
    vscode.setState({
      ...current,
      expandedPanels: {
        ...current.expandedPanels,
        [panelKey]: expanded,
      },
    });
  } catch {
    // 忽略状态写入异常
  }
}

/**
 * 将折叠面板的展开/收起状态持久化到 VS Code Webview 状态中
 */
export function usePersistedBoolean(
  panelKey: string,
  defaultValue = false,
): [boolean, (next: boolean | ((prev: boolean) => boolean)) => void] {
  const [value, setValue] = useState<boolean>(() =>
    readPersistedExpanded(panelKey, defaultValue),
  );

  const setPersistedValue = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      setValue((prev) => {
        const resolved = typeof next === 'function' ? next(prev) : next;
        writePersistedExpanded(panelKey, resolved);
        return resolved;
      });
    },
    [panelKey],
  );

  return [value, setPersistedValue];
}
