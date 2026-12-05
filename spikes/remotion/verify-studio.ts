import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = process.cwd();
const OUT_DIR = resolve(ROOT, "out/spike-remotion");
mkdirSync(OUT_DIR, { recursive: true });

const PORT = 3110;
const ENTRY = "spikes/remotion/src/index.ts";
const PUBLIC_DIR = "spikes/remotion/public";

async function pollHttp(url: string, timeoutMs: number): Promise<{ status: number; body: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      const body = await res.text();
      if (res.ok) return { status: res.status, body };
    } catch {
      // Server still starting
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function main() {
  console.log("=== Stage 0 Spike A: Remotion Studio & Composition Visibility Check ===");

  // 1. Verify Remotion CLI composition discovery
  const compCmd =
    process.platform === "win32"
      ? ["cmd.exe", ["/c", "npx", "remotion", "compositions", ENTRY, `--public-dir=${PUBLIC_DIR}`]]
      : ["npx", ["remotion", "compositions", ENTRY, `--public-dir=${PUBLIC_DIR}`]];

  const compRes = spawnSync(compCmd[0] as string, compCmd[1] as string[], {
    cwd: ROOT,
    encoding: "utf8",
  });
  if (compRes.status !== 0) {
    throw new Error(`remotion compositions failed:\n${compRes.stderr}\n${compRes.stdout}`);
  }
  console.log("Compositions output:\n" + compRes.stdout.trim());

  // 2. Start Remotion Studio with --no-open on dedicated port and probe HTTP
  const studioCmd =
    process.platform === "win32"
      ? ["cmd.exe", ["/c", "npx", "remotion", "studio", ENTRY, `--public-dir=${PUBLIC_DIR}`, `--port=${PORT}`, "--no-open"]]
      : ["npx", ["remotion", "studio", ENTRY, `--public-dir=${PUBLIC_DIR}`, `--port=${PORT}`, "--no-open"]];

  const child = spawn(studioCmd[0] as string, studioCmd[1] as string[], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let studioLogs = "";
  child.stdout?.on("data", (d) => (studioLogs += d.toString()));
  child.stderr?.on("data", (d) => (studioLogs += d.toString()));

  try {
    const t0 = performance.now();
    const indexRes = await pollHttp(`http://127.0.0.1:${PORT}/`, 30000);
    const startupMs = Math.round(performance.now() - t0);

    // Confirm the Studio bundle serves our composition IDs
    const bundleScriptMatch = indexRes.body.match(/src="([^"]*bundle\.js[^"]*)"/);
    let bundleHasInfographicSpike = false;
    let bundleHasIntegratedDemo = false;
    if (bundleScriptMatch) {
      const bundleUrl = new URL(bundleScriptMatch[1]!, `http://127.0.0.1:${PORT}/`).toString();
      const bRes = await fetch(bundleUrl);
      const bText = await bRes.text();
      bundleHasInfographicSpike = bText.includes("InfographicSpike");
      bundleHasIntegratedDemo = bText.includes("IntegratedReelDemo");
    }

    const report = {
      executedAt: new Date().toISOString(),
      compositionsStdout: compRes.stdout.trim(),
      studioUrl: `http://127.0.0.1:${PORT}/`,
      studioStartupMs: startupMs,
      studioHttpStatus: indexRes.status,
      htmlTitlePresent: /Remotion Studio/i.test(indexRes.body),
      bundleHasInfographicSpike,
      bundleHasIntegratedDemo,
      studioLogsTail: studioLogs.trim().split(/\r?\n/).slice(-10),
    };

    const reportPath = resolve(OUT_DIR, "studio-report.json");
    writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
    console.log("Studio verification report:", report);
  } finally {
    if (process.platform === "win32" && child.pid) {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child.kill("SIGTERM");
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
