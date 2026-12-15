import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';

/**
 * Borrador local sincronizado con el estado del servidor.
 *
 * El admin refresca el workspace cada pocos segundos. Si el borrador se
 * reemplazara en cada refresco, cualquier cambio sin guardar (interruptores,
 * campos, listas) volvería solo al valor guardado. Aquí solo se adopta el
 * estado del servidor cuando el borrador está limpio; si el operador tiene
 * cambios pendientes, se conservan y se sigue la nueva base del servidor para
 * poder detectar el próximo cambio externo.
 */
export function useServerDraft<T>(server: T): [T, Dispatch<SetStateAction<T>>] {
  const [draft, setDraft] = useState<T>(server);
  const serverJsonRef = useRef<string>(JSON.stringify(server));

  useEffect(() => {
    const serverJson = JSON.stringify(server);
    const previousServerJson = serverJsonRef.current;
    if (serverJson === previousServerJson) return;
    serverJsonRef.current = serverJson;
    setDraft((current) =>
      JSON.stringify(current) === previousServerJson ? server : current
    );
  }, [server]);

  return [draft, setDraft];
}
