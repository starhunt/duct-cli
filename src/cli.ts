#!/usr/bin/env bun

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

// ---------------------------------------------------------------------------
// 상수
// ---------------------------------------------------------------------------
const APP_NAME = "duct-cli";
const DEFAULT_TIMEOUT_MS = 300_000; // 5분

// codex 이미지 아티팩트 저장 위치
const CODEX_HOME = process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
const GENERATED_IMAGES_DIR = path.join(CODEX_HOME, "generated_images");
// codex 세션 rollout(JSONL) 저장 위치 — 0.140 회귀(#28526) 폴백에 사용
const SESSIONS_DIR = path.join(CODEX_HOME, "sessions");

// codex 바이너리 경로 탐색 순서.
// 과거에는 0.140의 디스크 미저장 회귀(openai/codex#28526)를 피해 0.139를
// 핀 고정(~/.duct-cli/codex-0.139)했으나, 2026-07-10부터 서버가 구버전
// CLI를 400으로 거부해 제거했다. 회귀는 0.144.1에서 수정 확인됨.
// 디스크 미저장이 재발하면 rollout 폴백이 이미지를 복구한다.
const CODEX_BIN_CANDIDATES = [
  process.env.CODEX_BIN,
  "codex",
  path.join(os.homedir(), ".npm-global/bin/codex"),
  path.join(os.homedir(), ".bun/bin/codex"),
  "/usr/local/bin/codex",
  "/opt/homebrew/bin/codex",
].filter(Boolean) as string[];

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);

// ---------------------------------------------------------------------------
// codex --json 이벤트 타입
// ---------------------------------------------------------------------------

interface ThreadStartedEvent {
  type: "thread.started";
  thread_id: string;
}

interface TurnStartedEvent {
  type: "turn.started";
}

interface ItemCompletedEvent {
  type: "item.completed";
  item: {
    id: string;
    type: string;
    text?: string;
    [k: string]: unknown;
  };
}

interface TurnCompletedEvent {
  type: "turn.completed";
  usage?: Record<string, number>;
}

interface ErrorEvent {
  type: "error";
  message?: string;
}

type CodexEvent =
  | ThreadStartedEvent
  | TurnStartedEvent
  | ItemCompletedEvent
  | TurnCompletedEvent
  | ErrorEvent
  | { type: string; [k: string]: unknown };

interface ImageResult {
  success: boolean;
  threadId?: string;
  images: Array<{
    path?: string;
    mimeType?: string;
    callId?: string;
  }>;
  error?: string;
  agentMessage?: string;
}

// ---------------------------------------------------------------------------
// 유틸리티
// ---------------------------------------------------------------------------

function resolveCodexBin(explicit?: string): string {
  if (explicit) return explicit;
  for (const candidate of CODEX_BIN_CANDIDATES) {
    try {
      // 절대/상대 경로 후보는 파일 존재로 판정 (which는 PATH 전용)
      if (candidate.includes("/")) {
        if (existsSync(candidate)) return candidate;
        continue;
      }
      const result = Bun.spawnSync(["which", candidate]);
      if (result.exitCode === 0) return candidate;
    } catch {
      // 다음 후보
    }
  }
  return "codex";
}

function guessMimeType(s: string): string {
  if (/\.png/i.test(s)) return "image/png";
  if (/\.jpe?g/i.test(s)) return "image/jpeg";
  if (/\.gif/i.test(s)) return "image/gif";
  if (/\.webp/i.test(s)) return "image/webp";
  return "image/png";
}

// ---------------------------------------------------------------------------
// generated_images/{thread_id}/ 디렉토리에서 이미지 파일 검색
// ---------------------------------------------------------------------------

/**
 * threadId에 해당하는 generated_images 디렉토리에서 이미지 파일들을 찾는다.
 * codex는 생성한 이미지를 ~/.codex/generated_images/{thread_id}/ig_{call_id}.png 형태로 저장한다.
 */
async function findGeneratedImages(
  threadId: string
): Promise<Array<{ filePath: string; callId?: string; mimeType: string }>> {
  const dirPath = path.join(GENERATED_IMAGES_DIR, threadId);
  const results: Array<{ filePath: string; callId?: string; mimeType: string }> = [];

  try {
    const entries = await fs.readdir(dirPath);
    const imageFiles = entries.filter((e) => {
      if (e.startsWith(".")) return false;
      const ext = path.extname(e).toLowerCase();
      return IMAGE_EXTENSIONS.has(ext);
    });

    for (const file of imageFiles) {
      const filePath = path.join(dirPath, file);
      const stat = await fs.lstat(filePath).catch(() => undefined);
      if (!stat?.isFile() || !stat.size) continue;
      const match = file.match(/^((?:ig_|exec-)[a-z0-9_-]+)\.[a-z]+$/i);
      results.push({
        filePath,
        callId: match?.[1],
        mimeType: guessMimeType(file),
      });
    }
  } catch {
    // 디렉토리 없음 — 정상
  }

  return results;
}

// ---------------------------------------------------------------------------
// rollout JSONL 폴백 (codex 0.140 회귀 #28526 대응)
//
// codex 0.140.0의 codex exec 경로는 image_gen 결과 PNG를 디스크
// (~/.codex/generated_images/)에 쓰지 않는 회귀가 있다. 단, 생성된 이미지의
// base64는 세션 rollout JSONL의 image_generation_call.result 에 그대로 남는다.
// generated_images 폴링이 비면 rollout에서 base64를 뽑아 직접 PNG로 복구한다.
// ---------------------------------------------------------------------------

/** threadId가 파일명에 포함된 rollout JSONL 경로를 찾는다. */
async function findRolloutFile(threadId: string): Promise<string | undefined> {
  try {
    const entries = await fs.readdir(SESSIONS_DIR, { recursive: true });
    const match = entries.find(
      (e) => typeof e === "string" && e.endsWith(`-${threadId}.jsonl`)
    );
    return match ? path.join(SESSIONS_DIR, match) : undefined;
  } catch {
    return undefined;
  }
}

/** 임의로 중첩된 객체/배열에서 image_generation_call 노드를 수집한다. */
function collectImageGenerationCalls(node: unknown, out: Array<Record<string, unknown>>): void {
  if (Array.isArray(node)) {
    for (const v of node) collectImageGenerationCalls(v, out);
  } else if (node && typeof node === "object") {
    const obj = node as Record<string, unknown>;
    if (obj.type === "image_generation_call" && typeof obj.result === "string") {
      out.push(obj);
    }
    for (const v of Object.values(obj)) collectImageGenerationCalls(v, out);
  }
}

/**
 * rollout JSONL에서 image_generation_call.result(base64)를 추출해
 * generated_images/{threadId}/{callId}.png 로 저장하고 그 경로들을 반환한다.
 */
async function findImagesInRollout(
  threadId: string,
  verbose: boolean
): Promise<Array<{ filePath: string; callId?: string; mimeType: string }>> {
  const rollout = await findRolloutFile(threadId);
  if (!rollout) {
    if (verbose) console.error(`[duct] rollout 파일 없음 (thread=${threadId})`);
    return [];
  }

  let content: string;
  try {
    content = await fs.readFile(rollout, "utf-8");
  } catch {
    return [];
  }

  const calls: Array<Record<string, unknown>> = [];
  for (const line of content.split("\n")) {
    if (!line.includes('"image_generation_call"') || !line.includes('"result"')) continue;
    try {
      collectImageGenerationCalls(JSON.parse(line), calls);
    } catch {
      // 깨진 라인 무시
    }
  }

  if (calls.length === 0) return [];

  const outDir = path.join(GENERATED_IMAGES_DIR, threadId);
  await fs.mkdir(outDir, { recursive: true });

  const results: Array<{ filePath: string; callId?: string; mimeType: string }> = [];
  let idx = 0;
  const seen = new Set<string>();
  for (const call of calls) {
    const b64 = call.result as string;
    if (seen.has(b64)) continue;
    const bytes = Buffer.from(b64, "base64");
    if (!bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ||
        !bytes.subarray(-8).equals(Buffer.from("49454e44ae426082", "hex"))) continue;
    seen.add(b64);
    const rawId = typeof call.id === "string" ? call.id : `ig_recovered_${idx}`;
    const callId = /^ig_[a-z0-9]+$/i.test(rawId) ? rawId : `ig_recovered_${idx}`;
    const filePath = path.join(outDir, `${callId}.png`);
    try {
      await fs.writeFile(filePath, bytes, { flag: "wx" });
      results.push({ filePath, callId, mimeType: "image/png" });
      idx++;
    } catch {
      // 쓰기 실패 무시
    }
  }

  if (verbose && results.length > 0) {
    console.error(`[duct] rollout 폴백: ${results.length}개 이미지 복구 → ${outDir}`);
  }

  return results;
}

// ---------------------------------------------------------------------------
// codex exec --json 실행
// ---------------------------------------------------------------------------

const POLL_INTERVAL_MS = 1_000; // 디렉토리 폴링 주기
const POST_TURN_GRACE_MS = 5_000; // turn.completed 후 이미지 도착 대기 (안전장치)

async function runCodexImage(opts: {
  bin: string;
  reference?: string;
  size?: string;
  model?: string;
  prompt: string;
  timeoutMs: number;
  verbose: boolean;
}): Promise<ImageResult> {
  const wrappedPrompt = [
    "Use only the built-in image_generation (image_gen) tool to generate the requested image.",
    "Return the saved path on success or the exact error on failure.",
    opts.size && opts.size !== "auto" ? `Requested size: ${opts.size} pixels.` : "",
    `Image description: ${opts.prompt}`,
  ].filter(Boolean).join("\n");

  const args = [
    "exec", "--json", "--skip-git-repo-check",
    "--sandbox", "read-only", "--enable", "image_generation", "--disable", "shell_tool",
  ];
  // Images API aliases select the tool, not the Codex reasoning model.
  if (opts.model && !/^(?:duct-image|gpt-image|dall-e|imagen)(?:-|$)/i.test(opts.model)) {
    args.push("--model", opts.model);
  }
  if (opts.reference) args.push("--image", path.resolve(opts.reference));
  args.push("--", wrappedPrompt);

  if (opts.verbose) {
    console.error(`[duct] 실행: ${opts.bin} exec --json ... <prompt>`);
  }

  return new Promise<ImageResult>((resolve) => {
    const proc = spawn(opts.bin, args, {
      // stdin은 ignore — codex가 "Reading additional input from stdin..."에서 멈추지 않도록
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env },
    });

    let threadId: string | undefined;
    let agentMessage = "";
    let errorMsg: string | undefined;
    let resolved = false;
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let turnCompleted = false;
    let turnCompletedAt = 0;

    async function finalize(): Promise<void> {
      if (resolved) return;
      resolved = true;
      clearTimeout(timeout);
      if (pollTimer) clearInterval(pollTimer);

      const images: ImageResult["images"] = [];
      if (threadId) {
        let found = await findGeneratedImages(threadId);
        if (opts.verbose) {
          console.error(`[duct] generated_images/${threadId}/ 에서 ${found.length}개 발견`);
        }
        // codex 0.140 회귀(#28526): 디스크 미저장 시 rollout에서 base64 복구
        if (found.length === 0) {
          try {
            found = await findImagesInRollout(threadId, opts.verbose);
          } catch (err) {
            errorMsg ??= (err as Error).message;
          }
        }
        for (const img of found) {
          images.push({
            path: img.filePath,
            mimeType: img.mimeType,
            callId: img.callId,
          });
        }
      }

      // codex 프로세스가 살아있으면 정리
      proc.stdout?.destroy();
      proc.stderr?.destroy();
      try {
        proc.kill();
      } catch {
        // ignore
      }

      resolve({
        success: images.length > 0,
        threadId,
        images,
        agentMessage: agentMessage || undefined,
        error:
          images.length === 0
            ? errorMsg || agentMessage.trim() ||
              "이미지를 찾을 수 없습니다. codex가 image_gen 도구를 호출하지 못했을 수 있습니다."
            : undefined,
      });
    }

    function startPolling(): void {
      if (pollTimer || !threadId) return;
      if (opts.verbose) {
        console.error(`[duct] 디렉토리 폴링 시작 (thread=${threadId})`);
      }
      pollTimer = setInterval(async () => {
        if (resolved) {
          if (pollTimer) clearInterval(pollTimer);
          return;
        }
        const images = await findGeneratedImages(threadId!);
        if (images.length > 0) {
          // 이미지 발견 + turn.completed 도 끝났으면 즉시 종료
          // turn 진행 중이면 다음 이미지가 더 생길 수 있으므로 기다림
          if (turnCompleted) {
            if (opts.verbose) {
              console.error(`[duct] 폴링: 이미지 ${images.length}개 + turn 완료 → finalize`);
            }
            await finalize();
            return;
          }
        }
        // turn.completed 후 grace period 경과 시 강제 종료 (이미지 유무 무관)
        if (turnCompleted && Date.now() - turnCompletedAt > POST_TURN_GRACE_MS) {
          if (opts.verbose) {
            console.error(`[duct] turn 완료 후 grace period 경과 → finalize`);
          }
          await finalize();
        }
      }, POLL_INTERVAL_MS);
    }

    const rl = createInterface({ input: proc.stdout });
    rl.on("line", (line) => {
      if (!line.trim() || resolved) return;
      try {
        const event = JSON.parse(line) as CodexEvent;

        if (event.type === "thread.started" && "thread_id" in event) {
          const id = (event as ThreadStartedEvent).thread_id;
          if (typeof id !== "string" || !/^[a-z0-9_-]+$/i.test(id)) return;
          threadId = id;
          if (opts.verbose) {
            console.error(`[duct] 스레드 시작: ${threadId}`);
          }
          startPolling();
          return;
        }

        if (event.type === "item.completed" && "item" in event) {
          const item = (event as ItemCompletedEvent).item;
          if (item.type === "agent_message" && typeof item.text === "string") {
            agentMessage = item.phase === "final_answer" ? item.text : agentMessage + item.text;
          } else if (item.type === "error" && item.severity !== "warning" && typeof item.message === "string") {
            errorMsg = item.message;
          }
          return;
        }

        if (event.type === "turn.completed") {
          turnCompleted = true;
          turnCompletedAt = Date.now();
          if (opts.verbose) {
            console.error(`[duct] turn.completed`);
          }
          return;
        }

        if (event.type === "turn.failed") {
          const failure = event.error as { message?: string } | undefined;
          if (failure?.message) errorMsg = failure.message;
          return;
        }

        if (event.type === "error") {
          const msg = (event as ErrorEvent).message;
          if (msg) errorMsg = msg;
          if (opts.verbose) {
            console.error(`[duct] error 이벤트: ${msg}`);
          }
        }
      } catch {
        if (opts.verbose) {
          console.error(`[duct] JSON 파싱 실패: ${line.slice(0, 120)}`);
        }
      }
    });

    const stderrChunks: string[] = [];
    proc.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stderrChunks.push(text);
      if (opts.verbose) {
        process.stderr.write(text);
      }
    });

    proc.on("error", (err) => {
      errorMsg = err.message;
      void finalize();
    });

    proc.on("close", (code, signal) => {
      if (code !== 0 && !errorMsg) {
        errorMsg = stderrChunks.join("").trim() || `codex 종료: ${signal ?? code}`;
      }
      // 프로세스가 끝났는데 아직 이미지를 못 찾았어도, 한 번 더 디렉토리 확인 후 종료
      if (!resolved) {
        // 이미지 도착 직후 close가 올 수 있으므로 잠시 대기
        setTimeout(finalize, 500);
      }
    });

    // 전체 타임아웃 (안전장치)
    const timeout = setTimeout(() => {
      if (!resolved) {
        errorMsg = `타임아웃: ${opts.timeoutMs}ms 내에 이미지를 받지 못했습니다.`;
        finalize();
      }
    }, opts.timeoutMs);
  });
}

// ---------------------------------------------------------------------------
// OpenAI 호환 이미지 인터페이스 (Star-cliProxy용)
// ---------------------------------------------------------------------------

interface OpenAIImageRequest {
  model?: string;
  prompt: string;
  size?: string;
  response_format?: "url" | "b64_json";
  n?: number;
}

interface OpenAIImageResponse {
  created: number;
  model: string;
  data: Array<{
    url?: string;
    b64_json?: string;
  }>;
  _meta?: {
    thread_id?: string;
    paths?: string[];
    agent_message?: string;
  };
}

async function handleOpenAIImages(opts: {
  model?: string;
  inFile: string;
  outFile: string;
  bin: string;
  timeoutMs: number;
  verbose: boolean;
}): Promise<void> {
  const input: OpenAIImageRequest = JSON.parse(await fs.readFile(opts.inFile, "utf-8"));

  const result = await runCodexImage({
    bin: opts.bin,
    model: opts.model || input.model,
    size: input.size,
    prompt: input.prompt,
    timeoutMs: opts.timeoutMs,
    verbose: opts.verbose,
  });

  if (!result.success) {
    const errResponse = {
      error: {
        message: result.error ?? "이미지 생성 실패",
        type: "generation_error",
        code: "image_generation_failed",
      },
    };
    await fs.writeFile(opts.outFile, JSON.stringify(errResponse, null, 2), "utf-8");
    process.exit(1);
  }

  const response: OpenAIImageResponse = {
    created: Math.floor(Date.now() / 1000),
    model: input.model ?? "codex",
    data: await Promise.all(
      result.images.map(async (img) => {
        const imagePath = img.path;
        if (input.response_format === "b64_json" && imagePath) {
          try {
            const file = Bun.file(imagePath);
            const buf = Buffer.from(await file.arrayBuffer());
            return { b64_json: buf.toString("base64") };
          } catch {
            return { url: imagePath };
          }
        }
        return { url: imagePath };
      })
    ),
    _meta: {
      thread_id: result.threadId,
      paths: result.images.map((i) => i.path).filter(Boolean) as string[],
      agent_message: result.agentMessage,
    },
  };

  await fs.writeFile(opts.outFile, JSON.stringify(response, null, 2), "utf-8");
}

// ---------------------------------------------------------------------------
// CLI 인자 파싱
// ---------------------------------------------------------------------------

interface CliArgs {
  command: string;
  prompt: string;
  model?: string;
  bin: string;
  timeoutMs: number;
  verbose: boolean;
  reference?: string;
  inFile?: string;
  outFile?: string;
}

function parseArgs(argv: string[]): CliArgs {
  const args = argv.slice(2);
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      flags["help"] = true;
    } else if (arg === "--verbose" || arg === "-v") {
      flags["verbose"] = true;
    } else if (arg.startsWith("--") && i + 1 < args.length && !args[i + 1].startsWith("--")) {
      const key = arg.replace(/^--/, "");
      flags[key] = args[++i];
    } else if (arg.startsWith("-") && arg.length === 2 && i + 1 < args.length) {
      const shortMap: Record<string, string> = {
        i: "image",
        m: "model",
        t: "timeout-ms",
        b: "bin",
      };
      const key = shortMap[arg[1]] ?? arg[1];
      flags[key] = args[++i];
    } else {
      positional.push(arg);
    }
  }

  if (flags["help"]) {
    printHelp();
    process.exit(0);
  }

  const command = positional[0] ?? "image";
  const isKnownCommand = command === "image" || command === "openai:images" || command === "help";
  const prompt = isKnownCommand ? positional.slice(1).join(" ") : positional.join(" ");

  return {
    command: isKnownCommand ? command : "image",
    prompt,
    model: flags["model"] as string | undefined,
    bin: resolveCodexBin(flags["bin"] as string | undefined),
    timeoutMs: Number(flags["timeout-ms"]) || DEFAULT_TIMEOUT_MS,
    verbose: !!flags["verbose"],
    reference: flags["image"] as string | undefined,
    inFile: flags["in"] as string | undefined,
    outFile: flags["out"] as string | undefined,
  };
}

function printHelp(): void {
  console.log(`
${APP_NAME} — Codex CLI 기반 이미지 생성 도구 (Star-cliProxy 플러그인용)

사용법:
  duct image "프롬프트"             이미지 생성
  duct "프롬프트"                   이미지 생성 (image 생략 가능)
  duct openai:images --in req.json --out res.json
                                    OpenAI 호환 이미지 생성

옵션:
  -i, --image <file>        참조 이미지 경로 (image 명령)
  -m, --model <model>       codex 모델 지정 (기본: codex 설정값)
  -t, --timeout-ms <ms>     타임아웃 (기본: 300000)
  -b, --bin <path>          codex 바이너리 경로
  -v, --verbose             상세 로그 출력
      --in <file>           OpenAI 호환 입력 JSON 파일
      --out <file>          OpenAI 호환 출력 JSON 파일
  -h, --help                도움말

예시:
  duct image "한글 인포그래픽: AI 시대의 일하는 방식"
  duct "귀여운 오리 캐릭터 일러스트"
  duct openai:images --in req.json --out res.json --verbose

이미지 위치:
  ~/.codex/generated_images/{thread_id}/*.png 에 저장됩니다.
  (CODEX_HOME 환경변수가 설정되어 있으면 그 경로 하위)

환경 변수:
  CODEX_BIN       codex 바이너리 경로 오버라이드
  CODEX_HOME      codex 홈 디렉토리 (기본: ~/.codex)
`);
}

// ---------------------------------------------------------------------------
// 메인
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = parseArgs(process.argv);

  switch (args.command) {
    case "image": {
      if (!args.prompt) {
        console.error("에러: 프롬프트를 입력해주세요.");
        console.error('사용법: duct image "이미지 설명"');
        process.exit(1);
      }

      const result = await runCodexImage({
        bin: args.bin,
        model: args.model,
        reference: args.reference,
        prompt: args.prompt,
        timeoutMs: args.timeoutMs,
        verbose: args.verbose,
      });

      console.log(JSON.stringify(result, null, 2));
      if (!result.success) process.exit(1);
      break;
    }

    case "openai:images": {
      if (!args.inFile || !args.outFile) {
        console.error("에러: --in 과 --out 파일 경로를 지정해주세요.");
        console.error("사용법: duct openai:images --in req.json --out res.json");
        process.exit(1);
      }

      await handleOpenAIImages({
        model: args.model,
        inFile: args.inFile,
        outFile: args.outFile,
        bin: args.bin,
        timeoutMs: args.timeoutMs,
        verbose: args.verbose,
      });
      break;
    }

    case "help":
    default:
      printHelp();
      break;
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(`[${APP_NAME}] 치명적 에러:`, (err as Error).message ?? err);
    process.exit(1);
  });
