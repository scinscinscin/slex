/**
 * Benchmark: time and space to lex the corpora in this directory (bench/*.txt)
 * with their lexers (bench/<name>.ts, exporting `lexerGenerator`).
 *
 * Every corpus/lexer pair is measured in four cases:
 *
 *   regular (tree) / dfa lexer  x  whole string / read stream input
 *
 * Methodology
 * -----------
 * - Each case runs in a fresh Node child process, so the V8 JIT and the heap
 *   are fully reset between compilations; no optimization or allocation state
 *   can leak from one case into the next.
 * - Inside the child, warmup passes run first (discarded) so V8 has tiered up
 *   the engine hot paths before anything is measured, which reduces variance.
 * - The reported numbers are medians of the timed runs:
 *     time   (ms)    building the lexer (including DFA compilation for the
 *                    dfa engine) plus scanning the whole corpus;
 *     memory (MB)    heap retained after the scan, measured across a forced
 *                    GC. String input keeps every token in memory; stream
 *                    input consumes tokens as they arrive, so its retained
 *                    heap stays bounded (tree streaming buffers the source,
 *                    dfa streaming does not).
 *
 * Usage: yarn bench [--filter <substr>] [--warmup-budget <ms>] [--run-budget <ms>]
 *                   [--max-warmup <n>] [--max-runs <n>]
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

type EngineKind = "tree" | "dfa";
type InputKind = "string" | "stream";

interface BenchCase {
  /** Corpus base name, e.g. "jsonl" for jsonl.txt + jsonl.ts. */
  name: string;
  /** Absolute path of the lexer module. */
  lexerFile: string;
  /** Absolute path of the corpus. */
  textFile: string;
  engine: EngineKind;
  input: InputKind;
}

interface WorkerStats {
  /** Median time of the timed runs, in ms (build + scan). */
  timeMs: number;
  /** Median retained heap of the timed runs, in MB. */
  memoryMB: number;
  /** Tokens produced for the corpus (includes the EOF token). */
  tokens: number;
  /** Number of discarded warmup passes. */
  warmups: number;
  /** Number of timed runs. */
  runs: number;
}

interface Options {
  warmupBudgetMs: number;
  runBudgetMs: number;
  maxWarmup: number;
  maxRuns: number;
  filter: string;
  help: boolean;
}

const DEFAULTS: Options = {
  warmupBudgetMs: 3000,
  runBudgetMs: 5000,
  maxWarmup: 5,
  maxRuns: 5,
  filter: "",
  help: false,
};

const HELP = `Usage: yarn bench [options]

Lexes every bench/<name>.txt with its bench/<name>.ts lexer and reports the time and
memory of the regular (tree) and dfa engines, each with whole-string and read-stream
input. Every case runs in a fresh node process so the JIT is reset between
compilations, after a warmup phase; medians of the timed runs are reported.

Options:
  --filter <substr>      only run corpora whose name contains <substr>
  --warmup-budget <ms>   stop warming up once warmup passes exceed this total time
                         (default ${DEFAULTS.warmupBudgetMs})
  --run-budget <ms>      stop timed runs once they exceed this total time
                         (default ${DEFAULTS.runBudgetMs})
  --max-warmup <n>       maximum warmup passes per case (default ${DEFAULTS.maxWarmup})
  --max-runs <n>         maximum timed runs per case (default ${DEFAULTS.maxRuns})
  -h, --help             show this help`;

/** Prefix of the line the worker prints its result on. */
const RESULT_MARKER = "__SLEX_BENCH_RESULT__ ";
const MB = 1024 * 1024;

const ENGINE_LABELS: Record<EngineKind, string> = { tree: "regular", dfa: "dfa" };
const INPUT_LABELS: Record<InputKind, string> = { string: "string", stream: "read stream" };

// Structural view of a lexer module, so the worker does not need the generic
// types of each corpus's own TokenType enum.
interface TokenLike {
  type: number;
  lexeme: string;
}
type SyncEngineLike = { getAllTokens(): TokenLike[] };
type StreamEngineLike = AsyncIterable<TokenLike>;
/** Async-iterable source; structurally matches `fs.createReadStream(file, { encoding: "utf8" })`. */
type StreamSourceLike = { [Symbol.asyncIterator](): any };
interface CompiledLexerLike {
  generate(input: string, metadataGenerator: () => unknown): SyncEngineLike;
  generate(input: StreamSourceLike, metadataGenerator: () => unknown): StreamEngineLike;
}
interface SlexLike {
  generate(input: string, metadataGenerator: () => unknown): SyncEngineLike;
  generate(input: StreamSourceLike, metadataGenerator: () => unknown): StreamEngineLike;
  compile(): CompiledLexerLike;
}

function parseOptions(argv: string[]): Options {
  const options: Options = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i++) {
    const value = () => argv[++i];
    switch (argv[i]) {
      case "--warmup-budget":
        options.warmupBudgetMs = readInt(value(), options.warmupBudgetMs);
        break;
      case "--run-budget":
        options.runBudgetMs = readInt(value(), options.runBudgetMs);
        break;
      case "--max-warmup":
        options.maxWarmup = readInt(value(), options.maxWarmup);
        break;
      case "--max-runs":
        options.maxRuns = readInt(value(), options.maxRuns);
        break;
      case "--filter":
        options.filter = value() ?? "";
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
    }
  }
  return options;
}

function readInt(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  if (raw === undefined || !Number.isFinite(parsed) || parsed < 0) {
    console.error(`invalid number '${raw}', using ${fallback}`);
    return fallback;
  }
  return Math.max(1, Math.floor(parsed));
}

// ---------------------------------------------------------------------------
// Worker: measures a single case in this (already fresh) process.
// ---------------------------------------------------------------------------

function collectGarbage(): void {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (typeof gc === "function") {
    gc();
    gc();
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

interface PassResult {
  timeMs: number;
  tokens: number;
  /** Kept alive until the caller has measured retained memory. */
  retain: unknown;
}

/**
 * Builds one full pipeline pass: lexer build (DFA compilation for the dfa
 * engine) plus scanning the whole corpus. String input is read once up front
 * and kept out of both the timing and the memory delta; stream input is
 * reopened for every pass.
 */
function makePass(lexer: SlexLike, benchCase: BenchCase, text: string | null): () => Promise<PassResult> {
  const metadataGenerator = () => ({});

  return async function pass(): Promise<PassResult> {
    let tokens = 0;
    let retain: unknown;
    const startedAt = process.hrtime.bigint();

    if (benchCase.input === "string") {
      const engine =
        benchCase.engine === "tree"
          ? lexer.generate(text as string, metadataGenerator)
          : lexer.compile().generate(text as string, metadataGenerator);
      const collected = engine.getAllTokens();
      tokens = collected.length;
      retain = collected;
    } else {
      const openStream = () => fs.createReadStream(benchCase.textFile, { encoding: "utf8" });
      const engine =
        benchCase.engine === "tree"
          ? lexer.generate(openStream(), metadataGenerator)
          : lexer.compile().generate(openStream(), metadataGenerator);
      for await (const _token of engine) tokens++;
      retain = engine;
    }

    const finishedAt = process.hrtime.bigint();
    return { timeMs: Number(finishedAt - startedAt) / 1e6, tokens, retain };
  };
}

async function loadLexer(lexerFile: string): Promise<SlexLike> {
  const imported = (await import(lexerFile)) as { lexerGenerator?: SlexLike };
  const lexer = imported.lexerGenerator;
  if (lexer === undefined || typeof lexer.generate !== "function" || typeof lexer.compile !== "function")
    throw new Error(`${lexerFile} does not export a usable "lexerGenerator"`);
  return lexer;
}

async function workerMain(benchCase: BenchCase, options: Options): Promise<void> {
  const lexer = await loadLexer(benchCase.lexerFile);
  const text = benchCase.input === "string" ? fs.readFileSync(benchCase.textFile, "utf8") : null;
  const pass = makePass(lexer, benchCase, text);

  // Warmup phase: results are discarded, but V8 tiers up the engine hot paths
  // before anything is measured. Stops at the time budget or the pass limit.
  let warmups = 0;
  let warmupMs = 0;
  for (;;) {
    const warmup = await pass();
    warmup.retain = undefined;
    warmups++;
    warmupMs += warmup.timeMs;
    collectGarbage();
    if (warmups >= options.maxWarmup || warmupMs >= options.warmupBudgetMs) break;
  }

  // Timed runs: each one is bracketed by forced GCs so the memory delta is
  // the heap retained by the pass (tokens for string input, engine buffers
  // for stream input). Stops at the time budget or the run limit.
  const runs: { timeMs: number; memoryMB: number }[] = [];
  let tokens = 0;
  let runMs = 0;
  for (let i = 0; i < options.maxRuns; i++) {
    collectGarbage();
    const heapBefore = process.memoryUsage().heapUsed;

    const result = await pass();
    collectGarbage();
    const heapAfter = process.memoryUsage().heapUsed;

    tokens = result.tokens;
    result.retain = undefined;
    runs.push({ timeMs: result.timeMs, memoryMB: Math.max(0, heapAfter - heapBefore) / MB });
    runMs += result.timeMs;
    collectGarbage();
    if (runMs >= options.runBudgetMs) break;
  }

  const stats: WorkerStats = {
    timeMs: median(runs.map((run) => run.timeMs)),
    memoryMB: median(runs.map((run) => run.memoryMB)),
    tokens,
    warmups,
    runs: runs.length,
  };
  process.stdout.write(RESULT_MARKER + JSON.stringify({ ok: true, stats }) + "\n");
}

// ---------------------------------------------------------------------------
// Orchestrator: spawns one fresh worker per case and prints the tables.
// ---------------------------------------------------------------------------

function discoverCases(benchDir: string, filter: string): BenchCase[] {
  const cases: BenchCase[] = [];
  const textFiles = fs
    .readdirSync(benchDir)
    .filter((file) => file.endsWith(".txt"))
    .sort();

  for (const textFile of textFiles) {
    const name = textFile.slice(0, -".txt".length);
    const lexerFile = path.join(benchDir, name + ".ts");
    if (!fs.existsSync(lexerFile)) {
      console.error(`skipping ${textFile}: no matching lexer ${name}.ts`);
      continue;
    }
    if (filter !== "" && !name.includes(filter)) continue;

    for (const engine of ["tree", "dfa"] as const)
      for (const input of ["string", "stream"] as const)
        cases.push({ name, lexerFile, textFile: path.join(benchDir, textFile), engine, input });
  }
  return cases;
}

/**
 * Runs one case in a fresh node process. The child inherits this process's
 * execArgv (which carries the tsx loader when started via `yarn bench`) plus
 * `--expose-gc`, and reports its result on stdout behind the result marker.
 */
function runCaseInWorker(benchCase: BenchCase, options: Options): Promise<WorkerStats> {
  const args = [
    ...process.execArgv,
    "--expose-gc",
    __filename,
    "--worker-case",
    JSON.stringify(benchCase),
    "--warmup-budget",
    String(options.warmupBudgetMs),
    "--run-budget",
    String(options.runBudgetMs),
    "--max-warmup",
    String(options.maxWarmup),
    "--max-runs",
    String(options.maxRuns),
  ];
  const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "inherit"] });

  return new Promise<WorkerStats>((resolve, reject) => {
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.on("error", reject);
    child.on("exit", (code) => {
      const markerLine = stdout
        .split("\n")
        .reverse()
        .find((line) => line.startsWith(RESULT_MARKER));
      if (markerLine === undefined) {
        reject(
          new Error(
            `worker for ${benchCase.name} ${benchCase.engine}/${benchCase.input} ` +
              `exited with code ${code} without a result`
          )
        );
        return;
      }
      const message = JSON.parse(markerLine.slice(RESULT_MARKER.length)) as {
        ok: boolean;
        stats?: WorkerStats;
        error?: string;
      };
      if (message.ok && message.stats !== undefined) resolve(message.stats);
      else reject(new Error(message.error ?? "worker failed"));
    });
  });
}

interface CaseRow {
  engine: EngineKind;
  input: InputKind;
  stats: WorkerStats | null;
  error: string | null;
}

function formatCell(value: number | undefined): string {
  return value === undefined ? "n/a" : value.toFixed(2);
}

function renderTable(rows: CaseRow[]): string {
  const engineWidth = Math.max("engine".length, ...rows.map((row) => ENGINE_LABELS[row.engine].length));
  const inputWidth = Math.max("input".length, ...rows.map((row) => INPUT_LABELS[row.input].length));
  const timeWidth = Math.max("time (ms)".length, ...rows.map((row) => formatCell(row.stats?.timeMs).length));
  const memoryWidth = Math.max("memory (MB)".length, ...rows.map((row) => formatCell(row.stats?.memoryMB).length));

  const line = (engine: string, input: string, time: string, memory: string) =>
    `  ${engine.padEnd(engineWidth)} | ${input.padEnd(inputWidth)} | ${time.padStart(timeWidth)} | ${memory.padStart(
      memoryWidth
    )}`;

  const lines = [
    line("engine", "input", "time (ms)", "memory (MB)"),
    line("-".repeat(engineWidth), "-".repeat(inputWidth), "-".repeat(timeWidth), "-".repeat(memoryWidth)),
  ];
  for (const row of rows)
    lines.push(
      line(
        ENGINE_LABELS[row.engine],
        INPUT_LABELS[row.input],
        formatCell(row.stats?.timeMs),
        formatCell(row.stats?.memoryMB)
      )
    );
  return lines.join("\n");
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) {
    console.log(HELP);
    return;
  }

  console.log("slex lexer benchmark");
  console.log("each case runs in a fresh node process (JIT + heap reset); warmup passes run first to reduce variance");
  console.log("time (ms): lexer build (incl. DFA compilation) + full scan, median of timed runs");
  console.log(
    "memory (MB): heap retained after the scan (GC'd); string input keeps all tokens, stream input consumes them"
  );
  console.log();

  const cases = discoverCases(__dirname, options.filter);
  if (cases.length === 0) {
    console.log("no benchmark cases found: expected bench/<name>.txt with a matching bench/<name>.ts lexer");
    return;
  }

  const startedAt = Date.now();
  const groups: { name: string; textFile: string; lexerFile: string; rows: CaseRow[] }[] = [];

  for (let i = 0; i < cases.length; i++) {
    const benchCase = cases[i];
    process.stdout.write(
      `[${i + 1}/${cases.length}] ${benchCase.name}: ${ENGINE_LABELS[benchCase.engine]} lexer, ` +
        `${INPUT_LABELS[benchCase.input]} input ... `
    );

    let stats: WorkerStats | null = null;
    let error: string | null = null;
    try {
      stats = await runCaseInWorker(benchCase, options);
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
    }
    console.log(
      stats === null
        ? `FAILED (${error})`
        : `${stats.timeMs.toFixed(2)} ms, ${stats.memoryMB.toFixed(2)} MB ` +
            `(warmup: ${stats.warmups}, runs: ${stats.runs})`
    );

    let group = groups.find((entry) => entry.name === benchCase.name);
    if (group === undefined) {
      group = { name: benchCase.name, textFile: benchCase.textFile, lexerFile: benchCase.lexerFile, rows: [] };
      groups.push(group);
    }
    group.rows.push({ engine: benchCase.engine, input: benchCase.input, stats, error });
  }

  console.log();
  for (const group of groups) {
    const sizeMB = fs.statSync(group.textFile).size / MB;
    const tokenCounts = new Set(
      group.rows.filter((row) => row.stats !== null).map((row) => (row.stats as WorkerStats).tokens)
    );
    const tokenNote =
      tokenCounts.size === 1 ? `, ${[...tokenCounts][0]} tokens` : tokenCounts.size > 1 ? ", token counts differ!" : "";
    console.log(
      `${path.basename(group.textFile)}  (${path.relative(process.cwd(), group.lexerFile)}, ` +
        `${sizeMB.toFixed(2)} MB${tokenNote})`
    );
    console.log(renderTable(group.rows));

    for (const row of group.rows)
      if (row.error !== null) console.log(`  ${ENGINE_LABELS[row.engine]}/${INPUT_LABELS[row.input]}: ${row.error}`);
    console.log();
  }

  console.log(`done in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
}

// ---------------------------------------------------------------------------
// Entry point: worker mode when spawned by the orchestrator, else orchestrator.
// ---------------------------------------------------------------------------

const workerCaseIndex = process.argv.indexOf("--worker-case");
if (workerCaseIndex !== -1) {
  void (async () => {
    const options = parseOptions(process.argv.slice(2));
    try {
      const benchCase = JSON.parse(process.argv[workerCaseIndex + 1] ?? "{}") as BenchCase;
      await workerMain(benchCase, options);
    } catch (error) {
      const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
      process.stdout.write(RESULT_MARKER + JSON.stringify({ ok: false, error: message }) + "\n");
      process.exitCode = 1;
    }
  })();
} else {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}