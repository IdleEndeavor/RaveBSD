# .github/workflows/ : automation

| File | What it does |
| --- | --- |
| `test.yml` | On every pull request and every push to `main` (and by hand from the Actions tab): installs with `npm ci --ignore-scripts` and runs `npm test`, so a change that breaks the tests is caught before it is merged. A newer push to the same pull request cancels the older run. |
| `publish.yml` | Only by hand, from the Actions tab, with a version tag (`v*`) picked under "Use workflow from"; started from a branch it does nothing. It installs with `npm ci --ignore-scripts`, runs `npm test`, then builds the Docker image for `linux/amd64` and `linux/arm64` and pushes it to GitHub Container Registry (`ghcr.io/<owner>/<repo>`). Each image gets its version, `latest` and a `sha` tag. The commit is passed in as `BUILD_ID`, which the admin panel shows under System next to the version. |

Every action is pinned to a commit SHA, with its version in a comment, so a moved tag cannot change what runs; moving a pin forward is done by hand. The Docker base image is not pinned, so release builds pick up Node and Debian security fixes. The published image carries an SBOM and a provenance record (`sbom: true`, `provenance: mode=max`), which `docker buildx imagetools inspect ghcr.io/<owner>/<repo> --format '{{json .SBOM}}'` (or `.Provenance`) prints.

People who run RaveBSD update with `docker compose pull` (or `./update.sh`), so a published image reaches them, and a push to `main` does not. A failing `npm test` stops the image from being published.

Each workflow asks only for the `permissions` it needs: `test.yml` gets `contents: read`, `publish.yml` gets `contents: read` and `packages: write`.
