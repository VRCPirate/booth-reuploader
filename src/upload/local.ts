import { mkdir, rename, rm } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { createWriteStream } from "node:fs";
import type { UploadResult, UploadSource, Uploader } from "./types.js";

export interface LocalUploaderOptions {
  directory?: string;
}

export class LocalUploader implements Uploader {
  readonly #directory: string;

  constructor(options: LocalUploaderOptions = {}) {
    this.#directory = resolve(options.directory ?? "./downloads");
  }

  async upload(source: UploadSource): Promise<UploadResult> {
    await mkdir(this.#directory, { recursive: true });
    const outputPath = resolve(this.#directory, basename(source.name));
    const partialPath = `${outputPath}.part`;
    await rm(partialPath, { force: true });
    let loaded = 0;
    const progress = new Transform({
      transform: (chunk: Buffer, _encoding, callback) => {
        loaded += chunk.byteLength;
        if (source.contentLength) source.onProgress?.(loaded / source.contentLength);
        callback(null, chunk);
      },
    });
    try {
      await pipeline(Readable.fromWeb(source.body as NodeReadableStream), progress, createWriteStream(partialPath));
      await rename(partialPath, outputPath);
    } catch (error) {
      await rm(partialPath, { force: true });
      throw error;
    }
    return {
      provider: "local",
      name: source.name,
      url: pathToFileURL(outputPath).toString(),
      responseText: outputPath,
    };
  }
}
