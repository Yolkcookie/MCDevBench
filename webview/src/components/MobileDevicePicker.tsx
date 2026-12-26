import React, { useEffect, useRef, useState } from 'react';
import { I18nText } from '../i18n';
import { NetherLinkStateSnapshot, NlkDeviceSummary } from '../types';
import { formatNlkDeviceRouteLabel } from '../utils/netherlinkDeviceStatus';
import { EmulatorMobileIcon, PowerOffIcon, TranslatorMobileIcon } from './PlatformIcons';

interface Props {
  t: I18nText;
  snapshot: NetherLinkStateSnapshot | null;
  onSelectDevice: (deviceId: string) => void;
  onAddDevice: () => void;
  onStopTranslator?: () => void;
  onStopEmulator?: () => void;
}

function isLivePhase(phase?: string): boolean {
  return (
    phase === 'launching' ||
    phase === 'loading' ||
    phase === 'in_world' ||
    phase === 'reattaching'
  );
}

function pickActiveDevice(snapshot: NetherLinkStateSnapshot | null): NlkDeviceSummary | undefined {
  if (!snapshot || snapshot.devices.length === 0) {
    return undefined;
  }
  const byId = snapshot.devices.find((d) => d.id === snapshot.selectedDeviceId);
  if (byId) {
    return byId;
  }
  return snapshot.devices.find((d) => d.online) ?? snapshot.devices[0];
}

export const MobileDevicePicker: React.FC<Props> = ({
  t,
  snapshot,
  onSelectDevice,
  onAddDevice,
  onStopTranslator,
  onStopEmulator,
}) => {
  const pickerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [isOpen, setIsOpen] = useState(false);

  const devices = snapshot?.devices ?? [];
  const activeDevice = pickActiveDevice(snapshot);

  const trans = snapshot?.apkTranslator;
  const isStoppingTranslator = trans?.busyAction === 'disconnect';
  const isTranslatorRunning = Boolean(
    trans
      ? trans.daemonRunning || trans.online || isStoppingTranslator
      : devices.some((d) => d.isApkTranslator && d.online),
  );

  const emu = snapshot?.builtinEmulator;
  const isStoppingEmulator = Boolean(
    emu && (emu.vmState === 'stopping' || emu.busyAction === 'stop'),
  );
  const isEmulatorRunning = Boolean(
    emu
      ? emu.vmState === 'running' || emu.vmState === 'starting' || isStoppingEmulator
      : devices.some((d) => d.isEmulator && (d.online || d.emulatorRunning)),
  );

  useEffect(() => {
    const handlePointerDown = (event: MouseEvent) => {
      if (!pickerRef.current?.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, []);

  const handleTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'Escape' && isOpen) {
      event.preventDefault();
      setIsOpen(false);
      triggerRef.current?.focus();
    } else if ((event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') && !isOpen) {
      event.preventDefault();
      setIsOpen(true);
    }
  };

  const getDeviceStatusText = (dev: NlkDeviceSummary): string => {
    const route = formatNlkDeviceRouteLabel(dev, snapshot, t);
    const phase = dev.game?.phase ?? 'none';
    if (dev.online && isLivePhase(phase)) {
      return `${route} · ${phase === 'in_world' ? t.netherlinkInWorld : t.netherlinkLoadingWorld}`;
    }
    return route;
  };

  const triggerTitle = activeDevice
    ? `${activeDevice.name} (${getDeviceStatusText(activeDevice)})`
    : t.mobileDevicePlaceholder;

  return (
    <div className="control-group launcher-inline-group">
      <div className={`game-path-picker${isOpen ? ' open' : ''}`} ref={pickerRef}>
        <button
          ref={triggerRef}
          type="button"
          className={`toolbar-select-trigger${isOpen ? ' is-open' : ''}${
            !activeDevice ? ' is-placeholder' : ''
          }`}
          aria-haspopup="listbox"
          aria-expanded={isOpen}
          aria-label={t.mobileDevicePlaceholder}
          title={triggerTitle}
          onClick={() => setIsOpen((prev) => !prev)}
          onKeyDown={handleTriggerKeyDown}
        >
          {activeDevice?.isApkTranslator ? (
            <TranslatorMobileIcon
              className={`toolbar-select-leading-icon${activeDevice.online ? ' is-online' : ''}`}
            />
          ) : activeDevice?.isEmulator ? (
            <EmulatorMobileIcon
              className={`toolbar-select-leading-icon${activeDevice.online ? ' is-online' : ''}`}
            />
          ) : (
            <span
              className={`codicon ${
                activeDevice?.isRemotePc ? 'codicon-device-desktop' : 'codicon-device-mobile'
              } toolbar-select-leading-icon${activeDevice?.online ? ' is-online' : ''}`}
              aria-hidden="true"
            />
          )}
          <span className="toolbar-select-text">
            {activeDevice ? activeDevice.name : t.mobileDevicePlaceholder}
          </span>
          <span className="codicon codicon-chevron-down toolbar-select-chevron" aria-hidden="true" />
        </button>

        {isOpen && (
          <div className="game-path-menu" role="listbox" aria-label={t.mobileDevicePlaceholder}>
            {devices.map((dev) => {
              const selected = activeDevice?.id === dev.id;
              return (
                <button
                  type="button"
                  key={dev.id}
                  role="option"
                  aria-selected={selected}
                  className={`game-path-option${selected ? ' selected' : ''}`}
                  title={`${dev.name} · ${getDeviceStatusText(dev)}`}
                  onClick={() => {
                    onSelectDevice(dev.id);
                    setIsOpen(false);
                  }}
                >
                  {dev.isApkTranslator ? (
                    <TranslatorMobileIcon
                      className={`toolbar-device-option-icon${dev.online ? ' is-online' : ''}`}
                    />
                  ) : dev.isEmulator ? (
                    <EmulatorMobileIcon
                      className={`toolbar-device-option-icon${dev.online ? ' is-online' : ''}`}
                    />
                  ) : (
                    <span
                      className={`codicon ${
                        dev.isRemotePc ? 'codicon-device-desktop' : 'codicon-device-mobile'
                      } toolbar-device-option-icon${dev.online ? ' is-online' : ''}`}
                    />
                  )}
                  <span className="game-path-option-content">
                    <span className="game-path-option-heading">
                      <span className="game-path-option-title">{dev.name}</span>
                    </span>
                    <span className="game-path-option-path">{getDeviceStatusText(dev)}</span>
                  </span>
                </button>
              );
            })}

            {devices.length > 0 && <div className="game-path-divider" role="separator" />}

            <button
              type="button"
              role="option"
              aria-selected={false}
              className="game-path-option is-compact is-action"
              onClick={() => {
                setIsOpen(false);
                onAddDevice();
              }}
            >
              <span className="codicon codicon-add" />
              <span className="game-path-option-content">
                <span className="game-path-option-title">{t.mobileAddDeviceItem}</span>
              </span>
            </button>

            {isTranslatorRunning && onStopTranslator && (
              <button
                type="button"
                role="option"
                aria-selected={false}
                disabled={Boolean(trans?.busyAction)}
                className="game-path-option is-compact is-action is-stop-action"
                onClick={() => {
                  setIsOpen(false);
                  onStopTranslator();
                }}
              >
                {isStoppingTranslator ? (
                  <span className="codicon codicon-loading codicon-modifier-spin" />
                ) : (
                  <PowerOffIcon size={13} className="game-path-power-icon" />
                )}
                <span className="game-path-option-content">
                  <span className="game-path-option-title">{t.apkTranslatorDisableBtn}</span>
                </span>
              </button>
            )}

            {isEmulatorRunning && onStopEmulator && (
              <button
                type="button"
                role="option"
                aria-selected={false}
                disabled={Boolean(emu?.busyAction) || isStoppingEmulator}
                className="game-path-option is-compact is-action is-stop-action"
                onClick={() => {
                  setIsOpen(false);
                  onStopEmulator();
                }}
              >
                {isStoppingEmulator ? (
                  <span className="codicon codicon-loading codicon-modifier-spin" />
                ) : (
                  <PowerOffIcon size={13} className="game-path-power-icon" />
                )}
                <span className="game-path-option-content">
                  <span className="game-path-option-title">{t.builtinEmuStopBtn}</span>
                </span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
