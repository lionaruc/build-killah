# Build Killah: self-hosted CI/CD that runs GitHub Actions workflows

**Build Killah is an open source, self-hosted build server.** It runs GitHub Actions workflow files on your own VPS, builds Docker
images of any size your disk can hold, and pushes them to Docker Hub, GitHub Container Registry or any other registry. There are no
per-minute charges: you pay for the server and nothing else.

Use it as a self-hosted GitHub Actions alternative for private repositories, large Docker images and long builds.

![List of projects in Build Killah, each with its workflows, setup state and last build](docs/images/projects.png)

[Install](#install-on-a-vps) · [GitHub token](#github-token) · [Webhooks](#webhooks) · [Example workflows](#example-workflows) ·
[Settings](#settings) · [Differences from GitHub Actions](#differences-from-github-actions) · [Affordable server](#optional-an-affordable-server)

## Features

- **GitHub Actions format.** Files go in `.builder/workflows/*.yml`, or in a single `.builder.yml`. Most files from
  `.github/workflows` work unchanged. Workflows run with [act](https://github.com/nektos/act), so `uses:` works with existing actions.
- **Projects from a repository.** Add a GitHub repository, and it lists the workflows, their triggers, and the secrets and variables
  that they need.
- **Secrets and variables per project.** They are encrypted on disk, and secrets are hidden in logs.
- **Live logs and build results on GitHub.** Each commit and pull request shows a status that links to its build.
- **A build queue** with a limit on how many builds run at once.
- **Automatic cleanup** of unused images, build cache and old logs, so the disk does not fill up.
- **A ready-made image.** Download two files, fill in three values, and run `docker compose up -d`.
- **HTTPS included.** The bundled Caddy gets and renews the certificate. You can also use your own reverse proxy.

The web interface calls itself Builder.

| All builds | One build with its live log |
| --- | --- |
| ![Build history with status, workflow, branch and duration](docs/images/builds.png) | ![Jobs, steps and live log of a running build](docs/images/build.png) |

## Install on a VPS

You need:

- A Linux VPS with root access that allows privileged containers. A KVM server does; an OpenVZ one usually does not.
- At least 2 GB of memory, and enough disk space for your images. Large builds need more memory.
- A domain name, and a GitHub account.

The examples use `203.0.113.10` for the IP address of the server and `builder.example.com` for its host name. Replace both.

### 1. Install Docker

Connect to the server:

```sh
ssh root@203.0.113.10
```

Then run the official install script on the server, and check that Docker Compose is there:

```sh
curl -fsSL https://get.docker.com -o get-docker.sh
sudo sh get-docker.sh
docker compose version
```

On a server with 2 GB of memory, add swap so that larger builds do not run out of memory:

```sh
fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
```

### 2. Point your domain at the server

Find the public IP address in the panel of your VPS provider, or run `curl -4 https://ifconfig.me` on the server. Then add this record
at your DNS provider:

| Type | Name | Value |
| --- | --- | --- |
| `A` | `builder` | `203.0.113.10` |

Add an `AAAA` record only if the server has a working IPv6 address. Check the result with `dig +short builder.example.com`, which should
print the IP address of the server.

### 3. Open the ports

Allow ports 22, 80 and 443 in the firewall of your provider. If the server uses `ufw`:

```sh
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw enable
```

Do not open port 3000. The service listens there on `127.0.0.1` only, and Caddy forwards to it.

### 4. Start it

Download the compose file and the settings file. They use the public image `ghcr.io/lionaruc/build-killah`, for amd64 and arm64:

```sh
mkdir -p /opt/build-killah && cd /opt/build-killah
curl -fsSLO https://raw.githubusercontent.com/lionaruc/build-killah/main/deploy/compose.yaml
curl -fsSL https://raw.githubusercontent.com/lionaruc/build-killah/main/deploy/.env.example -o .env
chmod 600 .env
openssl rand -hex 32     # use the output as APP_SECRET
nano .env
```

Set `DOMAIN`, `ADMIN_PASSWORD` and `APP_SECRET`, without quotes around the values. Then start it:

```sh
docker compose up -d
docker compose ps
```

Open `https://builder.example.com` and log in. The bundled Caddy gets the certificate for `DOMAIN`.

`STORAGE_PATH` holds the images, the build cache, the logs and the database, so put it on your largest disk. Raise
`MAX_CONCURRENT_BUILDS` if the server has several cores and enough memory.

If the page does not load, look at `docker compose logs caddy` and `docker compose logs builder`. Until the DNS record works, you can
use a tunnel: `ssh -L 3000:localhost:3000 root@203.0.113.10`, then open `http://localhost:3000` in Chrome or Firefox. Safari does not
keep the login cookie without HTTPS.

### Use your own reverse proxy

If Caddy already runs on the server, set `ENABLE_CADDY=0` and add this to your Caddyfile. The same file is in
[`examples/Caddyfile`](examples/Caddyfile):

```caddyfile
builder.example.com {
	encode zstd gzip
	request_body {
		max_size 25MiB
	}
	reverse_proxy 127.0.0.1:3000
}
```

nginx, Traefik and other proxies work too. Forward to `127.0.0.1:3000`, and allow request bodies of 25 MB for webhooks.

### Update and back up

```sh
cd /opt/build-killah
docker compose pull
docker compose up -d
```

To stay on one version, set `BUILDER_VERSION`, for example `0.1.0`. An update restarts the service, which cancels running builds;
queued ones continue.

Back up `.env` and the `data` folder in `STORAGE_PATH`. Without `APP_SECRET`, the stored secrets cannot be read. The rest of
`STORAGE_PATH` is images and cache.

### Or build the image from source

Use this instead of step 4 if you want to change the code. The files in the main folder build the image on your server. They read
`deploy.env` instead of `.env`, and Caddy uses [`caddy.json`](caddy.json):

```sh
git clone https://github.com/lionaruc/build-killah.git /opt/build-killah
cd /opt/build-killah
cp .env.example deploy.env
chmod 600 deploy.env
nano deploy.env          # set ADMIN_PASSWORD, APP_SECRET and PUBLIC_URL
sed -i 's/builder.example.com/builder.your-domain.com/' caddy.json
docker compose up -d --build
```

The host name in `caddy.json` must match `PUBLIC_URL`. To update, run `git pull` and `docker compose up -d --build`. If Git refuses to
pull because you changed `caddy.json`, run `git stash`, `git pull` and `git stash pop`.

## GitHub token

Create a [fine-grained personal access token](https://github.com/settings/personal-access-tokens/new), choose the repositories that you
want to build, and give it these repository permissions:

| Permission | Access | Used for |
| --- | --- | --- |
| Contents | Read | Reading workflow files and cloning |
| Pull requests | Read | Path filters on pull requests |
| Commit statuses | Read and write | Showing the build result next to each commit |
| Webhooks | Read and write | The **Install webhook** button (optional) |

Set it as `GITHUB_TOKEN` in `.env`, or save it on the Settings page. A token saved there wins.

For repositories of an organization, make the organization the resource owner of the token. A classic token with the `repo` scope also
works, but it reaches every repository that your account can open.

## Add your first project

1. In your repository, put a workflow file in `.builder/workflows/`, and push it to the default branch. To start from your GitHub
   Actions files:

   ```sh
   mkdir -p .builder && cp -r .github/workflows .builder/workflows
   ```

   GitHub still runs the files in `.github/workflows`. Delete them there, or turn off Actions, if you do not want both.
2. In the web interface, choose **Add project** and pick the repository.
3. Under **Variables and secrets**, add the values that the page lists as missing, such as `DOCKER_USERNAME` and `DOCKER_PASSWORD`.
4. Under **Settings**, choose **Install webhook**.
5. Push a commit, or choose **Run** next to a workflow that has the `workflow_dispatch` trigger.

After you change a workflow file, choose **Sync configuration** if the page still shows the old version.

## Webhooks

A webhook tells the server about pushes, pull requests and releases. The **Install webhook** button adds it if the token has the
Webhooks permission. To add it by hand, open **Settings > Webhooks > Add webhook** in the GitHub repository and enter:

| Field | Value |
| --- | --- |
| Payload URL | `https://builder.example.com/api/webhooks/github` |
| Content type | `application/json` |
| Secret | The webhook secret from the Settings page of your server |
| Events | Pushes, Pull requests, Releases |

GitHub shows each delivery and the response under **Recent Deliveries**. `202` means that the event was accepted. `401` means that the
secret is wrong.

## Example workflows

This file builds an image and pushes it to Docker Hub. Save it as `.builder/workflows/docker-hub.yml` in your repository:

```yaml
name: Build and push to Docker Hub
on:
  push:
    branches: [main]
  workflow_dispatch:

jobs:
  image:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: docker/login-action@v3
        with:
          username: ${{ secrets.DOCKER_USERNAME }}
          password: ${{ secrets.DOCKER_PASSWORD }}
      - uses: docker/build-push-action@v6
        with:
          context: .
          push: true
          tags: |
            ${{ vars.IMAGE }}:latest
            ${{ vars.IMAGE }}:${{ github.sha }}
```

More examples to copy:

| File | What it does |
| --- | --- |
| [`docker-hub.yml`](examples/workflows/docker-hub.yml) | Pushes to Docker Hub on every push to `main` |
| [`ghcr.yml`](examples/workflows/ghcr.yml) | Pushes a tagged version to GitHub Container Registry |
| [`test-then-build.yml`](examples/workflows/test-then-build.yml) | Tests pull requests, and builds an image after the tests pass on `main` |
| [`multi-platform.yml`](examples/workflows/multi-platform.yml) | Builds for amd64 and arm64, with a registry cache |
| [`nightly.yml`](examples/workflows/nightly.yml) | Rebuilds every night, or by hand with a tag that you choose |

For fast repeated image builds, leave out `docker/setup-buildx-action`: images then build in the main Docker daemon, which keeps its
layer cache. Use that action when you need several platforms, together with a registry cache.

### What a workflow receives

| In the project | In the workflow |
| --- | --- |
| Secret `NAME` | `${{ secrets.NAME }}` |
| Variable `NAME` | `${{ vars.NAME }}`, and `$NAME` in every step |
| The GitHub token | `${{ secrets.GITHUB_TOKEN }}` and `${{ github.token }}`, unless you turn it off for the project |

`GITHUB_TOKEN` is your personal access token, not a short-lived one as on GitHub. Every action that a workflow uses can read it. Give
the token only the permissions it needs, or turn it off in the settings of the project.

## Optional: an affordable server

> **Affiliate link.** If you buy through the link below, the maintainer may earn a commission. Build Killah works the same on any VPS
> that allows privileged containers.

If you are tired of expensive CI bills, a storage VPS is a cheap place to build, because Docker images and build cache mostly need disk
space. Interserver's starter storage VPS has **1 TB of storage for about $3 a month**, and your own server has no build minutes to
count or buy.

**[See the storage VPS plans at Interserver](https://dshorts.co/r/interserver)**

The smallest plan has little processor power and memory, so set `MAX_CONCURRENT_BUILDS=1`, add swap, and expect large builds to take
longer than on a bigger server. Check the current price, specifications and transfer limit before you order.

## Settings

Set these in `.env`, or in `deploy.env` if you build from source. Then run `docker compose up -d`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `ADMIN_USERNAME` | `admin` | Admin login |
| `ADMIN_PASSWORD` | | Admin login, required, at least 8 characters |
| `APP_SECRET` | | Encryption key, required. If you change it, stored values cannot be read |
| `DOMAIN` | | Ready-made image only, required. Host name of the service. It also sets `PUBLIC_URL` |
| `PUBLIC_URL` | | Address of the service, for webhooks and links on GitHub |
| `GITHUB_TOKEN` | | Personal access token. A token saved in the web interface wins |
| `STORAGE_PATH` | `./storage` | Where all data goes |
| `ENABLE_CADDY` | `1` | `0` leaves out Caddy |
| `HOST_PORT` | `3000` | Local port for your own reverse proxy |
| `BUILDER_VERSION` | `latest` | Ready-made image only. Version to run |
| `BUILDER_IMAGE` | `build-killah:local` | Source folder only. Image to run, if you publish your own |
| `MAX_CONCURRENT_BUILDS` | `1`; the source `.env.example` sets `2` | Builds that run at once. The value on the Settings page wins |
| `BUILD_TIMEOUT_MINUTES` | `360` | Longer builds are cancelled |
| `MIN_FREE_DISK_GB` | `20` | Below this, a cleanup also runs before a build. `0` turns it off |
| `RUNNER_IMAGE` | `catthehacker/ubuntu:act-latest` | Image that jobs run in |

### Publish your own image

If you changed the code, you can build the image elsewhere and only pull it on the server:

```sh
docker login
docker buildx build --platform linux/amd64 -t your-dockerhub-user/build-killah:latest --push .
```

Set `BUILDER_IMAGE=your-dockerhub-user/build-killah:latest` in `deploy.env`, and run
`docker compose pull && docker compose up -d --no-build` on the server. Build Killah can also publish itself with
[`.builder/workflows/publish.yml`](.builder/workflows/publish.yml).

## Cleanup

Every day at 03:00 UTC, the service deletes what is no longer needed. Change the limits, or turn it off, on the Settings page:

| Limit | Default |
| --- | --- |
| Images that no build has used | 14 days |
| Size of the build cache, least recently used first | 50 GB |
| Build logs. The list of builds is kept | 90 days |

Docker does not record when an image was last used, so the service follows Docker's events and counts from the first time it sees an
image. Images in your registries are never touched.

If free space falls below `MIN_FREE_DISK_GB` when a build starts and no other build is running, it first deletes images that were not
used for 3 days and build cache older than 3 days. If that is not enough, it deletes everything that is not in use.

## Differences from GitHub Actions

- Triggers: `push`, `pull_request`, `release`, `schedule` and `workflow_dispatch`, with branch, tag, path and type filters.
- Pull requests build the head commit, not the merge commit. Pull requests from forks are ignored, because they could read secrets.
- `runs-on` supports `ubuntu-*` and `self-hosted`. Windows and macOS jobs fail.
- `concurrency`, `environment` and `permissions` have no effect.
- All builds share one Docker daemon, so local image names are shared too. If two branches can build at once, put the branch in the
  tag when you build, not in a later `docker tag`.
- Artifacts can be passed between the jobs of one build, and are deleted when it ends.

## Security

Workflows can control the Docker daemon that runs them, as they need it to build images. The compose file therefore gives builds a
daemon of their own, separate from the other containers on the server. That daemon runs privileged, so only add repositories that you
trust, and preferably use a server that runs nothing else.

Never commit `.env` or `deploy.env`. The `.gitignore` file already leaves them out.

## Development

You need Node 22.13 or later, Docker, and [act](https://github.com/nektos/act) on your `PATH`.

```sh
npm install
cp .env.example .env       # fill in the required values, and set PUBLIC_URL to nothing
npm run dev:server         # API on port 3000
npm run dev:web            # UI on port 5173
npm test
npm run typecheck
```

The server uses Node, Express and SQLite. The web interface uses React and the Carbon Design System.

## License

[MIT](LICENSE)
