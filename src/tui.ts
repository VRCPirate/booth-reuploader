import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import terminalKit from "terminal-kit";
const term = terminalKit.terminal;
import { BoothClient, type BoothDebugEvent, type BoothDownload, type BoothOrder } from "./booth.js";
import { TaskManager, type TaskProgress } from "./task.js";
import type { Uploader } from "./upload/index.js";

export interface TuiOptions {
  providers: Map<string, Uploader> | Record<string, Uploader>;
  boothFactory?: (cookie: string) => BoothClient;
  debug?: boolean;
}

const RESET = "\x1b[0m";
const INVERSE = "\x1b[7m";
const CYAN = "\x1b[36m";
const YELLOW = "\x1b[33m";
const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const CLEAR_LINE = "\x1b[2K";

function printBoothDebug(event: BoothDebugEvent): void {
  const location = event.url ? ` ${event.url}` : "";
  const status = event.status ? ` ${event.status} ${event.statusText ?? ""}`.trimEnd() : "";
  const metadata = [
    event.contentType ? `content-type=${event.contentType}` : "",
    event.contentLength ? `content-length=${event.contentLength}` : "",
  ].filter(Boolean).join(" ");
  console.error(`[BOOTH] ${event.phase.toUpperCase()} ${event.method ?? ""}${location}${status}${metadata ? ` ${metadata}` : ""}`);
  if (event.detail) console.error(`[BOOTH] detail: ${event.detail}`);
}

function clean(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, " ");
}

export async function runTui(options: TuiOptions): Promise<void> {
  const cookieReader = createInterface({ input, output });
  const cookie = await cookieReader.question("Booth session value: ");
  cookieReader.close();
  if (!cookie.trim()) throw new Error("Cookie is required");

  const boothFactory = options.boothFactory ?? ((value: string) => new BoothClient({ cookie: value, onDebug: options.debug ? printBoothDebug : undefined }));
  const booth = boothFactory(cookie);
  const providers = options.providers instanceof Map ? [...options.providers.keys()] : Object.keys(options.providers);
  const manager = new TaskManager(options.providers);
  const screenWidth = Number(term.width);
  const screenHeight = Number(term.height);
  if (screenWidth < 80 || screenHeight < 20) {
    throw new Error(`Terminal is too small: ${screenWidth}x${screenHeight}; minimum is 80x20.`);
  }

  let page: "orders" | "files" | "destinations" | "task" = "orders";
  let orderPage = 1;
  let cursor = 0;
  let orders: BoothOrder[] = [];
  let files: BoothDownload[] = [];
  let selectedOrder: BoothOrder | undefined;
  const selectedFiles: Record<string, string[]> = {};
  let destination = providers[0] ?? "";
  let task: TaskProgress | undefined;
  let closed = false;

  const quit = (): void => {
    if (closed) return;
    closed = true;
    term.grabInput(false);
    term.fullscreen(false);
    term.clear();
    term.moveTo(1, 1);
    output.write("\n");
  };
  const writeLine = (y: number, text = ""): void => {
    term.moveTo(1, y);
    output.write(`${CLEAR_LINE}${text}`);
  };
  const showError = (context: string, error: unknown): void => {
    page = "task";
    writeLine(1, `${RED}${context}: ${error instanceof Error ? error.message : String(error)}${RESET}`);
    writeLine(3, `${CYAN}${INVERSE} q ${RESET} Quit   ${CYAN}${INVERSE} r ${RESET} Retry`);
    output.write("\x1b[?25l");
  };
  const render = (): void => {
    term.clear();
    output.write("\x1b[?25l");
    writeLine(1, `${CYAN}${INVERSE} BOOTH REUPLOADER ${RESET} ${YELLOW}${page.toUpperCase()}${RESET}`);
    writeLine(2, "─".repeat(Math.max(1, screenWidth)));
    if (page === "orders") {
      writeLine(3, `Orders - page ${orderPage}`);
      orders.forEach((order, index) => writeLine(5 + index, index === cursor ? `${INVERSE} ${clean(order.id)}  ${clean(order.title)} ${RESET}` : `  ${clean(order.id)}  ${clean(order.title)}`));
      writeLine(screenHeight - 3, `${orders.length} order(s) loaded`);
      writeLine(screenHeight - 1, `${CYAN}${INVERSE} ↑↓ ${RESET} Select  ${CYAN}${INVERSE} ←→ ${RESET} Page  ${CYAN}${INVERSE} Enter ${RESET} Files  ${CYAN}${INVERSE} n ${RESET} Destinations  ${CYAN}${INVERSE} q ${RESET} Quit`);
    } else if (page === "files") {
      writeLine(3, `Files for order ${selectedOrder?.id}`);
      const selected = selectedFiles[selectedOrder!.id] ?? [];
      files.forEach((file, index) => writeLine(5 + index, index === cursor ? `${INVERSE} ${selected.includes(file.name) ? "[x]" : "[ ]"} ${clean(file.name)} ${RESET}` : `  ${selected.includes(file.name) ? "[x]" : "[ ]"} ${clean(file.name)}`));
      writeLine(screenHeight - 3, `${files.length} file(s)`);
      writeLine(screenHeight - 1, `${CYAN}${INVERSE} ↑↓ ${RESET} Select  ${CYAN}${INVERSE} Space ${RESET} Toggle  ${CYAN}${INVERSE} Enter ${RESET} Back  ${CYAN}${INVERSE} b ${RESET} Back`);
    } else if (page === "destinations") {
      writeLine(3, "Upload destination");
      providers.forEach((name, index) => writeLine(5 + index, index === cursor ? `${INVERSE} ${clean(name)} ${RESET}` : `  ${clean(name)}`));
      writeLine(screenHeight - 3, "All selected files use the selected destination");
      writeLine(screenHeight - 1, `${CYAN}${INVERSE} ↑↓ ${RESET} Select  ${CYAN}${INVERSE} Enter ${RESET} Start  ${CYAN}${INVERSE} b ${RESET} Back  ${CYAN}${INVERSE} q ${RESET} Quit`);
    } else if (task) {
      writeLine(3, `Task ${task.taskId}  Status: ${task.status}`);
      let line = 5;
      for (const group of task.tasks) for (const [orderId, entries] of Object.entries(group)) {
        writeLine(line++, `Order ${orderId}`);
        for (const entry of entries) writeLine(line++, `  ${entry.status ?? "pending"} ${(entry.progress * 100).toFixed(0).padStart(3)}%  ${clean(entry.fileName)}`);
      }
      writeLine(screenHeight - 1, `${CYAN}${INVERSE} q ${RESET} Quit`);
    }
  };

  const loadOrders = async (): Promise<void> => {
    try { orders = await booth.listOrders(orderPage); cursor = 0; page = "orders"; render(); }
    catch (error) { showError("Unable to load orders", error); }
  };
  const loadFiles = async (): Promise<void> => {
    try { files = await booth.getDownloads(selectedOrder!); selectedFiles[selectedOrder!.id] ??= []; cursor = 0; page = "files"; render(); }
    catch (error) { showError("Unable to load order files", error); }
  };
  const startTask = (): void => {
    const orderIds = Object.keys(selectedFiles).filter((id) => selectedFiles[id]!.length > 0);
    if (!destination || orderIds.length === 0) { showError("Unable to start upload", new Error("Select at least one file and destination first.")); return; }
    try {
      task = manager.create({ cookies: cookie, orderIds, selectedFiles, rules: { uploadProvider: destination } }, boothFactory);
      page = "task";
      render();
      const timer = setInterval(() => {
        task = manager.get(task!.taskId);
        if (task?.status === "completed") {
          const finalTask = task;
          clearInterval(timer);
          render();
          writeLine(screenHeight - 3, `${GREEN}Upload completed successfully. Exiting...${RESET}`);
          output.write("\x1b[?25l");
          setTimeout(() => {
            quit();
            output.write(`\nFinal task status:\n${JSON.stringify(finalTask, null, 2)}\n`);
          }, 300);
        } else if (task?.status === "failed") {
          clearInterval(timer);
          showError("Upload task failed", new Error(task.error ?? "Unknown upload failure"));
        } else render();
      }, 250);
    } catch (error) { showError("Unable to start upload", error); }
  };

  term.fullscreen(true);
  term.grabInput({ safe: true });
  term.on("key", (name: string) => {
    if (closed) return;
    if (name === "CTRL_C" || name === "q") return quit();
    if (page === "task") { if (name === "r") void loadOrders(); return; }
    if (name === "UP") cursor = Math.max(0, cursor - 1);
    else if (name === "DOWN") cursor = Math.min((page === "orders" ? orders.length : page === "files" ? files.length : providers.length) - 1, cursor + 1);
    else if (page === "orders" && name === "LEFT" && orderPage > 1) { orderPage -= 1; void loadOrders(); return; }
    else if (page === "orders" && name === "RIGHT") { orderPage += 1; void loadOrders(); return; }
    else if (page === "orders" && name === "n") { page = "destinations"; cursor = Math.max(0, providers.indexOf(destination)); }
    else if (page === "orders" && name === "ENTER") { selectedOrder = orders[cursor]; if (selectedOrder) void loadFiles(); return; }
    else if (page === "files" && (name === "SPACE" || name === " ") && selectedOrder && files[cursor]) {
      const selected = selectedFiles[selectedOrder.id]!; const index = selected.indexOf(files[cursor].name);
      index === -1 ? selected.push(files[cursor].name) : selected.splice(index, 1);
    } else if (page === "files" && (name === "ENTER" || name === "b")) page = "orders";
    else if (page === "destinations" && name === "ENTER") { destination = providers[cursor] ?? destination; startTask(); return; }
    else if ((page === "files" || page === "destinations") && name === "b") page = "orders";
    render();
  });

  await loadOrders();
}
