/**
 * AR.IO Gateway
 * Copyright (C) 2022-2025 Permanent Data Solutions, Inc. All Rights Reserved.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  MIN_BINARY_SIZE,
  byteArrayToLong,
  deserializeTags,
} from '@dha-team/arbundles';
import winston from 'winston';

import { ContiguousDataSource } from '../types.js';
import {
  DataItemSignedFields,
  DataItemVerificationError,
  VerifyingPayloadStream,
  isSupportedSignatureType,
} from '../lib/data-item-signature.js';

/** A data item located in a root and authenticated by its signature. */
export interface VerifiedItemLocation {
  /** Offset of the item's header in the root's data. */
  itemOffset: number;
  /** Offset of the item's payload in the root's data. */
  dataOffset: number;
  /** Total item size (header + payload). */
  itemSize: number;
  /** Payload size. */
  dataSize: number;
  /** `[rootTxId, ...nested bundles]`, IDs from the bundles' own headers. */
  path: string[];
}

/** How {@link VerifiedItemLocator.locate} ended. */
export type VerifiedLocateResult =
  | { outcome: 'found'; location: VerifiedItemLocation }
  | {
      outcome:
        | 'not_found'
        | 'too_large'
        | 'unverifiable'
        | 'invalid_index'
        | 'walk_limit';
    };

/** What the walk needs from an item's header. */
export interface ParsedItemHeader {
  /** SHA-256 of the header's signature. */
  id: string;
  headerSize: number;
  signedFields: DataItemSignedFields;
}

interface Candidate {
  itemOffset: number;
  itemSize: number;
  path: string[];
}

interface WalkContext {
  id: string;
  rootTxId: string;
  targetDataOffset?: number;
  signal: AbortSignal;
  /** Bundles already walked, by the absolute offset of their payload. */
  visited: Set<number>;
  headerReads: number;
  invalidIndex: boolean;
  walkLimitHit: boolean;
}

const isBundleHeader = (fields: DataItemSignedFields): boolean => {
  if (fields.tagsBytes.length === 0) {
    return false;
  }
  try {
    const tags = deserializeTags(fields.tagsBytes);
    return (
      tags.some((t) => t.name === 'Bundle-Format' && t.value === 'binary') &&
      tags.some((t) => t.name === 'Bundle-Version' && t.value === '2.0.0')
    );
  } catch {
    return false;
  }
};

/**
 * Locates a data item in a root L1 transaction and authenticates it before
 * the location may be vouched for.
 *
 * The walk reads the ANS-104 bundle header tables (`32 + 64N` bytes) itself,
 * from the root, descending into items whose own headers tag them as
 * bundles, and checks every table against its bounds: the entries' sizes
 * must fit in the bundle's payload, and the outermost bundle in the root's
 * data size. A table's IDs are only claims, so every entry naming the item is
 * a candidate, in the order the walk meets them, and each is authenticated
 * in turn: the header's signature must hash to the ID, and the signature must
 * verify over the item's header fields and its full payload, streamed from
 * the root and hashed incrementally (never buffered). The first candidate
 * that verifies is the answer; the others are decoys, skipped.
 *
 * Bounded per lookup: at most `maxCandidates` candidates are verified, at
 * most `maxHeaderReads` headers are read to find nested bundles, and an item
 * larger than `verifyMaxBytes` is not verified. Every read takes `signal`.
 */
export class VerifiedItemLocator {
  private readonly log: winston.Logger;
  private readonly dataSource: ContiguousDataSource;
  private readonly parseHeader: (
    rootTxId: string,
    itemOffset: number,
    itemSize: number,
    signal: AbortSignal,
  ) => Promise<ParsedItemHeader>;
  private readonly maxCandidates: number;
  private readonly maxHeaderReads: number;
  private readonly verifyMaxBytes: number;
  private readonly onDecoySkipped?: () => void;

  constructor({
    log,
    dataSource,
    parseHeader,
    maxCandidates = 4,
    maxHeaderReads = 256,
    verifyMaxBytes,
    onDecoySkipped,
  }: {
    log: winston.Logger;
    /** Reads the root's data by region (chunk-backed in production). */
    dataSource: ContiguousDataSource;
    /** Parses the ANS-104 header at an offset of the root's data. */
    parseHeader: (
      rootTxId: string,
      itemOffset: number,
      itemSize: number,
      signal: AbortSignal,
    ) => Promise<ParsedItemHeader>;
    maxCandidates?: number;
    maxHeaderReads?: number;
    verifyMaxBytes: number;
    /** Told about each candidate that failed authentication. */
    onDecoySkipped?: () => void;
  }) {
    this.log = log.child({ class: this.constructor.name });
    this.dataSource = dataSource;
    this.parseHeader = parseHeader;
    this.maxCandidates = maxCandidates;
    this.maxHeaderReads = maxHeaderReads;
    this.verifyMaxBytes = verifyMaxBytes;
    this.onDecoySkipped = onDecoySkipped;
  }

  /**
   * @param rootDataSize - the root's data size, bounding the outermost bundle
   * @param targetDataOffset - when given, only items containing this offset
   *   are visited at each level (an offset hint narrows the walk)
   */
  async locate({
    id,
    rootTxId,
    rootDataSize,
    targetDataOffset,
    signal,
  }: {
    id: string;
    rootTxId: string;
    rootDataSize: number;
    targetDataOffset?: number;
    signal: AbortSignal;
  }): Promise<VerifiedLocateResult> {
    signal.throwIfAborted();
    if (!Number.isSafeInteger(rootDataSize) || rootDataSize < 0) {
      return { outcome: 'invalid_index' };
    }
    const ctx: WalkContext = {
      id,
      rootTxId,
      targetDataOffset,
      signal,
      visited: new Set(),
      headerReads: 0,
      invalidIndex: false,
      walkLimitHit: false,
    };
    let verified = 0;
    let tooLarge = false;
    let unverifiable = false;
    for await (const candidate of this.walk(ctx, 0, rootDataSize, [rootTxId])) {
      if (verified >= this.maxCandidates) {
        ctx.walkLimitHit = true;
        break;
      }
      verified++;
      const result = await this.verify(ctx, candidate);
      if (result.outcome === 'verified') {
        return { outcome: 'found', location: result.location };
      }
      if (result.outcome === 'too_large') {
        tooLarge = true;
      } else if (result.outcome === 'unverifiable') {
        unverifiable = true;
      } else {
        this.onDecoySkipped?.();
        this.log.warn('Skipped a bundle index entry that is not the item', {
          id,
          rootTxId,
          itemOffset: candidate.itemOffset,
          itemSize: candidate.itemSize,
          path: candidate.path,
        });
      }
    }
    if (tooLarge) return { outcome: 'too_large' };
    if (unverifiable) return { outcome: 'unverifiable' };
    if (ctx.invalidIndex) return { outcome: 'invalid_index' };
    if (ctx.walkLimitHit) return { outcome: 'walk_limit' };
    return { outcome: 'not_found' };
  }

  private async read(
    ctx: WalkContext,
    offset: number,
    size: number,
  ): Promise<Buffer> {
    ctx.signal.throwIfAborted();
    const data = await this.dataSource.getData({
      id: ctx.rootTxId,
      region: { offset, size },
      signal: ctx.signal,
    });
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of data.stream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(buffer);
      length += buffer.length;
      if (length >= size) break;
    }
    const bytes = Buffer.concat(chunks);
    if (bytes.length < size) {
      throw new Error(`Short read: ${bytes.length} of ${size} bytes`);
    }
    return bytes.subarray(0, size);
  }

  /**
   * Yields the entries naming `ctx.id` in the bundle whose payload spans
   * `[start, end)` of the root, then in its nested bundles, in table order.
   */
  private async *walk(
    ctx: WalkContext,
    start: number,
    end: number,
    path: string[],
  ): AsyncGenerator<Candidate> {
    if (ctx.visited.has(start)) {
      return;
    }
    ctx.visited.add(start);
    if (end - start < 32) {
      ctx.invalidIndex = true;
      return;
    }
    const count = byteArrayToLong(await this.read(ctx, start, 32));
    const tableEnd = start + 32 + 64 * count;
    if (!Number.isSafeInteger(count) || count < 0 || tableEnd > end) {
      ctx.invalidIndex = true;
      return;
    }
    if (count === 0) {
      return;
    }
    const table = await this.read(ctx, start + 32, 64 * count);
    const entries: { size: number; id: string }[] = [];
    let total = 0;
    for (let i = 0; i < count; i++) {
      const entry = table.subarray(i * 64, i * 64 + 64);
      const size = byteArrayToLong(entry.subarray(0, 32));
      if (!Number.isSafeInteger(size) || size < 0) {
        ctx.invalidIndex = true;
        return;
      }
      total += size;
      entries.push({
        size,
        id: Buffer.from(entry.subarray(32, 64)).toString('base64url'),
      });
    }
    // The entries must fit in the bundle's payload (and so in the root).
    if (!Number.isSafeInteger(total) || tableEnd + total > end) {
      ctx.invalidIndex = true;
      return;
    }

    let itemOffset = tableEnd;
    for (const entry of entries) {
      const itemEnd = itemOffset + entry.size;
      const target = ctx.targetDataOffset;
      if (target === undefined || (target >= itemOffset && target < itemEnd)) {
        if (entry.id === ctx.id) {
          // The item itself: never descended into, even when it is a bundle.
          yield { itemOffset, itemSize: entry.size, path };
        } else if (entry.size >= MIN_BINARY_SIZE) {
          if (ctx.headerReads >= this.maxHeaderReads) {
            ctx.walkLimitHit = true;
            return;
          }
          ctx.headerReads++;
          let header: ParsedItemHeader | undefined;
          try {
            header = await this.parseHeader(
              ctx.rootTxId,
              itemOffset,
              entry.size,
              ctx.signal,
            );
          } catch {
            ctx.signal.throwIfAborted();
            header = undefined;
          }
          if (
            header !== undefined &&
            header.headerSize < entry.size &&
            isBundleHeader(header.signedFields)
          ) {
            const payloadStart = itemOffset + header.headerSize;
            if (target === undefined || target >= payloadStart) {
              yield* this.walk(ctx, payloadStart, itemEnd, [
                ...path,
                header.id,
              ]);
            }
          }
        }
      }
      itemOffset = itemEnd;
    }
  }

  /** Authenticates one candidate by its signature over the full item. */
  private async verify(
    ctx: WalkContext,
    candidate: Candidate,
  ): Promise<
    | { outcome: 'verified'; location: VerifiedItemLocation }
    | { outcome: 'decoy' | 'too_large' | 'unverifiable' }
  > {
    if (candidate.itemSize > this.verifyMaxBytes) {
      return { outcome: 'too_large' };
    }
    let header: ParsedItemHeader;
    try {
      header = await this.parseHeader(
        ctx.rootTxId,
        candidate.itemOffset,
        candidate.itemSize,
        ctx.signal,
      );
    } catch {
      ctx.signal.throwIfAborted();
      return { outcome: 'decoy' };
    }
    const dataSize = candidate.itemSize - header.headerSize;
    if (header.id !== ctx.id || header.headerSize <= 0 || dataSize < 0) {
      return { outcome: 'decoy' };
    }
    if (!isSupportedSignatureType(header.signedFields.signatureType)) {
      return { outcome: 'unverifiable' };
    }
    const dataOffset = candidate.itemOffset + header.headerSize;
    const verifier = new VerifyingPayloadStream({
      fields: header.signedFields,
      payloadSize: dataSize,
    });
    const sink = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    try {
      const payload =
        dataSize === 0
          ? Readable.from([])
          : (
              await this.dataSource.getData({
                id: ctx.rootTxId,
                region: { offset: dataOffset, size: dataSize },
                signal: ctx.signal,
              })
            ).stream;
      await pipeline(payload, verifier, sink, { signal: ctx.signal });
    } catch (error) {
      ctx.signal.throwIfAborted();
      if (
        error instanceof DataItemVerificationError &&
        error.reason === 'unsupported_signature_type'
      ) {
        return { outcome: 'unverifiable' };
      }
      if (error instanceof DataItemVerificationError) {
        return { outcome: 'decoy' };
      }
      // A read failure is not proof of anything.
      throw error;
    }
    return {
      outcome: 'verified',
      location: {
        itemOffset: candidate.itemOffset,
        dataOffset,
        itemSize: candidate.itemSize,
        dataSize,
        path: candidate.path,
      },
    };
  }
}
