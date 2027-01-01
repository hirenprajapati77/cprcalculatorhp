# Runbook: upgrade production Node 20 → 22

**Why.** Production runs Node v20.20.2 (startup warning since #454). Node 20 reached end of life in April 2026, so
it gets no security fixes, on a server that is public on the internet. `package.json` requires Node >= 22.

**When.** On a non-trading day (Saturday or Sunday), after the market-tools jobs have finished. Allow 30 minutes.
Nothing here touches the database, `.env` or trading settings.

**Build compatibility.** No rebuild is needed. The native parts of the app (Prisma's query engine, `sharp`, and
`msgpackr-extract` used by BullMQ) use Node-API, which works on any Node version. The standalone build from
`ops/deploy.ps1` runs unchanged on Node 22.

---

## 0. Before you start

```bash
node -v                      # expect v20.x
which node                   # tells you how Node was installed (see step 1)
pm2 list                     # one cpr-platform + pm2-logrotate
pm2 show cpr-platform | grep -E "script path|max memory|node.js version|interpreter"
curl -s localhost:3000/api/health
df -h /                      # need ~200 MB free
```

Write down the `which node` path and the `node -v` output.

## 1. Install Node 22 alongside Node 20

Pick the path that matches `which node`.

**A. `/usr/bin/node` (NodeSource apt package):**

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x -o /tmp/nodesource_setup.sh
less /tmp/nodesource_setup.sh            # read it before running
sudo bash /tmp/nodesource_setup.sh
sudo apt-get install -y nodejs           # replaces Node 20 with 22 in place
node -v                                  # v22.x
```

With apt, the old version is replaced, not kept alongside. To go back, rerun the setup script with `setup_20.x`
and reinstall (see step 5).

**B. `~/.nvm/...` (nvm):**

```bash
nvm install 22
nvm alias default 22
node -v                                  # v22.x
npm install -g pm2                       # global packages are per Node version under nvm
```

Node 20 stays installed, so `nvm use 20` is the way back.

## 2. Point PM2 at Node 22

PM2's background process (its "daemon") keeps running the Node it was started with. Update it, then restart the app fresh:

```bash
pm2 update                               # restarts the PM2 daemon on the current node, keeps the process list
pm2 delete cpr-platform
pm2 start /home/ubuntu/ecosystem.config.cjs
pm2 save
pm2 install pm2-logrotate                # only if pm2-logrotate is missing from `pm2 list` afterwards
```

If PM2 is started at boot by systemd (`systemctl status pm2-ubuntu`), regenerate the unit so a reboot uses Node 22:

```bash
pm2 unstartup systemd                    # prints a sudo command: run it
pm2 startup systemd                      # prints a sudo command: run it
pm2 save
```

## 3. Verify

```bash
node -v                                                     # v22.x
pm2 list                                                    # one cpr-platform online, ↺ 0
pm2 show cpr-platform | grep -E "script path|max memory|node.js version"
#   script path: .../.next/standalone/server-starter.js
#   max memory restart: 681574400 (650M)
#   node.js version: 22.x
curl -s localhost:3000/api/health                           # {"status":"healthy",...}
pm2 logs cpr-platform --lines 40 --nostream | grep -E "NODE:|WARNING|ready on|DB:|REDIS:"
#   🟢 NODE:    v22.x   and NO "[Startup] WARNING: running Node"
```

Then run the smoke check from your machine: `npx tsx scripts/smoke-verify.ts --url https://129-159-230-41.nip.io`.

## 4. Watch the next trading day

On Monday, check in the 09:15–09:30 window and at 15:30:
- no crash restarts (`pm2 list` ↺ stays 0);
- scans and the 15:10–15:25 jobs log as usual;
- RAM similar to before (`free -m`). Node 22's memory use is close to Node 20's under the 384 MB heap cap.

## 5. Going back to Node 20 (only if step 3 or 4 fails)

- **nvm:** `nvm alias default 20 && nvm use 20`, then repeat step 2 (with `npm install -g pm2` if needed).
- **apt:** `curl -fsSL https://deb.nodesource.com/setup_20.x -o /tmp/ns20.sh && sudo bash /tmp/ns20.sh && sudo apt-get install -y --allow-downgrades nodejs`, then repeat step 2.

Then check `/api/health` and send the failing log lines to review. Don't leave production on a half-switched PM2
(the daemon on one Node and the app on another). `pm2 show cpr-platform` must show a single version.

## What not to do

- Don't run `npm run build` or `prisma generate` on the server.
- Don't switch to `npm start` / `next start`. The app must run as `server-starter.js` through the ecosystem file,
  which carries the 384 MB heap cap and the 650 MB restart limit.
- Don't upgrade during market hours (09:00–15:45 IST on trading days).
