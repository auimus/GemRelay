$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$spec = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:GEMRELAY_TASK_SPEC)) | ConvertFrom-Json
Remove-Item Env:GEMRELAY_TASK_SPEC
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class RelayJob {
  [StructLayout(LayoutKind.Sequential)] struct Basic {
    public long PerProcess, PerJob;
    public uint Flags;
    public UIntPtr Min, Max;
    public uint Active;
    public UIntPtr Affinity;
    public uint Priority, Scheduling;
  }
  [StructLayout(LayoutKind.Sequential)] struct Extended {
    public Basic Basic;
    public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
    public UIntPtr ProcessLimit, JobLimit, PeakProcess, PeakJob;
  }
  [DllImport("kernel32", SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref Extended info, uint size);
  [DllImport("kernel32", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);
  [StructLayout(LayoutKind.Sequential)] struct Startup {
    public uint Size;
    public IntPtr Reserved, Desktop, Title;
    public uint X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
    public ushort Show, ReservedSize;
    public IntPtr ReservedData, Input, Output, Error;
  }
  [StructLayout(LayoutKind.Sequential)] struct ProcessInfo {
    public IntPtr Process, Thread;
    public uint ProcessId, ThreadId;
  }
  [DllImport("kernel32")] static extern IntPtr GetStdHandle(int number);
  [DllImport("kernel32", SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
  [DllImport("kernel32", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcess(string application,
    StringBuilder command, IntPtr attributes, IntPtr threadAttributes, bool inheritHandles, uint flags,
    IntPtr environment, string cwd, ref Startup startup, out ProcessInfo process);
  [DllImport("kernel32")] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
  [DllImport("kernel32", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
  public static void Attach() {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new InvalidOperationException("Could not create the task job.");
    Extended limits = new Extended();
    limits.Basic.Flags = 0x2000; // KILL_ON_JOB_CLOSE. No breakaway.
    if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(Extended))) ||
        !AssignProcessToJobObject(job, GetCurrentProcess())) {
      CloseHandle(job);
      throw new InvalidOperationException("Could not manage the task process tree.");
    }
    // Keep the non-inheritable handle open until the supervisor exits, including on cancellation.
  }
  public static int Run(string executable, string arguments, string cwd, string readyMarker) {
    Startup startup = new Startup();
    startup.Size = (uint)Marshal.SizeOf(typeof(Startup));
    startup.Flags = 0x100; // STARTF_USESTDHANDLES.
    startup.Input = GetStdHandle(-10);
    startup.Output = GetStdHandle(-11);
    startup.Error = GetStdHandle(-12);
    if (!SetHandleInformation(startup.Input, 1, 1) || !SetHandleInformation(startup.Output, 1, 1) ||
        !SetHandleInformation(startup.Error, 1, 1)) throw new InvalidOperationException("Could not inherit task I/O.");
    var command = new StringBuilder("\"" + executable + "\" " + arguments);
    ProcessInfo child;
    // CREATE_NO_WINDOW | CREATE_SUSPENDED. Keep child stderr behind the startup acknowledgement.
    if (!CreateProcess(executable, command, IntPtr.Zero, IntPtr.Zero, true, 0x08000004, IntPtr.Zero, cwd, ref startup, out child))
      throw new InvalidOperationException("Could not start the registered program.");
    try {
      byte[] readyBytes = Encoding.ASCII.GetBytes(readyMarker);
      using (var output = Console.OpenStandardError()) {
        output.Write(readyBytes, 0, readyBytes.Length);
        output.Flush();
      }
      if (ResumeThread(child.Thread) == 0xffffffff) throw new InvalidOperationException("Could not resume the registered program.");
      WaitForSingleObject(child.Process, 0xffffffff);
      uint exitCode;
      if (!GetExitCodeProcess(child.Process, out exitCode)) throw new InvalidOperationException("Task exit code unavailable.");
      return unchecked((int)exitCode);
    } finally { CloseHandle(child.Thread); CloseHandle(child.Process); }
  }
}
'@
[RelayJob]::Attach()
exit [RelayJob]::Run($spec.exe, $spec.arguments, $spec.cwd, $spec.marker)
