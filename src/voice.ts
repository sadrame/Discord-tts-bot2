import {
  createAudioPlayer,
  createAudioResource,
  entersState,
  getVoiceConnection,
  joinVoiceChannel,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  AudioPlayer,
  AudioPlayerStatus,
  VoiceConnection,
} from "@discordjs/voice";
import {
  VoiceBasedChannel,
  TextBasedChannel,
  Guild,
  Message as DjsMessage,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
} from "discord.js";
import { textToMp3File, cleanupFile, splitIntoChunks, warmUpVoice } from "./tts.js";
import type { VoiceOption } from "./voices.js";
import { DEFAULT_VOICE, voiceDisplay } from "./voices.js";
import { ElevenError, elevenEnabled } from "./eleven.js";
import { kvGet, kvSet } from "./kv.js";
import { withTimeout } from "./util.js";
import { saveBookmark, clearBookmark } from "./bookmarks.js";
import { changeTempo, toOpusOgg, opusEnabled } from "./media.js";
import { planParagraphs, markerChunk, parseMarkerChunk, markerToFile, MARKER_MODES } from "./markers.js";
import type { MarkerMode, NotesMode } from "./markers.js";
import { EXPRESSION_LEVELS } from "./expressive.js";
import { tidyChapter } from "./gaps.js";
import type { ExpressionLevel } from "./expressive.js";
import type { ChapterSection } from "./scraper.js";

// How long to wait for Discord's voice handshake. Render's free tier can be slow,
// so the default is generous. Override with the VOICE_READY_TIMEOUT_MS env var.
const VOICE_READY_TIMEOUT_MS = Number(process.env["VOICE_READY_TIMEOUT_MS"]) || 60_000;
// /join leaves again after this long if nobody starts a reading
const STANDBY_TIMEOUT_MS = 10 * 60_000;

// If a 1-second timer fires very late, the whole bot was frozen (slow host), not just one request
let lastBeat = Date.now();
setInterval(() => {
  const late = Date.now() - lastBeat - 1_000;
  lastBeat = Date.now();
  if (late > 3_000) console.warn(`[stall] the whole bot froze for ${(late / 1000).toFixed(1)}s (host CPU/memory)`);
}, 1_000);

// ─── Session ──────────────────────────────────────────────────────────────────

export interface SearchState {
  query:   string;
  matches: number[];   // paragraph indices
  pos:     number;     // index into matches
  fuzzy:   boolean;
}

export interface ReadSession {
  guildId:          string;
  userId:           string;         // who started the session (for DM control)
  title:            string;
  url:              string;
  paragraphs:       string[];
  paragraphStarts:  number[];       // first chunk index of every paragraph
  allChunks:        string[];
  chunkIndex:       number;         // next chunk to GENERATE
  playingIdx:       number;         // chunk currently playing (what the user hears)
  lastFinished:     number;         // last chunk that played to the end (−1 before the first)
  ratio:            number;         // real playing time ÷ estimated time (so "10 seconds" means 10 REAL seconds)
  seekEpoch:        number;         // bumped on every seek so stale audio is discarded
  speed:            number;         // playback speed multiplier (0.5 – 3.0)
  paused:           boolean;
  stopped:          boolean;
  voiceVersion:     number;
  consecutiveSkips: number;
  player:           AudioPlayer;
  textChannel:      TextBasedChannel;
  progressMsg:      DjsMessage | null;
  lastProgressEdit: number;

  // Wall-clock timing (rebased on every seek so the bar follows the position)
  readingStartedAt: number;
  pausedDuration:   number;
  pauseStartedAt:   number | null;

  // Chapter navigation
  chapterBoundaries: number[];    // chunk indices where each chapter starts
  chapterTitles:     string[];

  // Last /find results (for the prev/next/go buttons)
  search: SearchState | null;

  // Bookmark autosave bookkeeping
  lastSavedIdx: number;
  lastSavedAt:  number;

  progressTimer: ReturnType<typeof setInterval> | null;
}

interface ChunkResult {
  file:         string;      // the synthesized audio (mp3)
  chunkIdx:     number;
  voiceVersion: number;
  epoch:        number;
  playFile?:    string;      // the same audio pre-encoded as Ogg/Opus, ready to play with almost no CPU
  playSpeed?:   number;      // speed it was encoded at
}

const sessions    = new Map<string, ReadSession>();
const guildVoices = new Map<string, VoiceOption>();
// Reverse lookup: userId → guildId, so DM commands can find the active session
const userToGuild = new Map<string, string>();
// Guilds where the bot is sitting in a voice channel (via /join) without reading
const standby     = new Map<string, ReturnType<typeof setTimeout>>();

/** Find a session by the user who started it (used for DM control commands). */
export function getSessionByUserId(userId: string): ReadSession | undefined {
  const guildId = userToGuild.get(userId);
  return guildId ? sessions.get(guildId) : undefined;
}

// ─── Voice preference ─────────────────────────────────────────────────────────

export function getGuildVoice(guildId: string): VoiceOption {
  return guildVoices.get(guildId) ?? DEFAULT_VOICE;
}

// ─── Per-server playback settings (speed, speed step, skip step) ──────────────

export interface GuildPrefs {
  speed:     number;   // 0.5 – 3.0
  speedStep: number;   // how much the 🐢/🐇 buttons change speed
  seekStep:  number;   // seconds moved by ⏪/⏩ and /rewind /forward when no amount is given
  markers:   MarkerMode;  // how ※ / △▼ dividers are announced: chime, voice, both or off
  notes:     NotesMode;   // "skip" leaves out translator's notes (applies when a chapter starts)
  expression: ExpressionLevel; // Bing voices: how much CAPS / ! / ? / … change the delivery
  controls:  "restricted" | "open";   // who may skip/pause/seek: owner + requester + managers, or everyone
}

export const SPEED_MIN = 0.5;
export const SPEED_MAX = 3.0;
const DEFAULT_PREFS: GuildPrefs = { speed: 1, speedStep: 0.25, seekStep: 10, markers: "chime", notes: "read", expression: "normal", controls: "restricted" };
const guildPrefs = new Map<string, GuildPrefs>();

export function getPrefs(guildId: string): GuildPrefs {
  return { ...(guildPrefs.get(guildId) ?? DEFAULT_PREFS) };
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

export function fmtSpeed(x: number): string {
  return `${x.toFixed(2).replace(/0$/, "")}×`;
}

/** Change any of the settings; values are clamped to sensible ranges. Live sessions pick it up at once. */
export function setPrefs(guildId: string, patch: Partial<GuildPrefs>): GuildPrefs {
  const next = getPrefs(guildId);
  if (patch.speed     !== undefined && Number.isFinite(patch.speed))     next.speed     = Math.round(clamp(patch.speed, SPEED_MIN, SPEED_MAX) * 20) / 20;
  if (patch.speedStep !== undefined && Number.isFinite(patch.speedStep)) next.speedStep = Math.round(clamp(patch.speedStep, 0.05, 1) * 20) / 20;
  if (patch.seekStep  !== undefined && Number.isFinite(patch.seekStep))  next.seekStep  = Math.round(clamp(patch.seekStep, 3, 300));
  if (patch.markers   !== undefined && MARKER_MODES.includes(patch.markers)) next.markers = patch.markers;
  if (patch.notes === "read" || patch.notes === "skip") next.notes = patch.notes;
  if (patch.expression !== undefined && EXPRESSION_LEVELS.includes(patch.expression)) next.expression = patch.expression;
  if (patch.controls === "restricted" || patch.controls === "open") next.controls = patch.controls;
  guildPrefs.set(guildId, next);
  kvSet(`wct:prefs:${guildId}`, JSON.stringify(next), 60 * 60 * 24 * 365).catch(() => {});

  const session = sessions.get(guildId);
  if (session && session.speed !== next.speed) {
    session.speed = next.speed;
    rebaseClock(session, session.playingIdx);   // keep the progress bar continuous at the new speed
  }
  return next;
}

/** Nudge speed by a number of steps (+1 faster, −1 slower). */
export function stepSpeed(guildId: string, direction: 1 | -1): GuildPrefs {
  const p = getPrefs(guildId);
  return setPrefs(guildId, { speed: p.speed + direction * p.speedStep });
}

const hydrated = new Set<string>();

/** Load this server's saved voice and playback settings (survive restarts when Upstash is set up). */
export async function hydrateGuildVoice(guildId: string): Promise<void> {
  if (hydrated.has(guildId)) return;
  hydrated.add(guildId);
  try {
    if (!guildVoices.has(guildId)) {
      const raw = await kvGet(`wct:voice:${guildId}`);
      if (raw) {
        const v = JSON.parse(raw) as VoiceOption;
        const valid = typeof v?.id === "string" && (v.service === "edge" || v.service === "elevenlabs");
        if (valid && (v.service === "edge" || elevenEnabled())) guildVoices.set(guildId, v);
      }
    }
    if (!guildPrefs.has(guildId)) {
      const raw = await kvGet(`wct:prefs:${guildId}`);
      if (raw) {
        const p = JSON.parse(raw) as Partial<GuildPrefs>;
        guildPrefs.set(guildId, {
          speed:     clamp(Number(p.speed)     || DEFAULT_PREFS.speed,     SPEED_MIN, SPEED_MAX),
          speedStep: clamp(Number(p.speedStep) || DEFAULT_PREFS.speedStep, 0.05, 1),
          seekStep:  clamp(Number(p.seekStep)  || DEFAULT_PREFS.seekStep,  3, 300),
          markers:   MARKER_MODES.includes(p.markers as MarkerMode) ? (p.markers as MarkerMode) : DEFAULT_PREFS.markers,
          notes:     p.notes === "skip" ? "skip" : "read",
          controls:  p.controls === "open" ? "open" : "restricted",
          expression: EXPRESSION_LEVELS.includes(p.expression as ExpressionLevel) ? (p.expression as ExpressionLevel) : DEFAULT_PREFS.expression,
        });
      }
    }
  } catch { /* ignore — falls back to defaults */ }
}

export function setGuildVoice(guildId: string, voice: VoiceOption, persist = true): void {
  guildVoices.set(guildId, voice);
  if (persist) kvSet(`wct:voice:${guildId}`, JSON.stringify(voice), 60 * 60 * 24 * 365).catch(() => {});
  const session = sessions.get(guildId);
  if (session) {
    session.voiceVersion++;
    session.consecutiveSkips = 0;
    // Everything already generated is in the old voice: drop it and carry on from where the listener is —
    // the paragraph being heard restarts in the new voice, otherwise the next unplayed one starts.
    const idle = session.player.state.status === AudioPlayerStatus.Idle;
    session.chunkIndex = Math.max(0, idle ? session.lastFinished + 1 : session.playingIdx);
    session.seekEpoch++;
    session.player.stop();
  }
  warmUpVoice(voice);
  console.log(`[voice] guild ${guildId} → ${voice.id}`);
}

// ─── Connection helpers ───────────────────────────────────────────────────────

function destroyConnection(guildId: string): void {
  const conn = getVoiceConnection(guildId);
  if (conn && conn.state.status !== VoiceConnectionStatus.Destroyed) conn.destroy();
}

async function connectToChannel(guild: Guild, voiceChannel: VoiceBasedChannel): Promise<VoiceConnection> {
  const connection = joinVoiceChannel({
    channelId:      voiceChannel.id,
    guildId:        guild.id,
    adapterCreator: guild.voiceAdapterCreator,
  });

  try {
    await entersState(connection, VoiceConnectionStatus.Ready, VOICE_READY_TIMEOUT_MS);
  } catch {
    if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
    throw new Error(`Could not connect to the voice channel within ${Math.round(VOICE_READY_TIMEOUT_MS / 1000)} seconds.`);
  }

  connection.on("stateChange", (oldState, newState) => {
    if (oldState.status !== newState.status) console.log(`[voice] guild=${guild.id} connection ${oldState.status} → ${newState.status}`);
  });

  // Standard recovery pattern: if Discord moves/reconnects us, give it a few seconds
  // before giving up. Only a real disconnect ends the session.
  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    try {
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
      ]);
    } catch {
      if (connection.state.status !== VoiceConnectionStatus.Destroyed) {
        await stopSession(guild.id).catch(() => {});
      }
    }
  });

  return connection;
}

// ─── Standby (/join) ──────────────────────────────────────────────────────────

function clearStandby(guildId: string): boolean {
  const timer = standby.get(guildId);
  if (!timer) return false;
  clearTimeout(timer);
  standby.delete(guildId);
  return true;
}

/** Join a voice channel and wait there (leaves after 10 minutes if unused). */
export async function joinStandby(guild: Guild, voiceChannel: VoiceBasedChannel): Promise<void> {
  await stopSession(guild.id);
  await connectToChannel(guild, voiceChannel);
  const timer = setTimeout(() => {
    standby.delete(guild.id);
    destroyConnection(guild.id);
  }, STANDBY_TIMEOUT_MS);
  standby.set(guild.id, timer);
}

/** Leave a /join standby. Returns false if the bot wasn't in standby. */
export function leaveStandby(guildId: string): boolean {
  if (!clearStandby(guildId)) return false;
  destroyConnection(guildId);
  return true;
}

// ─── Bookmarks ────────────────────────────────────────────────────────────────

/** Save where the listener actually is (not where audio generation has got to).
 *  Natural end of the chapter (chunkIndex === length) never saves a bookmark. */
async function persistBookmark(session: ReadSession): Promise<void> {
  if (!session.userId) return;
  if (session.playingIdx <= 0 || session.chunkIndex >= session.allChunks.length) return;
  await saveBookmark(
    session.userId,
    session.url,
    session.playingIdx,
    session.allChunks.length,
    session.title,
  ).catch((err) => console.error("[bookmark] save failed:", (err as Error).message));
}

/** Called on shutdown (Render sends SIGTERM on redeploys/restarts) so nobody loses their place. */
export async function saveAllBookmarks(): Promise<void> {
  await Promise.all([...sessions.values()].map((s) => persistBookmark(s)));
}

export type SessionFinishedHook = (session: ReadSession) => Promise<boolean>;
let finishedHook: SessionFinishedHook | null = null;
/** Called when a chapter ends on its own. Return true if you started something else (queue). */
export function setSessionFinishedHook(hook: SessionFinishedHook | null): void { finishedHook = hook; }

function safeUrl(u: string): string | null {
  return /^https?:\/\/\S+$/.test(u) ? u : null;
}

// ─── Session lifecycle ────────────────────────────────────────────────────────

export function getSession(guildId: string): ReadSession | undefined {
  return sessions.get(guildId);
}

export async function stopSession(guildId: string, keepConnection = false): Promise<void> {
  clearStandby(guildId);
  const session = sessions.get(guildId);
  if (session) {
    if (session.progressTimer) {
      clearInterval(session.progressTimer);
      session.progressTimer = null;
    }
    session.stopped = true;
    session.player.stop(true);
    userToGuild.delete(session.userId);
    await persistBookmark(session);
  }
  sessions.delete(guildId);
  if (!keepConnection) destroyConnection(guildId);
}

export async function startReading(
  guild:           Guild,
  voiceChannel:    VoiceBasedChannel,
  textChannel:     TextBasedChannel,
  title:           string,
  paragraphs:      string[],
  url:             string,
  sections:        ChapterSection[] = [],
  resumeFromChunk  = 0,
  userId           = "",
  opts: { reuseConnection?: boolean } = {},
): Promise<void> {
  // Drop blank/invisible gaps and collapse repeated ones so playback never sits in silence
  const tidied = tidyChapter(paragraphs, sections);
  if (tidied.removed > 0) console.log(`[gaps] removed ${tidied.removed} blank or repeated gap paragraph(s) from "${title}"`);
  paragraphs = tidied.paragraphs;
  sections   = tidied.sections;

  if (paragraphs.length === 0) throw new Error("There is nothing to read.");
  await stopSession(guild.id, opts.reuseConnection === true);

  // Build chunks and map paragraph → first chunk index (for chapter boundaries)
  const allChunks: string[] = [];
  const paragraphStarts: number[] = [];
  const plans = planParagraphs(paragraphs);          // finds ※ rows, △▼ scene breaks, translator's notes
  const skipNotes = getPrefs(guild.id).notes === "skip";
  for (let pi = 0; pi < paragraphs.length; pi++) {
    paragraphStarts.push(allChunks.length);
    const plan = plans[pi]!;
    if (skipNotes && plan.inNote && plan.kind !== "chapter-end") continue;      // note left out (still keeps its place in the list)
    if (plan.kind) { allChunks.push(markerChunk(plan.kind)); continue; }        // announced instead of read
    allChunks.push(...splitIntoChunks(paragraphs[pi]!));
  }
  const startChunk = Math.max(0, Math.min(resumeFromChunk, Math.max(0, allChunks.length - 1)));

  // Convert section paragraph indices to chunk indices
  const chapterBoundaries: number[] = sections.map(
    (s) => paragraphStarts[s.startParagraph] ?? 0
  );
  const chapterTitles: string[] = sections.map((s) => s.title);

  // Deduplicate boundaries (headings and scene-breaks at the same paragraph)
  const seen = new Set<number>();
  const dedupBounds: number[] = [];
  const dedupTitles: string[] = [];
  for (let i = 0; i < chapterBoundaries.length; i++) {
    const b = chapterBoundaries[i]!;
    if (!seen.has(b)) {
      seen.add(b);
      dedupBounds.push(b);
      dedupTitles.push(chapterTitles[i]!);
    }
  }

  const player = createAudioPlayer({
    behaviors: { noSubscriber: NoSubscriberBehavior.Pause },
  });

  player.on("stateChange", (oldState, newState) => {
    const odd = (st: string) => st === AudioPlayerStatus.AutoPaused || st === AudioPlayerStatus.Buffering;
    if (oldState.status !== newState.status && (odd(newState.status) || odd(oldState.status))) {
      console.warn(`[voice] guild=${guild.id} player ${oldState.status} → ${newState.status}`);
    }
  });

  const voice = getGuildVoice(guild.id);
  const now   = Date.now();
  const speed = getPrefs(guild.id).speed;

  const session: ReadSession = {
    guildId:          guild.id,
    userId,
    title,
    url,
    paragraphs,
    paragraphStarts,
    allChunks,
    chunkIndex:       startChunk,
    playingIdx:       startChunk,
    lastFinished:     startChunk - 1,
    ratio:            1,
    seekEpoch:        0,
    speed,
    paused:           false,
    stopped:          false,
    voiceVersion:     0,
    consecutiveSkips: 0,
    player,
    textChannel,
    progressMsg:      null,
    lastProgressEdit: 0,
    readingStartedAt: now - currentChunkEstimatedSec(allChunks, startChunk, speed) * 1000,
    pausedDuration:   0,
    pauseStartedAt:   null,
    chapterBoundaries: dedupBounds,
    chapterTitles:    dedupTitles,
    search:           null,
    lastSavedIdx:     startChunk,
    lastSavedAt:      now,
    progressTimer:    null,
  };

  sessions.set(guild.id, session);
  if (userId) userToGuild.set(userId, guild.id);

  // Send initial "loading" embed
  try {
    const sent = (textChannel as any).send(buildProgressPayload(session, voice, true))
      .then((m: DjsMessage) => { session.progressMsg = m; })
      .catch(() => {});
    await Promise.race([sent, sleep(5_000)]);       // never hold up the audio for a chat message
  } catch { /* non-fatal */ }

  // 5-second background timer for accurate wall-clock updates
  session.progressTimer = setInterval(() => {
    const s = sessions.get(guild.id);
    if (!s || s.stopped) return;
    updateProgress(s).catch(() => {});

    // Autosave the listener's position every ~20s so a crash/restart/sleep loses almost nothing
    if (s.playingIdx !== s.lastSavedIdx && Date.now() - s.lastSavedAt >= 20_000) {
      s.lastSavedIdx = s.playingIdx;
      s.lastSavedAt  = Date.now();
      persistBookmark(s).catch(() => {});
    }
  }, 5_000);

  let connection: VoiceConnection;
  try {
    const existing = opts.reuseConnection ? getVoiceConnection(guild.id) : undefined;
    connection = existing && existing.state.status === VoiceConnectionStatus.Ready
      ? existing                                         // moving to the next queued link: stay in the channel
      : await connectToChannel(guild, voiceChannel);
  } catch (err) {
    await stopSession(guild.id);
    throw err;
  }
  // The user may have run /stop (or started something else) while we were connecting
  if (session.stopped || sessions.get(guild.id) !== session) {
    destroyConnection(guild.id);
    return;
  }

  connection.subscribe(player);

  // Show the live embed with buttons immediately — don't wait for first TTS chunk
  session.lastProgressEdit = 0;
  await updateProgress(session).catch(() => {});

  runPipeline(session).catch((err) =>
    console.error("[pipeline] uncaught:", err)
  );
}

// ─── Wall-clock timing ────────────────────────────────────────────────────────

function getElapsedSeconds(session: ReadSession): number {
  const pausedMs =
    session.pausedDuration +
    (session.pauseStartedAt !== null ? Date.now() - session.pauseStartedAt : 0);
  return Math.max(0, (Date.now() - session.readingStartedAt - pausedMs) / 1000);
}

// ─── Time estimation (total duration via word count) ─────────────────────────

const WORDS_PER_SEC = 2.5; // ~150 wpm TTS

function chunkSeconds(chunk: string, speed = 1): number {
  if (parseMarkerChunk(chunk)) return 1.2 / speed;
  return Math.max(0.3, chunk.trim().split(/\s+/).length / WORDS_PER_SEC) / speed;
}

function totalChapterSeconds(chunks: string[], speed = 1): number {
  return chunks.reduce((s, c) => s + chunkSeconds(c, speed), 0);
}

function chunkIndexAtSecond(chunks: string[], targetSec: number, speed = 1): number {
  let elapsed = 0;
  for (let i = 0; i < chunks.length; i++) {
    elapsed += chunkSeconds(chunks[i]!, speed);
    if (elapsed >= targetSec) return i;
  }
  return Math.max(0, chunks.length - 1);
}

function currentChunkEstimatedSec(chunks: string[], upTo: number, speed = 1): number {
  return chunks.slice(0, upTo).reduce((s, c) => s + chunkSeconds(c, speed), 0);
}

/** Re-anchor the wall clock to a chunk so the progress bar follows seeks and speed changes. */
function rebaseClock(session: ReadSession, chunk: number): void {
  const now = Date.now();
  session.readingStartedAt = now - currentChunkEstimatedSec(session.allChunks, chunk, session.speed) * 1000;
  session.pausedDuration   = 0;
  session.pauseStartedAt   = session.paused ? now : null;
}

function fmt(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

// ─── Paragraph / chapter helpers ──────────────────────────────────────────────

/** Paragraph (0-based) that contains the given chunk. */
function paragraphIndexOfChunk(session: ReadSession, chunk: number): number {
  const starts = session.paragraphStarts;
  let lo = 0;
  let hi = starts.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid]! <= chunk) { ans = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return ans;
}

function getCurrentChapterIndex(session: ReadSession): number {
  const { chapterBoundaries, playingIdx } = session;
  if (chapterBoundaries.length === 0) return 0;
  let ch = 0;
  for (let i = 0; i < chapterBoundaries.length; i++) {
    if (playingIdx >= chapterBoundaries[i]!) ch = i;
    else break;
  }
  return ch;
}

// ─── Embed progress display ───────────────────────────────────────────────────

const FLAG: Record<string, string> = {
  American: "🇺🇸", British: "🇬🇧", Australian: "🇦🇺", Irish: "🇮🇪",
};

const EMBED_COLOR_PLAYING = 0x5865F2; // Discord blurple
const EMBED_COLOR_PAUSED  = 0xFFA500; // orange
const EMBED_COLOR_LOADING = 0x36393F; // dark grey
const EMBED_COLOR_DONE    = 0x57F287; // green
const EMBED_COLOR_STOPPED = 0x808080; // grey

const BAR_WIDTH = 24;

function buildEmbed(session: ReadSession, voice: VoiceOption, loading = false): EmbedBuilder {
  const flag = FLAG[voice.accent] ?? "🌐";

  if (loading) {
    return new EmbedBuilder()
      .setColor(EMBED_COLOR_LOADING)
      .setTitle(`📖 ${session.title}`).setURL(safeUrl(session.url))
      .setDescription(`${"░".repeat(BAR_WIDTH)}\n⏳ Loading chapter...`)
      .addFields({ name: "🎙️ Voice", value: `${flag} ${voiceDisplay(voice)}`, inline: true });
  }

  const elapsed  = getElapsedSeconds(session);
  const total    = totalChapterSeconds(session.allChunks, session.speed);
  const pct      = total > 0 ? Math.min(1, elapsed / total) : 0;
  const filled   = Math.round(pct * BAR_WIDTH);
  const bar      = "▓".repeat(filled) + "░".repeat(BAR_WIDTH - filled);
  const timeStr  = `**${fmt(Math.min(elapsed, total))}** / ~${fmt(total)}`;

  const chIdx    = getCurrentChapterIndex(session);
  const chTitle  = session.chapterTitles[chIdx];
  const hasChapters = session.chapterBoundaries.length > 1;
  const chStr    = hasChapters
    ? `Ch. ${chIdx + 1} / ${session.chapterBoundaries.length}${chTitle ? ` — ${chTitle}` : ""}`
    : null;

  const color    = session.paused ? EMBED_COLOR_PAUSED : EMBED_COLOR_PLAYING;
  const statusLine = session.paused ? "⏸️ Paused" : "▶️ Playing";
  const paraNo   = paragraphIndexOfChunk(session, session.playingIdx) + 1;

  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(`📖 ${session.title}`).setURL(safeUrl(session.url))
    .setDescription(`${bar}\n${timeStr} · ${statusLine}`)
    .addFields(
      { name: "🎙️ Voice",     value: `${flag} ${voiceDisplay(voice)}`,                       inline: true },
      { name: "📍 Paragraph", value: `${paraNo} / ${session.paragraphs.length}`,     inline: true },
    );

  if (chStr) embed.addFields({ name: "📑 Chapter", value: chStr, inline: true });
  if (Math.abs(session.speed - 1) > 0.01) embed.addFields({ name: "⚡ Speed", value: fmtSpeed(session.speed), inline: true });

  return embed;
}

function buildControlRow(session: ReadSession): ActionRowBuilder<ButtonBuilder> {
  const paused = session.paused;
  const step   = getPrefs(session.guildId).seekStep;
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId("ctrl_restart").setEmoji("⏮️").setLabel("Restart")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId("ctrl_back").setEmoji("⏪").setLabel(`-${step}s`)
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId("ctrl_pause")
      .setEmoji(paused ? "▶️" : "⏸️")
      .setLabel(paused ? "Resume" : "Pause")
      .setStyle(paused ? ButtonStyle.Success : ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId("ctrl_forward").setEmoji("⏩").setLabel(`+${step}s`)
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId("ctrl_stop").setEmoji("⏹️").setLabel("Stop")
      .setStyle(ButtonStyle.Danger),
  );
}

function buildSpeedRow(session: ReadSession): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId("ctrl_speed_down").setEmoji("🐢").setLabel("Slower")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(session.speed <= SPEED_MIN),
    new ButtonBuilder()
      .setCustomId("ctrl_speed_label").setLabel(fmtSpeed(session.speed))
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true),
    new ButtonBuilder()
      .setCustomId("ctrl_speed_up").setEmoji("🐇").setLabel("Faster")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(session.speed >= SPEED_MAX),
    new ButtonBuilder()
      .setCustomId("ctrl_speed_custom").setEmoji("⚙️").setLabel("Custom…")
      .setStyle(ButtonStyle.Secondary),
  );
}

function buildChapterRow(session: ReadSession): ActionRowBuilder<ButtonBuilder> | null {
  if (session.chapterBoundaries.length <= 1) return null;
  const chIdx = getCurrentChapterIndex(session);
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId("ctrl_prev_chapter").setEmoji("⬅️").setLabel("Prev Ch.")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(chIdx === 0),
    new ButtonBuilder()
      .setCustomId("ctrl_next_chapter").setEmoji("➡️").setLabel("Next Ch.")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(chIdx >= session.chapterBoundaries.length - 1),
  );
}

type ProgressPayload = {
  embeds:     EmbedBuilder[];
  components: ActionRowBuilder<ButtonBuilder>[];
};

function buildProgressPayload(session: ReadSession, voice: VoiceOption, loading = false): ProgressPayload {
  const embed = buildEmbed(session, voice, loading);

  // Buttons stay until finalizeProgress() replaces the embed at the end of the chapter
  if (loading) return { embeds: [embed], components: [] };

  const components: ActionRowBuilder<ButtonBuilder>[] = [buildControlRow(session)];
  const chRow = buildChapterRow(session);
  if (chRow) components.push(chRow);
  components.push(buildSpeedRow(session));

  return { embeds: [embed], components };
}

const editing = new WeakSet<ReadSession>();   // sessions with a progress edit still on its way

/** Never waits for Discord: a rate-limited edit can take minutes and must not pause the reading. */
async function updateProgress(session: ReadSession): Promise<void> {
  if (!session.progressMsg || editing.has(session)) return;     // don't pile up edits
  const now = Date.now();
  if (now - session.lastProgressEdit < 8_000) return;
  session.lastProgressEdit = now;

  const voice = getGuildVoice(session.guildId);
  editing.add(session);
  const old     = session.progressMsg;
  const payload = buildProgressPayload(session, voice);
  // Discord limits edits to messages over an hour old much more strictly, so start a fresh one before then
  const refresh = now - old.createdTimestamp > 50 * 60_000;
  const update  = refresh
    ? (session.textChannel as any).send(payload).then((m: DjsMessage) => { session.progressMsg = m; return old.delete(); })
    : old.edit(payload);
  void Promise.resolve(update)
    .catch(() => { /* ignore — message may be deleted */ })
    .finally(() => editing.delete(session));
}

/** Force an immediate progress bar refresh, bypassing the rate limit.
 *  Call after button interactions so the embed updates instantly. */
export async function forceProgressUpdate(guildId: string): Promise<void> {
  const session = sessions.get(guildId);
  if (!session?.progressMsg) return;
  session.lastProgressEdit = 0;
  await updateProgress(session);
}

async function finalizeProgress(session: ReadSession, stopped = false): Promise<void> {
  if (!session.progressMsg) return;
  const voice   = getGuildVoice(session.guildId);
  const flag    = FLAG[voice.accent] ?? "🌐";
  const elapsed = getElapsedSeconds(session);
  const total   = totalChapterSeconds(session.allChunks, session.speed);
  const pct     = total > 0 ? Math.min(1, elapsed / total) : 0;
  const filled  = Math.round(pct * BAR_WIDTH);

  if (stopped) {
    const bar = "▓".repeat(filled) + "░".repeat(BAR_WIDTH - filled);
    const embed = new EmbedBuilder()
      .setColor(EMBED_COLOR_STOPPED)
      .setTitle(`📖 ${session.title}`).setURL(safeUrl(session.url))
      .setDescription(`${bar}\n⏹️ Stopped at **${fmt(Math.min(elapsed, total))}** / ~${fmt(total)}`)
      .addFields({ name: "🎙️ Voice", value: `${flag} ${voiceDisplay(voice)}`, inline: true });
    try { await withTimeout(session.progressMsg.edit({ embeds: [embed], components: [] }), 5_000, "final progress edit"); } catch { /* ignore */ }
    return;
  }

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR_DONE)
    .setTitle(`📖 ${session.title}`).setURL(safeUrl(session.url))
    .setDescription(`${"▓".repeat(BAR_WIDTH)}\n✅ Finished! **${fmt(total)}**`)
    .addFields({ name: "🎙️ Voice", value: `${flag} ${voiceDisplay(voice)}`, inline: true });
  try { await withTimeout(session.progressMsg.edit({ embeds: [embed], components: [] }), 5_000, "final progress edit"); } catch { /* ignore */ }
}

// ─── Pipeline ────────────────────────────────────────────────────────────────

/** Wait for the player to go idle. Unlike a fixed timeout this survives long pauses. */
async function waitForIdle(session: ReadSession): Promise<void> {
  let silent = 0;
  while (!session.stopped) {
    try {
      await entersState(session.player, AudioPlayerStatus.Idle, 10_000);
      return;
    } catch { /* still playing or paused — keep waiting */ }

    // AutoPaused = the voice connection stopped taking audio. Reconnect instead of waiting it out.
    silent = session.player.state.status === AudioPlayerStatus.AutoPaused ? silent + 1 : 0;
    if (silent >= 2) {
      silent = 0;
      console.warn(`[voice] guild=${session.guildId} no audio going out for 20s — reconnecting voice`);
      getVoiceConnection(session.guildId)?.rejoin();
    }
  }
}

async function discardResult(chunk: ChunkResult): Promise<void> {
  await cleanupFile(chunk.file);
  if (chunk.playFile) await cleanupFile(chunk.playFile);
}

/** Encode a clip to Ogg/Opus ahead of time. null = couldn't (play it the slower way instead). */
async function prepareOpus(file: string, speed: number): Promise<string | null> {
  if (!opusEnabled()) return null;
  try {
    return await toOpusOgg(file, speed);
  } catch (err) {
    console.warn(`[opus] pre-encode failed (${(err as Error).message}) — falling back to live transcoding`);
    return null;
  }
}

// How much audio to keep generated ahead of what's playing. Paragraphs are often a single short line, so
// looking ahead by ONE of them (the old behaviour) left only a couple of seconds to absorb any delay —
// with several servers reading at once that showed up as long pauses.
const PREFETCH_SECONDS    = Math.max(2, Number(process.env["PREFETCH_SECONDS"]) || 40);
const PREFETCH_MAX_CHUNKS = 14;
const PARALLEL_CHUNKS     = 3;

async function runPipeline(session: ReadSession): Promise<void> {
  const queue: ChunkResult[] = [];      // generated + encoded, waiting to play (in order)
  let producing = false;
  let waitingSince: number | null = null;   // when the listener started waiting for audio (for diagnostics)
  let warnedWait = false;

  const bufferedSeconds = (): number =>
    queue.reduce((sum, c) => sum + chunkSeconds(session.allChunks[c.chunkIdx] ?? "", session.speed), 0);

  // Several clips are made at once: short paragraphs at high speed play faster than one-at-a-time
  // generation can deliver them. They still join the queue strictly in reading order.
  const inflight: { epoch: number; job: Promise<ChunkResult | null> }[] = [];
  const drop = (job: Promise<ChunkResult | null>): void => { void job.then((c) => c && discardResult(c)).catch(() => {}); };

  const startJobs = (): void => {
    while (inflight.length && inflight[0]!.epoch !== session.seekEpoch) drop(inflight.shift()!.job);
    let ahead = bufferedSeconds();
    for (let i = 0; i < inflight.length; i++) ahead += chunkSeconds(session.allChunks[session.chunkIndex + i] ?? "", session.speed);
    while (
      inflight.length < PARALLEL_CHUNKS && queue.length + inflight.length < PREFETCH_MAX_CHUNKS && ahead < PREFETCH_SECONDS &&
      session.chunkIndex + inflight.length < session.allChunks.length
    ) {
      const idx = session.chunkIndex + inflight.length;
      inflight.push({ epoch: session.seekEpoch, job: generateChunk(session, idx, session.seekEpoch) });
      ahead += chunkSeconds(session.allChunks[idx] ?? "", session.speed);
    }
  };

  /** Keeps the queue topped up in the background while a clip plays. */
  const produce = async (): Promise<void> => {
    if (producing) return;
    producing = true;
    try {
      while (!session.stopped && !session.paused) {
        startJobs();
        const head = inflight[0];
        if (!head) break;
        const chunk = await head.job;
        inflight.shift();
        if (session.stopped || head.epoch !== session.seekEpoch) { if (chunk) await discardResult(chunk); continue; }
        session.chunkIndex++;                        // done (or given up on): move past it
        if (chunk) queue.push(chunk);
      }
    } catch (err) {
      console.error("[pipeline] generator error:", err);
    } finally {
      producing = false;
    }
  };

  /** A seek or voice change makes everything queued stale. */
  const dropStale = async (): Promise<void> => {
    const stale = queue.filter((c) => c.epoch !== session.seekEpoch);
    if (stale.length === 0) return;
    for (const c of stale) queue.splice(queue.indexOf(c), 1);
    await Promise.all(stale.map(discardResult));
  };

  try {
    void produce();

    while (!session.stopped) {
      await dropStale();
      if (session.paused) { await sleep(200); continue; }

      // Check for the end BEFORE (re)starting the generator, or it would always look busy
      if (queue.length === 0 && !producing && session.chunkIndex >= session.allChunks.length) break;   // nothing left to read

      void produce();
      const current = queue.shift();
      if (!current) {                                                              // still generating
        waitingSince ??= Date.now();
        if (!warnedWait && Date.now() - waitingSince > 1_000) {
          warnedWait = true;
          console.warn(`[pipeline] guild=${session.guildId} waiting for audio — nothing ready (generator busy: ${producing}, next chunk ${session.chunkIndex}/${session.allChunks.length})`);
        }
        await sleep(50);
        continue;
      }
      if (waitingSince !== null && warnedWait) console.warn(`[pipeline] guild=${session.guildId} audio resumed after ${((Date.now() - waitingSince) / 1000).toFixed(1)}s wait`);
      waitingSince = null; warnedWait = false;

      session.playingIdx = current.chunkIdx;
      rebaseClock(session, current.chunkIdx);          // re-anchor the clock at every clip so estimates can't drift

      // Normally the clip was already encoded for playback. If the speed changed since, redo just this one.
      const cleanup: string[] = [current.file];
      let playFile: string | null = current.playFile ?? null;
      let inputType = StreamType.OggOpus;
      if (playFile) cleanup.push(playFile);
      if (playFile && current.playSpeed !== session.speed) {
        const redone = await prepareOpus(current.file, session.speed);
        if (redone) { playFile = redone; cleanup.push(redone); } else playFile = null;
      }
      if (!playFile) {                                   // fallback: let the player transcode the mp3 live
        playFile  = current.file;
        inputType = StreamType.Arbitrary;
        if (Math.abs(session.speed - 1) > 0.01) {
          try { const t = await changeTempo(current.file, session.speed); cleanup.push(t); playFile = t; }
          catch (err) { console.warn(`[speed] couldn't change tempo (${(err as Error).message}) — playing at normal speed`); }
        }
      }

      try {
        session.player.play(createAudioResource(playFile, { inputType }));
        await entersState(session.player, AudioPlayerStatus.Playing, 10_000);
        const playStart = Date.now();
        await waitForIdle(session);
        if (current.epoch === session.seekEpoch) {
          session.lastFinished = current.chunkIdx;
          // Learn how long the voice really takes compared with the estimate
          const pausedMs = session.pausedDuration + (session.pauseStartedAt !== null ? Date.now() - session.pauseStartedAt : 0);
          const real = (Date.now() - playStart - pausedMs) / 1000;
          const est  = chunkSeconds(session.allChunks[current.chunkIdx] ?? "", session.speed);
          if (real > 0.3 && est > 0.3) session.ratio = Math.min(3, Math.max(0.4, session.ratio * 0.8 + (real / est) * 0.2));
        }
      } catch { /* player stopped — ok */ } finally {
        await Promise.all(cleanup.map((f) => cleanupFile(f)));
      }

      await updateProgress(session);
    }
  } finally {
    inflight.splice(0).forEach((j) => drop(j.job));
    await Promise.all(queue.splice(0).map(discardResult));
  }

  // Stop timer before finalizing
  if (session.progressTimer) {
    clearInterval(session.progressTimer);
    session.progressTimer = null;
  }

  await finalizeProgress(session, session.stopped);

  if (!session.stopped) {
    if (session.userId) await clearBookmark(session.userId, session.url).catch(() => {});
    let handled = false;                                 // the queue may start the next link and keep the connection
    try { handled = finishedHook ? await finishedHook(session) : false; }
    catch (err) { console.error("[queue] finish hook failed:", err); }
    if (!handled) await stopSession(session.guildId);
  }
}

// ─── Chunk generation ────────────────────────────────────────────────────────

const FALLBACK_THRESHOLD  = 3; // failures before switching to Jenny
const MAX_CHUNK_ATTEMPTS  = 2; // attempts per chunk with the current voice before giving up on that chunk

/** Make one clip. null = skipped, stopped or no longer wanted. The producer moves chunkIndex along. */
async function generateChunk(session: ReadSession, chunkIdx: number, epoch: number): Promise<ChunkResult | null> {
  const startedAt = Date.now();
  const text      = session.allChunks[chunkIdx]!;
  let localFails  = 0;

  while (localFails < MAX_CHUNK_ATTEMPTS) {
    if (session.stopped || session.seekEpoch !== epoch) return null;

    const capturedVersion = session.voiceVersion;
    const voice           = getGuildVoice(session.guildId);

    try {
      const marker = parseMarkerChunk(text);
      const file   = marker
        ? await markerToFile(marker, getPrefs(session.guildId).markers, voice)
        : await textToMp3File(text, voice, { expression: getPrefs(session.guildId).expression });

      // Encode for playback now, while the previous clip is still playing
      const speed    = session.speed;
      const playFile = await prepareOpus(file, speed);

      // A seek (or voice change) happened while this chunk was being generated → it's stale, start over
      if (session.stopped || session.seekEpoch !== epoch) {
        await cleanupFile(file);
        if (playFile) await cleanupFile(playFile);
        return null;
      }

      const took = (Date.now() - startedAt) / 1000;
      if (took > 8) console.warn(`[pipeline] guild=${session.guildId} slow audio: chunk ${chunkIdx} took ${took.toFixed(1)}s to prepare`);
      session.consecutiveSkips = 0;
      return { file, chunkIdx, voiceVersion: capturedVersion, epoch, ...(playFile ? { playFile, playSpeed: speed } : {}) };
    } catch (err) {
      localFails++;
      session.consecutiveSkips++;
      // another clip being made alongside this one already switched voices: just retry with the new one
      if (getGuildVoice(session.guildId).id !== voice.id) { localFails = 0; continue; }
      console.error(`[generateChunk] chunk ${chunkIdx} attempt ${localFails} (${voice.label}): ${(err as Error).message}`);

      // Fatal ElevenLabs problems (quota used up, bad key, voice not allowed) won't fix themselves,
      // so fall back at once. Otherwise fall back after FALLBACK_THRESHOLD consecutive failures.
      const fatalEleven = err instanceof ElevenError && err.fatal;
      if ((fatalEleven || session.consecutiveSkips >= FALLBACK_THRESHOLD) && voice.id !== DEFAULT_VOICE.id) {
        console.warn(`[generateChunk] switching from ${voice.label} to Jenny — retrying chunk ${chunkIdx}`);
        guildVoices.set(session.guildId, DEFAULT_VOICE);        // temporary: your saved voice choice stays, and queued audio is kept
        session.consecutiveSkips = 0;
        localFails = 0; // give Jenny fresh attempts on this chunk
        const reason = fatalEleven ? `: ${(err as Error).message}` : " right now";
        try {
          await (session.textChannel as any).send(
            `⚠️ Voice **${voice.label}** isn't available${reason} — switching to **Jenny** to continue reading.`
          );
        } catch { /* ignore */ }
      }
    }
  }

  // Exhausted attempts on this chunk — skip it and move on (unless a seek moved us)
  console.warn(`[generateChunk] skipping chunk ${chunkIdx} after ${MAX_CHUNK_ATTEMPTS} failed attempts`);
  session.consecutiveSkips = 0;
  return null;
}

// ─── Controls ────────────────────────────────────────────────────────────────

export function pauseSession(guildId: string): boolean {
  const session = sessions.get(guildId);
  if (!session || session.paused) return false;
  session.paused         = true;
  session.pauseStartedAt = Date.now();
  session.player.pause();
  return true;
}

export function resumeSession(guildId: string): boolean {
  const session = sessions.get(guildId);
  if (!session || !session.paused) return false;
  if (session.pauseStartedAt !== null) {
    session.pausedDuration  += Date.now() - session.pauseStartedAt;
    session.pauseStartedAt   = null;
  }
  session.paused = false;
  session.player.unpause();
  return true;
}

/** Move playback to a chunk (0..length; length = end of chapter) and re-sync the timer. */
function jumpToChunk(session: ReadSession, chunk: number): void {
  const total   = session.allChunks.length;
  const target  = Math.max(0, Math.min(chunk, total));

  session.chunkIndex       = target;
  session.lastFinished     = target - 1;
  session.playingIdx       = Math.min(target, Math.max(0, total - 1));
  session.seekEpoch++;
  session.voiceVersion++;
  session.consecutiveSkips = 0;

  // Rebase the clock so the bar and timestamps follow the new position
  rebaseClock(session, target);

  session.player.stop();
}

export function skipParagraph(guildId: string): boolean {
  const session = sessions.get(guildId);
  if (!session) return false;
  const nextPara = paragraphIndexOfChunk(session, session.playingIdx) + 1;
  const target   = nextPara < session.paragraphStarts.length
    ? session.paragraphStarts[nextPara]!
    : session.allChunks.length;           // last paragraph → finish the chapter
  jumpToChunk(session, target);
  return true;
}

export function seekSession(guildId: string, chunkIndex: number): boolean {
  const session = sessions.get(guildId);
  if (!session) return false;
  jumpToChunk(session, Math.min(chunkIndex, Math.max(0, session.allChunks.length - 1)));
  return true;
}

export function seekSessionBySeconds(guildId: string, targetSec: number): boolean {
  const session = sessions.get(guildId);
  if (!session) return false;
  return seekSession(guildId, chunkIndexAtSecond(session.allChunks, Math.max(0, targetSec), session.speed));
}

export function seekRelativeSeconds(guildId: string, deltaSec: number): boolean {
  const session = sessions.get(guildId);
  if (!session) return false;
  return seekSessionBySeconds(guildId, getElapsedSeconds(session) + deltaSec / session.ratio);
}

/** Move playback by a number of seconds (negative = rewind). Returns the new position. */
export function seekByDelta(guildId: string, deltaSec: number): { position: number; total: number } | null {
  if (!seekRelativeSeconds(guildId, deltaSec)) return null;
  const info = getProgressSeconds(guildId);
  return info ? { position: info.currentSec, total: info.totalSec } : null;
}

export function restartSession(guildId: string): boolean {
  return seekSession(guildId, 0);
}

export function skipToChapter(guildId: string, chapterNum: number): { ok: boolean; title: string; total: number } {
  const session = sessions.get(guildId);
  if (!session) return { ok: false, title: "", total: 0 };
  const { chapterBoundaries, chapterTitles } = session;
  if (chapterBoundaries.length === 0) return { ok: false, title: "No chapters detected in this content.", total: 0 };
  const idx = Math.max(0, Math.min(chapterNum - 1, chapterBoundaries.length - 1));
  seekSession(guildId, chapterBoundaries[idx]!);
  return {
    ok:    true,
    title: chapterTitles[idx] ?? `Chapter ${chapterNum}`,
    total: chapterBoundaries.length,
  };
}

// ─── Paragraph navigation & search state (/find) ──────────────────────────────

export function getParagraphs(guildId: string): string[] | null {
  return sessions.get(guildId)?.paragraphs ?? null;
}

/** 0-based paragraph the listener is currently on. */
export function getCurrentParagraphIndex(guildId: string): number | null {
  const session = sessions.get(guildId);
  return session ? paragraphIndexOfChunk(session, session.playingIdx) : null;
}

export function seekToParagraph(guildId: string, paragraphIdx: number): boolean {
  const session = sessions.get(guildId);
  if (!session) return false;
  const start = session.paragraphStarts[paragraphIdx];
  if (start === undefined) return false;
  jumpToChunk(session, start);
  return true;
}

export function setSearchState(guildId: string, state: SearchState | null): void {
  const session = sessions.get(guildId);
  if (session) session.search = state;
}

export function getSearchState(guildId: string): SearchState | null {
  return sessions.get(guildId)?.search ?? null;
}

// ─── Info getters ─────────────────────────────────────────────────────────────

/** Position in PARAGRAPHS (1-based) — what users actually care about. */
export function getProgressInfo(guildId: string): { index: number; total: number; title: string; paused: boolean } | null {
  const session = sessions.get(guildId);
  if (!session) return null;
  return {
    index:  paragraphIndexOfChunk(session, session.playingIdx) + 1,
    total:  session.paragraphs.length,
    title:  session.title,
    paused: session.paused,
  };
}

export function getProgressSeconds(guildId: string): { currentSec: number; totalSec: number; title: string } | null {
  const session = sessions.get(guildId);
  if (!session) return null;
  return {
    currentSec: getElapsedSeconds(session),
    totalSec:   totalChapterSeconds(session.allChunks, session.speed),
    title:      session.title,
  };
}

export function getChapterInfo(guildId: string): { current: number; total: number; titles: string[] } | null {
  const session = sessions.get(guildId);
  if (!session) return null;
  return {
    current: getCurrentChapterIndex(session) + 1,
    total:   Math.max(1, session.chapterBoundaries.length),
    titles:  session.chapterTitles,
  };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
