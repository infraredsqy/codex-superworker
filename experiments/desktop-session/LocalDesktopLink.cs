// Windows-only lab transport. No TCP listener, logging of frames, or protocol rewriting.
using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Net.Http;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

public sealed class LocalDesktopLink : IDisposable {
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out uint pid);
    readonly string path, desktop;
    readonly CancellationTokenSource stop = new CancellationTokenSource();
    int active;
    public readonly string Name = "sw-local-" + Guid.NewGuid().ToString("N");
    // A //localhost/pipe path can report a redirector PID. URL parsing also
    // removes a plain /./ segment. Use the local Windows device namespace.
    public string DesktopUrl => @"ws+unix://localhost//.\pipe\" + Name + ":/rpc";
    public volatile string Stage = "waiting-for-peer";
    public volatile int PeerPid;
    public readonly ManualResetEventSlim Ready = new ManualResetEventSlim();
    public readonly ManualResetEventSlim PeerArrived = new ManualResetEventSlim();
    readonly TaskCompletionSource<bool> enabled = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public void EnableBackend() => enabled.TrySetResult(true);
    public bool Connected => Volatile.Read(ref active) > 0;
    public Task Listener { get; private set; }

    public LocalDesktopLink(string socket, string executable) {
        path = socket;
        desktop = executable;
        Listener = Listen();
    }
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
                PeerPid = (int)id;
                Stage = "peer-executable";
                using var peer = Process.GetProcessById((int)id);
                if (!String.Equals(peer.MainModule.FileName, desktop, StringComparison.OrdinalIgnoreCase)) return;
                // Wait for the normal launcher to approve and start the desktop first.
                Stage = "waiting-for-service";
                PeerArrived.Set();
                await enabled.Task.WaitAsync(cancel.Token);
                Stage = "service-connect";
                using var stream = await Connect(path, cancel.Token);
                var input = p.CopyToAsync(stream, cancel.Token);
                // Require a successful WS upgrade from the private server before reporting a link.
                Stage = "websocket-upgrade";
                var head = new byte[12];
                await stream.ReadExactlyAsync(head, cancel.Token);
                if (Encoding.ASCII.GetString(head) != "HTTP/1.1 101") return;
                await p.WriteAsync(head, cancel.Token);
                accepted = true;
                Interlocked.Increment(ref active);
                Stage = "connected";
                Ready.Set();
                await Task.WhenAny(input, stream.CopyToAsync(p, cancel.Token));
                Stage = "disconnected";
            } catch (Exception e) { Stage += "-" + e.GetType().Name; }
            finally {
                if (accepted) Interlocked.Decrement(ref active);
                cancel.Cancel();
            }
        }
    }
    public void Dispose() { stop.Cancel(); }

    public static ClientWebSocket Open(string socket) {
        using var timeout = new CancellationTokenSource(6000);
        using var handler = new SocketsHttpHandler { UseProxy=false };
        handler.ConnectCallback = (_,ct) => Connect(socket,ct);
        using var http = new HttpMessageInvoker(handler);
        var ws = new ClientWebSocket();
        ws.ConnectAsync(new Uri("ws://localhost/rpc"), http, timeout.Token).GetAwaiter().GetResult();
        return ws;
    }
    public static void Send(ClientWebSocket ws, string json) {
        using var timeout = new CancellationTokenSource(4000);
        ws.SendAsync(new ArraySegment<byte>(Encoding.UTF8.GetBytes(json)),
            WebSocketMessageType.Text,true,timeout.Token).GetAwaiter().GetResult();
    }
    public static string Receive(ClientWebSocket ws, int ms) {
        using var timeout = new CancellationTokenSource(ms);
        var buf = new ArraySegment<byte>(new byte[65536]);
        using var output = new MemoryStream();
        while (true) {
            var frame = ws.ReceiveAsync(buf,timeout.Token).GetAwaiter().GetResult();
            if (frame.MessageType != WebSocketMessageType.Text || output.Length + frame.Count > 16777216)
                throw new IOException("Unexpected WS frame");
            output.Write(buf.Array,0,frame.Count);
            if (frame.EndOfMessage) return Encoding.UTF8.GetString(output.ToArray());
        }
    }
}

// An externally closed lab console must not leave the test server running.
// The desktop itself never joins this job.
public sealed class ServerLifetime : IDisposable {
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
    readonly SafeFileHandle job=CreateJobObject(IntPtr.Zero,null);
    public ServerLifetime() {
        var limits = new Limits { Flags=0x2000 }; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if (job.IsInvalid || !SetInformationJobObject(job,9,ref limits,Marshal.SizeOf<Limits>()))
            throw new System.ComponentModel.Win32Exception();
    }
    public void Watch(Process server) {
        if (!AssignProcessToJobObject(job,server.Handle))
            throw new System.ComponentModel.Win32Exception();
    }
    public void Dispose() => job.Dispose();
}
