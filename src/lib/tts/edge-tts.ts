import crypto from "crypto";
import WebSocket from "ws";

/* ── Edge read-aloud TTS client ──────────────────────────────────────────────
   Replaces the `msedge-tts` package, which cannot work any more: in October
   2026 Microsoft retired WebSocket synthesis on speech.platform.bing.com and
   moved it to api.msedgeservices.com, changing the auth parameter's name at
   the same time. Every published version of that package (through 2.1.1,
   2026-10-25) still points at the old host, so it returns 403 on every call.
   Measured against the live service while writing this:

     old host, any Sec-MS-GEC-Version, with/without Origin ... 403 on all
     new host + TrustedClientToken= ........................... 403
     new host + Ocp-Apim-Subscription-Key= + "2-" version ..... 403
     new host + Ocp-Apim-Subscription-Key= + "1-" version ..... connects

   The voices-list endpoint on the OLD host still answers 200, which is what
   makes this failure look intermittent from the outside: it is not. Every
   fresh synthesis fails; only articles whose MP3 was already cached still
   play.

   The other half of the problem is that the new endpoint is rate limited far
   harder than the old one. Measured here, sequentially, six handshakes:

     no gap .................. 3/6    gap 700ms ... 4/6    gap 1500ms ... 5/6
     concurrency 2 (1.2s) .... 4/6    concurrency 3 (1.2s) ... 3/6

   So there is no pacing that is simply "safe", and more concurrency makes it
   strictly worse. Reliability therefore comes from retrying 429s rather than
   from trying to stay under a limit: the pacer below keeps us near the rate
   the service tolerates, and the retry loop absorbs what still bounces.
   ──────────────────────────────────────────────────────────────────────── */

const TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const CHROMIUM_FULL_VERSION = "143.0.3650.75";
const CHROMIUM_MAJOR = CHROMIUM_FULL_VERSION.split(".")[0];

/** Seconds between the Windows epoch (1601-01-01) and the Unix epoch. */
const WIN_EPOCH_OFFSET = 11_644_473_600;
/** The service buckets the GEC token into five-minute windows. */
const GEC_WINDOW_SECONDS = 300;

export type EdgeTtsOutputFormat =
  | "audio-24khz-96kbitrate-mono-mp3"
  | "audio-24khz-48kbitrate-mono-mp3"
  | "audio-16khz-32kbitrate-mono-mp3";

type Profile = {
  name: string;
  wss: string;
  /** The query parameter the host expects the client token under. */
  tokenParam: "Ocp-Apim-Subscription-Key" | "TrustedClientToken";
  gecVersionPrefix: "1" | "2";
};

/* Ordered by what currently works. The legacy entry is kept deliberately: it
   costs nothing until the primary fails, and if Microsoft moves again — they
   have now done so twice — a working host may be one entry away rather than a
   redeploy away. `preferredProfile` remembers which one last succeeded. */
const PROFILES: Profile[] = [
  {
    name: "msedgeservices",
    wss: "wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1",
    tokenParam: "Ocp-Apim-Subscription-Key",
    gecVersionPrefix: "1",
  },
  {
    name: "bing-legacy",
    wss: "wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1",
    tokenParam: "TrustedClientToken",
    gecVersionPrefix: "1",
  },
];

let preferredProfile = 0;

/* The service signs requests against ITS clock. A machine running a few
   minutes fast or slow lands in the wrong five-minute GEC window and gets a
   403 that no amount of retrying will fix. On 403 we read the response's Date
   header and carry the difference forward, which is how the reference Python
   client handles it. */
let clockSkewSeconds = 0;

/** Handshakes are paced globally; 429 widens the gap, success narrows it. */
const PACE_MIN_MS = 450;
const PACE_MAX_MS = 6_000;
let paceMs = 1_200;
let nextSlot = 0;

function jitter(ms: number): number {
  return Math.round(ms * (0.5 + Math.random() * 0.5));
}

/** Reserve the next send slot, so concurrent callers queue instead of bursting. */
async function takeSlot(): Promise<void> {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + paceMs;
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

function slowDown() {
  paceMs = Math.min(PACE_MAX_MS, Math.round(paceMs * 1.6));
}
function speedUp() {
  paceMs = Math.max(PACE_MIN_MS, Math.round(paceMs * 0.92));
}

function secMsGec(): string {
  let ticks = Math.floor(Date.now() / 1000) + clockSkewSeconds + WIN_EPOCH_OFFSET;
  ticks -= ticks % GEC_WINDOW_SECONDS;
  // The service counts in 100-nanosecond intervals.
  ticks *= 10_000_000;
  return crypto
    .createHash("sha256")
    .update(`${ticks.toFixed(0)}${TRUSTED_CLIENT_TOKEN}`, "utf8")
    .digest("hex")
    .toUpperCase();
}

const connectionId = () => crypto.randomUUID().replace(/-/g, "");
const muid = () => crypto.randomBytes(16).toString("hex").toUpperCase();

function buildUrl(p: Profile): string {
  const q = new URLSearchParams();
  q.append("ConnectionId", connectionId());
  q.append(p.tokenParam, TRUSTED_CLIENT_TOKEN);
  q.append("Sec-MS-GEC", secMsGec());
  q.append("Sec-MS-GEC-Version", `${p.gecVersionPrefix}-${CHROMIUM_FULL_VERSION}`);
  return `${p.wss}?${q.toString()}`;
}

function headers(): Record<string, string> {
  return {
    "User-Agent":
      `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ` +
      `Chrome/${CHROMIUM_MAJOR}.0.0.0 Safari/537.36 Edg/${CHROMIUM_MAJOR}.0.0.0`,
    "Accept-Encoding": "gzip, deflate, br, zstd",
    "Accept-Language": "en-US,en;q=0.9",
    Pragma: "no-cache",
    "Cache-Control": "no-cache",
    Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
    Cookie: `muid=${muid()};`,
  };
}

/** XML-escape, because the text is interpolated into SSML. */
function escapeSsml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    readonly serverDate?: string
  ) {
    super(`handshake rejected: HTTP ${status}`);
    this.name = "HttpStatusError";
  }
}

const AUDIO_PATH_DELIM = Buffer.from("Path:audio\r\n");

/**
 * Pull the audio payload out of one binary frame.
 *
 * Frames are `<uint16be headerLength><headers><audio>`. We trust that prefix
 * but sanity-check it against the textual header terminator, because a frame
 * whose declared length is wrong would otherwise splice header bytes into the
 * MP3 and produce a file that plays as a burst of noise rather than failing.
 */
function frameAudio(frame: Buffer): Buffer | null {
  if (frame.length < 2) return null;
  const headerLength = frame.readUInt16BE(0);
  const start = 2 + headerLength;
  if (headerLength > 0 && start <= frame.length) {
    const header = frame.subarray(2, start);
    if (header.includes(AUDIO_PATH_DELIM)) return frame.subarray(start);
  }
  // Fallback: locate the end of the textual header block directly.
  const at = frame.indexOf(AUDIO_PATH_DELIM);
  if (at === -1) return null;
  return frame.subarray(at + AUDIO_PATH_DELIM.length);
}

export type SynthesizeOptions = {
  voice?: string;
  format?: EdgeTtsOutputFormat;
  /** Whole-attempt ceiling, including connect and streaming. */
  timeoutMs?: number;
  rate?: string;
  pitch?: string;
};

/** One connection, one synthesis. Throws on any failure. */
async function synthesizeOnce(
  text: string,
  profile: Profile,
  opts: Required<Pick<SynthesizeOptions, "voice" | "format" | "timeoutMs" | "rate" | "pitch">>
): Promise<Buffer> {
  await takeSlot();

  return new Promise<Buffer>((resolve, reject) => {
    const id = connectionId();
    const parts: Buffer[] = [];
    let settled = false;
    let ws: WebSocket;

    const finish = (err: Error | null, buf?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws?.removeAllListeners();
        /* Re-attach a sink BEFORE tearing the socket down. Once the real
           listeners are gone a late 'error' would be unhandled, and an
           unhandled 'error' on an EventEmitter takes the whole process down —
           which on a rejected handshake would crash the function instead of
           returning a 500. */
        ws?.on("error", () => {});
        /* close() on a socket that never finished connecting throws
           ("closed before the connection was established"), which is exactly
           the case we hit most: a 403 or 429 upgrade rejection. Only the OPEN
           state can be closed politely; anything else gets destroyed. */
        if (ws?.readyState === WebSocket.OPEN) ws.close();
        else ws?.terminate();
      } catch {
        /* socket already gone */
      }
      if (err) reject(err);
      else resolve(buf!);
    };

    const timer = setTimeout(() => {
      try {
        ws?.terminate();
      } catch {
        /* nothing to terminate */
      }
      finish(new Error(`timed out after ${opts.timeoutMs}ms`));
    }, opts.timeoutMs);

    try {
      ws = new WebSocket(buildUrl(profile), { headers: headers() });
    } catch (e) {
      return finish(e instanceof Error ? e : new Error(String(e)));
    }

    // Fires before 'error' when the server refuses the upgrade, and carries
    // the status and Date header the retry logic needs.
    ws.on("unexpected-response", (_req, res) => {
      const date = Array.isArray(res.headers?.date) ? res.headers.date[0] : res.headers?.date;
      res.resume(); // drain, or the socket is left half-open
      finish(new HttpStatusError(res.statusCode ?? 0, date));
    });

    ws.on("error", (e) => finish(e instanceof Error ? e : new Error(String(e))));

    ws.on("open", () => {
      const stamp = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");
      ws.send(
        `X-Timestamp:${stamp()}\r\nContent-Type:application/json; charset=utf-8\r\n` +
          `Path:speech.config\r\n\r\n` +
          JSON.stringify({
            context: {
              synthesis: {
                audio: {
                  metadataoptions: {
                    sentenceBoundaryEnabled: "false",
                    wordBoundaryEnabled: "false",
                  },
                  outputFormat: opts.format,
                },
              },
            },
          })
      );

      const ssml =
        `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>` +
        `<voice name='${opts.voice}'>` +
        `<prosody rate='${opts.rate}' pitch='${opts.pitch}'>${escapeSsml(text)}</prosody>` +
        `</voice></speak>`;

      ws.send(
        `X-RequestId:${id}\r\nContent-Type:application/ssml+xml\r\n` +
          `X-Timestamp:${stamp()}\r\nPath:ssml\r\n\r\n${ssml}`
      );
    });

    ws.on("message", (data: Buffer | ArrayBuffer, isBinary: boolean) => {
      const frame = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (isBinary) {
        const audio = frameAudio(frame);
        if (audio?.length) parts.push(audio);
        return;
      }
      const msg = frame.toString("utf8");
      if (msg.includes("Path:turn.end")) finish(null, Buffer.concat(parts));
    });

    ws.on("close", () => {
      // turn.end normally settles first; a close before it means a truncated
      // stream, which must not be mistaken for a complete one.
      if (!settled) finish(new Error("socket closed before turn.end"));
    });
  });
}

/** True for an MP3: either an ID3 tag or an MPEG frame-sync word. */
export function looksLikeMp3(buf: Buffer): boolean {
  if (buf.length < 4) return false;
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return true;
  return buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0;
}

export class EdgeTtsError extends Error {
  constructor(
    message: string,
    readonly attempts: number,
    readonly lastStatus?: number
  ) {
    super(message);
    this.name = "EdgeTtsError";
  }
}

/**
 * Synthesise one chunk of text to MP3, retrying through rate limits and
 * failing over between endpoint profiles.
 *
 * Retries are generous on purpose: a 429 here is the service's normal
 * behaviour under load, not an error, and the caller has nothing useful to do
 * with a half-finished article.
 */
export async function synthesize(
  text: string,
  options: SynthesizeOptions & { maxAttempts?: number; label?: string } = {}
): Promise<Buffer> {
  const opts = {
    voice: options.voice ?? "en-US-JennyNeural",
    format: options.format ?? ("audio-24khz-96kbitrate-mono-mp3" as EdgeTtsOutputFormat),
    timeoutMs: options.timeoutMs ?? 45_000,
    rate: options.rate ?? "0%",
    pitch: options.pitch ?? "0Hz",
  };
  const maxAttempts = options.maxAttempts ?? 8;
  const label = options.label ?? "chunk";

  let lastError: Error | null = null;
  let lastStatus: number | undefined;
  let forbiddenInARow = 0;
  /* Which endpoint this call is talking to. It moves only on 403 — see the
     403 branch below for why a 429 must NOT move it. */
  let profileIndex = preferredProfile;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const profile = PROFILES[profileIndex % PROFILES.length];

    try {
      const buf = await synthesizeOnce(text, profile, opts);

      if (buf.length === 0) throw new Error("stream produced 0 bytes");
      if (!looksLikeMp3(buf)) {
        throw new Error(`stream produced ${buf.length} bytes that are not MP3`);
      }

      preferredProfile = PROFILES.indexOf(profile);
      speedUp();
      return buf;
    } catch (e) {
      lastError = e instanceof Error ? e : new Error(String(e));

      let waitMs = 700 * 2 ** (attempt - 1);

      if (lastError instanceof HttpStatusError) {
        lastStatus = lastError.status;

        if (lastError.status === 429) {
          /* Rate limited. This means the endpoint is WORKING and we are simply
             asking too fast, so stay on it — an earlier version rotated to the
             fallback here and burned two attempts against a host that is dead,
             which is pure latency. Back off and come back to the same door. */
          forbiddenInARow = 0;
          slowDown();
          waitMs = Math.max(waitMs, paceMs * 2);
        } else if (lastError.status === 403) {
          forbiddenInARow++;
          /* 403 is the signal the contract itself broke — a wrong GEC window,
             or Microsoft moving the endpoint again. Try the clock first,
             because that is the cheap and reversible explanation.

             Only act on a skew big enough to matter: the GEC window is 300s
             wide, so anything under half a minute cannot change which window
             we land in, and reacting to it would just be chasing noise (a dead
             host's 403 was feeding us 2-second "corrections"). */
          if (lastError.serverDate) {
            const serverMs = Date.parse(lastError.serverDate);
            if (Number.isFinite(serverMs)) {
              const skew = Math.round((serverMs - Date.now()) / 1000);
              if (Math.abs(skew) >= 30 && skew !== clockSkewSeconds) {
                clockSkewSeconds = skew;
                console.warn(`[edge-tts] clock skew ${skew}s applied from server Date`);
                waitMs = 250;
              }
            }
          }
          // Two 403s running means this endpoint is wrong, not our clock.
          if (forbiddenInARow >= 2) {
            profileIndex = (profileIndex + 1) % PROFILES.length;
            forbiddenInARow = 0;
          }
        }
      }

      if (attempt >= maxAttempts) break;

      console.warn(
        `[edge-tts] ${label} attempt ${attempt}/${maxAttempts} on ${profile.name} failed: ${lastError.message}`
      );
      await new Promise((r) => setTimeout(r, jitter(Math.min(waitMs, 15_000))));
    }
  }

  throw new EdgeTtsError(
    `${label} failed after ${maxAttempts} attempts: ${lastError?.message ?? "unknown error"}`,
    maxAttempts,
    lastStatus
  );
}

/** Exposed so the route can report what pacing the service is allowing. */
export function pacingState() {
  return { paceMs, clockSkewSeconds, profile: PROFILES[preferredProfile]?.name };
}
