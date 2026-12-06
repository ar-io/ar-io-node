/**
 * AR.IO Gateway
 * Copyright (C) 2022-2025 Permanent Data Solutions, Inc. All Rights Reserved.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { isAdminBearer } from './admin-auth.js';

describe('isAdminBearer', () => {
  const key = 'correct-admin-key';

  it('accepts the admin key as a bearer token', () => {
    assert.equal(isAdminBearer(`Bearer ${key}`, key), true);
  });

  it('rejects a wrong key of the same length', () => {
    assert.equal(isAdminBearer('Bearer wrongxxx-admin-key', key), false);
  });

  it('rejects keys of a different length', () => {
    assert.equal(isAdminBearer('Bearer short', key), false);
    assert.equal(isAdminBearer(`Bearer ${key}-and-more`, key), false);
  });

  it('rejects a missing header, a missing scheme and the wrong scheme', () => {
    assert.equal(isAdminBearer(undefined, key), false);
    assert.equal(isAdminBearer(key, key), false);
    assert.equal(isAdminBearer(`Basic ${key}`, key), false);
  });

  it('never matches when the admin key is unset or empty', () => {
    assert.equal(isAdminBearer('Bearer undefined', undefined), false);
    assert.equal(isAdminBearer('Bearer ', ''), false);
    assert.equal(isAdminBearer('Bearer ', undefined), false);
  });
});
