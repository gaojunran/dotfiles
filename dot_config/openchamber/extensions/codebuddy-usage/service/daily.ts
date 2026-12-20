import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

type DailyState = {
  date: string;
  baseline: number;
};

const localDateKey = (now: Date): string => {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const readState = (file: string): DailyState | null => {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.date !== 'string') return null;
    if (typeof record.baseline !== 'number' || !Number.isFinite(record.baseline)) return null;
    return { date: record.date, baseline: record.baseline };
  } catch {
    return null;
  }
};

const writeState = (dataDir: string, file: string, state: DailyState): void => {
  const temporary = path.join(dataDir, `.daily-${randomUUID()}.tmp`);
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, file);
  } catch {
    // Daily tracking is best-effort; a read failure must not break quota display.
  } finally {
    try {
      fs.unlinkSync(temporary);
    } catch {
      // The temporary file was renamed or never created.
    }
  }
};

export const trackDailyUsed = (
  dataDir: string | undefined,
  currentUsed: number,
  now: Date = new Date(),
): number | null => {
  if (!dataDir || !Number.isFinite(currentUsed)) return null;
  const file = path.join(dataDir, 'daily-usage.json');
  const date = localDateKey(now);
  const state = readState(file);
  const baseline = state && state.date === date && currentUsed >= state.baseline
    ? state.baseline
    : currentUsed;
  if (!state || state.date !== date || baseline !== state.baseline) {
    writeState(dataDir, file, { date, baseline });
  }
  return Math.max(0, currentUsed - baseline);
};
