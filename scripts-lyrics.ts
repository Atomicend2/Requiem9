/**
 * lyrics.ts (WhatsApp) — .lyrics <song title> [artist]
 * Free lyric lookup via LRCLIB (https://lrclib.net) — no API key needed.
 * Smart search: tries the full query, then progressively shorter variants,
 * and filters out instrumental/no-lyrics entries. When several songs match,
 * the user gets a numbered pick-list (".lyrics 2" chooses within 10 minutes).
 */
import type { CommandContext } from "./index.js";
import { sendText } from "../connection.js";

const LRC_BASE = "https://lrclib.net/api"; // v1 endpoints were retired — docs now use /api/search
const MAX_CHARS = 3800; // WhatsApp text limit is ~4096 with formatting headroom
const PICKS_PER_CHAT = 40;

export const LYRICS_COMMANDS = new Set(["lyrics"]);

type LrcHit = {
  trackName?: string;
  artistName?: string;
  albumName?: string;
  instrumental?: boolean;
  plainLyrics?: string | null;
  syncedLyrics?: string | null;
};

type PickSession = { hits: LrcHit[]; at: number };

// chatId -> numbered candidate list (".lyrics 2" resolves against this)
const pickSessions = new Map<string, PickSession>();
const pickOrder: string[] = [];
const PICK_TTL_MS = 10 * 60 * 1000;

function rememberPicks(chatId: string, hits: LrcHit[]): number {
  if (!pickSessions.has(chatId)) {
    if (pickOrder.length >= PICKS_PER_CHAT) {
      const oldest = pickOrder.shift();
      if (oldest) pickSessions.delete(oldest);
    }
    pickOrder.push(chatId);
  }
  const kept = hits.slice(0, 5);
  pickSessions.set(chatId, { hits: kept, at: Date.now() });
  return kept.length;
}

function getPick(chatId: string, n: number): LrcHit | null {
  const s = pickSessions.get(chatId);
  if (!s || Date.now() - s.at > PICK_TTL_MS) return null;
  return s.hits[n - 1] ?? null;
}

function hasLyrics(h: LrcHit): boolean {
  return !!(h.plainLyrics?.trim() || h.syncedLyrics?.trim());
}

/** "blinding lights the weeknd" → try the whole thing, then sliding shorter windows. */
async function searchVariants(query: string): Promise<LrcHit[]> {
  const words = query.split(/\s+/).filter(Boolean);
  const tried = new Set<string>();
  for (let take = words.length; take >= 1; take--) {
    for (let start = 0; start + take <= words.length; start++) {
      const q = words.slice(start, start + take).join(" ");
      if (q.length < 3 || tried.has(q)) continue;
      tried.add(q);
      try {
        const res = await fetch(`${LRC_BASE}/search?q=${encodeURIComponent(q)}`, {
          headers: { "User-Agent": "RequiemOrder/1.0" },
          signal: AbortSignal.timeout(12000),
        });
        if (!res.ok) continue;
        const hits = (await res.json()) as LrcHit[];
        const usable = hits.filter(hasLyrics);
        if (usable.length) return usable;
      } catch {}
    }
    if (tried.size >= 6) break; // don't hammer the API forever
  }
  return [];
}

/** Prefer name overlap with the query, entries with full lyrics. */
function rank(hits: LrcHit[], query: string): LrcHit[] {
  const q = query.toLowerCase();
  const qWords = q.split(/\s+/).filter(Boolean);
  return [...hits]
    .map((h) => {
      const name = `${h.artistName ?? ""} ${h.trackName ?? ""}`.toLowerCase();
      let score = 0;
      for (const w of qWords) if (name.includes(w)) score += 2;
      if (q && name.includes(q)) score += 4;
      if ((h.plainLyrics ?? "").length > 300) score += 2; // full lyrics > stubs
      return { h, score };
    })
    .sort((a, b) => b.score - a.score)
    .map((x) => x.h);
}

/** Dedupe by track+artist so the pick list shows distinct songs. */
function dedupe(hits: LrcHit[]): LrcHit[] {
  const seen = new Set<string>();
  const out: LrcHit[] = [];
  for (const h of hits) {
    const key = `${(h.trackName ?? "").toLowerCase()}|${(h.artistName ?? "").toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(h);
  }
  return out;
}

function formatLyrics(hit: LrcHit): string | null {
  let lyrics = hit.plainLyrics?.trim() ||
    (hit.syncedLyrics ?? "").split("\n").map((l) => l.replace(/^\[[^\]]*\]\s*/, "")).join("\n").trim();
  if (!lyrics) return null;
  const header = `🎤 *${hit.trackName ?? "Unknown"}* — ${hit.artistName ?? "Unknown"}\n\n`;
  if (header.length + lyrics.length > MAX_CHARS) {
    lyrics = lyrics.slice(0, MAX_CHARS - header.length);
    const cut = Math.max(lyrics.lastIndexOf("\n"), 200);
    lyrics = lyrics.slice(0, cut) + "\n\n…";
  }
  return header + lyrics;
}

export async function handleLyrics(ctx: CommandContext): Promise<void> {
  const { from, args } = ctx;
  const raw = args.join(" ").trim();

  // ".lyrics 2" → choose from the last candidate list in this chat
  const pickNum = /^\d+$/.exec(raw);
  if (pickNum) {
    const hit = getPick(from, parseInt(pickNum[0], 10));
    if (!hit) {
      await sendText(from, "🤔 No pending pick-list in this chat (they expire after 10 minutes). Search again with `.lyrics <song>`.");
      return;
    }
    const out = formatLyrics(hit);
    await sendText(from, out ?? "❌ That entry has no stored lyrics — try another number.");
    return;
  }

  if (!raw) {
    await sendText(from, "🎤 *Usage:* `.lyrics <song name>`\nExample: `.lyrics Blinding Lights The Weeknd`\nIf several songs match, you'll get a numbered list — reply `.lyrics 2` to choose.");
    return;
  }

  await sendText(from, "🔎 Searching lyrics…");
  let hits = await searchVariants(raw);
  if (!hits.length) {
    await sendText(from, `❌ Couldn't find lyrics for *${raw}*. Try adding the artist name.`);
    return;
  }
  hits = dedupe(rank(hits, raw));

  // Clear winner (or only one match) → send it straight away
  if (hits.length === 1) {
    const out = formatLyrics(hits[0]);
    await sendText(from, out ?? "❌ Found a match but no lyrics are stored for it.");
    return;
  }

  // Ambiguous → numbered pick list
  const count = rememberPicks(from, hits);
  const list = hits.slice(0, count)
    .map((h, i) => `${i + 1}. *${h.trackName ?? "Unknown"}* — ${h.artistName ?? "Unknown"}`)
    .join("\n");
  await sendText(from, `🎵 Several songs match *${raw}*:\n\n${list}\n\nReply with *.lyrics <number>* to see that one.`);
}
