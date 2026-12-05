import { test, expect, chromium, type Browser, type Page } from "@playwright/test";
import { downloadAndUnzipVSCode } from "@vscode/test-electron";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

async function unusedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Could not allocate a debugging port");
  }
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

test("draw, save, undo, redo and reopen an SVG in VS Code", async ({}, testInfo) => {
  const executable = process.env.VSCODE_EXECUTABLE_PATH || await downloadAndUnzipVSCode("1.96.4");
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "svg-sketch-gui-"));
  const workspace = path.join(tempDir, "workspace");
  const svgPath = path.join(workspace, "images", "diagram.svg");
  await fs.mkdir(workspace, { recursive: true });

  const port = await unusedPort();
  const child: ChildProcess = spawn(executable, [
    workspace,
    `--extensionDevelopmentPath=${path.resolve(".")}`,
    `--user-data-dir=${path.join(tempDir, "user-data")}`,
    `--extensions-dir=${path.join(tempDir, "extensions")}`,
    `--remote-debugging-port=${port}`,
    "--skip-welcome",
    "--skip-release-notes",
    "--disable-workspace-trust",
    "--disable-updates",
    "--disable-gpu",
    ...(process.platform === "linux" && process.env.VSCODE_DISABLE_SANDBOX === "1" ? ["--no-sandbox"] : []),
  ], { stdio: ["ignore", "pipe", "pipe"] });

  let log = "";
  let launchError: Error | undefined;
  child.on("error", (error) => { launchError = error; });
  child.stdout?.on("data", (chunk: Buffer) => { log += chunk.toString(); });
  child.stderr?.on("data", (chunk: Buffer) => { log += chunk.toString(); });
  let browser: Browser | undefined;
  let page: Page | undefined;
  try {
    await expect.poll(async () => {
      if (launchError) throw launchError;
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`VS Code exited (code: ${child.exitCode}, signal: ${child.signalCode}): ${log}`);
      }
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/version`);
        return response.ok;
      } catch {
        return false;
      }
    }, { timeout: 60_000 }).toBe(true);

    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const context = browser.contexts()[0];
    await expect.poll(() => context.pages().length).toBeGreaterThan(0);
    page = context.pages()[0];
    await expect(page.locator(".monaco-workbench")).toBeVisible();
    await page.keyboard.press("Control+Shift+p");
    const quickInput = page.locator('.quick-input-widget input[type="text"]');
    await expect(quickInput).toBeVisible();
    await expect.poll(async () => {
      await quickInput.fill(">");
      await quickInput.fill(">SVG Sketch: Create SVG File");
      return page.getByText("SVG Sketch: Create SVG File", { exact: true }).isVisible();
    }, { timeout: 30_000 }).toBe(true);
    await page.keyboard.press("Enter");
    await expect(quickInput).toBeVisible();
    await quickInput.fill("diagram");
    await page.keyboard.press("Enter");
    const editor = page.frameLocator("iframe.webview").frameLocator("iframe#active-frame");
    const canvas = editor.locator("#canvas");
    await expect(canvas).toBeVisible();

    await editor.locator("#btn-insert-shape").click();
    await editor.locator('button[data-tool="rect"]').click();
    const box = await canvas.boundingBox();
    if (!box) throw new Error("Canvas has no bounding box");
    await page.mouse.move(box.x + 60, box.y + 60);
    await page.mouse.down();
    await page.mouse.move(box.x + 210, box.y + 160, { steps: 10 });
    await page.mouse.up();
    await expect(editor.locator('button[data-tool="select"]')).toHaveClass(/active/);
    await testInfo.attach("drawn rectangle", { body: await page.screenshot(), contentType: "image/png" });

    async function saveAndExpectShapes(types: string[]) {
      await editor.locator("#btn-save").click();
      await expect.poll(async () => {
        const svg = await fs.readFile(svgPath, "utf8");
        const match = svg.match(/data-diagram='([^']*)'/);
        return match ? JSON.parse(match[1]).shapes.map((shape: { type: string }) => shape.type) : null;
      }).toEqual(types);
    }

    await saveAndExpectShapes(["rect"]);
    await editor.locator("#btn-undo").click();
    await saveAndExpectShapes([]);
    await editor.locator("#btn-redo").click();
    await saveAndExpectShapes(["rect"]);

    await page.keyboard.press("Control+w");
    await expect(canvas).not.toBeVisible();
    await page.keyboard.press("Control+p");
    await quickInput.fill("diagram.svg");
    await expect(page.getByText("diagram.svg", { exact: true }).last()).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(canvas).toBeVisible();
    await testInfo.attach("reopened SVG", { body: await page.screenshot(), contentType: "image/png" });
    await canvas.click({ position: { x: 100, y: 100 } });
    await page.keyboard.press("Delete");
    await saveAndExpectShapes([]);
    await editor.locator("#btn-undo").click();
    await saveAndExpectShapes(["rect"]);
  } catch (error) {
    try {
      const logDir = path.join(tempDir, "user-data", "logs");
      const sessions = await fs.readdir(logDir);
      const session = sessions.sort().at(-1);
      if (!session) throw new Error("No VS Code log session found");
      const rendererLog = await fs.readFile(path.join(logDir, session, "window1", "renderer.log"), "utf8");
      await testInfo.attach("VS Code renderer log", { body: Buffer.from(rendererLog), contentType: "text/plain" });
    } catch (logError) {
      console.error("Could not capture renderer log:", logError);
    }
    if (page && !page.isClosed()) {
      try {
        await testInfo.attach("failure screenshot", { body: await page.screenshot({ timeout: 5_000 }), contentType: "image/png" });
      } catch (screenshotError) {
        console.error("Could not capture failure screenshot:", screenshotError);
      }
    }
    throw error;
  } finally {
    await testInfo.attach("VS Code log", { body: Buffer.from(log), contentType: "text/plain" });
    await browser?.close();
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
      } else {
        child.kill("SIGTERM");
      }
    }
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
