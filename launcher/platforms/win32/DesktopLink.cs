// Windows-only launcher helper, compiled at runtime by the launcher's platform adapter
// (pwsh Add-Type, same delivery path the desktop-session experiments validated).
//
// Adapted from experiments/desktop-session/LocalDesktopLink.cs + ServerLifetime.cs — the
// pipe URL device-namespace form, the client-PID + executable peer validation, the
// "HTTP/1.1 101" upgrade check and the kill-on-close job object are the proven parts and are
// kept byte-for-byte in spirit. Added for the delivered launcher: the first validated peer
// locks this launch (only that same PID may reconnect), and a line protocol over stdio
// (commands in: enable-backend / watch-service / watch-desktop / quit; events out) so the
// Node launcher can drive it as a subprocess. No TCP listener, no frame logging, no
// protocol rewriting. The desktop never joins the job; only the launch's own service does.
using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

public sealed class SwDesktopLink : IDisposable {
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out uint pid);
    readonly string path, peerExecutable;
    readonly CancellationTokenSource stop = new CancellationTokenSource();
    int active;
    readonly object identityLock = new object();
    int lockedPid;
    long lockedStart;
    public readonly string Name = "swd-" + Guid.NewGuid().ToString("N");
    // A //localhost/pipe path can report a redirector PID. URL parsing also removes a plain
    // /./ segment. Use the local Windows device namespace, exactly like the experiment.
    public string DesktopUrl => @"ws+unix://localhost//.\pipe\" + Name + ":/rpc";
    public volatile string Stage = "waiting-for-peer";
    public volatile int PeerPid;
    public readonly ManualResetEventSlim Ready = new ManualResetEventSlim();
    public readonly ManualResetEventSlim PeerArrived = new ManualResetEventSlim();
    readonly TaskCompletionSource<bool> enabled = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public bool Connected => Volatile.Read(ref active) > 0;
    public Task Listener { get; private set; }

    public SwDesktopLink(string socket, string peerExe) {
        path = socket;
        peerExecutable = peerExe;
    }

    public void Start() { Listener = Listen(); }
    public static void Emit(string line) => Console.WriteLine(line);

    static async ValueTask<Stream> Connect(string socket, CancellationToken ct) {
        var s = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
        try {
            await s.ConnectAsync(new UnixDomainSocketEndPoint(socket), ct);
            return new NetworkStream(s, true);
        } catch { s.Dispose(); throw; }
    }

    async Task Listen() {
        while (!stop.IsCancellationRequested) {
            var p = new NamedPipeServerStream(Name, PipeDirection.InOut, 8,
                PipeTransmissionMode.Byte, PipeOptions.CurrentUserOnly | PipeOptions.Asynchronous);
            try { await p.WaitForConnectionAsync(stop.Token); }
            catch { p.Dispose(); throw; }
            _ = Relay(p);
        }
    }

    async Task Relay(NamedPipeServerStream p) {
        using (p)
        using (var cancel = CancellationTokenSource.CreateLinkedTokenSource(stop.Token)) {
            bool accepted = false;
            try {
                Stage = "peer-pid";
                if (!GetNamedPipeClientProcessId(p.SafePipeHandle, out uint id)) return;
                int pid = (int)id;
                Stage = "peer-executable";
                using var peer = Process.GetProcessById(pid);
                string exe = peer.MainModule?.FileName ?? "";
                long started = peer.StartTime.ToFileTimeUtc();
                // The pipe belongs to one process incarnation, even if Windows recycles a PID.
                lock (identityLock) {
                    if (peer.HasExited || !String.Equals(exe, peerExecutable, StringComparison.OrdinalIgnoreCase)
                        || (lockedPid != 0 && (lockedPid != pid || lockedStart != started))) {
                        Stage = "peer-rejected";
                        Emit("peer-rejected " + pid + " " + exe);
                        return;
                    }
                    lockedPid = pid;
                    lockedStart = started;
                }
                PeerPid = pid;
                Stage = "waiting-for-service";
                PeerArrived.Set();
                Emit("peer " + pid + " " + started + " " + exe);
                // Wait for the launcher to confirm the service identity before opening the relay.
                await enabled.Task.WaitAsync(cancel.Token);
                Stage = "service-connect";
                using var stream = await Connect(path, cancel.Token);
                var input = p.CopyToAsync(stream, cancel.Token);
                // Require a successful WS upgrade from the private service before reporting a link.
                Stage = "websocket-upgrade";
                var head = new byte[12];
                await stream.ReadExactlyAsync(head, cancel.Token);
                if (Encoding.ASCII.GetString(head) != "HTTP/1.1 101") {
                    Stage = "upgrade-refused";
                    Emit("stage " + Stage);
                    return;
                }
                await p.WriteAsync(head, cancel.Token);
                accepted = true;
                lock (enabled) {
                    if (++active == 1) Emit("connected " + pid);
                }
                Stage = "connected";
                Ready.Set();
                await Task.WhenAny(input, stream.CopyToAsync(p, cancel.Token));
                Stage = "disconnected";
            } catch (Exception e) {
                Stage += "-" + e.GetType().Name;
                // Diagnostics only: the exception message names the failing argument. No frames.
                if (!stop.IsCancellationRequested) Emit("stage " + Stage + " " + e.Message);
            } finally {
                if (accepted) {
                    lock (enabled) {
                        if (--active == 0) Emit("disconnected " + PeerPid);
                    }
                }
                cancel.Cancel();
            }
        }
    }

    public void EnableBackend() => enabled.TrySetResult(true);
    public void Dispose() { stop.Cancel(); }
}

// Kill-on-close job over this launch's own service: the launcher or this helper dying hard
// still retires the service. The desktop itself never joins the job.
public sealed class SwServiceJob : IDisposable {
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern SafeFileHandle CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetInformationJobObject(SafeFileHandle h, int info, ref Limits data, int size);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool AssignProcessToJobObject(SafeFileHandle h, IntPtr process);
    [StructLayout(LayoutKind.Sequential)]
    struct Limits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ProcessLimit;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    readonly SafeFileHandle job = CreateJobObject(IntPtr.Zero, null);
    public bool Assigned { get; private set; }
    public void Watch(int pid) {
        var limits = new Limits { Flags = 0x2000 }; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if (job.IsInvalid || !SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf<Limits>()))
            throw new System.ComponentModel.Win32Exception();
        using var p = Process.GetProcessById(pid);
        if (!AssignProcessToJobObject(job, p.Handle))
            throw new System.ComponentModel.Win32Exception();
        Assigned = true;
    }
    public void Dispose() => job.Dispose();
}

// Exit notification by process handle wait: window close, tray, or a dropped connection are
// not exits. A missing PID is an immediate exit event, never a silent pass.
public sealed class SwProcessWatch {
    public static void Watch(int pid, long started, string label) {
        _ = Task.Run(async () => {
            try {
                using var p = Process.GetProcessById(pid);
                // Pin the handle before checking creation time so PID reuse cannot extend a launch.
                _ = p.Handle;
                if (!p.HasExited && p.StartTime.ToFileTimeUtc() == started) await p.WaitForExitAsync();
            } catch { /* already gone between spawn and watch */ }
            Console.WriteLine(label + "-exited " + pid);
        });
    }
}
