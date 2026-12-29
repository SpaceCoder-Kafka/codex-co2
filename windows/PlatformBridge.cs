using System.ComponentModel;
using System.Diagnostics;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;

namespace CodexCo2;

// A narrow native boundary for the packaged Node service. It never reads an
// authentication file, conversation body, settings, or the real SQLite index.
// Security checks inspect Windows metadata only. No alternate Codex runtime is
// started when the existing official Desktop interface is unavailable.
internal static class PlatformBridge
{
    private const string DesktopPipe = @"\\.\pipe\codex-ipc";
    private const string DesktopPackageFamily = "OpenAI.Codex_2p2nqsd0c76g0";
    private const int InsufficientBuffer = 122;
    private const uint OwnerSecurity = 0x1, DaclSecurity = 0x4;
    private const uint ProtectedDaclSecurity = 0x80000000;
    private const uint ReadControl = 0x20000, TokenQuery = 0x8;
    private const string AdministratorsSid = "S-1-5-32-544";
    private const int GenericRead = unchecked((int)0x80000000);
    private const int DesktopSandboxRead = (int)(FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize);
    // Identify-only SQOS is set at open time, before the server is verified.
    // A hostile process occupying the fixed name must not impersonate this
    // client (especially an elevated manager) during the authentication check.
    private const uint PipeClientFlags = 0x40000000 | 0x00100000 | 0x00010000;
    private static string CurrentSid => WindowsIdentity.GetCurrent().User?.Value
        ?? throw new InvalidOperationException("Windows user SID unavailable");

    internal static int? Run(string[] args)
    {
        if (args.Length == 0 || args[0] != "--co2-platform") return null;
        try
        {
            if (!OperatingSystem.IsWindowsVersionAtLeast(10)) throw new InvalidOperationException("Windows 10 is required");
            if (args.Length < 2) throw new ArgumentException("Missing platform command");
            switch (args[1])
            {
                case "desktop-ipc" when args.Length == 2:
                    return RunDesktopPipe() ? 0 : 2;
                case "desktop-package" when args.Length == 3 && args[2] is "installed" or "running":
                    FindDesktopPackage(requireRunning: args[2] == "running"); return 0;
                case "claude-resume" when args.Length == 4:
                    ResumeClaude(args[2], args[3]); WriteJson(new { ok = true }); return 0;
                case "api-certificate" when args.Length == 3:
                    // The parent reads this once over its private stdout pipe.
                    var (cert, key) = Policy.CreateApiCertificate(args[2]);
                    WriteJson(new { ok = true, cert, key }); return 0;
                case "check-path" when args.Length == 4:
                    CheckPath(args[2], args[3]); WriteJson(new { ok = true }); return 0;
                case "secure-directory" when args.Length == 3:
                    SecureDirectory(args[2]); WriteJson(new { ok = true }); return 0;
                case "create-private-directory" when args.Length == 3:
                    CreatePrivateDirectory(args[2]); WriteJson(new { ok = true }); return 0;
                case "process-identity" when args.Length == 3:
                    if (!int.TryParse(args[2], out int pid) || pid <= 1) throw new ArgumentException("Invalid PID");
                    WriteJson(new { ok = true, identity = ProcessIdentity(pid) }); return 0;
                case "retire-stale-lease" when args.Length == 3:
                    RetireStaleLease(args[2]); WriteJson(new { ok = true }); return 0;
                case "security-self-test" when args.Length == 2:
                    SecuritySelfTest(); return 0;
                case "write-private-file" when args.Length == 3:
                    WritePrivateFile(args[2], ReadPrivateInput()); WriteJson(new { ok = true }); return 0;
                default: throw new ArgumentException("Unsupported platform command");
            }
        }
        catch
        {
            // Do not leak private filenames, process paths, SID values or
            // protocol bytes into the parent service's logs or the web UI.
            if (args.Length > 1 && args[1] != "desktop-ipc") WriteJson(new { ok = false });
            return 1;
        }
    }

    private static void WriteJson(object value) => Console.Out.WriteLine(JsonSerializer.Serialize(value));

    private static void FindDesktopPackage(bool requireRunning)
    {
        var packages = DesktopPackagePaths();
        if (packages.Count == 0)
        {
            WriteJson(new { ok = true, status = "missing" });
            return;
        }
        if (requireRunning || packages.Count > 1)
        {
            var running = packages.Where(HasRunningDesktop).ToArray();
            if (running.Length != 1)
            {
                WriteJson(new { ok = true, status = running.Length == 0 && requireRunning ? "not-running" : "ambiguous" });
                return;
            }
            packages = running;
        }
        WriteJson(new { ok = true, status = "found", root = packages[0] });
    }

    private static IReadOnlyList<string> DesktopPackagePaths()
    {
        uint count = 0, length = 0;
        int result = GetPackagesByPackageFamily(DesktopPackageFamily, ref count, null, ref length, IntPtr.Zero);
        if (result == 0 && count == 0) return Array.Empty<string>();
        if (result != InsufficientBuffer || count is 0 or > 128 || length is 0 or > 32768)
            throw new InvalidOperationException("Unable to enumerate official Desktop packages");
        var names = new IntPtr[count];
        IntPtr buffer = Marshal.AllocHGlobal(checked((int)length * sizeof(char)));
        try
        {
            result = GetPackagesByPackageFamily(DesktopPackageFamily, ref count, names, ref length, buffer);
            if (result != 0) throw new Win32Exception(result);
            var roots = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < count; i++)
            {
                var fullName = Marshal.PtrToStringUni(names[i]);
                if (string.IsNullOrEmpty(fullName)) continue;
                var packagePath = new StringBuilder(32768);
                uint capacity = (uint)packagePath.Capacity;
                if (GetPackagePathByFullName(fullName, ref capacity, packagePath) != 0) continue;
                string root = packagePath.ToString();
                if (Path.IsPathFullyQualified(root) &&
                    (File.Exists(Path.Combine(root, "app", "resources", "codex.exe")) ||
                     File.Exists(Path.Combine(root, "resources", "codex.exe")))) roots.Add(root);
            }
            return roots.ToArray();
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    private static bool HasRunningDesktop(string root)
    {
        using var current = Process.GetCurrentProcess();
        int session = current.SessionId;
        string user = CurrentSid;
        foreach (string name in new[] { "Codex", "ChatGPT" })
        {
            var candidates = Process.GetProcessesByName(name);
            try
            {
                foreach (var candidate in candidates)
                {
                    try
                    {
                        if (candidate.SessionId != session) continue;
                        using var process = OpenProcess(0x1000, false, (uint)candidate.Id);
                        if (process.IsInvalid) continue;
                        string image = ProcessImagePath(process);
                        string executable = name + ".exe";
                        if ((string.Equals(image, Path.Combine(root, "app", executable), StringComparison.OrdinalIgnoreCase) ||
                             string.Equals(image, Path.Combine(root, executable), StringComparison.OrdinalIgnoreCase)) &&
                            ProcessSid(process) == user) return true;
                    }
                    catch (Win32Exception) { }
                    catch (InvalidOperationException) { }
                }
            }
            finally { foreach (var candidate in candidates) candidate.Dispose(); }
        }
        return false;
    }

    private static void RejectReparsePoints(string input)
    {
        if (!Path.IsPathFullyQualified(input)) throw new ArgumentException("Absolute path required");
        string fullPath = Path.GetFullPath(input);
        if (fullPath.StartsWith(@"\\", StringComparison.Ordinal)) throw new ArgumentException("Local drive paths required");
        string? cursor = fullPath;
        while (!string.IsNullOrEmpty(cursor))
        {
            try
            {
                if ((File.GetAttributes(cursor) & FileAttributes.ReparsePoint) != 0)
                    throw new InvalidOperationException("Reparse points are not allowed");
            }
            catch (FileNotFoundException) { }
            catch (DirectoryNotFoundException) { }
            cursor = Path.GetDirectoryName(cursor);
        }
    }

    // Claude --desktop requires a real console. Do not inherit the helper's
    // stdin/stdout pipes or give the CLI a prompt, script or arbitrary flags.
    private static void ResumeClaude(string cli, string session)
    {
        string cwd = Environment.CurrentDirectory;
        if (!Path.IsPathFullyQualified(cli) || !Path.GetFileName(cli).Equals("claude.exe", StringComparison.OrdinalIgnoreCase)
            || cli.Contains('"') || !File.Exists(cli) || !Guid.TryParseExact(session, "D", out var id)
            || !Guid.TryParseExact(Path.GetFileName(cwd), "D", out _)
            || Path.GetFileName(Path.GetDirectoryName(cwd)) != "imported-projects") throw new ArgumentException();
        CheckPath(cwd, "private-directory");
        const uint NewConsole = 0x10, UseShowWindow = 0x01;
        var startup = new StartupInfo { Size = Marshal.SizeOf<StartupInfo>(), Flags = UseShowWindow, ShowWindow = 0 };
        var command = new StringBuilder($"\"{cli}\" --desktop --resume {id:D}");
        if (!CreateProcess(cli, command, IntPtr.Zero, IntPtr.Zero, false, NewConsole,
            IntPtr.Zero, cwd, ref startup, out var created)) throw new Win32Exception(Marshal.GetLastWin32Error());
        using var process = new SafeProcessHandle(created.Process, true);
        using var thread = new SafeWaitHandle(created.Thread, true);
        if (WaitForSingleObject(process, 12000) != 0)
        {
            TerminateProcess(process, 1);
            throw new TimeoutException();
        }
        if (!GetExitCodeProcess(process, out uint exitCode) || exitCode != 0) throw new IOException();
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
        public ushort ShowWindow, ReservedSize;
        public IntPtr ReservedData, StandardInput, StandardOutput, StandardError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation
    {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }

    [DllImport("kernel32.dll", EntryPoint = "CreateProcessW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(string application, StringBuilder command, IntPtr processAttributes,
        IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string directory,
        ref StartupInfo startup, out ProcessInformation information);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(SafeProcessHandle process, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(SafeProcessHandle process, out uint code);

    private static void CheckPath(string path, string kind)
    {
        RejectReparsePoints(path);
        var attributes = File.GetAttributes(path);
        bool directory = (attributes & FileAttributes.Directory) != 0;
        bool expectedDirectory = kind switch
        {
            "private-file" or "desktop-index-file" => false,
            "private-directory" or "desktop-index-directory" => true,
            _ => throw new ArgumentException("Invalid path check")
        };
        if (expectedDirectory != directory) throw new InvalidOperationException("Unexpected path type");
        bool desktopIndex = kind is "desktop-index-file" or "desktop-index-directory";
        uint error = GetNamedSecurityInfo(path, 1, OwnerSecurity | DaclSecurity,
            out _, out _, out _, out _, out var descriptor);
        if (error != 0) throw new Win32Exception((int)error);
        try { CheckDescriptor(descriptor, CurrentSid, desktopIndex); }
        finally { LocalFree(descriptor); }
    }

    private static void CheckDescriptor(IntPtr descriptor, string user, bool desktopIndex = false, bool allowAdministratorOwner = false)
    {
        uint size = GetSecurityDescriptorLength(descriptor);
        if (size == 0 || size > 1024 * 1024) throw new InvalidOperationException("Invalid security descriptor");
        var bytes = new byte[size]; Marshal.Copy(descriptor, bytes, 0, bytes.Length);
        CheckDescriptor(new RawSecurityDescriptor(bytes, 0), user, desktopIndex,
            desktopIndex ? LocalCodexSandboxGroup() : null, allowAdministratorOwner);
    }

    private static string? LocalCodexSandboxGroup()
    {
        try
        {
            return new NTAccount(Environment.MachineName, "CodexSandboxUsers")
                .Translate(typeof(SecurityIdentifier)).Value;
        }
        catch (IdentityNotMappedException) { return null; }
    }

    private static void CheckDescriptor(RawSecurityDescriptor security, string user, bool desktopIndex,
        string? sandboxGroup = null, bool allowAdministratorOwner = false)
    {
        // Desktop's SQLite index can be created with the local Administrators
        // group as owner even when this user is the only non-system reader.
        bool administratorOwned = (desktopIndex || allowAdministratorOwner) && security.Owner?.Value == AdministratorsSid;
        if ((security.Owner?.Value != user && !administratorOwned) || security.DiscretionaryAcl == null ||
            !security.ControlFlags.HasFlag(ControlFlags.DiscretionaryAclPresent))
            throw new InvalidOperationException("Local object is not privately owned");
        var allowed = new HashSet<string>(StringComparer.Ordinal)
            { user, "S-1-5-18", AdministratorsSid };
        bool userCanRead = false;
        foreach (GenericAce ace in security.DiscretionaryAcl)
        {
            if (ace is not QualifiedAce qualified) throw new InvalidOperationException("Unsupported local ACL");
            if (qualified.AceQualifier == AceQualifier.AccessDenied) continue;
            if (qualified.AceQualifier != AceQualifier.AccessAllowed || qualified.IsCallback)
                throw new InvalidOperationException("Local object permits another user");
            string sid = qualified.SecurityIdentifier.Value;
            // The official Windows sandbox adds read/traverse rights to its
            // local group. Accept that existing grant only for the index.
            bool sandboxRead = desktopIndex && sid == sandboxGroup && (qualified.AccessMask & ~DesktopSandboxRead) == 0;
            if (qualified.AccessMask != 0 && !allowed.Contains(sid) && !sandboxRead)
                throw new InvalidOperationException("Local object permits another user");
            if (sid == user && !ace.AceFlags.HasFlag(AceFlags.InheritOnly) &&
                (qualified.AccessMask & (GenericRead | (int)FileSystemRights.ReadData)) != 0)
                userCanRead = true;
        }
        if (administratorOwned && !userCanRead)
            throw new InvalidOperationException("Local object does not allow this Windows user to read it");
    }

    internal static void SecureDirectory(string path)
    {
        RejectReparsePoints(path);
        CreatePrivateDirectories(path);
        RejectReparsePoints(path);
        // Existing directories are never taken over, including directories
        // owned by the Administrators group under an elevated token.
        uint ownerError = GetNamedSecurityInfo(path, 1, OwnerSecurity, out var owner, out _, out _, out _, out var oldDescriptor);
        if (ownerError != 0) throw new Win32Exception((int)ownerError);
        try { if (new SecurityIdentifier(owner).Value != CurrentSid) throw new InvalidOperationException("Unexpected directory owner"); }
        finally { LocalFree(oldDescriptor); }
        // Protected DACL; all new runtime files inherit only this user and
        // SYSTEM. Administrators can still exercise normal OS ownership rights.
        var descriptor = new RawSecurityDescriptor($"O:{CurrentSid}D:P(A;OICI;FA;;;{CurrentSid})(A;OICI;FA;;;SY)");
        var dacl = descriptor.DiscretionaryAcl ?? throw new InvalidOperationException("Missing DACL");
        var acl = new byte[dacl.BinaryLength]; dacl.GetBinaryForm(acl, 0);
        var pinned = GCHandle.Alloc(acl, GCHandleType.Pinned);
        try
        {
            uint error = SetNamedSecurityInfo(path, 1, DaclSecurity | ProtectedDaclSecurity,
                IntPtr.Zero, IntPtr.Zero, pinned.AddrOfPinnedObject(), IntPtr.Zero);
            if (error != 0) throw new Win32Exception((int)error);
        }
        finally { pinned.Free(); }
        CheckPath(path, "private-directory");
    }

    private static void CreatePrivateDirectories(string path)
    {
        RejectReparsePoints(path);
        if (Directory.Exists(path)) return;
        string parent = Path.GetDirectoryName(path) ?? throw new ArgumentException("Cannot create drive root");
        if (!Directory.Exists(parent)) CreatePrivateDirectories(parent);
        RejectReparsePoints(path);
        // A concurrent creator is checked without changing its owner.
        if (!CreateOwnedDirectory(path)) CheckPath(path, "private-directory");
    }

    private static void CreatePrivateDirectory(string path)
    {
        RejectReparsePoints(path);
        CheckPath(Path.GetDirectoryName(path) ?? throw new ArgumentException("Missing private directory"), "private-directory");
        if (!CreateOwnedDirectory(path)) throw new IOException("Private directory already exists");
    }

    private static bool CreateOwnedDirectory(string path)
    {
        // A null creation security descriptor inherits the elevated token's
        // default owner (often Administrators). Supply owner + protected ACL
        // atomically, before any runtime file can be written into the folder.
        var descriptor = new RawSecurityDescriptor($"O:{CurrentSid}D:P(A;OICI;FA;;;{CurrentSid})(A;OICI;FA;;;SY)");
        var bytes = new byte[descriptor.BinaryLength]; descriptor.GetBinaryForm(bytes, 0);
        var pinned = GCHandle.Alloc(bytes, GCHandleType.Pinned);
        try
        {
            var attributes = new SecurityAttributes { Length = Marshal.SizeOf<SecurityAttributes>(), Descriptor = pinned.AddrOfPinnedObject() };
            if (CreateDirectory(path, ref attributes)) return true;
            int error = Marshal.GetLastWin32Error();
            if (error != 183) throw new Win32Exception(error); // ERROR_ALREADY_EXISTS
            return false;
        }
        finally { pinned.Free(); }
    }

    private static string ProcessIdentity(int pid)
    {
        using var process = OpenProcess(0x1000, false, (uint)pid);
        if (process.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
        return ProcessIdentity(pid, process);
    }

    private static string ProcessIdentity(int pid, SafeProcessHandle process)
    {
        if (ProcessSid(process) != CurrentSid) throw new InvalidOperationException("Different process user");
        if (!GetProcessTimes(process, out var created, out _, out _, out _)) throw new Win32Exception(Marshal.GetLastWin32Error());
        return $"{pid}:{created}:{ProcessImagePath(process)}";
    }

    private static string ProcessImagePath(SafeProcessHandle process)
    {
        var name = new StringBuilder(32768); uint length = (uint)name.Capacity;
        if (!QueryFullProcessImageName(process, 0, name, ref length)) throw new Win32Exception(Marshal.GetLastWin32Error());
        return name.ToString();
    }

    private static void RetireStaleLease(string file)
    {
        if (Path.GetFileName(file) is not ("lifecycle.lock" or "sharing.lock" or "relay.lock" or "background.lock"))
            throw new ArgumentException("Unexpected service lease");
        string directory = Path.GetDirectoryName(file) ?? throw new ArgumentException("Missing runtime directory");
        if (Path.GetFileName(directory) != ".coop") throw new ArgumentException("Unexpected runtime directory");
        CheckPath(directory, "private-directory");
        RejectReparsePoints(file);
        // A running Node owner keeps its writable handle open. Open the old
        // file with no sharing and delete by that exact handle, eliminating a
        // pathname check/unlink race against a replacement or another starter.
        const uint delete = 0x10000, openExisting = 3, openReparsePoint = 0x00200000;
        using var handle = OpenExistingFile(file, 0x80000000u | ReadControl | delete, 0, IntPtr.Zero, openExisting, openReparsePoint, IntPtr.Zero);
        if (handle.IsInvalid)
        {
            int error = Marshal.GetLastWin32Error();
            if (error == 2) return; // The graceful owner may have removed the file.
            throw new Win32Exception(error);
        }
        if (!GetFileInformationByHandle(handle, out var info)) throw new Win32Exception(Marshal.GetLastWin32Error());
        if ((info.Attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0
            || info.Links != 1 || info.SizeHigh != 0 || info.SizeLow is < 1 or > 16384)
            throw new InvalidOperationException("Unsafe lease file");
        uint aclError = GetSecurityInfo(handle.DangerousGetHandle(), 1, OwnerSecurity | DaclSecurity,
            out _, out _, out _, out _, out var descriptor);
        if (aclError != 0) throw new Win32Exception((int)aclError);
        // Elevated Node's default owner can be Administrators. The directory
        // and this handle still require the current user's private ACL.
        try { CheckDescriptor(descriptor, CurrentSid, allowAdministratorOwner: true); }
        finally { LocalFree(descriptor); }
        using var stream = new FileStream(handle, FileAccess.Read);
        var bytes = new byte[info.SizeLow];
        stream.ReadExactly(bytes);
        using var document = JsonDocument.Parse(bytes);
        var value = document.RootElement;
        string? fingerprint = null;
        if (value.ValueKind == JsonValueKind.Object)
        {
            if (value.TryGetProperty("fingerprint", out var digest) && digest.ValueKind == JsonValueKind.String)
                fingerprint = digest.GetString();
            if (!value.TryGetProperty("pid", out var pidValue)) throw new InvalidOperationException("Unknown lease");
            value = pidValue;
        }
        if (value.ValueKind != JsonValueKind.Number || !value.TryGetInt32(out int pid) || pid <= 1
            || !CanRetireLease(pid, fingerprint)) throw new InvalidOperationException("Live or unidentified lease");
        byte remove = 1;
        if (!SetFileInformationByHandle(handle, 4, ref remove, 1)) throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    private static bool CanRetireLease(int pid, string? fingerprint)
    {
        const uint synchronize = 0x00100000, queryLimitedInformation = 0x1000;
        using var process = OpenProcess(synchronize | queryLimitedInformation, false, (uint)pid);
        if (process.IsInvalid) return Marshal.GetLastWin32Error() == 87; // No process with this PID.
        const uint signaled = 0, stillRunning = 258;
        uint state = WaitForSingleObject(process, 0);
        if (state == signaled) return true;
        if (state != stillRunning || fingerprint?.Length != 64 || !fingerprint.All(Uri.IsHexDigit)) return false;
        var current = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(ProcessIdentity(pid, process))));
        return !string.Equals(current, fingerprint, StringComparison.OrdinalIgnoreCase);
    }

    private static byte[] ReadPrivateInput()
    {
        using var input = Console.OpenStandardInput(); using var output = new MemoryStream();
        var buffer = new byte[65536]; int count;
        while ((count = input.Read(buffer, 0, buffer.Length)) > 0)
        {
            if (output.Length + count > 32 * 1024 * 1024) throw new InvalidOperationException("Private input is too large");
            output.Write(buffer, 0, count);
        }
        return output.ToArray();
    }

    internal static void WritePrivateFile(string path, byte[] contents)
    {
        if (contents.Length > 32 * 1024 * 1024) throw new InvalidOperationException("Private input is too large");
        RejectReparsePoints(path);
        CheckPath(Path.GetDirectoryName(path) ?? throw new ArgumentException("Missing private directory"), "private-directory");
        var descriptor = new RawSecurityDescriptor($"O:{CurrentSid}D:P(A;;FA;;;{CurrentSid})(A;;FA;;;SY)");
        var bytes = new byte[descriptor.BinaryLength]; descriptor.GetBinaryForm(bytes, 0);
        var pinned = GCHandle.Alloc(bytes, GCHandleType.Pinned);
        try
        {
            var attributes = new SecurityAttributes { Length = Marshal.SizeOf<SecurityAttributes>(), Descriptor = pinned.AddrOfPinnedObject() };
            using var handle = CreatePrivateFile(path, 0x40000000, 0, ref attributes, 1, 0x80, IntPtr.Zero);
            if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
            using var stream = new FileStream(handle, FileAccess.Write);
            stream.Write(contents); stream.Flush(true);
        }
        finally { pinned.Free(); }
    }

    private static string ProcessSid(SafeProcessHandle process)
    {
        if (!OpenProcessToken(process, TokenQuery, out var token)) throw new Win32Exception(Marshal.GetLastWin32Error());
        using (token)
        {
            GetTokenInformation(token, 1, IntPtr.Zero, 0, out uint size);
            if (size == 0 || size > 65536) throw new InvalidOperationException("Invalid process token");
            IntPtr data = Marshal.AllocHGlobal((int)size);
            try
            {
                if (!GetTokenInformation(token, 1, data, size, out _)) throw new Win32Exception(Marshal.GetLastWin32Error());
                return new SecurityIdentifier(Marshal.ReadIntPtr(data)).Value;
            }
            finally { Marshal.FreeHGlobal(data); }
        }
    }

    private static bool RunDesktopPipe()
    {
        // Open precisely the official endpoint established from the Desktop's
        // bundled platform code. No caller-selected pipe or alternate backend.
        SafePipeHandle? handle = null;
        long deadline = Environment.TickCount64 + 10000;
        long missingDeadline = Environment.TickCount64 + 2000;
        bool sawBusyPipe = false;
        while (Environment.TickCount64 < deadline)
        {
            handle = CreateFile(DesktopPipe, 0xC0000000 | ReadControl, 0, IntPtr.Zero, 3, PipeClientFlags, IntPtr.Zero);
            if (!handle.IsInvalid) break;
            int error = Marshal.GetLastWin32Error(); handle.Dispose(); handle = null;
            if (error != 231 && error != 2) throw new Win32Exception(error);
            sawBusyPipe |= error == 231;
            // Only a missing endpoint permits the independent Desktop plugin
            // transport. A busy endpoint or rejected pipe identity never does.
            if (!sawBusyPipe && error == 2 && Environment.TickCount64 >= missingDeadline) return false;
            Thread.Sleep(100);
        }
        if (handle == null || handle.IsInvalid) throw new InvalidOperationException("Official Desktop pipe unavailable");
        using (handle)
        {
            VerifyConnectedPipe(handle);
            using var pipe = new NamedPipeClientStream(PipeDirection.InOut, true, true, handle);
            using var input = Console.OpenStandardInput(); using var output = Console.OpenStandardOutput();
            Console.Error.Write("CO2_IPC_READY\n"); Console.Error.Flush();
            using var cancel = new CancellationTokenSource();
            var upload = input.CopyToAsync(pipe, cancel.Token);
            var download = pipe.CopyToAsync(output, cancel.Token);
            Task.WhenAny(upload, download).GetAwaiter().GetResult();
            cancel.Cancel();
            // Closing this client handle affects neither Desktop nor other
            // clients. Parent-stdin EOF ends the proxy and its attachment.
        }
        return true;
    }

    private static void VerifyConnectedPipe(SafePipeHandle handle)
    {
        if (!GetNamedPipeServerProcessId(handle, out uint pid) || pid <= 1) throw new Win32Exception(Marshal.GetLastWin32Error());
        using var server = OpenProcess(0x1000, false, pid);
        if (server.IsInvalid || ProcessSid(server) != CurrentSid) throw new InvalidOperationException("Desktop is not running as this Windows user");
        uint error = GetSecurityInfo(handle.DangerousGetHandle(), 1, OwnerSecurity | DaclSecurity,
            out _, out _, out _, out _, out var descriptor);
        if (error != 0) throw new Win32Exception((int)error);
        try { CheckDescriptor(descriptor, CurrentSid); }
        finally { LocalFree(descriptor); }
    }

    private static void CheckDesktopIndexSecurity()
    {
        const string user = "S-1-5-21-1-2-3-1001";
        const string sandbox = "S-1-5-21-1-2-3-1003";
        string userRead = $"(A;;FR;;;{user})";
        string index = $"O:BAD:P{userRead}(A;;FA;;;SY)";
        CheckDescriptor(new RawSecurityDescriptor(index), user, desktopIndex: true);
        Reject(index, desktopIndex: false);
        Reject("O:BAD:P(A;;FA;;;SY)", desktopIndex: true);
        Reject(index + "(A;;FR;;;WD)", desktopIndex: true);
        Reject($"O:BAD:P(A;OIIO;FR;;;{user})", desktopIndex: true);
        Reject($"O:S-1-5-21-1-2-3-1002D:P{userRead}", desktopIndex: true);
        string sandboxIndex = index + $"(A;OICI;0x{DesktopSandboxRead:X};;;{sandbox})";
        CheckDescriptor(new RawSecurityDescriptor(sandboxIndex), user, desktopIndex: true, sandbox);
        Reject(sandboxIndex, desktopIndex: false, sandbox);
        Reject(sandboxIndex, desktopIndex: true);
        Reject(index + $"(A;;FW;;;{sandbox})", desktopIndex: true, sandbox);

        static void Reject(string sddl, bool desktopIndex, string? sandboxGroup = null)
        {
            try { CheckDescriptor(new RawSecurityDescriptor(sddl), user, desktopIndex, sandboxGroup); }
            catch (InvalidOperationException) { return; }
            throw new InvalidOperationException("Unsafe security descriptor accepted");
        }
    }

    private static void CheckStaleLeaseRecovery(string root)
    {
        string directory = Path.Combine(root, ".coop"), lease = Path.Combine(directory, "sharing.lock");
        SecureDirectory(directory);
        using var exited = Process.Start(new ProcessStartInfo(Environment.ProcessPath!) {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true,
            ArgumentList = { "--co2-platform", "process-identity", Environment.ProcessId.ToString() }
        }) ?? throw new InvalidOperationException("Cannot launch synthetic process");
        if (!exited.WaitForExit(5000) || exited.ExitCode != 0) throw new InvalidOperationException("Synthetic process did not exit");
        var dead = JsonSerializer.SerializeToUtf8Bytes(new { pid = exited.Id });
        WritePrivateFile(lease, dead);
        using (var held = File.Open(lease, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            RejectRetirement(lease);
        RetireStaleLease(lease);
        if (File.Exists(lease)) throw new InvalidOperationException("Stale lease survived recovery");
        RetireStaleLease(lease); // The old owner can remove the file first.

        var current = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(ProcessIdentity(Environment.ProcessId))));
        WritePrivateFile(lease, JsonSerializer.SerializeToUtf8Bytes(new { pid = Environment.ProcessId, fingerprint = current }));
        RejectRetirement(lease);
        File.Delete(lease);
        WritePrivateFile(lease, Encoding.UTF8.GetBytes("{}"));
        RejectRetirement(lease);

        static void RejectRetirement(string path)
        {
            try { RetireStaleLease(path); }
            catch (Exception error) when (error is Win32Exception or InvalidOperationException)
            {
                if (File.Exists(path)) return;
            }
            throw new InvalidOperationException("An active or unrecognized lease was retired");
        }
    }

    // CI exercises the actual OS ACL/token/pipe code using disposable synthetic
    // objects only. This command never opens the official pipe or user index.
    private static void SecuritySelfTest()
    {
        string root = Path.Combine(Path.GetTempPath(), "co2-native-security-" + Guid.NewGuid().ToString("N"));
        try
        {
            SecureDirectory(root);
            string file = Path.Combine(root, "synthetic.txt"); WritePrivateFile(file, System.Text.Encoding.UTF8.GetBytes("synthetic fixture"));
            CheckPath(file, "private-file");
            CheckPath(file, "desktop-index-file");
            CheckDesktopIndexSecurity();
            CheckStaleLeaseRecovery(root);
            var broad = new RawSecurityDescriptor($"O:{CurrentSid}D:P(A;;FA;;;{CurrentSid})(A;;FR;;;WD)");
            var acl = new byte[broad.DiscretionaryAcl!.BinaryLength]; broad.DiscretionaryAcl.GetBinaryForm(acl, 0);
            var pinned = GCHandle.Alloc(acl, GCHandleType.Pinned);
            try
            {
                uint error = SetNamedSecurityInfo(file, 1, DaclSecurity | ProtectedDaclSecurity,
                    IntPtr.Zero, IntPtr.Zero, pinned.AddrOfPinnedObject(), IntPtr.Zero);
                if (error != 0) throw new Win32Exception((int)error);
            }
            finally { pinned.Free(); }
            bool broadRejected = false;
            try { CheckPath(file, "private-file"); } catch { broadRejected = true; }
            if (!broadRejected) throw new InvalidOperationException("Broad ACL accepted");

            string pipeName = "co2-synthetic-" + Guid.NewGuid().ToString("N");
            // Windows' default pipe DACL can grant broad read access. Our
            // synthetic accepted endpoint explicitly has the same private ACL
            // that production verification requires; do not weaken that check
            // to make a permissive default endpoint pass.
            var pipeSecurity = new RawSecurityDescriptor($"O:{CurrentSid}D:P(A;;FA;;;{CurrentSid})(A;;FA;;;SY)");
            var pipeDescriptor = new byte[pipeSecurity.BinaryLength]; pipeSecurity.GetBinaryForm(pipeDescriptor, 0);
            var pipePinned = GCHandle.Alloc(pipeDescriptor, GCHandleType.Pinned);
            SafePipeHandle serverHandle;
            try
            {
                var attributes = new SecurityAttributes { Length = Marshal.SizeOf<SecurityAttributes>(), Descriptor = pipePinned.AddrOfPinnedObject() };
                // Duplex already grants DACL-read access. READ_CONTROL is not
                // a valid CreateNamedPipe open-mode flag (unlike CreateFile).
                serverHandle = CreateNamedPipe(@"\\.\pipe\" + pipeName, 0x40080003, 0, 1, 4096, 4096, 0, ref attributes);
                if (serverHandle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            finally { pipePinned.Free(); }
            using var server = new NamedPipeServerStream(PipeDirection.InOut, true, false, serverHandle);
            var waiting = server.WaitForConnectionAsync();
            using var clientHandle = CreateFile(@"\\.\pipe\" + pipeName, 0xC0000000 | ReadControl,
                0, IntPtr.Zero, 3, PipeClientFlags, IntPtr.Zero);
            if (clientHandle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
            VerifyConnectedPipe(clientHandle);
            using var client = new NamedPipeClientStream(PipeDirection.InOut, true, true, clientHandle);
            waiting.WaitAsync(TimeSpan.FromSeconds(5)).GetAwaiter().GetResult();
            byte[] frame = { 4, 0, 0, 0, 123, 125, 10, 0 };
            client.Write(frame); client.Flush();
            var received = new byte[frame.Length]; server.ReadExactly(received);
            if (!received.SequenceEqual(frame)) throw new InvalidOperationException("Pipe payload changed");
            WriteJson(new { ok = true, privateAcl = true, broadAclRejected = true,
                connectedServerUserVerified = true, binaryPipeRoundtrip = true, staleLeaseRecovery = true });
        }
        finally { if (Directory.Exists(root)) Directory.Delete(root, true); }
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, EntryPoint = "GetNamedSecurityInfoW")]
    private static extern uint GetNamedSecurityInfo(string name, int type, uint info, out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr descriptor);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, EntryPoint = "SetNamedSecurityInfoW")]
    private static extern uint SetNamedSecurityInfo(string name, int type, uint info, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);
    [DllImport("advapi32.dll")]
    private static extern uint GetSecurityInfo(IntPtr handle, int type, uint info, out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr descriptor);
    [DllImport("advapi32.dll")]
    private static extern uint GetSecurityDescriptorLength(IntPtr descriptor);
    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "CreateFileW")]
    private static extern SafePipeHandle CreateFile(string name, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "CreateFileW")]
    private static extern SafeFileHandle CreatePrivateFile(string name, uint access, uint share, ref SecurityAttributes security, uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "CreateFileW")]
    private static extern SafeFileHandle OpenExistingFile(string name, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
    [StructLayout(LayoutKind.Sequential)]
    private struct FileHandleInformation
    {
        internal FileAttributes Attributes;
        internal System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Modified;
        internal uint VolumeSerial, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileHandleInformation information);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetFileInformationByHandle(SafeFileHandle handle, int infoClass, ref byte data, uint length);
    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes { internal int Length; internal IntPtr Descriptor; internal int InheritHandle; }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "CreateDirectoryW")]
    private static extern bool CreateDirectory(string path, ref SecurityAttributes security);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "CreateNamedPipeW")]
    private static extern SafePipeHandle CreateNamedPipe(string name, uint openMode, uint pipeMode, uint maximum, uint outputSize, uint inputSize, uint timeout, ref SecurityAttributes security);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeProcessHandle OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int GetPackagesByPackageFamily(string family, ref uint count, [Out] IntPtr[]? names, ref uint length, IntPtr buffer);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int GetPackagePathByFullName(string name, ref uint length, StringBuilder path);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(SafeProcessHandle process, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetProcessTimes(SafeProcessHandle process, out long created, out long exited, out long kernel, out long user);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "QueryFullProcessImageNameW")]
    private static extern bool QueryFullProcessImageName(SafeProcessHandle process, uint flags, System.Text.StringBuilder name, ref uint length);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(SafeProcessHandle process, uint access, out SafeAccessTokenHandle token);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(SafeAccessTokenHandle token, int type, IntPtr data, uint length, out uint required);
}
