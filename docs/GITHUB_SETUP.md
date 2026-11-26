# GitHub setup (CONFIDENTIAL project - repository must be PRIVATE)

1. github.com/new -> name `zetheta-dex-orderbook-<yourname>`, **Private**, no license, (README/.gitignore already in this folder).
2. In this folder: `git init -b main && git add . && git commit -m "Initial commit" `
3. `git remote add origin https://github.com/<you>/zetheta-dex-orderbook-<yourname>.git && git push -u origin main`
4. Settings -> Collaborators: add `ZethetaIntern`. Settings -> Branches: protect `main` (require PR reviews).
5. Settings -> Security: enable Dependabot + secret scanning. Settings -> General: disable Wikis, Discussions; do not allow forking.
6. Day 15: Settings -> General -> Danger Zone -> Transfer ownership to `ZethetaIntern`.
