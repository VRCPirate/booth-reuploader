import { serve } from "@hono/node-server";
import { S3Client } from "@aws-sdk/client-s3";
import { BoothClient } from "./booth.js";
import { createApi } from "./api.js";
import { TaskManager } from "./task.js";
import { BuzzheavierAnonymousUploader, LocalUploader, S3Uploader, type Uploader } from "./upload/index.js";
import { runTui } from "./tui.js";

function providers(includeLocal: boolean): Map<string, Uploader> {
  const result = new Map<string, Uploader>([["buzzheavier", new BuzzheavierAnonymousUploader()]]);
  if (includeLocal) {
    result.set("local", new LocalUploader({ directory: process.env.LOCAL_DIR ?? "./downloads" }));
  }
  if (process.env.S3_BUCKET && process.env.S3_ENDPOINT && process.env.S3_ACCESS_KEY && process.env.S3_SECRET_KEY) {
    result.set(
      "s3",
      new S3Uploader({
        bucket: process.env.S3_BUCKET,
        prefix: process.env.S3_PREFIX,
        publicBaseUrl: process.env.S3_PUBLIC_BASE_URL,
        client: new S3Client({
          region: process.env.S3_REGION ?? "us-east-1",
          endpoint: process.env.S3_ENDPOINT,
          forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== "false",
          credentials: {
            accessKeyId: process.env.S3_ACCESS_KEY,
            secretAccessKey: process.env.S3_SECRET_KEY,
          },
        }),
      }),
    );
  }
  return result;
}

const mode = process.argv[2] ?? "tui";
const debug = process.argv.includes("--debug");
const configuredProviders = providers(mode === "tui");

try {
  if (mode === "tui") {
    await runTui({ providers: configuredProviders, debug });
  } else if (mode === "api") {
    const app = createApi({
      taskManager: new TaskManager(configuredProviders),
      boothFactory: (cookie, proxy) => new BoothClient({ cookie, proxy }),
    });
    const port = Number(process.env.PORT ?? 3000);
    serve({ fetch: app.fetch, port });
    console.log(`REST API listening on http://127.0.0.1:${port}`);
  } else {
    throw new Error(`Unknown mode: ${mode}. Use "tui" or "api".`);
  }
} catch (error) {
  console.error(`Application error: ${error instanceof Error ? error.message : String(error)}`);
  if (error instanceof Error && error.stack) console.error(`Debug stack:\n${error.stack}`);
  process.exitCode = 1;
}
