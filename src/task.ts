import { BoothClient, type BoothDownload } from "./booth.js";
import type { UploadResult, Uploader } from "./upload/index.js";

export interface UploadRules {
  includeBID?: number[];
  excludeBID?: number[];
  includeRegex?: string;
  /** Backward-compatible spelling accepted by the API contract. */
  incldeRegex?: string;
  excludeRegex?: string;
  uploadProvider: string;
  gapTimeMs?: number;
  /** Number of Booth order pages to explore when orderIds is omitted. */
  maxIterations?: number;
  /** Additional attempts after the initial download/upload attempt. Defaults to 2. */
  maxRetries?: number;
  /** Number of files downloading/uploading concurrently. Defaults to 1. */
  concurrency?: number;
}

export interface CreateTaskRequest {
  cookies: string;
  proxy?: string;
  orderIds?: string[];
  selectedFiles?: Record<string, string[]>;
  rules: UploadRules;
}

export interface FileProgress {
  fileName: string;
  progress: number;
  provider?: string;
  status?: "pending" | "uploading" | "completed" | "failed";
  error?: string;
  result?: UploadResult;
}

export interface TaskProgress {
  taskId: string;
  status: "pending" | "running" | "completed" | "failed";
  tasks: Array<Record<string, FileProgress[]>>;
  error?: string;
}

export type ProviderResolver = (name: string) => Uploader | undefined;

const sleep = (ms: number): Promise<void> => {
  if (ms <= 0) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
};

export function validateRules(rules: UploadRules): void {
  if (!rules || typeof rules.uploadProvider !== "string" || !rules.uploadProvider) {
    throw new Error("rules.uploadProvider is required");
  }
  if ((rules.includeBID?.length ?? 0) > 0 && (rules.excludeBID?.length ?? 0) > 0) {
    throw new Error("includeBID and excludeBID are mutually exclusive");
  }
  const includeRegex = rules.includeRegex ?? rules.incldeRegex;
  if (includeRegex && rules.excludeRegex) {
    throw new Error("includeRegex and excludeRegex are mutually exclusive");
  }
  if (includeRegex) {
    try {
      new RegExp(includeRegex);
    } catch {
      throw new Error("includeRegex must be a valid regular expression");
    }
  }
  if (rules.excludeRegex) {
    try {
      new RegExp(rules.excludeRegex);
    } catch {
      throw new Error("excludeRegex must be a valid regular expression");
    }
  }
  if (
    rules.maxIterations !== undefined &&
    (!Number.isInteger(rules.maxIterations) || rules.maxIterations < 1 || rules.maxIterations > 1000)
  ) {
    throw new Error("maxIterations must be an integer from 1 to 1000");
  }
  if (
    rules.maxRetries !== undefined &&
    (!Number.isInteger(rules.maxRetries) || rules.maxRetries < 0 || rules.maxRetries > 10)
  ) {
    throw new Error("maxRetries must be an integer from 0 to 10");
  }
  if (
    rules.concurrency !== undefined &&
    (!Number.isInteger(rules.concurrency) || rules.concurrency < 1 || rules.concurrency > 32)
  ) {
    throw new Error("concurrency must be an integer from 1 to 32");
  }
}

function matchesRules(file: BoothDownload, rules: UploadRules): boolean {
  const bid = Number(file.url.match(/downloadables\/(\d+)/)?.[1]);
  const includeBID = rules.includeBID ?? [];
  const excludeBID = rules.excludeBID ?? [];
  const includeRegex = rules.includeRegex ?? rules.incldeRegex;

  if (includeBID.length > 0 && !includeBID.includes(bid)) return false;
  if (excludeBID.includes(bid)) return false;
  if (includeRegex && !new RegExp(includeRegex).test(file.name)) return false;
  if (rules.excludeRegex && new RegExp(rules.excludeRegex).test(file.name)) return false;
  return true;
}

function validateProxy(proxy: string | undefined): void {
  if (!proxy) return;
  let protocol: string;
  try {
    protocol = new URL(proxy).protocol;
  } catch {
    throw new Error("proxy must be a valid http, https, socks, or socks5 URL");
  }
  if (!["http:", "https:", "socks:", "socks5:"].includes(protocol)) {
    throw new Error("proxy must use http, https, socks, or socks5");
  }
}

export class TaskManager {
  readonly #tasks = new Map<string, TaskProgress>();
  readonly #providers: Map<string, Uploader>;
  readonly #providerResolver: ProviderResolver;

  constructor(providers: Map<string, Uploader> | Record<string, Uploader>) {
    this.#providers = providers instanceof Map ? providers : new Map(Object.entries(providers));
    this.#providerResolver = (name) => this.#providers.get(name);
  }
  create(request: CreateTaskRequest, boothFactory: (cookies: string, proxy?: string) => BoothClient): TaskProgress {
    validateRules(request.rules);
    validateProxy(request.proxy);
    this.#validateProviderSpec(request.rules.uploadProvider);
    if (request.orderIds !== undefined && (!Array.isArray(request.orderIds) || request.orderIds.length === 0)) {
      throw new Error("orderIds must contain at least one order ID when provided");
    }
    const taskId = crypto.randomUUID();
    const progress: TaskProgress = { taskId, status: "pending", tasks: [] };
    this.#tasks.set(taskId, progress);
    void this.#run(taskId, request, boothFactory(request.cookies, request.proxy));
    return structuredClone(progress);
  }

  get(taskId: string): TaskProgress | undefined {
    const task = this.#tasks.get(taskId);
    return task ? structuredClone(task) : undefined;
  }

  async #run(taskId: string, request: CreateTaskRequest, booth: BoothClient): Promise<void> {
    const task = this.#tasks.get(taskId)!;
    task.status = "running";
    try {
      let uploadIndex = 0;
      let orderIds = request.orderIds;
      if (orderIds === undefined) {
        const maxIterations = request.rules.maxIterations ?? 1;
        orderIds = [];
        for (let page = 1; page <= maxIterations; page += 1) {
          try {
            const pageOrders = await booth.listOrders(page);
            orderIds.push(...pageOrders.map((order) => order.id));
          } catch (error) {
            if (page > 1 && error instanceof Error && error.message.startsWith("No orders found")) break;
            throw error;
          }
        }
      }
      if (orderIds.length === 0) throw new Error("No orders found within maxIterations");

      const jobs: Array<{ file: BoothDownload; item: FileProgress; providerName: string }> = [];
      for (const orderId of orderIds) {
        const selected = request.selectedFiles?.[orderId];
        const files = (await booth.getDownloads(orderId)).filter(
          (file) => (!selected || selected.includes(file.name)) && matchesRules(file, request.rules),
        );
        const fileProgress: FileProgress[] = files.map((file) => ({
          fileName: file.name,
          progress: 0,
          status: "pending",
        }));
        task.tasks.push({ [orderId]: fileProgress });
        for (let index = 0; index < files.length; index += 1) {
          jobs.push({
            file: files[index]!,
            item: fileProgress[index]!,
            providerName: this.#selectProvider(request.rules.uploadProvider, uploadIndex),
          });
          uploadIndex += 1;
        }
      }

      let nextJob = 0;
      const concurrency = Math.min(request.rules.concurrency ?? 1, Math.max(1, jobs.length));
      const worker = async (): Promise<void> => {
        for (;;) {
          const jobIndex = nextJob++;
          if (jobIndex >= jobs.length) return;
          const job = jobs[jobIndex]!;
          const provider = this.#providerResolver(job.providerName);
          if (!provider) throw new Error(`Unknown upload provider: ${job.providerName}`);
          job.item.provider = job.providerName;
          let completed = false;
          let lastError: unknown;
          const maxRetries = request.rules.maxRetries ?? 2;
          for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
            try {
              job.item.status = "uploading";
              job.item.error = undefined;
              if (attempt > 0) {
                job.item.progress = 0;
                job.item.error = `Retrying (${attempt}/${maxRetries})`;
              }
              const source = await booth.downloadSource(job.file);
              const result = await provider.upload({
                ...source,
                onProgress: (progress: number) => {
                  job.item.progress = Math.max(0, Math.min(1, progress));
                },
              });
              job.item.progress = 1;
              job.item.status = "completed";
              job.item.error = undefined;
              job.item.result = result;
              completed = true;
              break;
            } catch (error) {
              lastError = error;
              job.item.error = error instanceof Error ? error.message : String(error);
              if (attempt === maxRetries) {
                job.item.status = "failed";
                throw error;
              }
            }
          }
          if (!completed) throw lastError instanceof Error ? lastError : new Error(String(lastError));
          await sleep(request.rules.gapTimeMs ?? 0);
        }
      };
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
      task.status = "completed";
    } catch (error) {
      task.status = "failed";
      task.error = error instanceof Error ? error.message : String(error);
    }
  }

  #validateProviderSpec(spec: string): void {
    if (spec === "random") {
      if (this.#providers.size === 0) throw new Error("No upload providers configured");
      return;
    }
    const names = spec.startsWith("byOrder:")
      ? spec.slice("byOrder:".length).split(",").map((name) => name.trim()).filter(Boolean)
      : [spec];
    if (names.length === 0) throw new Error("byOrder requires at least one provider");
    const missing = names.find((name) => !this.#providers.has(name));
    if (missing) throw new Error(`Unknown upload provider: ${missing}`);
  }

  #selectProvider(spec: string, index: number): string {
    if (spec === "random") {
      const names = [...this.#providers.keys()];
      if (names.length === 0) throw new Error("No upload providers configured");
      return names[Math.floor(Math.random() * names.length)]!;
    }
    if (spec.startsWith("byOrder:")) {
      const names = spec.slice("byOrder:".length).split(",").map((name) => name.trim()).filter(Boolean);
      if (names.length === 0) throw new Error("byOrder requires at least one provider");
      return names[index % names.length]!;
    }
    return spec;
  }
}
