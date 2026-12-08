/**
 * Official-PDF deep reader — court orders, parliamentary filings, officer
 * reports and statistical annexes ship as PDFs; `pdftotext` (poppler) is the
 * primary extractor with a python3 pypdf fallback, never a Chromium render.
 */
import { execFile } from "node:child_process";
import { writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const MAX_PDF_BYTES = 15 * 1024 * 1024;

export function isPdfUrl(url: string): boolean {
  return /\.pdf(?:$|[?#])/i.test(url);
}

/** Header check on the first bytes — `%PDF-` opens every real document. */
export function hasPdfHeader(buf: Buffer): boolean {
  return buf.byteLength >= 5 && buf.subarray(0, 5).toString("latin1") === "%PDF-";
}

function runPdftotext(tmpPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "pdftotext",
      ["-layout", "-nopgbrk", tmpPath, "-"],
      { timeout: 15_000, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
  });
}

function runPythonFallback(tmpPath: string): Promise<string> {
  const snippet =
    "import sys\n" +
    "try:\n" +
    "    from pypdf import PdfReader\n" +
    "except ImportError:\n" +
    "    try:\n" +
    "        import fitz\n" +
    "        d = fitz.open(sys.argv[1])\n" +
    "        print('\\n'.join(p.get_text() for p in d))\n" +
    "        sys.exit(0)\n" +
    "    except Exception:\n" +
    "        sys.exit(3)\n" +
    "r = PdfReader(sys.argv[1])\n" +
    "print('\\n'.join((p.extract_text() or '') for p in r.pages))";
  return new Promise((resolve, reject) => {
    execFile(
      "python3",
      ["-c", snippet, tmpPath],
      { timeout: 15_000, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
  });
}

/**
 * Extract text from a PDF buffer. Returns "" on empty/oversize/non-PDF
 * buffers and when no extractor is installed — never throws.
 */
export async function extractPdfTextFromBuffer(
  buf: Buffer,
  opts: { extractPdfFn?: (buf: Buffer) => Promise<string> } = {},
): Promise<string> {
  if (buf.byteLength === 0 || buf.byteLength > MAX_PDF_BYTES) return "";
  if (!hasPdfHeader(buf)) return "";
  if (opts.extractPdfFn) {
    try {
      const text = await opts.extractPdfFn(buf);
      return (text ?? "").replace(/[ \t]+/g, " ").trim();
    } catch {
      return "";
    }
  }
  const tmpPath = join(
    tmpdir(),
    `delphi_pdf_${Date.now()}_${Math.random().toString(36).slice(2, 10)}.pdf`,
  );
  try {
    writeFileSync(tmpPath, buf);
    try {
      const out = await runPdftotext(tmpPath);
      return out.replace(/[ \t]+/g, " ").trim();
    } catch {
      // pdftotext missing/failed -> python3 pypdf/PyMuPDF fallback.
    }
    try {
      const out = await runPythonFallback(tmpPath);
      return out.replace(/[ \t]+/g, " ").trim();
    } catch {
      return "";
    }
  } finally {
    try {
      unlinkSync(tmpPath);
    } catch {
      /* already gone */
    }
  }
}
