/**
 * AR.IO Gateway
 * Copyright (C) 2022-2025 Permanent Data Solutions, Inc. All Rights Reserved.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { createHash, timingSafeEqual } from 'node:crypto';

const sha256 = (value: string) => createHash('sha256').update(value).digest();

/**
 * Whether an `Authorization` header carries the admin API key as a bearer
 * token. The comparison is constant-time (both sides are hashed first, so
 * their lengths do not matter) and an unset or empty key never matches, so a
 * missing key cannot be satisfied by sending `Bearer undefined`.
 */
export function isAdminBearer(
  authorization: string | undefined,
  adminApiKey: string | undefined,
): boolean {
  if (adminApiKey === undefined || adminApiKey === '') {
    return false;
  }
  if (authorization === undefined) {
    return false;
  }
  return timingSafeEqual(
    sha256(authorization),
    sha256(`Bearer ${adminApiKey}`),
  );
}
