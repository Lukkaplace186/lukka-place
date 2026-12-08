/**
 * PM2 process config for production hosting.
 *
 *   npm run start:prod   (== pm2 start ecosystem.config.js)
 *
 * Deliberately a single fork-mode instance, not PM2 cluster mode: this app
 * keeps per-sender state in memory (routes/webhook.js's burst-grouping
 * buffer and in-flight dedupe guard) and writes to a single local SQLite
 * file (services/db.js). Either would silently break — messages processed
 * twice, or split across workers that never see each other's state — if
 * more than one instance ran concurrently. Scale this service by giving it
 * more resources, not more instances.
 *
 * Secrets are NOT duplicated here — this file is safe to commit, `.env` is
 * not (see .gitignore). dotenv (required at the top of index.js) reads
 * `.env` from the process's cwd, which `cwd` below pins to this directory
 * regardless of where `pm2` itself was invoked from.
 */

module.exports = {
  apps: [
    {
      name: 'lukka-place-engine',
      script: 'index.js',
      cwd: __dirname,

      instances: 1,
      exec_mode: 'fork',
      watch: false,

      autorestart: true,
      // Give the process 30s to prove it's actually up before a crash counts
      // toward the restart budget below — otherwise a slow-starting boot
      // (e.g. Chakra/OpenAI being slow to respond) could look like a crash
      // loop and trip max_restarts for no real reason.
      min_uptime: '30s',
      max_restarts: 10,
      restart_delay: 5000,

      // 768M (2026-12-08; was 300M): publishing a listing decodes its photos
      // to raw pixels for the colour correction, and a 12-megapixel set took
      // the engine past 300M — 162 restarts from 1 to 8 December, some in the
      // middle of a publish. Uploads now run two at a time (supabaseStorage.js)
      // and peak around 370M; the VPS has ~6 GB free.
      max_memory_restart: '768M',

      env: {
        NODE_ENV: 'production',
      },

      out_file: './logs/pm2-out.log',
      error_file: './logs/pm2-error.log',
      merge_logs: true,
      time: true,
    },
    {
      // Reads the brokers' WhatsApp groups as a linked device of the annonces
      // SIM and posts listings to the engine (group-reader/README.md). Also a
      // single fork: two instances on one auth state would kick each other
      // off WhatsApp. Exits 2 when logged out, and stop_exit_codes keeps PM2
      // from restarting it: on 2026-10-22 it re-tried a dead login 188 times.
      // Relink by hand (group-reader/README.md), then start it again.
      name: 'lukka-group-reader',
      script: 'index.js',
      cwd: `${__dirname}/group-reader`,

      instances: 1,
      exec_mode: 'fork',
      watch: false,

      autorestart: true,
      min_uptime: '30s',
      max_restarts: 10,
      restart_delay: 15000,
      stop_exit_codes: [2],
      // Lets SIGTERM flush the open batches (index.js waits up to 25s).
      kill_timeout: 30000,

      max_memory_restart: '300M',

      env: {
        NODE_ENV: 'production',
      },

      out_file: './logs/group-reader-out.log',
      error_file: './logs/group-reader-error.log',
      merge_logs: true,
      time: true,
    },
  ],
};
