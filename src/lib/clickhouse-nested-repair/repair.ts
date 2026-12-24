/**
 * AR.IO Gateway
 * Copyright (C) 2022-2025 Permanent Data Solutions, Inc. All Rights Reserved.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * `clickhouse-repair-nested-offsets`: give nested data items that were
 * unbundled before ar-io-node #907 was fixed the `root_parent_offset` they
 * should have had.
 *
 * Such an item was written with `root_parent_offset` 0 while its offsets
 * are relative to its parent bundle's payload, so `root_parent_offset +
 * data_offset` points into the wrong part of the root. Exports already place
 * these items correctly ({@link placePayload}, class `repaired`); ClickHouse
 * readers that add the two columns do not. This rewrites exactly the rows
 * `placePayload` repairs, and no others: an item it calls absolute,
 * ambiguous, inconsistent, deep or parentless is left as it is.
 *
 * The fix is an insert of the item's latest version with the proven
 * `root_parent_offset` and a newer `inserted_at`, so the table's
 * ReplacingMergeTree keeps it over the old row. Unlike `ALTER UPDATE`, an
 * insert keeps the parts' skip indexes. Readers that pick the latest version
 * (`argMax(..., inserted_at)`, the export window query) see the fix at once;
 * readers without FINAL see both versions until the partition merges, which
 * `--optimize` forces. Idempotent: a repaired item's latest version is
 * placed as `nested`, so a second run selects nothing.
 */
import type { Logger } from 'winston';

import {
  CLICKHOUSE_WINDOW_QUERY,
  ClickHouseQuerier,
  ExportRow,
  exportRowToItemRow,
} from '../../index-export/kinds/root-tx/sources/clickhouse.js';
import {
  framesItself,
  ItemRow,
  isNested,
  placePayload,
  UnrepairedReason,
} from '../../index-export/kinds/root-tx/sources/rows.js';

/** One item to rewrite: hex ids, as the window query returns them. */
export interface NestedRepair {
  id: string;
  parentId: string;
  rootParentOffset: number;
}

export interface RepairCounts {
  rows: number;
  nested: number;
  /** Nested items whose `root_parent_offset` already places them. */
  placed: number;
  /** Nested items with relative offsets under a 0: rewritten. */
  repair: number;
  /** Nested items with absolute offsets under a 0: correct as they are. */
  absolute: number;
  /** Nested items left alone, by why they can't be proven. */
  unproven: Partial<Record<UnrepairedReason, number>>;
}

export const newRepairCounts = (): RepairCounts => ({
  rows: 0,
  nested: 0,
  placed: 0,
  repair: 0,
  absolute: 0,
  unproven: {},
});

export function addCounts(into: RepairCounts, from: RepairCounts): void {
  into.rows += from.rows;
  into.nested += from.nested;
  into.placed += from.placed;
  into.repair += from.repair;
  into.absolute += from.absolute;
  for (const [reason, n] of Object.entries(from.unproven)) {
    const key = reason as UnrepairedReason;
    into.unproven[key] = (into.unproven[key] ?? 0) + (n ?? 0);
  }
}

/**
 * The rows of one window that {@link placePayload} repairs: nested one
 * level, `root_parent_offset` 0, offsets relative to the parent's payload
 * and fitting it. The new `root_parent_offset` is where that payload starts
 * in the root, the parent's `data_offset`.
 */
export function planRepairs(rows: ItemRow[]): {
  repairs: NestedRepair[];
  counts: RepairCounts;
} {
  const counts = newRepairCounts();
  const repairs: NestedRepair[] = [];
  for (const row of rows) {
    counts.rows += 1;
    if (!isNested(row)) continue;
    counts.nested += 1;
    const unproven = (reason: UnrepairedReason) => {
      counts.unproven[reason] = (counts.unproven[reason] ?? 0) + 1;
    };
    const { offset, dataOffset } = row;
    if (
      offset === undefined ||
      dataOffset === undefined ||
      !framesItself(row, offset, dataOffset)
    ) {
      unproven('layout');
      continue;
    }
    const placed = placePayload(row, offset);
    if (typeof placed === 'string') {
      unproven(placed);
      continue;
    }
    if (!placed.repaired) {
      if (placed.base === 0) counts.absolute += 1;
      else counts.placed += 1;
      continue;
    }
    if (row.parentId === undefined || placed.base <= 0) {
      unproven('no_parent');
      continue;
    }
    counts.repair += 1;
    repairs.push({
      id: row.id.toString('hex').toUpperCase(),
      parentId: row.parentId.toString('hex').toUpperCase(),
      rootParentOffset: placed.base,
    });
  }
  return { repairs, counts };
}

/** Columns an insert must name: every stored one, none computed. */
export const INSERTABLE_COLUMNS_QUERY = `
  SELECT name FROM system.columns
  WHERE database = currentDatabase() AND table = 'transactions'
    AND default_kind NOT IN ('MATERIALIZED', 'ALIAS', 'EPHEMERAL')
  ORDER BY position`;

const quoteIdentifier = (name: string) => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`Unexpected column name in transactions: ${name}`);
  }
  return `\`${name}\``;
};

/**
 * Inserts, for each listed item in the heights, its latest version per
 * (height, position, id) with the proven `root_parent_offset` and
 * `inserted_at` now. Only versions that still hold 0 under the same parent
 * are copied, so a version fixed since planning, or an id under another
 * parent, is never touched. The outer SELECT gives no aliases, so nothing in
 * its WHERE can resolve to a rewritten value.
 */
export function buildRepairInsert(columns: string[]): string {
  for (const required of ['root_parent_offset', 'inserted_at', 'id']) {
    if (!columns.includes(required)) {
      throw new Error(`transactions has no ${required} column`);
    }
  }
  const values = columns.map((name) => {
    if (name === 'root_parent_offset') {
      return 'transform(hex(latest.id), {ids:Array(String)}, {offsets:Array(UInt64)}, latest.root_parent_offset)';
    }
    if (name === 'inserted_at') return 'now()';
    return `latest.${quoteIdentifier(name)}`;
  });
  return `
  INSERT INTO transactions (${columns.map(quoteIdentifier).join(', ')})
  SELECT ${values.join(', ')}
  FROM (
    SELECT *
    FROM transactions
    WHERE height >= {from:UInt32} AND height <= {to:UInt32}
      AND is_data_item
      AND id IN (SELECT unhex(arrayJoin({ids:Array(String)})))
    ORDER BY inserted_at DESC
    LIMIT 1 BY height, block_transaction_index, id
  ) AS latest
  WHERE latest.root_parent_offset = 0
    AND hex(latest.parent_id) = transform(hex(latest.id), {ids:Array(String)}, {parents:Array(String)}, '')`;
}

/** The part of `@clickhouse/client` a repair writes with. */
export interface ClickHouseCommander {
  command(params: {
    query: string;
    query_params?: Record<string, unknown>;
    clickhouse_settings?: Record<string, unknown>;
    abort_signal?: AbortSignal;
  }): Promise<unknown>;
  close(): Promise<void>;
}

/** Reads like the export, bounded so the gateway's own queries come first. */
export const REPAIR_READ_SETTINGS = {
  readonly: '2',
  max_threads: 2,
  max_memory_usage: '4000000000',
  max_bytes_before_external_group_by: '2000000000',
  max_execution_time: 600,
  priority: 10,
  output_format_json_quote_64bit_integers: 0,
} as const;

export const REPAIR_WRITE_SETTINGS = {
  max_threads: 2,
  max_memory_usage: '4000000000',
  max_execution_time: 600,
} as const;

/** Partitions are `intDiv(height, 100000)`. */
export const partitionOf = (height: number) => Math.floor(height / 100000);

export interface RepairRunOptions {
  from: number;
  to: number;
  windowBlocks: number;
  apply: boolean;
  optimize: boolean;
  /** Stop before writing a window that would rewrite more rows than this. */
  maxRowsPerWindow: number;
  /**
   * Items per insert. The ids travel as query parameters in the request URL,
   * which ClickHouse caps (`http_max_uri_size`, 1 MiB by default), so a
   * window is written in batches of at most this many (about 150 bytes each).
   */
  insertBatchSize?: number;
}

export const DEFAULT_INSERT_BATCH_SIZE = 1000;

export interface RepairRunResult {
  apply: boolean;
  from: number;
  to: number;
  windows: number;
  counts: RepairCounts;
  /** Items still selected for repair after a window was written (should be 0). */
  remainingAfterApply: number;
  partitionsOptimized: number[];
}

async function readWindow(
  reader: ClickHouseQuerier,
  from: number,
  to: number,
): Promise<ItemRow[]> {
  const result = await reader.query({
    query: CLICKHOUSE_WINDOW_QUERY,
    format: 'JSONEachRow',
    query_params: { from, to },
    clickhouse_settings: { ...REPAIR_READ_SETTINGS },
  });
  const rows: ItemRow[] = [];
  for await (const batch of result.stream()) {
    for (const line of batch) {
      rows.push(exportRowToItemRow(line.json<ExportRow>()));
    }
  }
  return rows;
}

async function insertableColumns(reader: ClickHouseQuerier): Promise<string[]> {
  const result = await reader.query({
    query: INSERTABLE_COLUMNS_QUERY,
    format: 'JSONEachRow',
    clickhouse_settings: { ...REPAIR_READ_SETTINGS },
  });
  const names: string[] = [];
  for await (const batch of result.stream()) {
    for (const line of batch) names.push(line.json<{ name: string }>().name);
  }
  return names;
}

/**
 * Plans (and with `apply`, writes) the repair window by window, ascending.
 * After writing a window it plans it again and fails if anything is still
 * selected, so a write that did nothing never passes for one that worked.
 */
export async function runNestedOffsetRepair({
  reader,
  writer,
  log,
  options,
}: {
  reader: ClickHouseQuerier;
  writer?: ClickHouseCommander;
  log: Logger;
  options: RepairRunOptions;
}): Promise<RepairRunResult> {
  if (options.apply && writer === undefined) {
    throw new Error('--apply needs a ClickHouse writer');
  }
  const result: RepairRunResult = {
    apply: options.apply,
    from: options.from,
    to: options.to,
    windows: 0,
    counts: newRepairCounts(),
    remainingAfterApply: 0,
    partitionsOptimized: [],
  };
  const columns = options.apply ? await insertableColumns(reader) : [];
  const insert = options.apply ? buildRepairInsert(columns) : '';
  const touched = new Set<number>();

  for (
    let start = options.from;
    start <= options.to;
    start += options.windowBlocks
  ) {
    const end = Math.min(options.to, start + options.windowBlocks - 1);
    const { repairs, counts } = planRepairs(
      await readWindow(reader, start, end),
    );
    result.windows += 1;
    addCounts(result.counts, counts);
    if (repairs.length > 0) {
      log.info('Window planned', { from: start, to: end, ...counts });
    }
    if (!options.apply || repairs.length === 0) continue;
    if (repairs.length > options.maxRowsPerWindow) {
      throw new Error(
        `Heights ${start}-${end} would rewrite ${repairs.length} rows, more than --max-rows-per-window ${options.maxRowsPerWindow}; nothing written for them`,
      );
    }
    const batchSize = options.insertBatchSize ?? DEFAULT_INSERT_BATCH_SIZE;
    for (let i = 0; i < repairs.length; i += batchSize) {
      const batch = repairs.slice(i, i + batchSize);
      await (writer as ClickHouseCommander).command({
        query: insert,
        query_params: {
          from: start,
          to: end,
          ids: batch.map((r) => r.id),
          parents: batch.map((r) => r.parentId),
          offsets: batch.map((r) => r.rootParentOffset),
        },
        clickhouse_settings: { ...REPAIR_WRITE_SETTINGS },
      });
    }
    for (let p = partitionOf(start); p <= partitionOf(end); p++) {
      touched.add(p);
    }
    const again = planRepairs(await readWindow(reader, start, end));
    result.remainingAfterApply += again.counts.repair;
    if (again.counts.repair > 0) {
      throw new Error(
        `Heights ${start}-${end}: ${again.counts.repair} of ${repairs.length} rows still need repair after the insert`,
      );
    }
    log.info('Window repaired', {
      from: start,
      to: end,
      rewritten: repairs.length,
    });
  }

  if (options.apply && options.optimize) {
    for (const partition of [...touched].sort((a, b) => a - b)) {
      log.info('Optimizing partition', { partition });
      await (writer as ClickHouseCommander).command({
        query: `OPTIMIZE TABLE transactions PARTITION ${partition} FINAL`,
        clickhouse_settings: { max_execution_time: 0 },
      });
      result.partitionsOptimized.push(partition);
    }
  }
  return result;
}
