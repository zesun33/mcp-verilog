import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ToolRunner } from "../runner.js";
import { extractSimulationErrors, parseIverilogOutput } from "../parsers/iverilog.js";
import { SimulationResult } from "../parsers/types.js";

export async function runSimulate(
  runner: ToolRunner,
  files: string[],
  topModule?: string,
  timeoutMs: number = 15000,
  dumpWaves: boolean = false,
  cwd?: string
): Promise<SimulationResult> {
  if (files.length === 0) {
    return {
      success: false,
      behavioralStatus: "NOT_RUN",
      exitCode: 1,
      timedOut: false,
      stdout: "",
      stderr: "Error: No files specified for simulation.",
      errors: ["No files specified."],
    };
  }

  const base = path.resolve(cwd ?? process.cwd());
  const executable = `build_sim_${randomUUID()}.vvp`;
  const args = ["-o", executable];
  if (topModule) args.push("-s", topModule);
  args.push(...files);

  try {
    const compile = await runner.execute("iverilog", args, { cwd: base, timeoutMs });
    if (compile.exitCode !== 0 || compile.timedOut) {
      const errors = parseIverilogOutput(`${compile.stdout}\n${compile.stderr}`)
        .map((d) => `${d.file}:${d.line}: ${d.message}`);
      if (compile.timedOut) errors.push(`Compilation timed out after ${timeoutMs}ms.`);
      if (!errors.length) errors.push(`Compilation exited with code ${compile.exitCode}.`);
      return { ...compile, success: false, behavioralStatus: "NOT_RUN", errors };
    }

    const wavePath = path.join(base, "waves.vcd");
    const waveStamp = async () => {
      const st = await fs.stat(wavePath, { bigint: true }).catch(() => undefined);
      return st?.isFile() && st.size > 0n ? st.mtimeNs : undefined;
    };
    const previous = dumpWaves ? await waveStamp() : undefined;
    const sim = await runner.execute("vvp", [executable], { cwd: base, timeoutMs });
    const errors = extractSimulationErrors(`${sim.stdout}\n${sim.stderr}`);
    const assertionFailed = errors.length > 0;
    if (sim.timedOut) errors.push(`Simulation timed out after ${timeoutMs}ms.`);
    else if (sim.exitCode !== 0 && !errors.length) errors.push(`Simulation exited with code ${sim.exitCode}.`);
    const success = errors.length === 0;
    // A clean exit alone means only that vvp finished. Testbench markers are
    // self-reported evidence and do not establish assertion quality or coverage.
    const marker = /^[ \t]*(PASS|SUCCESS):[ \t]*\S/m.test(sim.stdout);
    const current = dumpWaves ? await waveStamp() : undefined;
    return {
      ...sim, success, errors,
      behavioralStatus: assertionFailed ? "FAIL" : success && marker ? "PASS" : "INCONCLUSIVE",
      vcdPath: current !== undefined && current !== previous ? "waves.vcd" : undefined,
    };
  } finally {
    await fs.rm(path.join(base, executable), { force: true });
  }
}
