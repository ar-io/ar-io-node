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
  Ans104OffsetSource,
  MAX_DATA_ITEM_HEADER_SIZE,
} from './ans104-offset-source.js';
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
  targetItemOffset?: number;
  signal: AbortSignal;
  /** Bundles already walked, by the absolute offset of their payload. */
  visited: Set<number>;
  headerReads: number;
  invalidIndex: boolean;
  walkLimitHit: boolean;
}

/**
 * Parses an ANS-104 data item header from bytes already in memory, with the
 * header parser the data path uses (`Ans104OffsetSource.parseDataItemHeader`)
 * over a source that serves only these bytes and cannot fail to retrieve
 * them: anything it throws is a malformed header.
 */
export async function parseHeaderBytes(
  headerBytes: Buffer,
  itemSize: number,
): Promise<ParsedItemHeader> {
  const memory: ContiguousDataSource = {
    async getData({ region }) {
      const start = region?.offset ?? 0;
      const slice = headerBytes.subarray(
        start,
        region?.size !== undefined ? start + region.size : undefined,
      );
      return {
        stream: Readable.from([slice]),
        size: slice.length,
        verified: false,
        trusted: false,
        cached: false,
      };
    },
  };
  return new Ans104OffsetSource({
    log: silentLog,
    dataSource: memory,
  }).parseDataItemHeader('header', 0, itemSize);
}

const silentLog = winston.createLogger({ silent: true });

/** Bundle table entries read (and searched) per slice. */
const TABLE_SLICE_ENTRIES = 4096;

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
 * a candidate: first those in a bundle's own table (found by comparing the
 * table's IDs, with no header read), then those in its nested bundles. Each
 * is authenticated in turn: the header's signature must hash to the ID, and
 * the signature must verify over the item's header fields and its full
 * payload, streamed from the root and hashed incrementally (never buffered).
 * The first candidate that verifies is the answer; the others are decoys,
 * skipped.
 *
 * Bounded per lookup: at most `maxCandidates` candidates are verified, at
 * most `maxHeaderReads` headers are read to find nested bundles, a table of
 * more than `maxBundleItems` entries is not read, and an item larger than
 * `verifyMaxBytes` is not verified. Every read takes `signal`.
 */
export class VerifiedItemLocator {
  private readonly log: winston.Logger;
  private readonly dataSource: ContiguousDataSource;
  private readonly parseHeader: (
    headerBytes: Buffer,
    itemSize: number,
  ) => Promise<ParsedItemHeader>;
  private readonly maxCandidates: number;
  private readonly maxHeaderReads: number;
  private readonly maxBundleItems: number;
  private readonly verifyMaxBytes: number;
  private readonly onDecoySkipped?: () => void;

  constructor({
    log,
    dataSource,
    parseHeader = parseHeaderBytes,
    maxCandidates = 4,
    maxHeaderReads = 256,
    maxBundleItems = 100_000,
    verifyMaxBytes,
    onDecoySkipped,
  }: {
    log: winston.Logger;
    /** Reads the root's data by region (chunk-backed in production). */
    dataSource: ContiguousDataSource;
    /**
     * Parses an ANS-104 header from bytes already read (the item's first
     * `min(itemSize, MAX_DATA_ITEM_HEADER_SIZE)` bytes). It reads nothing, so
     * anything it throws means a malformed header. Default:
     * {@link parseHeaderBytes}.
     */
    parseHeader?: (
      headerBytes: Buffer,
      itemSize: number,
    ) => Promise<ParsedItemHeader>;
    maxCandidates?: number;
    maxHeaderReads?: number;
    /** Bundle tables with more entries are not read (6.4 MB at 100,000). */
    maxBundleItems?: number;
    verifyMaxBytes: number;
    /** Told about each candidate that failed authentication. */
    onDecoySkipped?: () => void;
  }) {
    this.log = log.child({ class: this.constructor.name });
    this.dataSource = dataSource;
    this.parseHeader = parseHeader;
    this.maxCandidates = maxCandidates;
    this.maxHeaderReads = maxHeaderReads;
    this.maxBundleItems = maxBundleItems;
    this.verifyMaxBytes = verifyMaxBytes;
    this.onDecoySkipped = onDecoySkipped;
  }

  /**
   * @param rootDataSize - the root's data size, bounding the outermost bundle
   * @param targetDataOffset - when given, only items containing this offset
   *   are visited at each level (an offset hint narrows the walk)
   * @param targetItemOffset - when given, only a table entry starting exactly
   *   at this offset is a candidate, and only bundles containing it are
   *   descended into (a hint naming one copy of an item that has several)
   */
  async locate({
    id,
    rootTxId,
    rootDataSize,
    targetDataOffset,
    targetItemOffset,
    signal,
  }: {
    id: string;
    rootTxId: string;
    rootDataSize: number;
    targetDataOffset?: number;
    targetItemOffset?: number;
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
      targetItemOffset,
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
   * Reads an item's header bytes (at most {@link MAX_DATA_ITEM_HEADER_SIZE},
   * never past the item), then parses them from memory. A read that fails or
   * comes back short throws: the bytes could not be retrieved, which proves
   * nothing about the item. `undefined` means the bytes were read and are
   * not a well-formed header.
   */
  private async readHeader(
    ctx: WalkContext,
    itemOffset: number,
    itemSize: number,
  ): Promise<{ header?: ParsedItemHeader; bytes: Buffer }> {
    const bytes = await this.read(
      ctx,
      itemOffset,
      Math.min(itemSize, MAX_DATA_ITEM_HEADER_SIZE),
    );
    try {
      return { header: await this.parseHeader(bytes, itemSize), bytes };
    } catch {
      return { bytes };
    }
  }

  /**
   * Yields the entries naming `ctx.id` in the bundle whose payload spans
   * `[start, end)` of the root: first every match in this bundle's own table
   * (compared by the table's IDs, with no header read), then, only when the
   * consumer asks for more, matches in its nested bundles, in table order.
   *
   * The table is read in slices of {@link TABLE_SLICE_ENTRIES} entries,
   * never whole, checking the signal and yielding to the event loop between
   * slices. A table of more than `maxBundleItems` entries is not read.
   *
   * With an offset hint, an item "contains" the target from its first byte
   * through its end inclusive, so an item with an empty payload (whose
   * payload offset is its end) is still matched.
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
    if (!Number.isSafeInteger(count) || count < 0) {
      ctx.invalidIndex = true;
      return;
    }
    if (count > this.maxBundleItems) {
      ctx.walkLimitHit = true;
      return;
    }
    const tableEnd = start + 32 + 64 * count;
    if (tableEnd > end) {
      ctx.invalidIndex = true;
      return;
    }
    if (count === 0) {
      return;
    }

    const target = ctx.targetDataOffset;
    const targetItem = ctx.targetItemOffset;
    const contains = (itemOffset: number, itemEnd: number) =>
      (target === undefined || (target >= itemOffset && target <= itemEnd)) &&
      (targetItem === undefined ||
        (targetItem >= itemOffset && targetItem < itemEnd));
    const matches: Candidate[] = [];
    // Entries that may be nested bundles, kept only up to what the header
    // budget could ever read.
    const nestedBudget = Math.max(0, this.maxHeaderReads - ctx.headerReads);
    const nested: { itemOffset: number; itemSize: number }[] = [];
    let nestedOverflow = false;
    let itemOffset = tableEnd;
    for (let first = 0; first < count; first += TABLE_SLICE_ENTRIES) {
      if (first > 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      const sliceCount = Math.min(TABLE_SLICE_ENTRIES, count - first);
      const slice = await this.read(
        ctx,
        start + 32 + 64 * first,
        64 * sliceCount,
      );
      for (let i = 0; i < sliceCount; i++) {
        const size = byteArrayToLong(slice.subarray(i * 64, i * 64 + 32));
        if (!Number.isSafeInteger(size) || size < 0) {
          ctx.invalidIndex = true;
          return;
        }
        const itemEnd = itemOffset + size;
        // The entries must fit in the bundle's payload (and so in the root).
        if (itemEnd > end) {
          ctx.invalidIndex = true;
          return;
        }
        if (contains(itemOffset, itemEnd)) {
          const entryId = slice
            .subarray(i * 64 + 32, i * 64 + 64)
            .toString('base64url');
          if (
            entryId === ctx.id &&
            (targetItem === undefined || targetItem === itemOffset)
          ) {
            // The item itself, tried first. Nested bundles are only walked
            // when no candidate verifies, so a verified item is never
            // descended into; one that fails may be a container mislabeled
            // with the item's ID, so it is still a bundle to descend into
            // (its nested item is verified as any other).
            if (matches.length <= this.maxCandidates) {
              matches.push({ itemOffset, itemSize: size, path });
            }
            if (size >= MIN_BINARY_SIZE) {
              if (nested.length < nestedBudget) {
                nested.push({ itemOffset, itemSize: size });
              } else {
                nestedOverflow = true;
              }
            }
          } else if (
            size >= MIN_BINARY_SIZE &&
            // An entry naming the item but not starting at the hinted item
            // offset may be a container mislabeled with its ID: still a
            // possible bundle to descend into (its nested item is verified
            // as any other), never a candidate itself.
            (entryId !== ctx.id ||
              (targetItem !== undefined && targetItem > itemOffset))
          ) {
            if (nested.length < nestedBudget) {
              nested.push({ itemOffset, itemSize: size });
            } else {
              nestedOverflow = true;
            }
          }
        }
        itemOffset = itemEnd;
      }
    }

    yield* matches;

    for (const entry of nested) {
      ctx.signal.throwIfAborted();
      if (ctx.headerReads >= this.maxHeaderReads) {
        ctx.walkLimitHit = true;
        return;
      }
      ctx.headerReads++;
      // A failed read propagates; a malformed header is just not a bundle.
      const { header } = await this.readHeader(
        ctx,
        entry.itemOffset,
        entry.itemSize,
      );
      if (
        header !== undefined &&
        header.headerSize < entry.itemSize &&
        isBundleHeader(header.signedFields)
      ) {
        const payloadStart = entry.itemOffset + header.headerSize;
        if (
          (target === undefined || target >= payloadStart) &&
          (targetItem === undefined || targetItem >= payloadStart)
        ) {
          yield* this.walk(
            ctx,
            payloadStart,
            entry.itemOffset + entry.itemSize,
            [...path, header.id],
          );
        }
      }
    }
    if (nestedOverflow) {
      ctx.walkLimitHit = true;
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
    // A failed read propagates (the outcome is an error, not a decoy).
    const { header, bytes } = await this.readHeader(
      ctx,
      candidate.itemOffset,
      candidate.itemSize,
    );
    if (header === undefined) {
      // A signature type the header parser does not know cannot be checked;
      // anything else that does not parse is not the item. The type field
      // is taken from the bytes already read, within the candidate: an
      // entry too short to hold it is not the item.
      if (
        bytes.length >= 2 &&
        !isSupportedSignatureType(byteArrayToLong(bytes.subarray(0, 2)))
      ) {
        return { outcome: 'unverifiable' };
      }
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
