# Running GiveSwipe from one container

The `Dockerfile` at the repo root builds one image: the server, its website, and the web build of the app, served under `/app`. There are two ways to run it.

## On your own machine

```bash
docker compose up --build
```

This starts a throwaway Cashu mint and the server next to it. Open http://localhost:8787/app for the app, or http://localhost:8787/admin and sign in with the token `demo-admin`. No real money moves: the mint's Lightning backend is fake, its invoices pay themselves, and the charities are made up. The app's Giving tab hands out test ecash to swipe with.

If a port is taken, `GIVESWIPE_PORT=8899 MINT_PORT=3339 docker compose up --build` moves both. `docker compose down -v` removes the containers and the database.

## As a public demo

`deploy/compose.live.yml` runs the same image by itself on a Linux host, against a public test mint (`https://testnut.cashu.space`, whose sats are worth nothing). It listens on `127.0.0.1:8797` only. The host needs Docker with the compose plugin, and you need SSH access to it. From the repo root:

```bash
deploy/deploy.sh <ssh-host> [remote-dir]
```

The script copies the working tree to `<remote-dir>/src` on the host (`giveswipe/src` in the home folder by default), builds the image there, starts it, and waits for `/api/health` to answer. It is safe to run again. It deletes nothing on the host, so a file you remove here stays there.

- The admin token is made on the host on the first run and kept in `<remote-dir>/src/deploy/.env`. The script never prints it and never replaces it. Read it there to sign in at `/admin`.
- The database is in `<remote-dir>/src/deploy/data`. The image runs as uid 1000, and the script hands that folder to it if the login on the host has another uid.
- `GIVESWIPE_PORT`, `CASHU_MINT_URL`, `PAYOUT_MIN_CENTS`, `SETTLE_INTERVAL_MS` and `TRUST_PROXY` are passed to the host when set for the script. To keep one for later runs, add it to `deploy/.env` on the host.

After that, nothing can reach it from outside. Point a reverse proxy or a tunnel (Caddy, nginx, Tailscale Funnel, Cloudflare Tunnel) at `http://127.0.0.1:8797`. The pages and the app use absolute paths (`/api`, `/app`), so the public hostname has to map its root to the server. A path prefix in the browser's address bar will not work.

`TRUST_PROXY` is the number of proxies in front of the server, 1 unless you set it. With more than one, such as CloudFront in front of a tunnel, raise it. `GET /api/admin/whoami` shows the address the server takes you to have.

`deploy/cloudfront_front.py` is optional. A Tailscale Funnel only answers on its own `ts.net` name, and this script puts CloudFront in front of it so the demo gets a hostname of its own:

```bash
python3 deploy/cloudfront_front.py giveswipe.example.org machine.tailnet.ts.net --dry-run
```

It needs the AWS CLI, an issued ACM certificate that covers the hostname, and a Route 53 zone for it. Run it with `--dry-run` first, then without, then with `--dns` once the `*.cloudfront.net` name answers. `--origin-path /giveswipe` is for a Funnel that serves the app under that path: CloudFront adds the prefix, so the public hostname still has the server at its root.
