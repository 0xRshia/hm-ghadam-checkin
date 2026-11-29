# هم‌قدم | Ticket check-in

Staff enter an attendee’s name and contact number in the Persian, right-to-left admin panel and download a PDF ticket. The public scanner uses a phone camera or a local QR image. The first successful scan shows the attendee’s name and a green tick. A second admission attempt shows a red cross and «ورود با این بلیت قبلاً ثبت شده است.» An invalid QR also gets a red cross. [Admin panel](https://scan.hmghadam.app/admin) · [Public scanner](https://scan.hmghadam.app/scan)

The admin form accepts local landline and mobile numbers of 7–15 digits, preserving leading zeros. International numbers can start with `+` or `00` and contain up to 15 digits including the country code. Persian and Arabic digits, spaces, hyphens and parentheses are supported. Iranian mobiles keep their existing `09…` form, and other international numbers keep an explicit `+`.

Anyone with the scanner link **and a copy of a valid QR** can consume that admission. Share an attendee’s PDF privately. The QR contains a signed ticket ID. The database holds the attendee details and records admission in one atomic update, including when two scanners submit at the same time. Scanning requires a connection to the service.

The admin list opens with the newest 100 tickets. Use «نمایش بلیت‌های بیشتر» to reach and download older tickets. Authenticated clients can pass the response’s optional `nextCursor` to `GET /api/admin/tickets?cursor=<ticket-id>` to continue in issuance order.

The interface and PDF tickets bundle Vazirmatn under the SIL Open Font License. Permission to redistribute the main app’s commercial Darbareh font in this public repository has yet to be established. [Bundled font license](public/fonts/OFL.txt)

## Run locally

Use Node.js 24 and npm. From the project root:

```sh
npm ci
umask 077
cp -i .env.example .env
node scripts/password.mjs
openssl rand -hex 32
```

The password helper reads hidden input on a terminal, or a single password from stdin. Choose 12–128 characters. Put the resulting hash in `ADMIN_PASSWORD_HASH` and the 64 hex digits in `TICKET_SIGNING_KEY` in `.env`. Keep the single quotes around the hash so its dollar signs survive Compose interpolation.

```sh
npm run build
npm start
```

Open `http://localhost:3217/` for scanning or `http://localhost:3217/admin` for issuance. Use this same origin for browser requests. The browser permits camera access on localhost, or over HTTPS on a phone. For frontend changes, run `npm run build:watch` in another terminal and refresh the browser. The Node process serves the built pages and API together.

| Setting | Local configuration | Production configuration |
| --- | --- | --- |
| `APP_ORIGIN` | `http://localhost:3217` | `https://scan.hmghadam.app` |
| `HOST` and `PORT` | `127.0.0.1` and `3217` | Compose sets `0.0.0.0` and `3217` inside the container |
| `DATABASE_PATH` | `./data/checkin.sqlite` | Compose sets `/data/checkin.sqlite` on a dedicated volume |
| `ADMIN_PASSWORD_HASH` | Hash from the password helper | A separately generated hash |
| `TICKET_SIGNING_KEY` | 32 random bytes in hex | A separate persistent 32-byte key in hex |

## Validate a change

```sh
npm run typecheck
npm run lint
npm run build
npm test
```

Vite builds `index.html` and `admin.html` into `dist/`. The browser bundle includes the ticket and QR libraries. Node runs `server/index.ts` directly with its built-in HTTP and SQLite modules.

To run the browser regression locally, install Poppler’s `pdftoppm` (`poppler-utils` on Debian/Ubuntu, `poppler` on macOS). After `npm run build`, run `npx playwright install --only-shell chromium` and `npm run test:browser`. On a fresh Linux machine, add `--with-deps` to the browser installation command. The test starts its own loopback server with temporary credentials and a fresh database, downloads a PDF in Chromium, and scans its rendered page twice in an anonymous session. CI runs this regression and starts the non-root container on every push or pull request to `stage`.

## Bootstrap the production service

Use Docker with Compose v2, OpenSSL and Bash on the application host. The independent checkout belongs at `/opt/hm-ghadam-checkin`. A new host can start with:

```sh
git clone --branch stage https://github.com/0xRshia/hm-ghadam-checkin.git /opt/hm-ghadam-checkin
cd /opt/hm-ghadam-checkin
docker build --pull --tag hm-ghadam-checkin-checkin .
```

As root, create the production environment **once**. The following Bash commands read a password from the terminal and put the generated values directly into the mode-0600 file. The subshell refuses to overwrite an existing environment.

```bash
install -d -m 0700 /etc/hm-ghadam-checkin
(
  set -euo pipefail
  set -o noclobber
  umask 077
  IFS= read -r -s -p 'New admin password: ' admin_password
  printf '\n' >&2
  admin_hash=$(printf '%s' "$admin_password" | docker run --rm -i hm-ghadam-checkin-checkin node scripts/password.mjs)
  unset admin_password
  signing_key=$(openssl rand -hex 32)
  printf "APP_ORIGIN=https://scan.hmghadam.app\nADMIN_PASSWORD_HASH='%s'\nTICKET_SIGNING_KEY='%s'\n" \
    "$admin_hash" "$signing_key" > /etc/hm-ghadam-checkin/runtime.env
)
```

Define this shell function in the operator session. Reuse it for all commands below so each release reads the same protected environment.

```sh
dc() {
  docker compose --file /opt/hm-ghadam-checkin/compose.yaml \
    --env-file /etc/hm-ghadam-checkin/runtime.env "$@"
}
dc config --quiet
dc up --detach --no-build --wait
curl --fail http://127.0.0.1:3217/api/health
```

The Compose project is `hm-ghadam-checkin`, the service is `checkin`, and its default image name is `hm-ghadam-checkin-checkin`. The named volume `hm-ghadam-checkin-data` persists SQLite across container replacements. The host publishes only `127.0.0.1:3217`.

## HTTPS on scan.hmghadam.app

The dedicated Nginx vhost forwards this hostname to the loopback service, preserves the Host, and overwrites the client IP headers used by the backend. It serves the ACME webroot at `/var/www/letsencrypt`. The repository contains the vhost and scanner-specific Certbot deploy hook used on the provisioned host. [Nginx configuration](deploy/scan.nginx.conf) · [renewal hook](deploy/reload-nginx)

For a replacement host, point this hostname to its public address and enable the HTTP block from the vhost first. Once the ACME path is reachable, issue the certificate with `certbot certonly --webroot -w /var/www/letsencrypt -d scan.hmghadam.app`. With the certificate and the referenced Certbot Nginx TLS defaults installed, enable the complete vhost, run `nginx -t`, and reload Nginx. Install the hook executable in `/etc/letsencrypt/renewal-hooks/deploy/` and run `certbot renew --cert-name scan.hmghadam.app --dry-run --run-deploy-hooks` to check renewal. Regular application releases reuse this vhost.

## Back up and restore

Keep the signing key with a protected, off-host backup. Changing the key invalidates all previously issued QR codes. Changing the admin password hash revokes existing admin sessions.

Before a release, run this in Bash as root using the `dc` function above. SQLite’s online backup API takes a consistent snapshot while the service continues to admit attendees. The integrity check runs before the copy leaves the container.

```bash
(
  set -eu
  umask 077
  install -d -m 0700 /var/backups/hm-ghadam-checkin
  snapshot=$(mktemp -d "/var/backups/hm-ghadam-checkin/$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")
  temporary=$(dc exec -T checkin node --input-type=module - <<'JS'
import { randomUUID } from 'node:crypto';
import { backup, DatabaseSync } from 'node:sqlite';
process.umask(0o077);
const file = '/tmp/' + randomUUID() + '.sqlite';
const live = new DatabaseSync(process.env.DATABASE_PATH, { readOnly: true });
await backup(live, file);
live.close();
const copy = new DatabaseSync(file, { readOnly: true });
if (copy.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') {
  throw new Error('SQLite integrity check failed');
}
copy.close();
console.log(file);
JS
  )
  trap 'dc exec -T checkin rm -f "$temporary"' EXIT
  dc cp "checkin:$temporary" "$snapshot/checkin.sqlite"
  install -m 0600 /etc/hm-ghadam-checkin/runtime.env "$snapshot/runtime.env"
  printf 'Backup saved to %s\n' "$snapshot"
)
```

Copy the completed snapshot to protected off-host storage. For recovery, stop `checkin` and preserve the current volume. Restore the snapshot’s `checkin.sqlite` to an empty data volume at `/data/checkin.sqlite`, writable by the container’s `node` user, and restore its paired `runtime.env` as root with mode 0600. Start the service with `dc up --detach --wait` and check `/api/health`. Reconcile admissions after the snapshot time before reopening the scanner.

## Release an update

After the backup, set `release_sha` to the exact commit that passed CI on `stage`. Run these commands from the deployment checkout with `dc` defined:

```sh
cd /opt/hm-ghadam-checkin
git fetch origin stage
git checkout --detach "${release_sha:?Set the tested stage commit}"
dc build --pull checkin
dc up --detach --no-build --wait checkin
curl --fail https://scan.hmghadam.app/api/health
curl --fail --silent --show-error --output /dev/null https://scan.hmghadam.app/scan
curl --fail --silent --show-error --output /dev/null https://scan.hmghadam.app/admin
```

On a phone, open the scanner and grant camera access. Use a designated test ticket for a full admission check, since scanning it consumes its entry. For application rollback, check out the previous compatible commit, rebuild and restart with the same environment and volume. If a release introduced an incompatible database change, use the recovery procedure before reopening admission.
