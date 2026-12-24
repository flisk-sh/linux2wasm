// The second engine: unkernel (github.com/pithings/unkernel), a real Linux 7.x kernel compiled to WebAssembly, under
// Alpine Linux 3.24 (aarch64). It boots in under a second, runs real Alpine binaries, and needs a browser with JSPI
// (Chrome and Edge 137+, Firefox 153+, Safari 27+). pod.js picks it when the browser can, and falls back to v86.
//
// Same contract as the v86 pod and every fleet provider: run, write, read, stop. Commands run as root in /root, on
// pipes (unkernel's exec), so nothing is parsed out of a console. There is no network: the guest has no way out.
//
// Python 3 is not in the Alpine image. The first command that names python installs it from Alpine's own signed
// packages (vendor/apk/, about 10 MB, pinned in vendor/get.sh): the page fetches them, shows them to the guest as a
// read-only folder, and apk installs them with no network. Later commands find it installed.
const enc = new TextEncoder();
export const OUT_CAP = 1_000_000;
export const MAX_FILE = 256 * 1024; // same cap as fleet's file calls

// Alpine's python3 and the libraries it needs that the base image lacks. vendor/get.sh downloads exactly these.
export const PYTHON_APKS = [
  'libbz2-1.0.8-r6.apk',
  'libexpat-2.11.0-r0.apk',
  'libffi-3.8.2-r0.apk',
  'libgcc-15.2.0-r5.apk',
  'libncursesw-6.6_p20260516-r0.apk',
  'libpanelw-6.6_p20260516-r0.apk',
  'libstdc++-15.2.0-r5.apk',
  'mpdecimal-4.0.1-r0.apk',
  'ncurses-terminfo-base-6.6_p20260516-r0.apk',
  'python3-3.14.10-r2.apk',
  'readline-8.3.3-r1.apk',
  'sqlite-libs-3.53.4-r0.apk',
  'xz-libs-5.8.4-r0.apk',
];

// A command that will want Python: python, python3, pip, or a .py file.
export const wantsPython = (command) => /(^|[^\w.-])(python3?|pip3?)(\b|$)|\.py\b/.test(String(command));

// Exit status as fleet reports it: 124 when the time ran out (a KILL from `timeout -s KILL` shows as 137).
export function exitOf(r, timedOut) {
  if (timedOut || r.exitCode === 137 || r.exitCode === 124 || r.signal === 9) return 124;
  return Number.isInteger(r.exitCode) ? r.exitCode : r.signal ? 128 + r.signal : -1;
}

// Paths come from a model: make them plain text inside a double-quoted shell word.
export const dq = (v) => {
  const s = String(v);
  // A relative path starting with "-" would be read as an option by cat and cp: "./" keeps it a path.
  return (s.startsWith('/') ? s : `./${s}`).replace(/[\\"$`]/g, (c) => `\\${c}`);
};

const dec = new TextDecoder();
// Output as text, cut at OUT_CAP bytes; a UTF-8 character split by the cut is dropped (as in pod.js).
const clipBytes = (bytes) => (bytes.length <= OUT_CAP ? dec.decode(bytes) : new TextDecoder().decode(bytes.subarray(0, OUT_CAP), { stream: true }));

// A read-only disk held in memory: the whole distro image, fetched once (4 MB). Range requests are not needed, so any
// static host can serve it.
export function memoryDisk(bytes) {
  if (bytes.length % 512) throw new Error('the distro image is not a whole number of 512-byte blocks');
  return {
    size: bytes.length,
    readOnly: true,
    flags: 1, // F_RO
    read(off, views) {
      for (const v of views) {
        v.set(bytes.subarray(off, off + v.length));
        off += v.length;
      }
    },
    write() {
      throw new Error('read-only disk');
    },
  };
}

// vm: a running unkernel KernelHandle (or a fake with exec and stop, for tests). loadApks() -> { name: bytes }.
export function podOverKernel(vm, { loadApks, mount } = {}) {
  let dead = false;
  let python = null; // the install, once started
  let mounted = false; // /mnt/apk is mounted (a mount cannot be made twice)
  let queue = Promise.resolve();
  // One call at a time, in order, as on the v86 engine: a write is finished before the run after it starts.
  const one = (job) => {
    const next = queue.then(job, job);
    queue = next.catch(() => {});
    return next;
  };

  async function exec(command, timeout, input, raw = false) {
    if (dead) throw new Error('this browser pod has stopped');
    const ac = new AbortController();
    // The guest's own timeout kills the command; the page's timer is the backstop if the guest stops answering.
    const timer = setTimeout(() => ac.abort(), (timeout + 15) * 1000);
    try {
      const r = await vm.exec('timeout', ['-s', 'KILL', String(timeout), 'sh', '-c', command], { user: 'root', cwd: '/root', env: { HOME: '/root' }, input, signal: ac.signal, encoding: 'buffer', maxBuffer: 8 * OUT_CAP });
      if (raw) return { stdout: r.stdout, stderr: r.stderr, exitCode: exitOf(r, false) };
      return { stdout: clipBytes(r.stdout), stderr: clipBytes(r.stderr), exitCode: exitOf(r, false), truncated: r.stdout.length > OUT_CAP || r.stderr.length > OUT_CAP };
    } catch (e) {
      if (ac.signal.aborted) return { stdout: '', stderr: 'the command did not finish in time', exitCode: 124, truncated: false };
      // More output than the SDK's buffer: the program was killed. v86 hands back a cut answer, so do the same.
      if (e?.code === 'ENOBUFS') return { stdout: '', stderr: 'the command printed too much (over 8 MB) and was stopped', exitCode: 1, truncated: true };
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  async function ensurePython() {
    const have = await exec('command -v python3 >/dev/null', 10);
    if (have.exitCode === 0) return;
    if (!loadApks) throw new Error('Python is not installed and there are no packages to install it from');
    const files = await loadApks();
    if (!mounted) {
      await mount('/mnt/apk', files);
      mounted = true;
    }
    const r = await exec('apk add --no-network --quiet /mnt/apk/*.apk && ln -sf python3 /usr/bin/python', 300);
    if (r.exitCode !== 0) throw new Error(`could not install Python: ${(r.stderr || r.stdout).trim().slice(0, 500)}`);
  }

  // The install happens once; a failed one can be tried again (the mount is kept).
  const ensure = () => {
    if (!python) python = ensurePython().catch((e) => ((python = null), Promise.reject(e)));
    return python;
  };

  return {
    engine: 'unkernel',
    features: { python: true },
    // Installs Python 3 now (otherwise it happens before the first command that names python).
    python: () => one(ensure),
    run: (command, { timeout = 60 } = {}) =>
      one(async () => {
        const t = Math.min(Math.max(Number(timeout) || 60, 1), 600);
        const c = String(command);
        if (wantsPython(c)) {
          try {
            await ensure();
          } catch (e) {
            return { stdout: '', stderr: String(e.message || e), exitCode: 127, truncated: false };
          }
        }
        return exec(c, t);
      }),
    write: (path, content) =>
      one(async () => {
        const bytes = typeof content === 'string' ? enc.encode(content) : content;
        if (bytes.length > MAX_FILE) throw new Error(`file is over ${MAX_FILE / 1024} KB`);
        const r = await exec(`p="${dq(path)}"; mkdir -p -- "$(dirname -- "$p")" && cat >"$p"`, 30, bytes);
        if (r.exitCode !== 0) throw new Error(r.stderr.trim() || `could not write ${path}`);
      }),
    read: (path) =>
      one(async () => {
        const r = await exec(`p="${dq(path)}"; [ -f "$p" ] || { echo "no such file: $p" >&2; exit 2; }; [ "$(wc -c <"$p")" -le ${MAX_FILE} ] || { echo "file is over ${MAX_FILE / 1024} KB" >&2; exit 3; }; cat "$p"`, 30, undefined, true);
        if (r.exitCode !== 0) throw new Error(dec.decode(r.stderr).trim() || `could not read ${path}`);
        const bytes = r.stdout;
        try {
          return { content: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), encoding: 'utf8' };
        } catch {
          let bin = '';
          for (const b of bytes) bin += String.fromCharCode(b);
          return { content: btoa(bin), encoding: 'base64' };
        }
      }),
    async stop() {
      dead = true;
      await Promise.resolve(vm.stop?.()).catch(() => {});
    },
  };
}

const fetchBytes = async (url) => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
};

// True when this browser can run unkernel (it needs JSPI, WebAssembly.Suspending).
export const unkernelSupported = () => typeof WebAssembly === 'object' && typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function';

// Starts Alpine in this tab. base: the vendor/ folder (unkernel/ holds the SDK and kernel, alpine.erofs, apk/).
export async function startUnkernelPod({ base, memoryMb = 512 } = {}) {
  const root = String(base).replace(/\/?$/, '/');
  const sdk = await import(/* @vite-ignore */ `${root}unkernel/web.mjs`);
  const support = await sdk.checkSupport();
  if (!support.ok) throw new Error(`this browser cannot run unkernel: ${support.problems.join('; ')}`);
  const distro = memoryDisk(await fetchBytes(`${root}alpine.erofs`));
  const vm = await sdk.createKernel({ kernel: `${root}unkernel/unkernel.wasm`, distro, memoryMiB: memoryMb });
  const loadApks = async () => Object.fromEntries(await Promise.all(PYTHON_APKS.map(async (n) => [n, await fetchBytes(`${root}apk/${n}`)])));
  return podOverKernel(vm, { loadApks, mount: (at, files) => vm.mount(at, files, { readOnly: true }) });
}
