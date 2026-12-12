import { integer, type Locale, type Proof } from "../program/events.js";
import { origins } from "../program/intake.js";
import { hash } from "../stream/framing.js";
import type { Board, PublicNotice } from "./boards.js";

/**
 * Offline sign packages are delivered to displays that cannot reach the
 * review service.  A package is a sequence of whole UTF-8 JSON lines: a
 * line is either written completely or moved to the to-do list, so a
 * delivery can never break in the middle of a character, and no approved
 * text is ever replaced by a look-alike draft or another revision's
 * approval (those are held by the board long before packing).
 */
export const OFFLINE_LIMIT = 512 * 1024;

export interface SignLine {
  display: string;
  stop: string;
  from: number;
  to: number;
  requested: Locale;
  language: Locale;
  text: string;
  fallback: boolean;
}

export interface PendingLine {
  display: string;
  requested: Locale;
  language: Locale;
  fallback: boolean;
  needed: number;
}

export interface HeldLine {
  display: string;
  language: Locale | null;
  cause: string;
}

export interface LanguageGroup {
  display: string;
  languages: Locale[];
  fallbacks: Locale[];
  held: HeldLine[];
}

export interface OfflinePackage {
  area: string;
  version: number;
  from: number;
  to: number;
  locales: Locale[];
  simultaneous: Locale[];
  groups: LanguageGroup[];
  limit: number;
  bytes: number;
  lines: SignLine[];
  pending: PendingLine[];
  held: HeldLine[];
  issues: string[];
  witnesses: Proof[];
  digest: string;
}

export function signLine(row: PublicNotice): SignLine {
  return { display: row.display, stop: row.stop, from: row.start, to: row.end,
    requested: row.requested, language: row.language, text: row.text, fallback: row.fallback };
}

export function encodeLine(line: SignLine): Buffer {
  return Buffer.from(JSON.stringify(line) + "\n", "utf-8");
}

function languageGroups(board: Board): { groups: LanguageGroup[]; simultaneous: Locale[] } {
  const approved = new Map<string, Set<Locale>>();
  const fallback = new Map<string, Set<Locale>>();
  const held = new Map<string, HeldLine[]>();
  const names = new Set<string>();
  for (const row of board.notices) {
    names.add(row.display);
    const own = approved.get(row.display) ?? new Set<Locale>();
    const substituted = fallback.get(row.display) ?? new Set<Locale>();
    if (row.fallback) {
      substituted.add(row.requested);
    } else {
      own.add(row.language);
    }
    approved.set(row.display, own);
    fallback.set(row.display, substituted);
  }
  for (const row of board.unavailable) {
    names.add(row.display);
    const list = held.get(row.display) ?? [];
    list.push({ display: row.display, language: row.language, cause: row.cause });
    held.set(row.display, list);
  }
  const groups: LanguageGroup[] = Array.from(names).sort((a, b) => a.localeCompare(b, "en")).map(display => ({
    display,
    languages: Array.from(approved.get(display) ?? []).sort(),
    fallbacks: Array.from(fallback.get(display) ?? []).sort(),
    held: held.get(display) ?? [],
  }));
  const presentable = groups.filter(group => group.languages.length > 0);
  const simultaneous = board.locales.filter(lang => presentable.length > 0
    && presentable.every(group => group.languages.includes(lang)));
  return { groups, simultaneous };
}

export function offlinePackage(board: Board, budget: number = OFFLINE_LIMIT): OfflinePackage {
  integer(budget, 1, OFFLINE_LIMIT, "offline package budget");
  const chunks: Buffer[] = [];
  const lines: SignLine[] = [];
  const pending: PendingLine[] = [];
  const witnesses: Proof[] = [];
  let used = 0;
  for (const row of board.notices) {
    const line = signLine(row);
    const encoded = encodeLine(line);
    if (used + encoded.length > budget) {
      pending.push({ display: row.display, requested: row.requested, language: row.language,
        fallback: row.fallback, needed: encoded.length });
      continue;
    }
    chunks.push(encoded);
    lines.push(line);
    witnesses.push(...row.witnesses);
    used += encoded.length;
  }
  const payload = Buffer.concat(chunks);
  const { groups, simultaneous } = languageGroups(board);
  return {
    area: board.area, version: board.revision, from: board.from, to: board.to,
    locales: board.locales, simultaneous, groups,
    limit: budget, bytes: payload.length, lines, pending,
    held: board.unavailable.map(row => ({ display: row.display, language: row.language, cause: row.cause })),
    issues: board.issues, witnesses: origins(witnesses), digest: hash(payload),
  };
}
