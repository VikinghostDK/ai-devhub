# Running behind a reverse proxy

You can let AI DevHub's own nginx handle HTTPS with certbot (`--tls certbot`), or put your own reverse proxy in front
of it (`--behind-proxy ADDRESS`). This page is for the second case. The examples use documentation addresses:
`192.0.2.10` for the AI DevHub server, `192.0.2.20` for the proxy, and `ai.example.com` for the name. Replace them
with your own.

## Choose one

| | `--tls certbot` | `--behind-proxy ADDRESS` |
|---|---|---|
| Who ends HTTPS | nginx on the AI DevHub server, with a Let's Encrypt certificate | your proxy |
| What the server listens on | port 80 (it redirects to HTTPS) and port 443 | port 80 only |
| Who may reach the server | anyone, on ports 80 and 443 | only the proxy's address, on port 80 |
| Certificate renewal | certbot's own timer | your proxy |

With `--tls certbot`, the name must point at the server, and ports 80 and 443 must be reachable from the internet.
Use this unless you already run a proxy you want to use.

## What the installer sets for a proxy

```
bash server/install.sh --host ai.example.com --behind-proxy 192.0.2.20
```

- `site_url` in `/etc/aiws/site.php` becomes `https://ai.example.com`. This must be the address people type.
- `trusted_proxy` becomes `192.0.2.20`. The site believes `X-Forwarded-Proto` only from that address.
- The firewall lets only `192.0.2.20` reach ports 80 and 443 (`/etc/aiws/http-from`).
- nginx on the server takes the visitor's address from the `X-Forwarded-For` header, and only when the request comes
  from `192.0.2.20`. It uses the last address in the header, so the proxy must add the visitor's address to the end of
  the header, not replace what the visitor sent.
- Visitors reach the site over HTTPS at the proxy. A request that reaches the site without HTTPS gets the
  "HTTPS required" message.

A proxy on the same machine as the server can be given as `--behind-proxy 127.0.0.1`. This is the case the installer
tests itself.

## What the proxy must do

1. **Terminate HTTPS** for the site name, and forward to `http://<server>:80` (plain HTTP to the server's address).
2. **Pass the Host header** as the browser sent it.
3. **Send `X-Forwarded-Proto: https`**.
4. **Append the visitor's address to `X-Forwarded-For`**, so that the last entry is the address the proxy saw.
5. **Allow large request bodies** where people upload: at least 50 MB for `/api/*/conversations/*/files` and
   `/api/*/skills/import`, and at least 95 MB for `/api/*/fs/upload` and `/api/*/fs/upload/*`. The page sends files
   over 90 MB in pieces, so a 100 MB limit is enough.
6. **Not buffer the live updates** on `/live/`, and give that path a read timeout well above the runner's 15-second
   keep-alive. The runner ends each live stream after 60 seconds, and the page reconnects on its own.
7. **Do not change paths.** The site expects its own paths (`/`, `/api/…`, `/live/…`, `/login`, `/setup`, `/auth/callback`).

## nginx

A proxy on its own machine, with its certificate from certbot there:

```nginx
server {
    listen 443 ssl;
    server_name ai.example.com;

    ssl_certificate     /etc/letsencrypt/live/ai.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/ai.example.com/privkey.pem;

    client_max_body_size 100m;
    proxy_request_buffering off;

    location /live/ {
        proxy_pass http://192.0.2.10:80;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Connection "";
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
    }

    # Page previews: their addresses hold a key, so they stay out of the log.
    location ~ "^/(preview|api/[^/]+/preview)/" {
        access_log off;
        proxy_pass http://192.0.2.10:80;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }

    location / {
        proxy_pass http://192.0.2.10:80;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 900s;
    }
}

server {
    listen 80;
    server_name ai.example.com;
    return 301 https://$host$request_uri;
}
```

Check the file with `nginx -t` before you reload nginx. Install the proxy with `--behind-proxy 192.0.2.20`, the
proxy's address.

## Caddy

A Caddyfile with one site block that forwards to the server's port 80 is enough. Caddy's `reverse_proxy` adds
`X-Forwarded-For` and `X-Forwarded-Proto` and keeps the `Host` header by itself, and it gets and renews the
certificate:

```
ai.example.com {
    reverse_proxy 192.0.2.10:80
}
```

Install the server with `--behind-proxy` set to the address Caddy connects from. With Caddy on the same machine
that is `127.0.0.1`, and the block forwards to `127.0.0.1:80`; this is the arrangement the installer's own
walk-through test runs against.

## After the change

1. Open `https://ai.example.com/` in a browser. The sign-in page should load over HTTPS. Plain HTTP shows the
   "HTTPS required" message instead.
2. Sign in. If the page sends you back to the sign-in page at once, check the Host header and `site_url`.
3. Start an answer in a conversation and watch it stream. If the text appears only at the end, the live path is
   buffered somewhere.
4. Upload a file of a few megabytes to a project. A `413` answer means a body limit is too small.
5. Sign-in throttling counts visitors by their address. If `X-Forwarded-For` does not arrive, or `trusted_proxy` does not
   match the proxy's address, every visitor is counted as the proxy, and a few wrong sign-ins hold everyone up. Check both
   settings.

See [troubleshooting.md](troubleshooting.md) for the common problems.
