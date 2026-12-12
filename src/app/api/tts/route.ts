import { NextRequest, NextResponse } from "next/server";
import { createHash } from "crypto";
import { createClient } from "@supabase/supabase-js";
import { getPostBySlug } from "@/lib/queries/articles";
import { stripHtml } from "@/lib/utils/strip-html";
import { EdgeTtsError, looksLikeMp3, pacingState, synthesize } from "@/lib/tts/edge-tts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/* ── Why this is cached rather than "made fast" ──────────────────────────────
   The upstream Edge TTS endpoint is throttled and wildly variable, so a long
   article cannot be synthesised quickly on demand no matter how the requests
   are arranged.

   What we can do is synthesise each article's audio exactly once. The MP3 is
   stored in Supabase Storage under a key derived from the article text, so:
     - every listen after the first is a redirect to a CDN file (instant), and
     - editing an article changes the hash, so stale audio is never served.

   Synthesis itself lives in lib/tts/edge-tts, which replaced the `msedge-tts`
   package after Microsoft retired the old WebSocket host in October 2026 —
   see the notes at the top of that file for the measurements behind both the
   endpoint choice and the concurrency below.
   ──────────────────────────────────────────────────────────────────────── */

const AUDIO_BUCKET = "audio";
/* Concurrent synthesis requests. Two, not four: the replacement endpoint is
   rate limited hard enough that extra parallelism is counter-productive —
   measured over six handshakes, concurrency 2 landed 4/6 where concurrency 3
   landed 3/6. The client retries what bounces, so throughput comes from
   persistence rather than from pressure. */
const CONCURRENCY = 2;
/** Rough seconds per round of chunks — used only for the client's progress estimate. */
const SECONDS_PER_ROUND = 6;
/* Leave the platform timeout some headroom. Hitting maxDuration kills the
   function and the reader gets an opaque network error; stopping ourselves
   first means we can say what actually happened. */
const BUDGET_MS = (maxDuration - 15) * 1000;

function storageClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return createClient(url, key);
}

/** Content-addressed: audio is keyed by the text it was made from. */
function audioPath(slug: string, text: string) {
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 16);
  return `tts/${slug}-${hash}.mp3`;
}

async function findCached(path: string): Promise<string | null> {
  const supabase = storageClient();
  if (!supabase) return null;
  const slashAt = path.lastIndexOf("/");
  const dir = path.slice(0, slashAt);
  const file = path.slice(slashAt + 1);
  const { data, error } = await supabase.storage
    .from(AUDIO_BUCKET)
    .list(dir, { search: file, limit: 1 });
  if (error || !data?.length) return null;
  const { data: pub } = supabase.storage.from(AUDIO_BUCKET).getPublicUrl(path);
  return pub?.publicUrl ?? null;
}

async function putCached(path: string, body: Buffer): Promise<string | null> {
  const supabase = storageClient();
  if (!supabase) return null;
  const { error } = await supabase.storage
    .from(AUDIO_BUCKET)
    .upload(path, body, { contentType: "audio/mpeg", upsert: true });
  if (error) {
    // A cache miss is survivable — the caller still has the audio to return.
    console.warn(`[TTS] cache upload failed: ${error.message}`);
    return null;
  }
  const { data: pub } = supabase.storage.from(AUDIO_BUCKET).getPublicUrl(path);
  return pub?.publicUrl ?? null;
}

// ── Text processing ─────────────────────────────────────────────────────────

/** Sanitize text to remove characters that could break SSML/TTS */
function sanitizeText(text: string): string {
  return text
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, " - ")
    .replace(/\u2026/g, "...")
    .replace(/[\u200B\u200C\u200D\uFEFF]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/ {2,}/g, " ")
    .trim();
}

/** Split text into chunks at sentence boundaries */
function splitText(text: string, maxLen = 3000): string[] {
  if (text.length <= maxLen) return [text];

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > 0) {
    if (remaining.length <= maxLen) {
      chunks.push(remaining);
      break;
    }

    let splitAt = -1;
    for (const sep of [". ", "! ", "? ", ".\n", "!\n", "?\n"]) {
      const idx = remaining.lastIndexOf(sep, maxLen);
      if (idx > splitAt) splitAt = idx + sep.length;
    }

    if (splitAt <= 0) splitAt = remaining.lastIndexOf(" ", maxLen);
    if (splitAt <= 0) splitAt = maxLen;

    chunks.push(remaining.slice(0, splitAt).trim());
    remaining = remaining.slice(splitAt).trim();
  }

  return chunks.filter((c) => c.length > 0);
}

// ── TTS generation (in-process, no child_process) ───────────────────────────

/** Generate full audio from plain text. Returns an MP3 buffer. */
async function generateAudio(text: string, deadline: number): Promise<Buffer> {
  const sanitized = sanitizeText(text);

  if (!sanitized || sanitized.length < 2) {
    throw new Error("Text too short after sanitization");
  }

  const chunks = splitText(sanitized);
  console.log(
    `[TTS] Processing ${chunks.length} chunk(s), ${sanitized.length} chars total`
  );

  /* Chunks are independent, so synthesise CONCURRENCY of them at a time
     instead of one after another. Results are written back by index, so the
     MP3 frames still concatenate in reading order regardless of which
     request finishes first. */
  const buffers: Buffer[] = new Array(chunks.length);
  let next = 0;
  let done = 0;

  async function worker() {
    for (;;) {
      const i = next++;
      if (i >= chunks.length) return;

      if (Date.now() > deadline) {
        throw new Error(
          `ran out of time after ${done}/${chunks.length} chunks — the speech service is rate limiting heavily right now`
        );
      }

      buffers[i] = await synthesize(chunks[i], {
        label: `chunk ${i + 1}/${chunks.length}`,
      });
      done++;
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, chunks.length) }, worker)
  );

  /* A hole here would mean a worker returned without filling its slot, which
     Buffer.concat would silently skip — producing audio that is missing a
     passage rather than failing. Cheap to check, impossible to hear. */
  const missing = buffers.findIndex((b) => !b || b.length === 0);
  if (missing !== -1) {
    throw new Error(`chunk ${missing + 1}/${chunks.length} produced no audio`);
  }

  const final = Buffer.concat(buffers);

  if (final.length === 0) {
    throw new Error("All chunks generated but final buffer is empty");
  }

  console.log(
    `[TTS] ${chunks.length} chunk(s) done, ${final.length} bytes, pacing ${JSON.stringify(pacingState())}`
  );

  return final;
}

// ── Route handler ───────────────────────────────────────────────────────────

export async function GET(req: NextRequest) {
  const slug = req.nextUrl.searchParams.get("slug");
  if (!slug) {
    return NextResponse.json({ error: "Missing slug" }, { status: 400 });
  }

  const post = await getPostBySlug(slug);
  if (!post || !post.body_html) {
    return NextResponse.json({ error: "Article not found" }, { status: 404 });
  }

  const plainText = stripHtml(post.body_html);

  if (!plainText || plainText.trim().length < 10) {
    return NextResponse.json(
      { error: "Article text too short for TTS" },
      { status: 400 }
    );
  }

  // Cap at 50k chars to keep generation time reasonable
  const text =
    plainText.length > 50_000 ? plainText.slice(0, 50_000) : plainText;

  const path = audioPath(slug, text);
  const cachedUrl = await findCached(path);

  /* The player asks first so it knows whether to play immediately or show a
     progress bar, and for how long. Cheap: a storage list, no synthesis. */
  if (req.nextUrl.searchParams.get("probe") === "1") {
    const chunkCount = Math.max(1, Math.ceil(text.length / 3000));
    const rounds = Math.ceil(chunkCount / CONCURRENCY);
    return NextResponse.json(
      {
        cached: !!cachedUrl,
        url: cachedUrl ?? null,
        estimatedSeconds: cachedUrl ? 0 : rounds * SECONDS_PER_ROUND,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  }

  // Already synthesised for this exact text — hand off to the CDN copy.
  if (cachedUrl) {
    console.log(`[TTS] cache hit for "${slug}"`);
    return NextResponse.redirect(cachedUrl, {
      status: 302,
      headers: { "Cache-Control": "public, max-age=3600" },
    });
  }

  /* The per-chunk client already retries hard (including through rate limits
     and across endpoints), so an outer attempt is only worth having for a
     failure that a whole fresh start might clear. One retry, and only if the
     budget can actually fund it. */
  const started = Date.now();
  const deadline = started + BUDGET_MS;
  const MAX_ATTEMPTS = 2;
  let lastError = "";
  let lastStatus: number | undefined;
  let ranOutOfTime = false;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      console.log(
        `[TTS] Attempt ${attempt}/${MAX_ATTEMPTS} for slug="${slug}" (${text.length} chars)`
      );

      const audioBuffer = await generateAudio(text, deadline);

      if (!looksLikeMp3(audioBuffer)) {
        console.warn(
          `[TTS] Warning: may not be valid MP3 (first bytes: 0x${audioBuffer[0]?.toString(16)} 0x${audioBuffer[1]?.toString(16)})`
        );
      }

      console.log(
        `[TTS] Success: ${audioBuffer.length} bytes for "${slug}"`
      );

      // Persist so this article is never synthesised again. Awaited, so a
      // second listener moments later gets the cache rather than a second run.
      await putCached(path, audioBuffer);

      return new NextResponse(new Uint8Array(audioBuffer), {
        headers: {
          "Content-Type": "audio/mpeg",
          "Content-Length": String(audioBuffer.length),
          "Cache-Control": "public, s-maxage=31536000, max-age=86400, immutable",
        },
      });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      lastError = msg;
      if (e instanceof EdgeTtsError) lastStatus = e.lastStatus;
      if (msg.includes("ran out of time")) ranOutOfTime = true;
      console.error(
        `[TTS] Attempt ${attempt}/${MAX_ATTEMPTS} failed: ${msg} (pacing ${JSON.stringify(pacingState())})`
      );

      // Don't start a second pass we cannot finish.
      const outOfBudget = Date.now() + 10_000 > deadline;
      if (attempt < MAX_ATTEMPTS && !outOfBudget) {
        await new Promise((r) => setTimeout(r, 2000));
      } else {
        break;
      }
    }
  }

  /* Say something the reader can act on. "Rate limited, try again shortly" is
     a different instruction from "this article can't be narrated", and the
     player renders this string verbatim next to its Retry button. */
  const rateLimited = lastStatus === 429 || ranOutOfTime;
  const friendly = rateLimited
    ? "The speech service is busy right now. Try again in a minute."
    : `Audio could not be generated: ${lastError}`;

  return NextResponse.json(
    {
      error: friendly,
      detail: lastError,
      retryable: true,
      elapsedMs: Date.now() - started,
    },
    { status: rateLimited ? 503 : 500, headers: { "Cache-Control": "no-store" } }
  );
}
