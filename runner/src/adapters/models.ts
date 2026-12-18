// What the vendors' programs last said about their models, kept on disk (<stateDir>/models.json):
// the last good list per provider, which exact model each "follows the newest" entry meant, and
// when each model was first seen (for the 14-day "new" mark). No model names live in our code.
import fs from 'node:fs';
import path from 'node:path';
import type { ModelInfo, ProviderId } from '../contract.ts';

export const NEW_FOR_MS = 14 * 24 * 3600 * 1000;

export interface ModelList {
  models: ModelInfo[];
  defaultModel: string | null;
  aliases: Record<string, string>;   // "auto", "opus", ... -> the exact model id it means right now
  at: number;                        // when the vendor said so (ms)
}
interface Entry { last: ModelList | null; firstSeen: Record<string, number>; listed: boolean }

export interface ModelBook {
  // A fresh list from the vendor: marks new models, keeps it as the last good one, returns it.
  // An empty list (the program could not be asked) returns the last good list instead, if any.
  record(p: ProviderId, models: ModelInfo[], defaultModel: string | null, aliases: Record<string, string>): ModelList | null;
  last(p: ProviderId): ModelList | null;
}

export function modelBook(file: string | null, now: () => number = Date.now): ModelBook {
  let data: Record<string, Entry> = {};
  if (file) { try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { data = {}; } }
  const save = () => {
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch { /* the list still works from memory */ }
  };
  return {
    record(p, models, defaultModel, aliases) {
      const e: Entry = data[p] ?? { last: null, firstSeen: {}, listed: false };
      if (!models.length) return e.last;
      const t = now();
      for (const m of models) if (m.resolves === null && !(m.id in e.firstSeen)) e.firstSeen[m.id] = e.listed ? t : 0; // 0: there from the start
      const marked = models.map(m => ({ ...m, isNew: m.resolves === null && (e.firstSeen[m.id] ?? 0) > 0 && t - e.firstSeen[m.id] < NEW_FOR_MS }));
      e.last = { models: marked, defaultModel, aliases, at: t };
      e.listed = true;
      data[p] = e;
      save();
      return e.last;
    },
    last(p) { return data[p]?.last ?? null; },
  };
}

// The exact model a turn should use, and a note when the asked-for model is gone.
export function chooseModel(list: ModelList | null, asked: string, label: string): { model: string; exact: string | null; note: string | null } {
  if (!list) return { model: asked, exact: null, note: null };          // nothing known yet: the program decides
  if (asked in list.aliases) return { model: list.aliases[asked], exact: list.aliases[asked], note: null }; // auto and families: resolved when the turn starts
  if (list.models.some(m => m.id === asked)) return { model: asked, exact: asked, note: null };
  const rec = list.aliases.auto ?? list.defaultModel;
  if (!rec) return { model: asked, exact: null, note: null };
  const recLabel = list.models.find(m => m.id === rec)?.label ?? rec;
  return { model: rec, exact: rec, note: `${asked} is no longer offered by ${label}. This conversation now uses ${label}'s recommended model, ${recLabel}.` };
}
