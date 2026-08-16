export interface UploadSource {
  name: string;
  body: ReadableStream<Uint8Array>;
  contentLength?: number;
  contentType?: string;
  onProgress?: (progress: number) => void;
}
export interface UploadResult {
  provider: string;
  name: string;
  url?: string;
  responseText?: string;
}

export interface Uploader {
  upload(source: UploadSource): Promise<UploadResult>;
}
