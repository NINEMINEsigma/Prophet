import { execFile } from "node:child_process";
import { delimiter, dirname, extname, isAbsolute } from "node:path";
import * as vscode from "vscode";
import type { ToolExecution } from "./run";

const maxBytes = 5 * 1024 * 1024;
const maxImageBytes = 32 * 1024 * 1024;
const images = new Map([[".png", "png"], [".jpg", "jpeg"], [".jpeg", "jpeg"], [".gif", "gif"], [".webp", "webp"]]);
// Force container demuxers: never let a renamed playlist select other files or URLs.
const audio = new Map([[".wav", "wav"], [".mp3", "mp3"], [".m4a", "mov"], [".ogg", "ogg"], [".opus", "ogg"], [".flac", "flac"], [".aac", "aac"]]);
const video = new Map([[".mp4", "mov"], [".mov", "mov"], [".webm", "matroska"], [".mkv", "matroska"], [".avi", "avi"]]);

function imageType(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "jpeg";
  if (/^GIF8[79]a$/.test(bytes.toString("latin1", 0, 6))) return "gif";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "webp";
}

const nativeTypes = new Map([[".mp4", "video/mp4"], [".mov", "video/quicktime"], [".webm", "video/webm"], [".avi", "video/x-msvideo"]]);
const maxVideoBytes = 32 * 1024 * 1024;
const frameHint = 'Use mode: "frame" with optional start_seconds for a single PNG.';

// Count image descriptors, skipping color tables and compressed sub-blocks.
function gifFrames(bytes: Buffer) {
  const tableSize = (flags: number) => flags & 128 ? 3 << ((flags & 7) + 1) : 0;
  let frames = 0;
  let pos = 13 + tableSize(bytes[10]);
  while (pos < bytes.length) {
    const marker = bytes[pos++];
    if (marker === 0x3b) break;
    if (marker === 0x2c) {
      frames++;
      pos += 9 + tableSize(bytes[pos + 8]) + 1; // descriptor, local table, LZW code size
    } else if (marker === 0x21) {
      pos++; // extension label
    } else if (marker === 0) continue;
    else throw new Error("Invalid GIF block.");
    while (bytes[pos]) pos += 1 + bytes[pos];
    pos++;
  }
  return frames > 1 ? frames : 0;
}

function webpFrames(bytes: Buffer) {
  let frames = 0;
  let animated = false;
  for (let pos = 12; pos + 8 <= bytes.length;) {
    const tag = bytes.toString("latin1", pos, pos + 4);
    const size = bytes.readUInt32LE(pos + 4);
    if (tag === "ANMF") frames++;
    if (tag === "ANIM" || (tag === "VP8X" && (bytes[pos + 8] & 2))) animated = true;
    pos += 8 + size + (size & 1);
  }
  if (animated && !frames) throw new Error("Animated WebP has no readable frames. Convert it to MP4 first.");
  return frames;
}

function nativeQuestion(args: Record<string, unknown>) {
  if (args.start_seconds !== undefined || args.duration_seconds !== undefined) {
    throw new Error(`Full media does not accept start_seconds or duration_seconds. ${frameHint}`);
  }
  if (args.question !== undefined && typeof args.question !== "string") throw new Error("Expected a text question.");
  return args.question?.trim() || "Describe the full video in chronological order, including actions, motion, scene changes and key timestamps.";
}

function seconds(value: unknown, fallback: number, min: number, max: number) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`Expected a time between ${min} and ${max} seconds.`);
  }
  return value;
}

async function decode(path: string, format: string, mode: string, start: number, duration: number, signal: AbortSignal) {
  const output = mode === "frame"
    ? ["-map", "0:v:0", "-frames:v", "1", "-c:v", "png", "-f", "image2pipe"]
    : mode === "audio"
    ? ["-map", "0:a:0", "-t", String(duration), "-ac", "1", "-ar", "16000", "-f", "s16le"]
    : ["-filter_complex", `[0:a:0]atrim=duration=${duration},aresample=16000,showwavespic=s=1000x240:colors=cyan`,
      "-frames:v", "1", "-c:v", "png", "-f", "image2pipe"];
  const input = ["-f", format, "-ss", String(start), ...(mode === "frame" ? [] : ["-t", String(duration)]), "-i", path];
  const limit = maxBytes;
  const failure = format === "webp" ? "This FFmpeg build could not extract an animated WebP frame. Convert to MP4 first."
    : `FFmpeg could not decode the requested stream within 20 seconds and ${limit / 1048576} MiB. Check the timestamp, stream and file format.`;
  return ffmpeg([...input, ...output], signal, limit, failure);
}

function ffmpeg(args: string[], signal: AbortSignal, maxBuffer: number, failure: string) {
  // Never resolve an executable from the workspace's current directory.
  const env = { PATH: (process.env.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter), SystemRoot: process.env.SystemRoot };
  return new Promise<Buffer>((resolve, reject) => {
    execFile("ffmpeg", ["-nostdin", "-v", "error", "-protocol_whitelist", "file", ...args, "pipe:1"], {
      env, cwd: dirname(process.execPath), encoding: "buffer", signal, timeout: 20000, maxBuffer, windowsHide: true
    }, (error, bytes) => {
      if (error?.code === "ENOENT") return reject(new Error("Install FFmpeg on the extension host PATH and restart VS Code to decode media."));
      if (error || !bytes.length) return reject(new Error(failure));
      resolve(bytes);
    });
  });
}

function wav(pcm: Buffer) {
  const header = Buffer.from("524946460000000057415645666d74201000000001000100803e0000007d0000020010006461746100000000", "hex");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]).toString("base64");
}

export async function readMedia(uri: vscode.Uri, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolExecution> {
  const ext = extname(uri.path).toLowerCase();
  const stat = await vscode.workspace.fs.stat(uri);
  if (!(stat.type & vscode.FileType.File) || !stat.size) throw new Error("Choose a non-empty media file.");
  const name = `${args.path} (${stat.size} bytes)`;
  const type = images.get(ext);
  const mode = args.mode === undefined ? "auto" : args.mode;
  const full = mode === "auto" || mode === "video";
  let format = video.get(ext) ?? audio.get(ext);
  if (type) {
    if (stat.size > maxImageBytes) throw new Error("Choose an image up to 32 MiB.");
    const bytes = Buffer.from(await vscode.workspace.fs.readFile(uri));
    if (bytes.length > maxImageBytes || imageType(bytes) !== type) throw new Error("Invalid image signature or size.");
    const frames = type === "gif" ? gifFrames(bytes) : type === "webp" ? webpFrames(bytes) : 0;
    if (!frames) {
      if (mode !== "auto" || args.start_seconds !== undefined || args.duration_seconds !== undefined) throw new Error("For static images provide only the path and optional folder.");
      return { text: `${name}: image/${type}`, image: `data:image/${type};base64,${bytes.toString("base64")}` };
    }
    if (full) {
      nativeQuestion(args);
      // Animated images use the native image content block (image_url on Chat).
      return {
        text: `${name}: original animated image/${type}, ${frames} frames. Playback depends on the model; report only observed motion.`,
        image: `data:image/${type};base64,${bytes.toString("base64")}`,
        asUser: true,
      };
    }
    if (mode !== "frame") throw new Error("Choose auto, video or frame for an animation.");
    format = type;
  }
  if (!format) throw new Error("Unsupported media extension. Choose a supported image, audio or video file.");
  if (video.has(ext) && full) {
    const question = nativeQuestion(args);
    const mime = nativeTypes.get(ext);
    if (!mime) throw new Error(`Full video requires MP4, MOV, WebM or AVI. ${frameHint}`);
    if (stat.size > maxVideoBytes) throw new Error(`Native video exceeds 32 MiB. ${frameHint}`);
    const bytes = Buffer.from(await vscode.workspace.fs.readFile(uri));
    if (!bytes.length || bytes.length > maxVideoBytes) throw new Error(`Invalid native video size. ${frameHint}`);
    return { text: `${name}: full ${mime}`, video: { bytes, mime, question } };
  }
  if (uri.scheme !== "file" || !vscode.workspace.isTrusted) throw new Error("FFmpeg requires a trusted file-system workspace.");
  if (mode !== "auto" && mode !== "frame" && mode !== "audio" && mode !== "waveform") throw new Error("Choose auto, video, frame, waveform or audio.");
  if (mode === "frame" && (audio.has(ext) || args.duration_seconds !== undefined)) throw new Error("Use frame for a video or animation timestamp only, without duration_seconds.");
  const start = seconds(args.start_seconds, 0, 0, 86400);
  const duration = seconds(args.duration_seconds, 10, 0.1, 30);
  const bytes = await decode(uri.fsPath, format, mode, start, duration, signal);
  if (mode === "audio") return { text: `${name}: audio at ${start}s, ${bytes.length / 32000}s, mono 16 kHz WAV`, audio: wav(bytes) };
  const text = mode === "frame" ? `video frame at ${start}s` : `waveform from ${start}s for up to ${duration}s (visual only, not speech or a transcript)`;
  return { text: `${name}: ${text}`, image: `data:image/png;base64,${bytes.toString("base64")}` };
}
