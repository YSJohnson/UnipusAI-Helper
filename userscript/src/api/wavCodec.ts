/**
 * 纯 JS WAV 编解码、结构校验、降采样、拼接与音频格式检测。
 * 零外部依赖，兼容 Node / Vitest 与浏览器环境。
 */

/** 超过该体积的 WAV 先降采样再上传（约 2 分钟 44.1k 立体声 ≈ 20MB，直接上传会被接口拒绝）。 */
export const WAV_DOWNSAMPLE_MIN_BYTES = 3_000_000;
const WAV_TARGET_RATE = 16000;
const WAV_MIN_DURATION_SECONDS = 0.1;

/** WAVE_FORMAT_EXTENSIBLE 标准 PCM SubFormat GUID 的后 14 字节。 */
const KSDATAFORMAT_SUBTYPE_PCM_TAIL: readonly number[] = [
  0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00,
  0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
];

/** 流式占位长度 data 块尾部可能出现的已知元数据 chunk ID。 */
const KNOWN_TRAILING_CHUNKS: ReadonlySet<string> = new Set([
  'LIST',
  'INFO',
  'id3 ',
  'ID3 ',
  'bext',
  'cue ',
  'smpl',
  'fact',
  'PEAK',
  'DISP',
  'JUNK',
  'PAD ',
]);

export interface ParsedWav {
  fmtBytes: Uint8Array;
  dataBytes: Uint8Array;
}

export interface PcmWavLayout {
  format: number;
  channels: number;
  sampleRate: number;
  bits: number;
  dataStart: number;
  dataLen: number;
}

interface ScannedDataPart {
  start: number;
  length: number;
}

interface ScannedWav {
  fmtBytes: Uint8Array;
  audioFormat: number;
  effectiveFormat: number;
  channels: number;
  sampleRate: number;
  blockAlign: number;
  bits: number;
  dataParts: ScannedDataPart[];
  totalData: number;
}

export function readAscii(view: DataView, offset: number, length: number): string {
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += String.fromCharCode(view.getUint8(offset + i));
  }
  return out;
}

function writeAscii(target: Uint8Array, offset: number, value: string): void {
  for (let i = 0; i < value.length; i += 1) {
    target[offset + i] = value.charCodeAt(i);
  }
}

function isPrintableFourCc(view: DataView, offset: number): boolean {
  for (let i = 0; i < 4; i += 1) {
    const code = view.getUint8(offset + i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

function isStreamingPlaceholderSize(size: number): boolean {
  return size === 0x7fffff9b || size === 0x7fffffff || size === 0xffffffff;
}

/**
 * 校验从 `start` 开始到 `bufferLength` 的字节是否构成合法的尾部元数据 chunk 链，
 * 避免流式占位长度 WAV 中随机 PCM 样本恰好撞上 `LIST`/`INFO` 等四字符导致误截断。
 */
function isValidTrailingChunkChain(view: DataView, start: number, bufferLength: number): boolean {
  let pos = start;
  let count = 0;
  while (pos + 8 <= bufferLength) {
    if (!isPrintableFourCc(view, pos)) return false;
    const id = readAscii(view, pos, 4);
    const size = view.getUint32(pos + 4, true);
    const body = pos + 8;
    const next = body + size + (size % 2);
    if (size === 0 && !KNOWN_TRAILING_CHUNKS.has(id)) return false;
    if (next > bufferLength) return false;
    if (id === 'LIST' && (size < 4 || !isPrintableFourCc(view, body))) return false;
    pos = next;
    count += 1;
  }
  return count > 0 && pos === bufferLength;
}

/** 在流式占位长度 data 块内查找尾部已知元数据 chunk 起点；未找到返回 `bufferLength`。 */
function findTrailingChunkOffset(view: DataView, dataStart: number, bufferLength: number): number {
  const limit = bufferLength - 8;
  for (let pos = dataStart; pos <= limit; pos += 1) {
    const b0 = view.getUint8(pos);
    // 快速跳过非 ASCII 字节，降低长 PCM 扫描开销
    if (b0 < 0x20 || b0 > 0x7e) continue;
    const id = readAscii(view, pos, 4);
    if (!KNOWN_TRAILING_CHUNKS.has(id)) continue;
    if (isValidTrailingChunkChain(view, pos, bufferLength)) {
      return pos;
    }
  }
  return bufferLength;
}

/** 解析并校验 `fmt ` 块的有效编码格式（对 `0xfffe` 校验标准 PCM SubFormat GUID 与有效位数）。 */
function resolveEffectiveFormat(fmtView: DataView): { format: number; bits: number } | null {
  if (fmtView.byteLength < 16) return null;
  const rawFormat = fmtView.getUint16(0, true);
  const bits = fmtView.getUint16(14, true);
  if (rawFormat !== 0xfffe) {
    return { format: rawFormat, bits };
  }
  // WAVE_FORMAT_EXTENSIBLE: 至少 40 字节，cbSize >= 22
  if (fmtView.byteLength < 40) return null;
  const cbSize = fmtView.getUint16(16, true);
  if (cbSize < 22) return null;
  const validBits = fmtView.getUint16(18, true);
  if (bits <= 0 || bits % 8 !== 0 || validBits <= 0 || validBits > bits) return null;
  const subFormatCode = fmtView.getUint16(24, true);
  if (subFormatCode !== 1) return null;
  for (let i = 0; i < KSDATAFORMAT_SUBTYPE_PCM_TAIL.length; i += 1) {
    if (fmtView.getUint8(26 + i) !== KSDATAFORMAT_SUBTYPE_PCM_TAIL[i]) return null;
  }
  return { format: 1, bits };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * 统一 RIFF/WAVE 扫描器：
 * - 支持 `data` 块出现在 `fmt ` 块之前；
 * - 拒绝不一致的多个 `fmt ` 块；
 * - 对流式占位长度 `data` 块识别并停在后续已知元数据 chunk 前；
 * - 校验 `0xfffe` SubFormat GUID 与有效位数；
 * - 对 PCM / IEEE float / Extensible 均校验 `blockAlign` 整帧对齐。
 */
function scanWavChunks(buffer: ArrayBuffer): ScannedWav | null {
  try {
    if (buffer.byteLength < 44) return null;
    const view = new DataView(buffer);
    if (readAscii(view, 0, 4) !== 'RIFF' || readAscii(view, 8, 4) !== 'WAVE') return null;

    let offset = 12;
    let fmtBytes: Uint8Array | null = null;
    const dataParts: ScannedDataPart[] = [];
    let totalData = 0;

    while (offset + 8 <= buffer.byteLength) {
      const id = readAscii(view, offset, 4);
      const rawSize = view.getUint32(offset + 4, true);
      const start = offset + 8;
      const remaining = buffer.byteLength - start;
      const placeholder = isStreamingPlaceholderSize(rawSize);

      if (rawSize > remaining) {
        if (id === 'data' && placeholder) {
          const end = findTrailingChunkOffset(view, start, buffer.byteLength);
          const actualLen = Math.max(0, end - start);
          if (actualLen > 0) {
            dataParts.push({ start, length: actualLen });
            totalData += actualLen;
          }
          break;
        }
        if (id === 'data' || id === 'fmt ') return null;
        break;
      }

      if (id === 'fmt ') {
        if (rawSize < 16 || placeholder) return null;
        const candidate = new Uint8Array(buffer.slice(start, start + rawSize));
        if (fmtBytes) {
          // 多个 fmt 块时拒绝冲突定义，不静默覆盖
          if (!bytesEqual(fmtBytes, candidate)) return null;
        } else {
          fmtBytes = candidate;
        }
      } else if (id === 'data') {
        if (rawSize > 0) {
          dataParts.push({ start, length: rawSize });
          totalData += rawSize;
        }
      }

      offset = start + rawSize + (rawSize % 2);
    }

    if (!fmtBytes || fmtBytes.length < 16 || !dataParts.length || totalData <= 0) return null;
    const fmtView = new DataView(fmtBytes.buffer, fmtBytes.byteOffset, fmtBytes.byteLength);
    const audioFormat = fmtView.getUint16(0, true);
    const channels = fmtView.getUint16(2, true);
    const sampleRate = fmtView.getUint32(4, true);
    const blockAlign = fmtView.getUint16(12, true);
    const resolved = resolveEffectiveFormat(fmtView);
    if (!resolved) return null;

    // PCM / IEEE float / WAVE_FORMAT_EXTENSIBLE 均必须整帧对齐，拒绝半帧
    if (audioFormat === 1 || audioFormat === 3 || audioFormat === 0xfffe) {
      if (blockAlign <= 0 || totalData % blockAlign !== 0) return null;
      for (const part of dataParts) {
        if (part.length % blockAlign !== 0) return null;
      }
    }

    return {
      fmtBytes,
      audioFormat,
      effectiveFormat: resolved.format,
      channels,
      sampleRate,
      blockAlign,
      bits: resolved.bits,
      dataParts,
      totalData,
    };
  } catch {
    return null;
  }
}

/** 构造标准 16 字节 PCM `fmt ` 块内容。 */
export function makePcmFmtBytes(sampleRate: number, channels = 1, bitsPerSample = 16): Uint8Array {
  const fmt = new Uint8Array(16);
  const view = new DataView(fmt.buffer);
  const blockAlign = channels * (bitsPerSample / 8);
  view.setUint16(0, 1, true);
  view.setUint16(2, channels, true);
  view.setUint32(4, sampleRate, true);
  view.setUint32(8, sampleRate * blockAlign, true);
  view.setUint16(12, blockAlign, true);
  view.setUint16(14, bitsPerSample, true);
  return fmt;
}

/**
 * 统一写入 RIFF/WAVE 头（兼容任意长度 `fmtBytes` 及 RIFF 2 字节偶对齐）。
 * 返回 `data` 块体起始字节偏移。
 */
export function writeWavHeader(out: ArrayBuffer, fmtBytes: Uint8Array, dataLength: number): number {
  const fmtPad = fmtBytes.length % 2;
  const dataOffset = 20 + fmtBytes.length + fmtPad + 8;
  const outBytes = new Uint8Array(out);
  const view = new DataView(out);
  writeAscii(outBytes, 0, 'RIFF');
  view.setUint32(4, out.byteLength - 8, true);
  writeAscii(outBytes, 8, 'WAVE');
  writeAscii(outBytes, 12, 'fmt ');
  view.setUint32(16, fmtBytes.length, true);
  outBytes.set(fmtBytes, 20);
  writeAscii(outBytes, 20 + fmtBytes.length + fmtPad, 'data');
  view.setUint32(24 + fmtBytes.length + fmtPad, dataLength, true);
  return dataOffset;
}

export function parseWavChunks(buffer: ArrayBuffer): ParsedWav | null {
  const scanned = scanWavChunks(buffer);
  if (!scanned) return null;
  const dataBytes = new Uint8Array(scanned.totalData);
  const source = new Uint8Array(buffer);
  let cursor = 0;
  for (const part of scanned.dataParts) {
    dataBytes.set(source.subarray(part.start, part.start + part.length), cursor);
    cursor += part.length;
  }
  return { fmtBytes: scanned.fmtBytes, dataBytes };
}

export function readPcmWavLayout(bytes: ArrayBuffer): PcmWavLayout | null {
  const scanned = scanWavChunks(bytes);
  if (!scanned || scanned.dataParts.length !== 1) return null;
  const only = scanned.dataParts[0];
  return {
    format: scanned.effectiveFormat,
    channels: scanned.channels,
    sampleRate: scanned.sampleRate,
    bits: scanned.bits,
    dataStart: only.start,
    dataLen: only.length,
  };
}

function clampToInt16(value: number): number {
  return Math.round(value < 0 ? Math.max(-1, value) * 0x8000 : Math.min(1, value) * 0x7fff);
}

/**
 * 纯 JS 把 PCM WAV 处理为适合 ASR 上传的单声道 16-bit PCM WAV：
 * - `sampleRate > 16000`：多声道取平均并按时间窗均值降采样到 16kHz 单声道 16-bit；
 * - `sampleRate <= 16000`：绝不升采样，也不做 `half=1` 均值模糊；
 *   - 若已为单声道 16-bit 整数 PCM，返回 `null`（无需重采样）；
 *   - 否则保持原采样率，仅做声道混缩/位深转换为单声道 16-bit；
 * - 仅支持整数 PCM（8/16/24/32bit）与 IEEE float（32/64bit）；压缩格式、非 WAV、过短或半帧返回 `null`。
 */
export function downsamplePcmWavTo16kMono(bytes: ArrayBuffer): ArrayBuffer | null {
  const scanned = scanWavChunks(bytes);
  if (!scanned) return null;
  const { effectiveFormat: format, channels, sampleRate, bits } = scanned;
  const intBits = format === 1 && [8, 16, 24, 32].includes(bits);
  const floatBits = format === 3 && [32, 64].includes(bits);
  if ((!intBits && !floatBits) || channels < 1 || channels > 8) return null;
  if (sampleRate < 8000 || sampleRate > 192000) return null;

  const bytesPerSample = bits / 8;
  const frameBytes = bytesPerSample * channels;
  if (frameBytes <= 0 || scanned.totalData % frameBytes !== 0) return null;
  const frames = scanned.totalData / frameBytes;
  if (frames < sampleRate * WAV_MIN_DURATION_SECONDS) return null;

  // 已为 <= 16kHz 单声道 16-bit 整数 PCM 时无需处理，避免无谓升采样或模糊
  if (sampleRate <= WAV_TARGET_RATE && channels === 1 && format === 1 && bits === 16) {
    return null;
  }

  // 多 data 块时先拼连续视图；单 data 块直接就地读取避免大缓冲重复分配
  let sampleBuffer: ArrayBuffer;
  let dataStart: number;
  if (scanned.dataParts.length === 1) {
    sampleBuffer = bytes;
    dataStart = scanned.dataParts[0].start;
  } else {
    const merged = new Uint8Array(scanned.totalData);
    const source = new Uint8Array(bytes);
    let cursor = 0;
    for (const part of scanned.dataParts) {
      merged.set(source.subarray(part.start, part.start + part.length), cursor);
      cursor += part.length;
    }
    sampleBuffer = merged.buffer;
    dataStart = 0;
  }

  const view = new DataView(sampleBuffer);
  const mono = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    for (let channel = 0; channel < channels; channel += 1) {
      const at = dataStart + frame * frameBytes + channel * bytesPerSample;
      if (format === 3) {
        sum += bits === 32 ? view.getFloat32(at, true) : view.getFloat64(at, true);
      } else if (bits === 16) {
        sum += view.getInt16(at, true) / 0x8000;
      } else if (bits === 8) {
        sum += (view.getUint8(at) - 128) / 128;
      } else if (bits === 24) {
        const raw = view.getUint8(at) | (view.getUint8(at + 1) << 8) | (view.getUint8(at + 2) << 16);
        sum += (raw & 0x800000 ? raw - 0x1000000 : raw) / 0x800000;
      } else {
        sum += view.getInt32(at, true) / 0x80000000;
      }
    }
    mono[frame] = sum / channels;
  }

  let targetRate: number;
  let out: Int16Array;
  if (sampleRate <= WAV_TARGET_RATE) {
    // 保持原采样率仅做声道混缩/位深转换，绝不升采样，也不做时间窗模糊
    targetRate = sampleRate;
    out = new Int16Array(frames);
    for (let index = 0; index < frames; index += 1) {
      out[index] = clampToInt16(mono[index]);
    }
  } else {
    targetRate = WAV_TARGET_RATE;
    const ratio = sampleRate / WAV_TARGET_RATE;
    const outFrames = Math.ceil((frames * WAV_TARGET_RATE) / sampleRate);
    out = new Int16Array(outFrames);
    for (let index = 0; index < outFrames; index += 1) {
      // 每个输出样本取对应时间窗（并向两侧各扩半个窗口做简易抗混叠）内的均值
      const half = Math.max(1, Math.floor(ratio / 2));
      const from = Math.max(0, Math.floor(index * ratio) - half);
      const to = Math.min(frames, Math.max(from + 1, Math.ceil((index + 1) * ratio) + half));
      let sum = 0;
      for (let frame = from; frame < to; frame += 1) sum += mono[frame];
      out[index] = clampToInt16(sum / (to - from));
    }
  }

  const dataLen = out.length * 2;
  const wav = new ArrayBuffer(44 + dataLen);
  const dataOffset = writeWavHeader(wav, makePcmFmtBytes(targetRate, 1, 16), dataLen);
  new Int16Array(wav, dataOffset).set(out);
  return wav;
}

export function concatWavBuffers(buffers: ArrayBuffer[]): ArrayBuffer {
  if (!buffers.length) throw new Error('WAV 音频分片为空');
  const parsed = buffers.map(parseWavChunks);
  if (parsed.some((p) => !p)) {
    throw new Error('WAV 音频分片格式无效或已截断');
  }
  const list = parsed as ParsedWav[];
  const firstFmt = list[0].fmtBytes;
  for (const item of list) {
    if (item.fmtBytes.length !== firstFmt.length) {
      throw new Error('WAV 音频分片参数长度不一致，无法拼接');
    }
    if (!bytesEqual(item.fmtBytes, firstFmt)) {
      throw new Error('WAV 音频分片参数不一致，无法拼接');
    }
  }
  const totalData = list.reduce((sum, item) => sum + item.dataBytes.length, 0);
  const fmtPad = firstFmt.length % 2;
  const headerSize = 20 + firstFmt.length + fmtPad + 8;
  // RIFF 块按 2 字节对齐：fmt 与 data 奇数长度均需保留 pad 字节（初值 0），不计入块 size
  const out = new ArrayBuffer(headerSize + totalData + (totalData % 2));
  const outBytes = new Uint8Array(out);
  let cursor = writeWavHeader(out, firstFmt, totalData);
  for (const item of list) {
    outBytes.set(item.dataBytes, cursor);
    cursor += item.dataBytes.length;
  }
  return out;
}

export function detectAliyunAudioFormat(url: string, bytes: ArrayBuffer): string {
  const view = new DataView(bytes);
  const head4 = bytes.byteLength >= 4 ? readAscii(view, 0, 4) : '';
  if (bytes.byteLength >= 12 && readAscii(view, 4, 4) === 'ftyp') return 'mp4';
  if (head4 === 'RIFF' && bytes.byteLength >= 12 && readAscii(view, 8, 4) === 'WAVE') return 'wav';
  if (
    head4.slice(0, 3) === 'ID3' ||
    (bytes.byteLength >= 2 && view.getUint8(0) === 0xff && (view.getUint8(1) & 0xe0) === 0xe0)
  ) {
    return 'mp3';
  }
  const match = url.match(/\.([a-z0-9]+)(?:$|[?#])/i);
  const ext = match ? match[1].toLowerCase() : '';
  if (['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'mp4'].includes(ext)) return ext;
  return 'mp3';
}
