// Processes that keep a worktree folder from being deleted: dev servers and test runs an agent
// started, which outlive the agent once its pty is gone (their parent shell died, so they hang on
// as orphans). Windows refuses to delete a folder that is any process's current directory, and an
// orphan's command line is usually relative (`node --test server/a.test.js`), so it is found by its
// cwd, read from the process's PEB.
const path = require('path');
const { execFile } = require('child_process');

const norm = (p) => path.resolve(String(p)).replace(/[\\/]+$/, '').toLowerCase();
function insideDir(p, dir) {
  if (!p) return false;
  const a = norm(p), d = norm(dir);
  return a === d || a.startsWith(d + path.sep);
}

// procs: [{ pid, cwd, cmd, exe }] → pids that sit in dir or run something from it.
function pickHolders(procs, dir, selfPid) {
  const d = norm(dir);
  const mentions = (s) => !!s && s.replace(/\//g, '\\').toLowerCase().includes(d);
  return procs
    .filter(p => p.pid !== selfPid && (insideDir(p.cwd, dir) || insideDir(p.exe, dir) || mentions(p.cmd)))
    .map(p => p.pid);
}

const PS = String.raw`
Add-Type @"
using System; using System.Runtime.InteropServices; using System.Text;
public static class OvCwd {
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int c, byte[] info, int len, out int ret);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(int a, bool i, int pid);
  [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, int size, out IntPtr read);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  static IntPtr Ptr(IntPtr h, IntPtr at) { byte[] b = new byte[8]; IntPtr r; return ReadProcessMemory(h, at, b, 8, out r) ? (IntPtr)BitConverter.ToInt64(b, 0) : IntPtr.Zero; }
  public static string Get(int pid) {
    IntPtr h = OpenProcess(0x0410, false, pid); if (h == IntPtr.Zero) return null;
    try {
      byte[] pbi = new byte[48]; int n;
      if (NtQueryInformationProcess(h, 0, pbi, 48, out n) != 0) return null;
      IntPtr pp = Ptr(h, (IntPtr)BitConverter.ToInt64(pbi, 8) + 0x20); if (pp == IntPtr.Zero) return null;
      byte[] us = new byte[16]; IntPtr r;
      if (!ReadProcessMemory(h, pp + 0x38, us, 16, out r)) return null;
      byte[] s = new byte[BitConverter.ToUInt16(us, 0)];
      return ReadProcessMemory(h, (IntPtr)BitConverter.ToInt64(us, 8), s, s.Length, out r) ? Encoding.Unicode.GetString(s) : null;
    } finally { CloseHandle(h); }
  }
}
"@
Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; cwd = [OvCwd]::Get([int]$_.ProcessId); cmd = $_.CommandLine; exe = $_.ExecutablePath } } | ConvertTo-Json -Compress
`;

// ponytail: Windows only (Overlord's platform); elsewhere nothing is listed and fs.rm's retries stay the only help.
function listProcs() {
  if (process.platform !== 'win32') return Promise.resolve([]);
  return new Promise((resolve) => {
    // -EncodedCommand: `-Command -` reads stdin line by line and breaks the here-string.
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(PS, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: 30000, maxBuffer: 64 * 1024 * 1024 },
      (e, out) => { try { resolve(e ? [] : [].concat(JSON.parse(out))); } catch { resolve([]); } });
  });
}

function killTree(pid) {
  return new Promise((resolve) => execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 15000 }, () => resolve()));
}

// Stops every process holding dir, so the folder can go. Returns the pids it stopped.
async function releaseDir(dir) {
  const pids = pickHolders(await listProcs(), dir, process.pid);
  for (const pid of pids) await killTree(pid);
  return pids;
}

module.exports = { insideDir, pickHolders, listProcs, releaseDir };
