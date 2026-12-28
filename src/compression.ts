import * as zlib from 'node:zlib';
import { CompressionType, compressionRegistry } from 'apache-arrow';

function decodeZstd(data: Uint8Array): Uint8Array {
  if (typeof zlib.zstdDecompressSync !== 'function') {
    throw new Error(`ZSTD-compressed Arrow data requires Node.js >= 22.15, running ${process.version}`);
  }
  return zlib.zstdDecompressSync(data);
}

if (!compressionRegistry.get(CompressionType.ZSTD)) {
  compressionRegistry.set(CompressionType.ZSTD, { decode: decodeZstd });
}
