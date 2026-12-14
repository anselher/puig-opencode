import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { LogOut, LockKeyhole } from 'lucide-react';
import App from '../App';

type AuthStatus = 'checking' | 'in' | 'out';

async function readAuth(): Promise<boolean> {
  try {
    const res = await fetch('/api/auth/me', { cache: 'no-store' });
    if (!res.ok) return false;
    const data = (await res.json()) as { authenticated?: boolean };
    return data.authenticated === true;
  } catch {
    return false;
  }
}

export function AdminRoot() {
  const [status, setStatus] = useState<AuthStatus>('checking');

  useEffect(() => {
    void readAuth().then((ok) => setStatus(ok ? 'in' : 'out'));
  }, []);

  if (status === 'checking') {
    return (
      <div className="flex h-dvh items-center justify-center bg-[#090C11] text-sm text-slate-400">
        Comprobando sesión…
      </div>
    );
  }

  if (status === 'out') {
    return (
      <LoginScreen
        onSuccess={() => {
          setStatus('in');
        }}
      />
    );
  }

  return (
    <>
      <App />
      <button
        type="button"
        onClick={async () => {
          await fetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
          setStatus('out');
        }}
        className="fixed bottom-2 left-2 z-50 flex items-center gap-1 rounded border border-slate-400/40 bg-white/90 px-2 py-1 text-[11px] font-semibold text-slate-600 shadow hover:bg-white dark:border-slate-600 dark:bg-[#10151E]/90 dark:text-slate-300"
        title="Cerrar sesión de administrador"
      >
        <LogOut className="h-3 w-3" />
        Salir
      </button>
    </>
  );
}

function LoginScreen({ onSuccess }: { onSuccess: () => void }) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setError(data.error || 'No se pudo iniciar sesión.');
        return;
      }
      onSuccess();
    } catch {
      setError('Sin conexión con el servidor.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-dvh items-center justify-center bg-[#090C11] px-4">
      <form
        onSubmit={submit}
        className="w-full max-w-sm rounded-lg border border-white/10 bg-[#10151E] p-6 shadow-2xl"
      >
        <div className="mb-5 flex items-center gap-2">
          <span className="rounded bg-emerald-500/15 p-2 text-emerald-300">
            <LockKeyhole className="h-4 w-4" />
          </span>
          <div>
            <h1 className="font-display text-sm font-bold text-slate-100">PUIG — Admin</h1>
            <p className="text-[11px] text-slate-400">Acceso restringido al playout</p>
          </div>
        </div>

        <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-slate-400">
          Contraseña
        </label>
        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoFocus
          autoComplete="current-password"
          className="mb-3 w-full rounded border border-white/15 bg-[#070B11] px-3 py-2 text-sm text-slate-100 outline-none focus:border-emerald-400/70"
        />

        {error && (
          <p className="mb-3 rounded border border-red-500/40 bg-red-500/10 px-2 py-1.5 text-[11px] text-red-200">
            {error}
          </p>
        )}

        <button
          type="submit"
          disabled={busy || !password}
          className="w-full rounded bg-emerald-500 px-3 py-2 text-sm font-bold text-emerald-950 hover:bg-emerald-400 disabled:opacity-50"
        >
          {busy ? 'Entrando…' : 'Entrar'}
        </button>
        <p className="mt-3 text-[10.5px] leading-relaxed text-slate-500">
          La contraseña se configura con <code className="text-slate-400">PUIG_ADMIN_PASSWORD</code>.
          Si no está definida, se genera en{' '}
          <code className="text-slate-400">lab/admin-password.txt</code> del servidor.
        </p>
      </form>
    </div>
  );
}
