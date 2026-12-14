/**
 * Programa y retira el programa de prueba del fundido por la API (el servidor
 * cachea el estado; escribir los JSON desde otro proceso no le llega).
 *
 *   node scripts/dip-test-api.mjs          # monta el bloque en la próxima franja de 5 min
 *   node scripts/dip-test-api.mjs --clean  # vacía la parrilla
 */
const BASE = process.env.PUIG_URL || 'http://192.168.1.150:3300';
const PASSWORD = process.env.PUIG_ADMIN_PASSWORD;
if (!PASSWORD) {
  console.error('Falta PUIG_ADMIN_PASSWORD en el entorno.');
  process.exit(1);
}
const clean = process.argv.includes('--clean');

const nowSecOfDay = () => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/Caracas',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(new Date());
  const get = (type) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return get('hour') * 3600 + get('minute') * 60 + get('second');
};

let cookie = '';
const request = async (path, options = {}) => {
  const res = await fetch(`${BASE}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: cookie } : {}),
      ...(options.headers ?? {}),
    },
  });
  const setCookie = res.headers.getSetCookie?.() ?? [];
  if (setCookie.length > 0) cookie = setCookie.map((c) => c.split(';')[0]).join('; ');
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // respuesta sin JSON
  }
  if (!res.ok) throw new Error(`${path} → HTTP ${res.status} ${text.slice(0, 200)}`);
  return json;
};

await request('/api/auth/login', { method: 'POST', body: JSON.stringify({ password: PASSWORD }) });

if (clean) {
  await request('/api/grid', { method: 'POST', body: JSON.stringify({ slots: [] }) });
  const onAir = await request('/api/onair');
  console.log(JSON.stringify({ cleaned: true, mode: onAir.mode, clock: onAir.clock }, null, 1));
  process.exit(0);
}

const startMin = Math.ceil((nowSecOfDay() + 120) / 300) * 5;
const hh = String(Math.floor(startMin / 60) % 24).padStart(2, '0');
const mm = String(startMin % 60).padStart(2, '0');

const program = {
  id: 'prog-dip-test',
  title: 'Prueba fundido a negro',
  category: 'Test',
  rating: 'G',
  targetMinutes: 5,
  targetSec: 300,
  notes: 'Temporal: verifica el dip por interrupción.',
  items: [
    {
      id: 'dip-content-a',
      itemType: 'asset',
      assetId: 'asset-d1f220aa',
      title: '5Mas Volumen-1 (entrada)',
      durationSec: 30,
      inSec: 100,
      outSec: 130,
    },
    {
      id: 'dip-pod',
      itemType: 'ad_pod',
      podId: 'pod-45503',
      title: 'Tanda ads 1',
      durationSec: 180,
      fadeMs: 500,
      scteEmitCueOut: true,
      scteEmitCueIn: true,
    },
    {
      id: 'dip-content-b',
      itemType: 'asset',
      assetId: 'asset-d1f220aa',
      title: '5Mas Volumen-1 (salida)',
      durationSec: 90,
      inSec: 400,
      outSec: 484,
    },
  ],
  contentDurationSec: 0,
  fillerDurationSec: 0,
  overflowSec: 0,
  resolutionMode: 'exact',
  updatedAt: new Date().toISOString(),
};

await request('/api/programs', { method: 'POST', body: JSON.stringify(program) });
await request('/api/grid', {
  method: 'POST',
  body: JSON.stringify({
    slots: [
      {
        id: 'slot-dip-test',
        startTime: `${hh}:${mm}`,
        endTime: '',
        startMin,
        endMin: startMin + 5,
        durationMin: 5,
        programId: program.id,
        programTitle: program.title,
        category: program.category,
        rating: program.rating,
        notes: 'Temporal: verifica el dip',
      },
    ],
  }),
});

const onAir = await request('/api/onair');
console.log(
  JSON.stringify(
    {
      now: nowSecOfDay(),
      slot: `${hh}:${mm}`,
      mode: onAir.mode,
      clock: onAir.clock,
      program: onAir.program?.title ?? null,
      transitions: onAir.transitions,
    },
    null,
    1
  )
);
