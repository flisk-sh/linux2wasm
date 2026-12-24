// The unkernel pod (unkernel.js) against a stand-in kernel whose exec runs the program in a real sh on this machine,
// in a temp folder, so the timeout, write, read and Python-on-first-use paths are exercised without a browser.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_FILE, OUT_CAP, PYTHON_APKS, dq, exitOf, memoryDisk, podOverKernel, wantsPython } from '../unkernel.js';
import { pickEngine } from '../pod.js';

function fakeKernel(dir) {
  const calls = [];
  return {
    calls,
    stopped: false,
    exec(file, args, { input, encoding } = {}) {
      calls.push([file, ...args].join(' '));
      // `timeout -s KILL N sh -c cmd`: macOS has no GNU timeout, so the stand-in runs sh and kills it itself.
      let ms = 0;
      if (file === 'timeout') { ms = Number(args[2]) * 1000; [file, ...args] = args.slice(3); }
      let cmd = args[args.length - 1].replaceAll('/root', dir).replace(/^command -v python3.*/, this.python ? 'true' : 'false');
      if (cmd.startsWith('apk add')) { this.python = true; cmd = 'true'; }
      return new Promise((resolve) => {
        const child = spawn(file, [...args.slice(0, -1), cmd], { cwd: dir, env: { PATH: process.env.PATH, HOME: dir }, detached: true });
        const out = [], err = [];
        child.stdout.on('data', (d) => out.push(d));
        child.stderr.on('data', (d) => err.push(d));
        const t = ms && setTimeout(() => process.kill(-child.pid, 'SIGKILL'), ms);
        child.on('close', (code, sig) => {
          clearTimeout(t);
          const o = Buffer.concat(out), e = Buffer.concat(err);
          resolve({ stdout: encoding === 'buffer' ? new Uint8Array(o) : String(o), stderr: encoding === 'buffer' ? new Uint8Array(e) : String(e), exitCode: sig ? null : code, signal: sig ? 9 : null });
        });
        child.stdin.end(input ?? '');
      });
    },
    stop() { this.stopped = true; },
  };
}

describe('unkernel pod', () => {
  let dir, vm, pod, mounted;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'unk-'));
    vm = fakeKernel(dir);
    pod = podOverKernel(vm, {
      loadApks: async () => Object.fromEntries(PYTHON_APKS.map((n) => [n, new Uint8Array([1])])),
      mount: async (at, files) => { mounted = { at, names: Object.keys(files) }; },
    });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test('says which engine it is', () => {
    expect(pod.engine).toBe('unkernel');
    expect(pod.features.python).toBe(true);
  });

  test('run returns stdout, stderr and the exit code, as root in /root', async () => {
    expect(await pod.run('echo hi; echo err >&2; exit 3')).toEqual({ stdout: 'hi\n', stderr: 'err\n', exitCode: 3, truncated: false });
    expect(vm.calls.at(-1)).toStartWith('timeout -s KILL 60 sh -c ');
  });

  test('output over the cap is cut and marked truncated', async () => {
    const r = await pod.run(`head -c ${OUT_CAP + 10} /dev/zero | tr '\\0' a`);
    expect(r.truncated).toBe(true);
    expect(r.stdout.length).toBe(OUT_CAP);
  });

  test('a command over its time ends with 124', async () => {
    const t = Date.now();
    expect((await pod.run('sleep 5', { timeout: 1 })).exitCode).toBe(124);
    expect(Date.now() - t).toBeLessThan(4000);
  });

  test('write then read, with quotes and dollars in the path and the text', async () => {
    await pod.write('site/a "$b" `c`.txt', 'hello $x `y`');
    expect(await pod.read('site/a "$b" `c`.txt')).toEqual({ content: 'hello $x `y`', encoding: 'utf8' });
  });

  test('write then read preserves a leading UTF-8 BOM', async () => {
    const content = '\uFEFFfirst line\n';
    await pod.write('site/bom.txt', content);
    expect(await pod.read('site/bom.txt')).toEqual({ content, encoding: 'utf8' });
  });

  test('binary files come back as base64', async () => {
    await pod.write('b.bin', new Uint8Array([0, 255, 254]));
    expect(await pod.read('b.bin')).toEqual({ content: 'AP/+', encoding: 'base64' });
  });

  test('a missing file and a file over the cap are errors', async () => {
    await expect(pod.read('nope.txt')).rejects.toThrow('no such file');
    await expect(pod.write('big', 'x'.repeat(MAX_FILE + 1))).rejects.toThrow('over');
  });

  test('the first python command installs Python from the mounted packages, once', async () => {
    const r = await pod.run('python3 -c 1 || true');
    expect(r.exitCode).toBe(0);
    expect(mounted).toEqual({ at: '/mnt/apk', names: PYTHON_APKS });
    expect(vm.calls.filter((c) => c.includes('apk add --no-network')).length).toBe(1);
    await pod.run('python sim.py || true');
    expect(vm.calls.filter((c) => c.includes('apk add --no-network')).length).toBe(1);
  });

  test('stop stops the kernel, and later calls fail', async () => {
    await pod.stop();
    expect(vm.stopped).toBe(true);
    await expect(pod.run('true')).rejects.toThrow('stopped');
  });
});

describe('unkernel pod install retry', () => {
  test('a failed install can be tried again and the folder is mounted once', async () => {
    let mounts = 0, tries = 0;
    const vm = {
      exec: async (_f, args) => {
        const cmd = args[args.length - 1];
        const b = (x) => new TextEncoder().encode(x);
        if (cmd.startsWith('command -v python3')) return { stdout: b(''), stderr: b(''), exitCode: tries > 1 ? 0 : 1, signal: null };
        if (cmd.startsWith('apk add')) { tries++; return { stdout: b(''), stderr: b(tries === 1 ? 'boom' : ''), exitCode: tries === 1 ? 1 : 0, signal: null }; }
        return { stdout: new Uint8Array(), stderr: new Uint8Array(), exitCode: 0, signal: null };
      },
    };
    const pod = podOverKernel(vm, { loadApks: async () => ({}), mount: async () => { mounts++; } });
    const a = await pod.run('python3 x.py');
    expect(a.exitCode).toBe(127);
    expect(a.stderr).toContain('boom');
    await pod.run('python3 x.py');
    expect(mounts).toBe(1);
    expect(tries).toBe(2);
  });
});

describe('helpers', () => {
  test('wantsPython', () => {
    for (const c of ['python3 a.py', 'python -c 1', 'cd x && python3', 'pip install x', 'sh run.py']) expect(wantsPython(c)).toBe(true);
    for (const c of ['ls', 'echo pythonic', 'cat mypython.txt']) expect(wantsPython(c)).toBe(false);
  });
  test('exitOf', () => {
    expect(exitOf({ exitCode: 137, signal: null })).toBe(124);
    expect(exitOf({ exitCode: null, signal: 9 })).toBe(124);
    expect(exitOf({ exitCode: null, signal: 15 })).toBe(143);
    expect(exitOf({ exitCode: 2, signal: null })).toBe(2);
  });
  test('dq keeps a path plain inside double quotes and never an option', () => {
    expect(dq('/a"$b`\\')).toBe('/a\\"\\$b\\`\\\\');
    expect(dq('-x/a')).toBe('./-x/a');
  });
  test('memoryDisk reads across views and refuses writes', () => {
    const bytes = new Uint8Array(1024).map((_, i) => i & 255);
    const d = memoryDisk(bytes);
    const a = new Uint8Array(3), b = new Uint8Array(2);
    d.read(510, [a, b]);
    expect([...a, ...b]).toEqual([254, 255, 0, 1, 2]);
    expect(() => d.write(0, [a])).toThrow('read-only');
    expect(() => memoryDisk(new Uint8Array(100))).toThrow('512');
  });
  test('pickEngine wants JSPI for unkernel', () => {
    expect(pickEngine({})).toBe('v86');
    expect(pickEngine({ Suspending: function () {}, promising: () => {} })).toBe('unkernel');
  });
});
