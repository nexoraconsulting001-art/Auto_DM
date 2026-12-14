# Deploying the website to the shared server

The site runs as its own small container on the shared server, bound to `127.0.0.1` only. The server's Caddy is the front door and handles HTTPS. The server's deployment guide (kept outside this repository) is the rulebook; this page holds only what is particular to the website.

| | Value |
| --- | --- |
| Address | `SITE_URL` in `deploy/.env` on the server (a temporary address until a real domain is bought) |
| Folder | `~/bhava-site/site`: only this folder, unpacked from a `git archive` of the deployed commit (no git checkout) |
| Docker project | `bhava-site` (service `web`) |
| Port | `127.0.0.1:8150`. Confirm it is free on the server first (step 2). |
| Caddy site file | `/etc/caddy/sites/bhava.caddy` (made with the guide's `add-site.sh`) |
| Data | None. The site is static, so there is no volume to back up. |
| Settings | `deploy/.env` on the server only: `PORT`, `SITE_URL`, `SIGNUP_URL`, `BUILD_FLAGS`. Server addresses never go in git. |

## Shared-server rules

- Touch only the `bhava-site` folder, container and Caddy site file.
- Never stop, restart or edit other projects' containers or Caddy site files.
- Never publish on `0.0.0.0`, never run `docker compose down -v`, `docker system prune` or `--remove-orphans`.
- Back up Caddy's config before any Caddy change, and run `caddy validate` before reloading.

## First deploy

1. **Ship only the site**, from the repository:

   ```bash
   git archive --format=tar.gz -o bhava-site-<sha>.tar.gz <sha> site
   ```

   Copy it to the server and unpack it so the site lands in `~/bhava-site/site`.

2. **Check the port (read-only):** `bash deploy/check-server.sh 8150` from `~/bhava-site/site` must end with "Port 8150 is free." If it is taken, try 8151, 8152 and so on.

3. **Set the settings and start the container.**

   ```bash
   cd ~/bhava-site/site/deploy
   cp .env.example .env && chmod 600 .env && nano .env     # PORT, SITE_URL, SIGNUP_URL
   docker compose up -d --build
   curl -s -o /dev/null -w "%{http_code}\n" 127.0.0.1:8150/            # 200
   curl -s -o /dev/null -w "%{http_code}\n" 127.0.0.1:8150/pricing     # 200
   curl -s -o /dev/null -w "%{http_code}\n" 127.0.0.1:8150/nope        # 404
   ```

4. **Back up Caddy's config**, then **add the site** with the guide's `add-site.sh` (`--app bhava`), or copy `deploy/bhava-site.caddy` with `SITE_HOST` replaced by the host name in `SITE_URL`, then `sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy`.

5. **Check it from outside:** open `SITE_URL` on a phone. The first visit can take a few seconds while Caddy gets the certificate.

## Updating

Unpack the new archive over a fresh copy of the folder, keep the existing `deploy/.env`, then:

```bash
cd ~/bhava-site/site/deploy && docker compose up -d --build
docker compose logs web --tail 30      # logs, this project only
```

Once every detail in `site.config.json` is confirmed, set `BUILD_FLAGS=--release` in `deploy/.env`. The build then fails, and the running site stays as it was, if anything is still open.

## Taking it down

```bash
cd ~/bhava-site/site/deploy && docker compose stop      # this project only
```

Then remove the site's Caddy file, `caddy validate`, and reload Caddy.

## Moving to a real domain

Point the domain's DNS at the server, change the host in the Caddy site file and `SITE_URL` (and `SIGNUP_URL`) in `deploy/.env`, then update as above.
