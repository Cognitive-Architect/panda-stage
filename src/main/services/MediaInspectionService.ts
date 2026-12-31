import { readId3AudioOffset, readMpegAudioHeader } from './mp3-header';
import { readCanonicalPcm16 } from '../../shared/wave-audio-metadata';
import { open, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  declaredMimeTypeForAssetPath,
  type AssetImportResultCode,
} from '../../shared/asset-import-api';
import {
  inspectWebpDimensions,
  MAX_SAFE_CONVERTED_IMAGE_DIM,
  webpAnimationFlag,
  sanitizeAndValidateSvg,
  UnsafeImageConversionError,
  verifyStillRasterImage,
} from './SafeImageConversionService';

export type SupportedMediaKind = 'image' | 'audio' | 'video';

export interface InspectedMedia {
  extension: '.png' | '.jpg' | '.jpeg' | '.webp' | '.svg' | '.mp3' | '.wav' | '.mp4' | '.mov' | '.webm' | '.gif';
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/svg+xml' | 'audio/mpeg' | 'audio/wav' | 'video/mp4' | 'video/webm' | 'image/gif';
  kind: SupportedMediaKind;
  width?: number;
  height?: number;
  pcmDurationMs?: number;
  /** True when the image must be safely converted to a derived internal PNG on import. */
  requiresDerivedPngConversion?: boolean;
}

interface MediaDefinition {
  extension: InspectedMedia['extension'];
  mimeType: InspectedMedia['mimeType'];
  acceptedDeclaredMimeTypes: readonly string[];
  kind: SupportedMediaKind;
}

const DEFINITIONS: Readonly<Record<string, MediaDefinition>> = {
  '.png': {
    extension: '.png',
    mimeType: 'image/png',
    acceptedDeclaredMimeTypes: ['image/png'],
    kind: 'image',
  },
  '.jpg': {
    extension: '.jpg',
    mimeType: 'image/jpeg',
    acceptedDeclaredMimeTypes: ['image/jpeg', 'image/jpg'],
    kind: 'image',
  },
  '.jpeg': {
    extension: '.jpeg',
    mimeType: 'image/jpeg',
    acceptedDeclaredMimeTypes: ['image/jpeg', 'image/jpg'],
    kind: 'image',
  },
  '.webp': {
    extension: '.webp',
    mimeType: 'image/webp',
    acceptedDeclaredMimeTypes: ['image/webp'],
    kind: 'image',
  },
  '.svg': {
    extension: '.svg',
    mimeType: 'image/svg+xml',
    acceptedDeclaredMimeTypes: ['image/svg+xml'],
    kind: 'image',
  },
  '.mp3': {
    extension: '.mp3',
    mimeType: 'audio/mpeg',
    acceptedDeclaredMimeTypes: ['audio/mpeg', 'audio/mp3'],
    kind: 'audio',
  },
  '.mp4': { extension: '.mp4', mimeType: 'video/mp4', acceptedDeclaredMimeTypes: ['video/mp4'], kind: 'video' },
  '.mov': { extension: '.mov', mimeType: 'video/mp4', acceptedDeclaredMimeTypes: ['video/mp4', 'video/quicktime'], kind: 'video' },
  '.webm': { extension: '.webm', mimeType: 'video/webm', acceptedDeclaredMimeTypes: ['video/webm'], kind: 'video' },
  '.gif': { extension: '.gif', mimeType: 'image/gif', acceptedDeclaredMimeTypes: ['image/gif'], kind: 'video' },
  '.wav': {
    extension: '.wav',
    mimeType: 'audio/wav',
    acceptedDeclaredMimeTypes: [
      'audio/wav',
      'audio/wave',
      'audio/x-wav',
    ],
    kind: 'audio',
  },
};

export class MediaInspectionError extends Error {
  constructor(
    readonly code: Extract<
      AssetImportResultCode,
      | 'ASSET_IMPORT_UNSUPPORTED_TYPE'
      | 'ASSET_IMPORT_DECLARED_TYPE_MISMATCH'
      | 'ASSET_IMPORT_INVALID_CONTENT'
      | 'ASSET_IMPORT_SOURCE_UNREADABLE'
    >,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'MediaInspectionError';
  }
}

export function declaredMimeTypeForPath(filePath: string): string | null {
  return declaredMimeTypeForAssetPath(filePath);
}

export class MediaInspectionService {
  constructor(private readonly verifyRasterContent = false) {}

  async inspect(
    sourcePath: string,
    declaredMimeType: string,
  ): Promise<InspectedMedia> {
    const extension = path.extname(sourcePath).toLowerCase();
    const definition = DEFINITIONS[extension];
    if (!definition) {
      throw new MediaInspectionError(
        'ASSET_IMPORT_UNSUPPORTED_TYPE',
        `Unsupported asset type "${extension || '(none)'}". Choose PNG, JPG, MP3, or WAV.`,
      );
    }
    const normalizedDeclaredMimeType = declaredMimeType.trim().toLowerCase();
    if (
      !definition.acceptedDeclaredMimeTypes.includes(
        normalizedDeclaredMimeType,
      )
    ) {
      throw new MediaInspectionError(
        'ASSET_IMPORT_DECLARED_TYPE_MISMATCH',
        `Declared media type "${declaredMimeType}" does not match ${extension}.`,
      );
    }

    let size: number;
    try {
      const sourceStats = await stat(sourcePath);
      if (!sourceStats.isFile()) {
        throw new Error('Source is not a regular file.');
      }
      size = sourceStats.size;
    } catch (error) {
      throw new MediaInspectionError(
        'ASSET_IMPORT_SOURCE_UNREADABLE',
        `Cannot read source asset: ${sourcePath}.`,
        { cause: error },
      );
    }

    if (size === 0) throw new MediaInspectionError('ASSET_IMPORT_INVALID_CONTENT', `The file ${path.basename(sourcePath)} is empty.`);

    try {
      if (definition.kind === 'video') {
        const header = await this.readRange(sourcePath, 0, Math.min(size, 16));
        const valid = extension === '.gif' ? /^GIF8[79]a$/u.test(header.subarray(0, 6).toString('ascii'))
          : extension === '.webm' ? header.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))
          : ['ftyp', 'moov', 'mdat', 'wide', 'free'].includes(header.subarray(4, 8).toString('ascii'));
        if (!valid) throw new Error('The file is not a supported local reference.');
        // Full probe takes place only after import has verified the owned copy.
        return definition;
      }
      if (extension === '.png') {
        return {
          ...definition,
          ...(await this.inspectPng(sourcePath)),
        };
      }
      if (extension === '.jpg' || extension === '.jpeg') {
        return {
          ...definition,
          ...(await this.inspectJpeg(sourcePath, size)),
        };
      }
      if (extension === '.webp') {
        const buffer = await this.readRange(sourcePath, 0, Math.min(size, 64));
        return {
          ...definition,
          ...inspectWebpDimensions(buffer),
          requiresDerivedPngConversion: true,
        };
      }
      if (extension === '.svg') {
        const rawSvg = await readFile(sourcePath, 'utf8').catch(error => { throw this.unreadable(sourcePath, error); });
        const validated = sanitizeAndValidateSvg(rawSvg);
        return {
          ...definition,
          width: validated.width,
          height: validated.height,
          requiresDerivedPngConversion: true,
        };
      }
      if (extension === '.wav') {
        const pcmDurationMs = await this.inspectWav(sourcePath, size);
        if (pcmDurationMs) return { ...definition, pcmDurationMs };
      } else {
        await this.inspectMp3(sourcePath, size);
      }
      return definition;
    } catch (error) {
      if (error instanceof MediaInspectionError) throw error;
      throw new MediaInspectionError(
        'ASSET_IMPORT_INVALID_CONTENT',
        `The contents of ${path.basename(sourcePath)} are not a valid ${extension.slice(1).toUpperCase()} file.`,
        { cause: error },
      );
    }
  }

  /** Unmanaged source recognition may recover known mislabeled raster images.
   * Managed project copies still use the strict inspect() contract. */
  async inspectForPreview(sourcePath: string, declaredMimeType: string): Promise<InspectedMedia> {
    let inspected: InspectedMedia;
    let webpHeader: Buffer | undefined;
    try {
      inspected = await this.inspect(sourcePath, declaredMimeType);
    } catch (error) {
      const mime = declaredMimeType.trim().toLowerCase();
      if (!(error instanceof MediaInspectionError) || error.code !== 'ASSET_IMPORT_INVALID_CONTENT' ||
          !['image/png', 'image/jpeg', 'image/jpg'].includes(mime)) throw error;
      try {
        webpHeader = await this.readRange(sourcePath, 0, 64);
        const dimensions = inspectWebpDimensions(webpHeader);
        inspected = { kind: 'image', extension: '.webp', mimeType: 'image/webp', ...dimensions, requiresDerivedPngConversion: true };
      } catch (fallbackError) {
        if (fallbackError instanceof MediaInspectionError && fallbackError.code === 'ASSET_IMPORT_SOURCE_UNREADABLE') throw fallbackError;
        throw error;
      }
    }
    if (inspected.extension === '.webp' &&
      webpAnimationFlag(webpHeader ?? await this.readRange(sourcePath, 0, 30))) {
      throw new MediaInspectionError('ASSET_IMPORT_UNSUPPORTED_TYPE', '动图请使用保留时序的动图导入入口。');
    }
    return inspected;
  }

  async inspectForImport(sourcePath: string, declaredMimeType: string): Promise<InspectedMedia> {
    const inspected = await this.inspectForPreview(sourcePath, declaredMimeType);
    if (inspected.extension === '.webp' &&
        (inspected.width! > MAX_SAFE_CONVERTED_IMAGE_DIM || inspected.height! > MAX_SAFE_CONVERTED_IMAGE_DIM)) {
      throw new MediaInspectionError('ASSET_IMPORT_UNSUPPORTED_TYPE', 'WebP 尺寸超过安全转换上限。');
    }
    // Full raster verification is reserved for callers delivering an editable
    // assembled product; lightweight library inspection remains header-only.
    if (this.verifyRasterContent && inspected.kind === 'image' && !inspected.requiresDerivedPngConversion) {
      try { await verifyStillRasterImage(sourcePath, inspected.width!, inspected.height!); }
      catch (error) {
        if (error instanceof UnsafeImageConversionError) throw new MediaInspectionError(
          'ASSET_IMPORT_INVALID_CONTENT', `The contents of ${path.basename(sourcePath)} cannot be decoded.`, { cause: error });
        throw new MediaInspectionError('ASSET_IMPORT_SOURCE_UNREADABLE', `Cannot verify source raster: ${sourcePath}.`, { cause: error });
      }
    }
    return inspected;
  }

  private async inspectPng(
    sourcePath: string,
  ): Promise<{ width: number; height: number }> {
    const buffer = await this.readRange(sourcePath, 0, 24);
    const signature = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    if (
      buffer.length < 24 ||
      !buffer.subarray(0, 8).equals(signature) ||
      buffer.readUInt32BE(8) !== 13 ||
      buffer.toString('ascii', 12, 16) !== 'IHDR'
    ) {
      throw new Error('Invalid PNG signature or IHDR.');
    }
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    if (width === 0 || height === 0) {
      throw new Error('PNG dimensions must be positive.');
    }
    return { width, height };
  }

  private async inspectJpeg(
    sourcePath: string,
    size: number,
  ): Promise<{ width: number; height: number }> {
    const buffer = await this.readRange(
      sourcePath,
      0,
      Math.min(size, 1024 * 1024),
    );
    if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
      throw new Error('Invalid JPEG start marker.');
    }

    let offset = 2;
    while (offset + 4 <= buffer.length) {
      while (offset < buffer.length && buffer[offset] !== 0xff) offset += 1;
      while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
      const marker = buffer[offset];
      offset += 1;
      if (marker === undefined) break;
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > buffer.length) break;
      const segmentLength = buffer.readUInt16BE(offset);
      if (segmentLength < 2 || offset + segmentLength > buffer.length) break;
      if (
        [
          0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb,
          0xcd, 0xce, 0xcf,
        ].includes(marker)
      ) {
        if (segmentLength < 7) break;
        const height = buffer.readUInt16BE(offset + 3);
        const width = buffer.readUInt16BE(offset + 5);
        if (width === 0 || height === 0) break;
        return { width, height };
      }
      offset += segmentLength;
    }
    throw new Error('JPEG SOF marker was not found in the inspected header.');
  }

  private async inspectWav(sourcePath: string, size: number): Promise<number | undefined> {
    const pcm = readCanonicalPcm16(await this.readRange(sourcePath, 0, Math.min(size, 44)), size);
    if (pcm) return Math.floor((pcm.dataBytes / pcm.blockAlign) * 1000 / pcm.sampleRate);
    const buffer = await this.readRange(
      sourcePath,
      0,
      Math.min(size, 1024 * 1024),
    );
    if (
      buffer.length < 12 ||
      buffer.toString('ascii', 0, 4) !== 'RIFF' ||
      buffer.toString('ascii', 8, 12) !== 'WAVE'
    ) {
      throw new Error('Invalid RIFF/WAVE signature.');
    }
    let offset = 12;
    let hasFormat = false;
    let hasData = false;
    while (offset + 8 <= buffer.length) {
      const chunkId = buffer.toString('ascii', offset, offset + 4);
      const chunkSize = buffer.readUInt32LE(offset + 4);
      const dataStart = offset + 8;
      if (dataStart + chunkSize > size) {
        throw new Error('WAV chunk exceeds the source file.');
      }
      if (chunkId === 'fmt ' && chunkSize >= 16) hasFormat = true;
      if (chunkId === 'data' && chunkSize > 0) hasData = true;
      offset = dataStart + chunkSize + (chunkSize % 2);
      if (hasFormat && hasData) return;
    }
    throw new Error('WAV requires readable fmt and data chunks.');
  }

  private async inspectMp3(sourcePath: string, size: number): Promise<void> {
    const initial = await this.readRange(sourcePath, 0, Math.min(size, 10));
    const audioOffset = readId3AudioOffset(initial);
    if (audioOffset >= size) throw new Error('MP3 has no audio frames.');
    const frameBytes = await this.readRange(
      sourcePath,
      audioOffset,
      Math.min(65_536, size - audioOffset),
    );
    for (let index = 0; index + 3 < frameBytes.length; index += 1) {
      if (readMpegAudioHeader(frameBytes, index)) return;
    }
    throw new Error('MP3 frame header was not found.');
  }

  private unreadable(sourcePath: string, cause: unknown) {
    return new MediaInspectionError('ASSET_IMPORT_SOURCE_UNREADABLE',
      `Cannot read source asset: ${sourcePath}.`, { cause });
  }

  private async readRange(
    sourcePath: string,
    position: number,
    length: number,
  ): Promise<Buffer> {
    try {
      const handle = await open(sourcePath, 'r');
      try {
        const buffer = Buffer.alloc(length);
        let offset = 0;
        while (offset < length) {
          const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        return buffer.subarray(0, offset);
      } finally { await handle.close(); }
    } catch (error) { throw this.unreadable(sourcePath, error); }
  }
}
