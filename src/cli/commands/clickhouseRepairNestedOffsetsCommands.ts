/**
 * AR.IO Gateway
 * Copyright (C) 2022-2025 Permanent Data Solutions, Inc. All Rights Reserved.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * `clickhouse-repair-nested-offsets`: see
 * `lib/clickhouse-nested-repair/repair.ts`. A dry run unless `--apply`.
 */
import { createClient } from '@clickhouse/client';
import { Logger } from 'winston';

import {
  ClickHouseQuerier,
  createClickHouseQuerier,
} from '../../index-export/kinds/root-tx/sources/clickhouse.js';
import {
  ClickHouseCommander,
  runNestedOffsetRepair,
} from '../../lib/clickhouse-nested-repair/repair.js';
import type {
  ClickHouseRepairNestedOffsetsCLIOptions,
  JsonSerializable,
} from '../types.js';

export interface ClickHouseRepairNestedOffsetsDeps {
  log: Logger;
  env?: Record<string, string | undefined>;
  /** Stand in for ClickHouse, for tests. */
  reader?: ClickHouseQuerier;
  writer?: ClickHouseCommander;
}

const nonEmpty = (value: string | undefined) =>
  value === undefined || value === '' ? undefined : value;

function requiredHeight(
  options: ClickHouseRepairNestedOffsetsCLIOptions,
  key: 'from' | 'to',
): number {
  const value = options[key];
  if (value === undefined || !/^\d+$/.test(value)) {
    throw new Error(`--${key} must be a block height`);
  }
  const height = Number(value);
  if (!Number.isSafeInteger(height)) {
    throw new Error(`--${key} must be a block height: ${value}`);
  }
  return height;
}

export async function clickhouseRepairNestedOffsetsCLICommand(
  options: ClickHouseRepairNestedOffsetsCLIOptions,
  deps: ClickHouseRepairNestedOffsetsDeps,
): Promise<JsonSerializable> {
  const from = requiredHeight(options, 'from');
  const to = requiredHeight(options, 'to');
  if (to < from) throw new Error(`--to ${to} is below --from ${from}`);
  const maxRowsPerWindow =
    options.maxRowsPerWindow === undefined
      ? 200000
      : Number(options.maxRowsPerWindow);
  if (!Number.isSafeInteger(maxRowsPerWindow) || maxRowsPerWindow <= 0) {
    throw new Error('--max-rows-per-window must be a positive integer');
  }
  const apply = options.apply === true;

  const env = deps.env ?? process.env;
  const url = nonEmpty(env.CLICKHOUSE_URL);
  if (
    (deps.reader === undefined || (apply && deps.writer === undefined)) &&
    url === undefined
  ) {
    throw new Error('CLICKHOUSE_URL is not set');
  }
  const username = nonEmpty(env.CLICKHOUSE_USER) ?? 'default';
  const password = env.CLICKHOUSE_PASSWORD ?? '';
  const reader =
    deps.reader ??
    createClickHouseQuerier({ url: url as string, username, password });
  const writer =
    deps.writer ??
    (apply
      ? (createClient({
          url: url as string,
          username,
          password,
          request_timeout: 6 * 60 * 60 * 1000,
        }) as unknown as ClickHouseCommander)
      : undefined);

  try {
    const result = await runNestedOffsetRepair({
      reader,
      writer,
      log: deps.log,
      options: {
        from,
        to,
        windowBlocks: 1000,
        apply,
        optimize: options.optimize === true,
        maxRowsPerWindow,
      },
    });
    return result as unknown as JsonSerializable;
  } finally {
    await reader.close();
    await writer?.close();
  }
}
