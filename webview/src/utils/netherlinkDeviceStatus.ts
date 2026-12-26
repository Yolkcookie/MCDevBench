import { I18nText } from '../i18n';
import { NetherLinkStateSnapshot, NlkDeviceSummary } from '../types';

/**
 * 格式化跨端设备的在线连接方式或精细离线原因：
 * - 转译器未上线 -> “转译器未启动”
 * - 安卓模拟器未开机 -> “模拟器未启动”
 * - 安卓模拟器已开机但连接器未上线 -> “连接器未启动”
 * - 真机或远程 PC 离线 -> “设备离线”
 */
export function formatNlkDeviceRouteLabel(
  dev: NlkDeviceSummary,
  snapshot: NetherLinkStateSnapshot | null | undefined,
  t: I18nText,
): string {
  if (dev.online) {
    if (dev.isApkTranslator) {
      return t.netherlinkOnlineTranslator;
    }
    if (dev.isEmulator) {
      return t.netherlinkOnlineEmulator;
    }
    if (dev.route === 'usb') {
      return t.netherlinkOnlineUsb;
    }
    if (dev.route === 'remote') {
      return t.netherlinkOnlineRemote;
    }
    return t.netherlinkOnlineLan;
  }

  if (dev.isApkTranslator) {
    return t.netherlinkTranslatorNotStarted;
  }

  if (dev.isEmulator) {
    const isEmuVmRunning =
      dev.emulatorRunning !== undefined
        ? dev.emulatorRunning
        : snapshot?.builtinEmulator?.vmState === 'running';
    return isEmuVmRunning
      ? t.netherlinkConnectorNotStarted
      : t.netherlinkEmulatorNotStarted;
  }

  return t.netherlinkOffline;
}
