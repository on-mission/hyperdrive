using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

internal static class NodeStandIn
{
    private const uint UseStandardHandles = 0x100;
    private const uint CreateNoWindow = 0x08000000;
    private const uint DuplicateSameAccess = 2;
    private const int StandardInput = -10, StandardOutput = -11, StandardError = -12;
    // Quote one argument for the Windows C runtime's command-line parser.
    private static string Quote(string value)
    {
        string escaped = Regex.Replace(value, @"(\\*)""",
            match => match.Groups[1].Value + match.Groups[1].Value + "\\\"");
        escaped = Regex.Replace(escaped, @"\\+$", "$0$0");
        return "\"" + escaped + "\"";
    }

    private static int Main(string[] args)
    {
        try
        {
            string executable = Assembly.GetExecutingAssembly().Location;
            string[] config = File.ReadAllLines(Path.ChangeExtension(executable, ".launch"));
            return Run(config[0], new[] { config[1] }.Concat(args));
        }
        catch (Exception error)
        {
            Console.Error.WriteLine("Node stand-in: " + error);
            return 127;
        }
    }

    private static int Run(string node, IEnumerable<string> args)
    {
        // Our parent can be detached and its pipes may be non-inheritable.
        // Pass inheritable copies explicitly, even when it has no console.
        var startup = new StartupInfo();
        startup.Size = Marshal.SizeOf(typeof(StartupInfo));
        startup.Flags = UseStandardHandles;
        ProcessInfo child;
        try
        {
            startup.Input = InheritableStandardHandle(StandardInput);
            startup.Output = InheritableStandardHandle(StandardOutput);
            startup.Error = InheritableStandardHandle(StandardError);
            var command = new StringBuilder(String.Join(" ", new[] { node }.Concat(args).Select(Quote)));
            if (!CreateProcessW(node, command, IntPtr.Zero, IntPtr.Zero, true,
                CreateNoWindow, IntPtr.Zero, null, ref startup, out child))
                throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        finally
        {
            Close(startup.Input);
            Close(startup.Output);
            Close(startup.Error);
        }
        Close(child.Thread);
        try
        {
            if (WaitForSingleObject(child.Process, UInt32.MaxValue) != 0)
                throw new Win32Exception(Marshal.GetLastWin32Error());
            uint exitCode;
            if (!GetExitCodeProcess(child.Process, out exitCode))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            return unchecked((int)exitCode);
        }
        finally
        {
            Close(child.Process);
        }
    }

    private static IntPtr InheritableStandardHandle(int kind)
    {
        IntPtr self = GetCurrentProcess();
        IntPtr handle;
        if (!DuplicateHandle(self, GetStdHandle(kind), self, out handle, 0, true, DuplicateSameAccess))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        return handle;
    }

    private static void Close(IntPtr handle)
    {
        if (handle != IntPtr.Zero) CloseHandle(handle);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XCountChars, YCountChars, FillAttribute, Flags;
        public ushort ShowWindow, ReservedSize;
        public IntPtr ReservedBytes, Input, Output, Error;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo
    {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int kind);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr source, IntPtr targetProcess,
        out IntPtr target, uint access, bool inherit, uint options);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool CreateProcessW(string application, StringBuilder command,
        IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags,
        IntPtr environment, string directory, ref StartupInfo startup, out ProcessInfo process);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr handle, out uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);
}
