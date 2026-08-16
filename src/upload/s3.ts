import { S3Client } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import type { UploadResult, UploadSource, Uploader } from "./types.js";

export interface S3UploaderOptions {
  bucket: string;
  prefix?: string;
  publicBaseUrl?: string;
  client: S3Client;
}

export class S3Uploader implements Uploader {
  readonly #options: S3UploaderOptions;

  constructor(options: S3UploaderOptions) {
    this.#options = options;
  }

  async upload(source: UploadSource): Promise<UploadResult> {
    const key = [this.#options.prefix?.replace(/\/$/, ""), source.name]
      .filter(Boolean)
      .join("/");

    const upload = new Upload({
      client: this.#options.client,
      params: {
        Bucket: this.#options.bucket,
        Key: key,
        Body: source.body,
        ...(source.contentLength === undefined
          ? {}
          : { ContentLength: source.contentLength }),
        ...(source.contentType === undefined
          ? {}
          : { ContentType: source.contentType }),
      },
      partSize: 8 * 1024 * 1024,
      queueSize: 2,
      leavePartsOnError: false,
    });
    upload.on("httpUploadProgress", (progress) => {
      if (source.onProgress && typeof progress.loaded === "number" && progress.total) {
        source.onProgress(progress.loaded / progress.total);
      }
    });

    await upload.done();

    return {
      provider: "s3",
      name: source.name,
      url: this.#options.publicBaseUrl
        ? `${this.#options.publicBaseUrl.replace(/\/$/, "")}/${key
            .split("/")
            .map(encodeURIComponent)
            .join("/")}`
        : undefined,
    };
  }
}
