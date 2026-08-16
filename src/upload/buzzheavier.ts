import type { UploadResult, UploadSource, Uploader } from "./types.js";

export interface BuzzheavierUploaderOptions {
  endpoint?: string;
  fetch?: typeof globalThis.fetch;
}

export class BuzzheavierAnonymousUploader implements Uploader {
  readonly #endpoint: string;
  readonly #fetch: typeof globalThis.fetch;

  constructor(options: BuzzheavierUploaderOptions = {}) {
    this.#endpoint = options.endpoint ?? "https://w.buzzheavier.com";
    this.#fetch = options.fetch ?? globalThis.fetch;
  }

  async upload(source: UploadSource): Promise<UploadResult> {
    source.onProgress?.(0);
    const url = `${this.#endpoint.replace(/\/$/, "")}/${encodeURIComponent(source.name)}`;
    const headers = new Headers();
    if (source.contentLength !== undefined) {
      headers.set("content-length", String(source.contentLength));
    }
    if (source.contentType !== undefined) {
      headers.set("content-type", source.contentType);
    }
    const response = await this.#fetch(url, {
      method: "PUT",
      body: source.body,
      headers,
      // Node's fetch requires duplex for a streaming request body.
      duplex: "half",
    } as RequestInit & { duplex: "half" });

    const responseText = await response.text();
    if (!response.ok) {
      throw new Error(
        `Buzzheavier upload failed (${response.status} ${response.statusText}): ${responseText}`,
      );
    }
    source.onProgress?.(1);

    return {
      provider: "buzzheavier",
      name: source.name,
      url: response.url || undefined,
      responseText: responseText || undefined,
    };
  }
}
