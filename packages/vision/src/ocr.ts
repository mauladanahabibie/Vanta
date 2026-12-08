import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { ErrorCode, OCRResult, OcrEngine, OcrOptions } from "@danzz/contracts";
import { decodeImageData } from "./image-utils.js";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const VALID_LANG_RE = /^[a-zA-Z0-9_-]+$/;

export class OcrError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "OcrError";
    this.code = code;
  }
}

export interface TesseractOcrEngineOptions {
  binaryPath?: string;
  timeoutMs?: number;
  defaultLanguages?: string[];
  maxBufferBytes?: number;
  tempRootDir?: string;
}

function validateLanguages(languages: string[]): string {
  if (languages.length === 0) {
    throw new OcrError("INVALID_ARGUMENT", "At least one OCR language is required");
  }
  for (const lang of languages) {
    if (!VALID_LANG_RE.test(lang)) {
      throw new OcrError("INVALID_ARGUMENT", `Invalid OCR language identifier: '${lang}'`);
    }
  }
  return languages.join("+");
}

export function parseTesseractTsv(tsv: string): OCRResult[] {
  const lines = tsv.split(/\r?\n/);
  const results: OCRResult[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]?.trimEnd();
    if (!line) continue;
    if (i === 0 && line.startsWith("level\t")) continue;

    const cols = line.split("\t");
    if (cols.length < 12) continue;

    const level = Number(cols[0]);
    const left = Number(cols[6]);
    const top = Number(cols[7]);
    const width = Number(cols[8]);
    const height = Number(cols[9]);
    const rawConf = Number(cols[10]);
    const text = cols.slice(11).join("\t").trim();

    if (level !== 5 || text.length === 0) continue;
    if (
      !Number.isFinite(left) ||
      !Number.isFinite(top) ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      !Number.isFinite(rawConf) ||
      rawConf < 0
    ) {
      continue;
    }

    results.push({
      text,
      confidence: Math.min(1, Math.max(0, Number((rawConf / 100).toFixed(4)))),
      bounds: { x: left, y: top, width, height }
    });
  }

  return results;
}

function execFileAsync(
  binaryPath: string,
  args: string[],
  timeoutMs: number,
  maxBufferBytes: number
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      binaryPath,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: maxBufferBytes,
        encoding: "utf8"
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve(stdout);
          return;
        }
        const execErr = err as NodeJS.ErrnoException & {
          killed?: boolean;
          signal?: string;
        };
        if (execErr.killed || execErr.code === "ETIMEDOUT") {
          reject(
            new OcrError(
              "TIMEOUT",
              `Tesseract OCR timed out after ${timeoutMs}ms`
            )
          );
          return;
        }
        if (execErr.code === "ENOENT") {
          reject(
            new OcrError(
              "CAPABILITY_UNAVAILABLE",
              `Tesseract binary not found at '${binaryPath}'`
            )
          );
          return;
        }
        const detail = stderr.trim() || execErr.message;
        reject(new OcrError("INTERNAL_ERROR", `Tesseract OCR failed: ${detail}`));
      }
    );
  });
}

export class TesseractOcrEngine implements OcrEngine {
  private readonly binaryPath: string;
  private readonly timeoutMs: number;
  private readonly defaultLanguages: string[];
  private readonly maxBufferBytes: number;
  private readonly tempRootDir: string;

  constructor(options: TesseractOcrEngineOptions = {}) {
    this.binaryPath = options.binaryPath ?? "tesseract";
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.defaultLanguages = options.defaultLanguages ?? ["eng"];
    this.maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
    this.tempRootDir = options.tempRootDir ?? os.tmpdir();
  }

  async recognize(
    imageData: Uint8Array | string,
    options: OcrOptions = {}
  ): Promise<OCRResult[]> {
    const langArg = validateLanguages(options.language ?? this.defaultLanguages);
    const bytes = decodeImageData(imageData);

    const tempDir = await mkdtemp(path.join(this.tempRootDir, "danzz-ocr-"));
    const tmpImgPath = path.join(tempDir, "input.img");

    try {
      await writeFile(tmpImgPath, bytes, { mode: 0o600 });
      await chmod(tmpImgPath, 0o600);
      const args = [tmpImgPath, "stdout", "-l", langArg, "--psm", "3", "tsv"];
      const tsvOutput = await execFileAsync(
        this.binaryPath,
        args,
        this.timeoutMs,
        this.maxBufferBytes
      );
      return parseTesseractTsv(tsvOutput);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }
}

export class FakeOcrEngine implements OcrEngine {
  private readonly responder:
    | OCRResult[]
    | ((imageData: Uint8Array | string, options?: OcrOptions) => OCRResult[] | Promise<OCRResult[]>);
  private callCount = 0;

  constructor(
    responder:
      | OCRResult[]
      | ((
          imageData: Uint8Array | string,
          options?: OcrOptions
        ) => OCRResult[] | Promise<OCRResult[]>) = []
  ) {
    this.responder = responder;
  }

  getCallCount(): number {
    return this.callCount;
  }

  async recognize(
    imageData: Uint8Array | string,
    options?: OcrOptions
  ): Promise<OCRResult[]> {
    this.callCount += 1;
    if (typeof this.responder === "function") {
      return structuredClone(await this.responder(imageData, options));
    }
    return structuredClone(this.responder);
  }
}
