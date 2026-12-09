/**
 * Concurrency-safe NDJSON transcript writer for
 * `.bahulam/runs/<run-id>/transcript.jsonl`.
 *
 * Guarantees (interface-lock `chunk-channel/v1` + `artifact-convention/v1`):
 *  - per-line flush: every accepted record is one fs.writeSync on an
 *    O_APPEND file descriptor — a line is NEVER buffered and NEVER
 *    interleaved with another writer's line (single write(2) under O_APPEND
 *    is contiguous on POSIX);
 *  - zero loss: write() accepts, redacts upstream (the core does redaction),
 *    and counts every line;
 *  - event_count / size_bytes are exact byte counts of the bytes ON DISK.
 *
 * Runtime-only artifact: the caller owns the location under
 * .bahulam/runs/<run-id>/ (see runs-dir.mjs).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseTranscriptText } from './validator.mjs';

export class TranscriptWriter {
  #fd = null;
  #path;
  #eventCount = 0;
  #sizeBytes = 0;
  #closed = false;

  /**
   * @param {string} transcriptPath absolute path to transcript.jsonl
   * @throws {Error} when the file cannot be opened (caller decides handling).
   */
  constructor(transcriptPath) {
    this.#path = transcriptPath;
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    this.#fd = fs.openSync(transcriptPath, 'a');
    const stat = fs.fstatSync(this.#fd);
    this.#sizeBytes = stat.size;
  }

  get path() {
    return this.#path;
  }

  get eventCount() {
    return this.#eventCount;
  }

  get sizeBytes() {
    return this.#sizeBytes;
  }

  get closed() {
    return this.#closed;
  }

  /**
   * Append one record as a single JSONL line (redacted upstream).
   * @returns {number} new size_bytes
   */
  write(record) {
    if (this.#closed) {
      const err = new Error('TranscriptWriter is closed');
      err.code = 'TRANSCRIPT_CLOSED';
      throw err;
    }
    const line = JSON.stringify(record) + '\n';
    const bytes = Buffer.byteLength(line, 'utf8');
    fs.writeSync(this.#fd, line, 0, bytes);
    this.#eventCount += 1;
    this.#sizeBytes += bytes;
    return this.#sizeBytes;
  }

  /**
   * fsync + close. After finalize() the K record can be computed from
   * {transcript_path, format:'jsonl', event_count, size_bytes}.
   */
  finalize() {
    if (this.#closed) return this;
    fs.fsyncSync(this.#fd);
    fs.closeSync(this.#fd);
    this.#closed = true;
    return this;
  }

  /**
   * K record fields (interface-lock K_transcript).
   */
  toKRecordFields(ts) {
    return {
      ts: ts || new Date().toISOString(),
      kind: 'K_transcript',
      transcript_path: this.#path,
      format: 'jsonl',
      event_count: this.#eventCount,
      size_bytes: this.#sizeBytes,
    };
  }
}

/**
 * Read + parse an existing transcript into line objects ({parse_error:true}
 * placeholders preserved from validator.parseTranscriptText).
 */
export function readTranscriptLines(transcriptPath) {
  const text = fs.readFileSync(transcriptPath, 'utf8');
  return parseTranscriptText(text);
}