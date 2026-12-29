import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

function failure(code) {
  return Object.assign(new Error(code), { code });
}

// Pass a seekable file descriptor, never an input path. Even a playlist disguised as
// media cannot open a second local file or a network URL. Never forward stderr,
// tags or filenames from untrusted media to the caller or to the worker log.
async function run(tool, source, args, signal) {
  signal?.throwIfAborted();
  const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const input = ['-loglevel', 'error', '-cpucount', '2', '-threads', '2', '-max_alloc', '134217728',
      '-protocol_whitelist', 'fd', '-fd', '3', '-i', 'fd:'];
    return await new Promise((resolve, reject) => {
      const child = spawn(tool, [...input, ...args], {
        env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
        stdio: ['ignore', 'pipe', 'ignore', file.fd],
      });
      const stop = () => child.kill('SIGKILL');
      signal?.addEventListener('abort', stop, { once: true });
      if (signal?.aborted) stop();
      let result = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        if (result.length + chunk.length > 65536) stop();
        else result += chunk;
      });
      child.on('error', () => reject(failure('TRANSCODE_FAILED')));
      child.on('close', code => {
        signal?.removeEventListener('abort', stop);
        if (signal?.aborted) reject(signal.reason);
        else if (code === 0) resolve(result);
        else reject(failure(tool === 'ffprobe' ? 'INVALID_MEDIA' : 'TRANSCODE_FAILED'));
      });
    });
  } finally {
    await file.close();
  }
}

async function probe(path, signal) {
  const result = await run('ffprobe', path, [
    '-count_packets', '-read_intervals', '%+#64', '-show_entries',
    'stream=index,codec_type,codec_name,width,height,duration,nb_read_packets,nb_frames:stream_disposition=attached_pic:format=duration',
    '-of', 'json',
  ], signal);
  const { streams, format } = JSON.parse(result);
  const video = streams?.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const audio = streams?.find(s => s.codec_type === 'audio');
  if (!video?.width || !video.height) throw failure('INVALID_MEDIA');
  const seconds = Number(video.duration) || Number(format?.duration) || 0;
  const still = !audio && Number(video.nb_frames ?? video.nb_read_packets) === 1;
  return { video, audio, seconds, still };
}

function scale(long, short) {
  if (long === short) return "scale=w='min(iw," + long + ")':h='min(ih," + short + ")':force_original_aspect_ratio=decrease";
  // FFmpeg applies the input display matrix before scaling, including phone rotation.
  return "scale=w='min(iw,if(gte(iw,ih)," + long + ',' + short +
    "))':h='min(ih,if(gte(iw,ih)," + short + ',' + long +
    "))':force_original_aspect_ratio=decrease:force_divisible_by=2";
}

// A bitrate target is an estimate, not an acceptance check. Retry from the
// original at the next resolution if the complete output actually exceeds it.
function* encodings(info, bytes, image) {
  if (image) {
    for (const side of [2560, 1920, 1280, 960, 640, 320]) {
      yield ['-frames:v', '1', '-an', '-vf', scale(side, side), '-c:v', 'mjpeg', '-q:v', '3', '-f', 'image2', '-update', '1'];
    }
    return;
  }
  const total = info.seconds > 0 ? Math.floor(bytes * 8 * 0.88 / info.seconds) : 8_000_000;
  const audio = info.audio ? Math.min(96_000, Math.max(16_000, Math.floor(total / 6))) : 0;
  for (const [long, short, minimum, ceiling, fps] of [
    [1920, 1080, 2_500_000, 8_000_000, 30],
    [1280, 720, 900_000, 4_000_000, 30],
    [960, 540, 400_000, 1_500_000, 24],
    [640, 360, 150_000, 700_000, 20],
    [426, 240, 60_000, 300_000, 12],
    [256, 144, 0, 120_000, 6],
  ]) {
    if (total - audio < minimum) continue;
    const rate = String(Math.max(16_000, Math.min(total - audio, ceiling)));
    yield [
      '-vf', scale(long, short), '-fpsmax', String(fps),
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-crf', '21',
      '-maxrate', rate, '-bufsize', rate,
      ...(audio ? ['-map', '0:' + info.audio.index, '-c:a', 'aac', '-ac', audio < 64_000 ? '1' : '2', '-b:a', String(audio)] : ['-an']),
      '-movflags', '+faststart', '-f', 'mp4',
    ];
  }
}

/** One private, seekable upload in. One checked, complete file in the caller's scratch directory out. */
export async function normalize(source, directory, { bytes, signal, kind }) {
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > 16 * 1024 * 1024) throw failure('TOO_LARGE');
  const input = await probe(source, signal);
  const image = input.still && (kind === 'image' || !input.seconds);
  const path = join(directory, randomUUID() + (image ? '.jpg' : '.mp4'));
  const type = image ? 'image/jpeg' : 'video/mp4';
  for (const args of encodings(input, bytes, image)) {
    let keep = false;
    try {
      await run('ffmpeg', source, [
        '-nostdin', '-xerror', '-filter_threads', '1', '-threads', '2',
        '-map_metadata', '-1', '-map_chapters', '-1', '-sn', '-dn', '-map', '0:' + input.video.index,
        // Bound scratch usage even if the input lies about duration. Any export
        // hitting this guard exceeds the budget and is always discarded.
        ...args, '-fs', String(bytes + 1), path,
      ], signal);
      const { size } = await stat(path);
      if (size > bytes) continue;
      const output = await probe(path, signal);
      if (output.video.codec_name !== (image ? 'mjpeg' : 'h264') ||
          (input.audio && (output.audio?.codec_name !== 'aac' || Number(output.audio.duration) + 0.25 < Number(input.audio.duration))) ||
          (!image && (!output.seconds || output.seconds + 0.25 < input.seconds))) {
        throw failure('TRANSCODE_FAILED');
      }
      signal?.throwIfAborted();
      keep = true;
      return { path, type };
    } finally {
      if (!keep) await rm(path, { force: true });
    }
  }
  throw failure('TOO_LARGE');
}
