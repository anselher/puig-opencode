export interface ChannelClockParts {
  timeZone: string;
  year: number;
  month: number;
  day: number;
  hours: number;
  minutes: number;
  seconds: number;
  secOfDay: number;
  minOfDay: number;
  clockStr: string; // HH:MM:SS
  shortClockStr: string; // HH:MM
  dateCompact: string; // YYYYMMDD
  dateIso: string; // YYYY-MM-DD
  xmltvOffset: string; // +HHMM / -HHMM
  utcOffsetLabel: string; // UTC-03:00
}

export const CHANNEL_TIMEZONE_PRESETS: Array<{ value: string; label: string }> = [
  { value: 'America/Los_Angeles', label: 'US Pacífico — Los Angeles (UTC-08 / -07)' },
  { value: 'America/New_York', label: 'US Este — New York (UTC-05 / -04)' },
  { value: 'America/Mexico_City', label: 'México — Ciudad de México (UTC-06)' },
  { value: 'America/Bogota', label: 'Colombia — Bogotá (UTC-05)' },
  { value: 'America/Lima', label: 'Perú — Lima (UTC-05)' },
  { value: 'America/Caracas', label: 'Venezuela — Caracas (UTC-04)' },
  { value: 'America/Santiago', label: 'Chile — Santiago (UTC-04 / -03)' },
  { value: 'America/Argentina/Buenos_Aires', label: 'Argentina — Buenos Aires (UTC-03)' },
  { value: 'America/Sao_Paulo', label: 'Brasil — São Paulo (UTC-03)' },
  { value: 'Europe/Madrid', label: 'España — Madrid (UTC+01 / +02)' },
  { value: 'UTC', label: 'Tiempo Universal Coordinado (UTC)' },
];

export function isValidTimeZone(tz: string | undefined | null): tz is string {
  if (!tz || typeof tz !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function detectSystemTimeZone(): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (isValidTimeZone(resolved)) return resolved;
  } catch {
    // fallback
  }
  return 'UTC';
}

function getNumericOffsetMinutes(date: Date, timeZone: string): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);

    const map: Record<string, number> = {};
    for (const p of parts) {
      if (p.type !== 'literal') map[p.type] = Number(p.value);
    }
    const tzAsUtcMs = Date.UTC(
      map.year,
      (map.month || 1) - 1,
      map.day || 1,
      map.hour % 24,
      map.minute || 0,
      map.second || 0
    );
    const roundedUtcMs = Math.floor(date.getTime() / 1000) * 1000;
    return Math.round((tzAsUtcMs - roundedUtcMs) / 60000);
  } catch {
    return -date.getTimezoneOffset();
  }
}

function formatOffsetTokens(offsetMin: number): { xmltvOffset: string; utcOffsetLabel: string } {
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return {
    xmltvOffset: `${sign}${hh}${mm}`,
    utcOffsetLabel: `UTC${sign}${hh}:${mm}`,
  };
}

export function getChannelClockParts(
  requestedTimeZone?: string | null,
  date: Date = new Date()
): ChannelClockParts {
  const timeZone = isValidTimeZone(requestedTimeZone) ? requestedTimeZone.trim() : detectSystemTimeZone();
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);

  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }

  const year = Number(map.year || date.getUTCFullYear());
  const month = Number(map.month || date.getUTCMonth() + 1);
  const day = Number(map.day || date.getUTCDate());
  const rawHour = Number(map.hour || 0);
  const hours = rawHour === 24 ? 0 : rawHour;
  const minutes = Number(map.minute || 0);
  const seconds = Number(map.second || 0);
  const secOfDay = hours * 3600 + minutes * 60 + seconds;
  const minOfDay = Math.floor(secOfDay / 60);

  const hh = String(hours).padStart(2, '0');
  const mi = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  const dateCompact = `${String(year).padStart(4, '0')}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}`;
  const dateIso = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

  const offsetMin = getNumericOffsetMinutes(date, timeZone);
  const { xmltvOffset, utcOffsetLabel } = formatOffsetTokens(offsetMin);

  return {
    timeZone,
    year,
    month,
    day,
    hours,
    minutes,
    seconds,
    secOfDay,
    minOfDay,
    clockStr: `${hh}:${mi}:${ss}`,
    shortClockStr: `${hh}:${mi}`,
    dateCompact,
    dateIso,
    xmltvOffset,
    utcOffsetLabel,
  };
}
