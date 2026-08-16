import { Hono } from "hono";
import type { BoothClient } from "./booth.js";
import { TaskManager, type CreateTaskRequest } from "./task.js";

export interface ApiOptions {
  taskManager: TaskManager;
  boothFactory: (cookies: string, proxy?: string) => BoothClient;
}

export const RULES_DOCUMENTATION = {
  cookies: {
    type: "string",
    required: true,
    description: "The value of the fixed Booth session cookie _plaza_session_nktz7u. The server adds the cookie name; do not read cookies.txt.",
  },
  proxy: {
    type: "string",
    required: false,
    description: "Optional per-task proxy URL. Supported schemes: http, https, socks, socks5.",
  },
  orderIds: {
    type: "string[]",
    required: false,
    description: "Optional explicit Booth order IDs. If omitted, the task explores order pages up to rules.maxIterations.",
  },
  rules: {
    type: "object",
    required: true,
    fields: {
      includeBID: "number[]; BID whitelist extracted from /downloadables/{BID}",
      excludeBID: "number[]; BID blacklist; mutually exclusive with includeBID",
      includeRegex: "string; filename regex whitelist; mutually exclusive with excludeRegex",
      incldeRegex: "string; compatibility spelling for includeRegex",
      excludeRegex: "string; filename regex blacklist",
      uploadProvider: "random | byOrder:a,b,c | local | s3 | buzzheavier | providerName",
      maxIterations: "integer; maximum number of Booth order pages to explore when orderIds is omitted; default 1, maximum 1000",
      maxRetries: "integer; additional attempts after the first failed file transfer; default 2, range 0-10",
      concurrency: "integer; simultaneous file download/upload workers; default 1, range 1-32",
    },
    matching: "BID filters and filename regex filters are independent and can be combined. Include and exclude rules of the same type are mutually exclusive.",
  },
} as const;

export function createApi(options: ApiOptions): Hono {
  const app = new Hono();

  app.get("/api/rules", (c) => c.json(RULES_DOCUMENTATION));

  app.post("/api/tasks", async (c) => {
    let body: CreateTaskRequest;
    try {
      body = await c.req.json<CreateTaskRequest>();
    } catch {
      return c.json({ error: "Request body must be valid JSON" }, 400);
    }

    try {
      const task = options.taskManager.create(body, options.boothFactory);
      return c.json({ taskId: task.taskId, status: task.status }, 202);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.get("/api/tasks/:taskId", (c) => {
    const task = options.taskManager.get(c.req.param("taskId"));
    return task ? c.json(task) : c.json({ error: "Task not found" }, 404);
  });

  return app;
}
