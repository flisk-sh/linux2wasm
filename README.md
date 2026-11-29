# linux2wasm

A real Linux that runs in the visitor's own browser tab. No account, no key, no server, no cost.

It has two engines behind one API, and picks one for each browser:

- **unkernel** (default where the browser has JSPI: Chrome and Edge 137+, Firefox 153+, Safari 27+). [unkernel](https://github.com/pithings/unkernel)
  is a real Linux 7.x kernel compiled to WebAssembly, running Alpine Linux 3.24. It is ready in about 0.1 s once cached, and
  **Python 3.14 installs by itself, offline, the first time a command names `python`** (about 2.5 s). So a small Python
  script or simulation runs in the tab, with no cloud pod.
- **v86** (every other browser, or `engine: 'v86'`). A small Linux (kernel 6.8 and busybox) on the [v86](https://github.com/copy/v86)
  x86 emulator. About 3 to 8 s to start, shell only.

It started as the browser pod of [fleet](https://github.com/flisk-sh/fleet), and lives here on its own so any page can use it.
The reverse direction, a Cloudflare Worker inside the tab, is [cfworker2browser](https://github.com/flisk-sh/cfworker2browser).

```js
import { startBrowserPod } from 'https://your.site/linux2wasm/pod.js';

const pod = await startBrowserPod({ base: 'https://your.site/linux2wasm/vendor/' });
await pod.write('site/index.html', '<h1>Coffee</h1>');
const r = await pod.run('ls -la site && wc -c site/index.html'); // { stdout, stderr, exitCode, truncated }
const f = await pod.read('site/index.html');                     // { content, encoding: 'utf8' | 'base64' }
pod.engine;                                                       // 'unkernel' or 'v86'
if (pod.features.python) await pod.run('python3 -c "print(2**100)"');
await pod.stop();
```

`startBrowserPod({ base, engine })`: `engine` is `'auto'` (default), `'unkernel'` or `'v86'`. With `'auto'`, a browser
that cannot start unkernel gets v86 (`onFallback(error)` tells you why).

Try it: `sh vendor/get.sh`, serve this folder (`python3 -m http.server`) and open `/` (`/?engine=v86` for the other engine).

## What it can and cannot do

| | unkernel |
|---|---|
| Start | About 0.1 s once cached. The first time: about 16 MB (kernel 11.9 MB, compressed by most hosts to about 5 MB; Alpine 4 MB) |
| Shell | Alpine 3.24: busybox `sh` and coreutils-style tools, `apk`, runs real aarch64 Linux binaries |
| Python | `python3` and `python` 3.14 with its standard library (sqlite3 included), installed on first use from 13 pinned Alpine packages (about 10 MB). No `pip install` from the internet |
| Run output | Same cap and `truncated` as below |
| Memory | 512 MB by default (`memoryMb`) |
| Files | In the tab's memory, gone on reload |
| Internet | None: the guest has no network |
| Speed | Kernel work (fork, syscalls, files) near native; CPU-heavy code well behind native, fine for small scripts and simulations |
| Commands run as | root, in `/root`, on pipes (unkernel's `exec`), one call at a time. A command over its time is killed with exit code 124. A command that leaves a background program holding its output (`server &`) keeps the call open until the time ends, then reports 124 |

| | v86 |
|---|---|
| Start | About 3 seconds after the files are in the browser cache (about 12.6 MB the first time) |
| Shell | busybox `sh` with `sed`, `awk`, `tar`, `gzip`, `base64`, `wget`, `curl` |
| Run output | Up to 1,000,000 bytes (1 MB) each for stdout and stderr. `truncated` is true if either stream exceeds the cap. Incomplete UTF-8 characters at the cut are dropped. |
| Memory | 128 MB by default (`memoryMb`) |
| Files | Kept in the tab's memory. Closing or reloading the tab deletes them |
| Internet | None inside the pod. `curl` and `wget` are there but have no network |
| Python, Node, Flisk | Not in this image. A task that needs them needs a cloud pod |
| Public URL for a port | No. Nothing outside the tab can reach it |
| Speed | Much slower than a real machine: fine for files and shell, not for builds |

So it fits tasks like "make a web page", text and file work, shell practice and, on unkernel, small Python scripts and
simulations. It does not replace a cloud pod for apps that need the internet, install packages or stay online.

## How a command runs on v86

1. The page puts the command into a file on a folder it shares with the pod (9p).
2. It types one short line on the pod's serial console that runs that file.
3. A small runner writes stdout, stderr and the exit code into three files in the shared folder.
4. The page waits for one "done" mark on the console, then reads the three files.

Nothing is parsed out of the console except that mark, so output of any size or shape is safe. A command over its time
is killed and reports exit code 124, as on every fleet provider. Each command starts in `/root`.

## What is inside, and where it comes from

`vendor/get.sh` downloads every file below and checks each against a pinned sha256. They are not in this repository.

| File | What | Source | Licence |
|---|---|---|---|
| `unkernel/web.mjs`, `unkernel/_chunks/*.mjs` | The unkernel SDK, v0.2.0-261128-df6d726 | `unkernel.tgz` of the [pithings/unkernel release](https://github.com/pithings/unkernel/releases/tag/v0.2.0-261128-df6d726) | MIT |
| `unkernel/unkernel.wasm` | Linux 7.3 compiled to WebAssembly, with the kwemu aarch64 CPU | same | GPL-2.0 (`unkernel/LICENSE`, `unkernel/THIRD-PARTY.md`) |
| `alpine.erofs` | Alpine Linux 3.24 image | same release | Alpine's packages' own licences |
| `apk/*.apk` | Python 3.14 and the 12 libraries it needs, Alpine's own signed packages, unchanged | copied from `dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/` to the [`apk-alpine3.24-python3.14` release](https://github.com/flisk-sh/linux2wasm/releases/tag/apk-alpine3.24-python3.14) of this repository, so the URLs never move | PSF-2.0 (Python) and each library's own |

The pod installs the packages with `apk add --no-network`, so apk checks Alpine's signatures again inside the guest.
The distro image is fetched whole and held in memory, so a host needs no Range requests. Like `linux.bin` below,
`unkernel.wasm` is GPL software we distribute as built by its author; its sources are the release's tag.

For v86:

| File | What | Source | Licence |
|---|---|---|---|
| `libv86.mjs`, `v86.wasm` | The emulator, v86 0.5.473 | npm `v86` | BSD-2-Clause |
| `seabios.bin`, `vgabios.bin` | PC BIOS | [copy/v86 `bios/`](https://github.com/copy/v86/tree/master/bios) | LGPL-3.0 (SeaBIOS), LGPL-2.1 (VGABIOS) |
| `linux.bin` | Linux 6.8.12 and busybox, built with Buildroot | `i.copy.sh/buildroot-bzimage68.bin`, the image the v86 project publishes | GPL-2.0 (kernel, busybox) and others |

`linux.bin` is GPL software built by the v86 author, not by us. Its build files are in
[copy/v86 `tools/`](https://github.com/copy/v86/tree/master/tools) and Buildroot. Serving it from our own domain means we
distribute GPL binaries, so before the first deploy decide between keeping this image with a link to its sources, or
building our own image with Buildroot (which also lets us add tools).

## Serve it

The files are plain static files. Serve this folder with open CORS and another site can load them. fleet serves it at
`https://fleet.flisk.si/browserpod/` (its build fetches a pinned release of this repository).

```bash
sh vendor/get.sh
```

A page that loads the pod from another origin needs, in its Content-Security-Policy: this origin in `script-src` and
`connect-src`, `'wasm-unsafe-eval'` in `script-src` (unkernel's JIT also compiles WebAssembly while it runs), and
`worker-src blob:` (v86 starts one worker from a blob). unkernel runs on the page's thread here, so it needs no
cross-origin isolation (COOP/COEP).

Serve these files next to `pod.js`: `unkernel.js`, and `vendor/` as `get.sh` leaves it.

## Test

```bash
bun test
```

The test swaps the emulator for a stand-in whose shared folder is a temp folder and whose console is a real `sh`, so the
runner script and the whole run, write, read and time-out path are exercised without a browser. `test/unkernel.test.js`
does the same for unkernel with a stand-in kernel whose `exec` runs a real `sh`, Python's first-use install included.
The v86 test needs `setsid`, so it runs on Linux (CI), not macOS.

## License

The code in this repository is MIT. The downloaded files keep their own licences (table above).
