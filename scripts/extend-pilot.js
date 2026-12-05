#!/usr/bin/env node
/**
 * Every agent on the Pilot plan until PILOT_UNTIL (default 2027-02-28):
 * extends active Pilot memberships and gives one to verified agents with none.
 * Dry run by default (runs every statement, then rolls back); --write commits.
 * Same code as the hourly `pilot-extension` job (services/pilotExtension.js).
 */

'use strict';

require('dotenv').config();
const { extendPilot } = require('../services/pilotExtension');
const { getPool } = require('../services/postgres');

(async () => {
  const write = process.argv.includes('--write');
  const result = await extendPilot({ dryRun: !write });
  console.log(write ? 'WRITTEN' : 'DRY RUN (nothing kept; add --write)', JSON.stringify(result));
  await getPool().end().catch(() => {});
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
