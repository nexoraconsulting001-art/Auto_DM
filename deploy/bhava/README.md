# Bhava QA on the shared server

Bhava's QA and demo copy runs on a server shared with other apps. **The server's deployment guide (kept outside this
repository) is the rulebook**: server choice, the deploy checklist, safety rules, `add-site.sh`, `cron-status`, the
memory budget and monitoring. This page holds only what is particular to Bhava.

| | |
|---|---|
| Folder on the server | `~/bhava`: only the build context and this folder, unpacked from a `git archive` of the deployed commit (no git checkout). `~/bhava/DEPLOYED_SHA` names it. |
| Compose project | `bhava`: `postgres`, `web`, `worker`, plus `sim` and `sim-email` from the demo profile |
| Port | `127.0.0.1:8140` |
| Health | `/readyz` |
| Data | Docker volumes `bhava_pgdata` and `bhava_files`. Never delete them; an empty volume means stop and restore. |
| Secrets | `~/bhava/deploy/bhava/.env` on the server only, `chmod 600` |
| Memory | No hard limit on any container: memory is watched on the server's dashboard. The app's budget there is the `monitor.memory_budget_mb` label on web in `compose.demo.yaml`. |

Every command runs from `~/bhava/deploy/bhava` with the same project and files:

```bash
dc() { docker compose -p bhava -f compose.yaml -f compose.demo.yaml "$@"; }
dc ps
dc logs web --tail 50
dc stop worker      # stop one service; never "down", never "down -v", never --remove-orphans
```

## Deploy a new commit

1. **Ship only what the server needs:**
   ```bash
   git archive --format=tar.gz -o bhava-<sha>.tar.gz <sha> Dockerfile .dockerignore package.json package-lock.json \
     src console shared scripts seed public tools deploy/bhava
   ```
   Unpack it into a new folder next to `~/bhava`, copy `.env` across (`chmod 600`), and write the sha into `DEPLOYED_SHA`.
2. **Back up first:** `dc exec -T postgres pg_dump -U bhava -d bhava --format=custom > ~/bhava-backups/before-<sha>.dump`, and copy it off the server.
3. **Rehearse the migrations on a copy** of that dump, in a throwaway Postgres container on its own network. The app turns SSL off only for `localhost`, `127.0.0.1` or a host named `postgres`, so give the copy's URLs `?sslmode=disable`. Then run `node scripts/move-to-cloud.js schema` from the new image against it.
4. **Build with an exact tag:** `nice -n 10 docker build -t bhava-demo-app:<sha> <folder>`. Tag the running image as the rollback before anything else: `docker tag bhava-demo-app:local bhava-demo-app:PREV`.
5. **Cut over:** swap the folders, `docker tag bhava-demo-app:<sha> bhava-demo-app:local`, then `dc up -d --no-build web` (the migrations run on start) and wait for `/readyz` to say `ok:true`. Then `dc up -d --no-build sim sim-email`.
6. **Keep the worker stopped until the send queue is checked.** Look at what waits in `jobs` and `outbound_jobs` (`queued`, `held`, `sending`, `unknown`). Start the worker (`dc up -d --no-build worker`) only once that is understood.
7. Keep the current and the previous image; remove older ones by exact name only.

## The first business and the team console

The team console runs on the platform host (`PLATFORM_HOST`, by default `admin.<PLATFORM_DOMAIN>`). Its users sign in with an
emailed code plus an authenticator code. To add one:

```bash
dc exec -T -e PLATFORM_PASSWORD="$(openssl rand -hex 24)" web npm run platform-user -- add someone@example.com super_admin
```

Businesses are created in the team console, or by self-serve sign-up once it is switched on there. Each business's
address (`<slug>.<PLATFORM_DOMAIN>`) needs its site added with the guide's `add-site.sh`, with `--app bhava`.
`bhava`, `www`, `app`, `api` and `admin` are reserved.

## Database logins

The app uses two logins on the same database, both set in `compose.yaml`:

| Setting | Logs in as | Used for |
|---|---|---|
| `DATABASE_URL` | `bhava_app` (`POSTGRES_APP_PASSWORD`) | All business work. Owns nothing, cannot get around row-level security, cannot change role |
| `DATABASE_OWNER_URL` | `bhava` (`POSTGRES_PASSWORD`) | Database changes on start, backups, restores, and the platform paths (routing, the job queue, the Platform Console) |

The first start makes the `bhava_app` login with that password. To change it, change it in `.env` and restart `web` and
`worker` together. The app refuses to start if `DATABASE_URL` logs in as a superuser, as the owner of the tables, or as
anything else that could get around the fence.

## Backups

The nightly backup is a cron line through the guide's `cron-status`, so the server's monitoring sees each result:

```
30 20 * * * /usr/local/bin/cron-status bhava-backup bhava --every 24h -- /bin/sh -c "cd /home/ubuntu/bhava/deploy/bhava && docker compose -p bhava -f compose.yaml -f compose.demo.yaml exec -T worker npm run backup" >> /home/ubuntu/bhava-backups/backup.log 2>&1
```

`npm run backup` writes to the `BACKUP_S3_*` bucket (`backups/daily-DD.dump`, so about 30 are kept) and exits non-zero
when it fails, including when `BACKUP_STORAGE_DRIVER` is not set. While `BACKUP_STORAGE_DRIVER` is set, the worker also
takes its own nightly backup.

To restore (this replaces the whole database), on the owner login:

```bash
dc stop worker web
( set -a; . ./.env; set +a
  docker run --rm --network bhava_default --env-file .env --env-file demo.env \
    -e DATABASE_OWNER_URL="postgres://bhava:${POSTGRES_PASSWORD}@postgres:5432/bhava" \
    -e DATABASE_URL="postgres://bhava_app:${POSTGRES_APP_PASSWORD}@postgres:5432/bhava" \
    bhava-demo-app:local npm run restore -- --confirm=bhava )
dc up -d --no-build web
```

The script wants web and worker stopped. In the demo profile the worker shares web's network, so `dc run worker` cannot
start then, and the base file's worker would build a new image. So the restore runs in a one-off container from the
running image, on Bhava's network. (Not yet tried on the server; take a fresh dump first.) Check the send queue before
starting the worker again. On a new server the `bhava_app` login does not exist yet: the
restore makes the role, and the next start gives it its password from `POSTGRES_APP_PASSWORD`.

## Demo profile (test copies for payments, courier, WhatsApp, email)

`compose.demo.yaml` runs web and worker with `NODE_ENV=staging` (`demo.env`) and starts the test copies from `tools/sim`:
whatsapp 9102, razorpay 9103, shiprocket 9104, shopify 9105, google 9106 and email 9107, inside web's network. Instagram
stays real.
- Put only the test copies' own values for `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`,
  `SHIPROCKET_EMAIL`, `SHIPROCKET_PASSWORD`, `WHATSAPP_APP_SECRET` and `WHATSAPP_VERIFY_TOKEN` in `.env`. Never live ones.
- Each copy lists what it received at `/__sim/calls` and what it sent (sign-in codes, for example) at `/__sim/sent`. They forget everything when their container restarts.

## Monitoring

`/readyz` shows whether the app can reach its database and which module drivers it runs. `/metrics` needs
`Authorization: Bearer <METRICS_TOKEN>`. Server-level monitoring comes from the guide's setup: the compose project name,
the site tags written by `add-site.sh`, and `cron-status`.
