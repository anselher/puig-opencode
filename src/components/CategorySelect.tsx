import { useEffect, useRef, useState } from 'react';
import { normalizeCategoryName } from '../utils/categories';

const NEW_VALUE = '__new__';

interface CategorySelectProps {
  value: string;
  options: string[];
  onChange: (value: string) => void;
  id?: string;
  /** Clases del <select> (para respetar el estilo de cada formulario). */
  className?: string;
  /** Clases del <input> de categoría nueva; por defecto las del select. */
  inputClassName?: string;
  disabled?: boolean;
  ariaLabel?: string;
  newOptionLabel?: string;
  placeholder?: string;
}

/**
 * Desplegable único de categorías: lista el catálogo sincronizado de la
 * plataforma y ofrece «＋ Agregar nueva categoría…», que muestra un campo
 * para escribirla y la agrega al valor del formulario. Evita los campos de
 * texto libre para que todas las secciones usen la misma lista.
 */
export function CategorySelect({
  value,
  options,
  onChange,
  id,
  className,
  inputClassName,
  disabled,
  ariaLabel,
  newOptionLabel,
  placeholder,
}: CategorySelectProps) {
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);
  const previousValueRef = useRef(value);
  previousValueRef.current = adding ? previousValueRef.current : value;

  useEffect(() => {
    if (adding) {
      setDraft('');
      // foco en el siguiente frame para que el input ya exista en el DOM
      const t = window.setTimeout(() => inputRef.current?.focus(), 0);
      return () => window.clearTimeout(t);
    }
    return undefined;
  }, [adding]);

  const cleanValue = normalizeCategoryName(value);
  const list = [...options];
  if (cleanValue && !list.some((c) => c.toLowerCase() === cleanValue.toLowerCase())) {
    list.push(cleanValue);
  }

  const commit = (): void => {
    const clean = normalizeCategoryName(draft);
    if (!clean) {
      setAdding(false);
      onChange(previousValueRef.current);
      return;
    }
    const known = list.find((c) => c.toLowerCase() === clean.toLowerCase());
    onChange(known ?? clean);
    setAdding(false);
  };

  const cancel = (): void => {
    setAdding(false);
    setDraft('');
    onChange(previousValueRef.current);
  };

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <select
        id={id}
        value={adding ? NEW_VALUE : value}
        disabled={disabled}
        aria-label={ariaLabel}
        className={className}
        onChange={(e) => {
          const next = e.target.value;
          if (next === NEW_VALUE) {
            previousValueRef.current = value;
            setAdding(true);
            return;
          }
          setAdding(false);
          onChange(next);
        }}
      >
        {!value && <option value="">Sin categoría</option>}
        {list.map((c) => (
          <option key={c} value={c}>
            {c}
          </option>
        ))}
        <option value={NEW_VALUE}>{newOptionLabel ?? '＋ Agregar nueva categoría…'}</option>
      </select>
      {adding && (
        <div className="flex flex-wrap items-center gap-1">
          <input
            ref={inputRef}
            type="text"
            value={draft}
            maxLength={60}
            disabled={disabled}
            placeholder={placeholder ?? 'Nombre de la nueva categoría'}
            aria-label="Nombre de la nueva categoría"
            className={inputClassName ?? className}
            onChange={(e) => {
              const next = e.target.value;
              setDraft(next);
              // Se refleja en el formulario mientras se escribe: si el usuario
              // guarda sin pulsar «Agregar», la categoría nueva igual se guarda.
              onChange(next);
            }}
            onBlur={(e) => {
              if (normalizeCategoryName(e.target.value)) commit();
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                commit();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                cancel();
              }
            }}
          />
          <button
            type="button"
            disabled={disabled || !normalizeCategoryName(draft)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={commit}
            className="shrink-0 rounded-[3px] bg-[#2F6FED] px-2 py-1 text-[10.5px] font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
          >
            Agregar
          </button>
          <button
            type="button"
            disabled={disabled}
            onMouseDown={(e) => e.preventDefault()}
            onClick={cancel}
            className="shrink-0 rounded-[3px] border border-slate-300 px-2 py-1 text-[10.5px] font-semibold text-slate-600 hover:bg-slate-100 dark:border-[#2B374C] dark:text-slate-300 dark:hover:bg-[#1E2736]"
          >
            Cancelar
          </button>
        </div>
      )}
    </div>
  );
}
