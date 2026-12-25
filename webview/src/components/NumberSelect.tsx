import { useEffect, useRef, useState } from 'react';

export interface SelectOptionItem<T extends string | number = number> {
  value: T;
  label: string;
  title?: string;
}

interface Props<T extends string | number = number> {
  id: string;
  value: T;
  options: SelectOptionItem<T>[];
  onChange: (value: T) => void;
  disabled?: boolean;
  title?: string;
  className?: string;
}

export function NumberSelect<T extends string | number = number>({
  id,
  value,
  options,
  onChange,
  disabled = false,
  title,
  className = '',
}: Props<T>): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const selectedIndex = Math.max(
    0,
    options.findIndex((option) => option.value === value),
  );
  const [activeIndex, setActiveIndex] = useState(selectedIndex);

  useEffect(() => {
    if (disabled && open) {
      setOpen(false);
    }
  }, [disabled, open]);

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, []);

  useEffect(() => {
    if (!open) return;
    setActiveIndex(selectedIndex);
    requestAnimationFrame(() => {
      document
        .getElementById(`${id}-option-${selectedIndex}`)
        ?.scrollIntoView({ block: 'nearest' });
    });
  }, [id, open, selectedIndex]);

  const selectOption = (index: number) => {
    if (disabled || !options[index]) return;
    onChange(options[index].value);
    setOpen(false);
    triggerRef.current?.focus();
  };

  const moveActive = (direction: 1 | -1) => {
    if (disabled || options.length === 0) return;
    setActiveIndex((current) => {
      const start = open ? current : selectedIndex;
      return (start + direction + options.length) % options.length;
    });
    setOpen(true);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        moveActive(1);
        break;
      case 'ArrowUp':
        event.preventDefault();
        moveActive(-1);
        break;
      case 'Home':
        event.preventDefault();
        setActiveIndex(0);
        setOpen(true);
        break;
      case 'End':
        event.preventDefault();
        setActiveIndex(options.length - 1);
        setOpen(true);
        break;
      case 'Enter':
      case ' ':
        event.preventDefault();
        if (open) {
          selectOption(activeIndex);
        } else {
          setActiveIndex(selectedIndex);
          setOpen(true);
        }
        break;
      case 'Escape':
        if (open) {
          event.preventDefault();
          setOpen(false);
        }
        break;
    }
  };

  const currentOption = options[selectedIndex];
  const rootCls = `number-select${open ? ' open' : ''}${disabled ? ' is-disabled' : ''}${className ? ` ${className}` : ''}`;

  return (
    <div ref={rootRef} className={rootCls}>
      <button
        ref={triggerRef}
        type="button"
        id={id}
        disabled={disabled}
        className="number-select-trigger"
        title={title ?? currentOption?.title}
        role="combobox"
        aria-expanded={open}
        aria-controls={`${id}-listbox`}
        aria-haspopup="listbox"
        aria-activedescendant={open ? `${id}-option-${activeIndex}` : undefined}
        onClick={(e) => {
          e.stopPropagation();
          if (disabled) return;
          setActiveIndex(selectedIndex);
          setOpen((current) => !current);
        }}
        onKeyDown={handleKeyDown}
      >
        <span>{currentOption?.label ?? ''}</span>
        <span className="codicon codicon-chevron-down" aria-hidden="true" />
      </button>

      {open && !disabled && (
        <div
          id={`${id}-listbox`}
          className="number-select-list"
          role="listbox"
          aria-label={currentOption?.label ?? ''}
        >
          {options.map((option, index) => (
            <div
              key={String(option.value)}
              id={`${id}-option-${index}`}
              className={`number-select-option${index === activeIndex ? ' active' : ''}${option.value === value ? ' selected' : ''}`}
              title={option.title}
              role="option"
              aria-selected={option.value === value}
              onPointerMove={() => setActiveIndex(index)}
              onPointerDown={(event) => event.preventDefault()}
              onClick={(e) => {
                e.stopPropagation();
                selectOption(index);
              }}
            >
              <span>{option.label}</span>
              {option.value === value && (
                <span className="codicon codicon-check" aria-hidden="true" />
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
