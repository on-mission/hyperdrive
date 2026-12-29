using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text.RegularExpressions;

internal static class NodeStandIn
{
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
        string executable = Assembly.GetExecutingAssembly().Location;
        string[] config = File.ReadAllLines(Path.ChangeExtension(executable, ".launch"));
        var start = new ProcessStartInfo
        {
            FileName = config[0],
            Arguments = String.Join(" ", new[] { config[1] }.Concat(args).Select(Quote)),
            UseShellExecute = false,
            CreateNoWindow = true
        };
        using (Process child = Process.Start(start))
        {
            child.WaitForExit();
            return child.ExitCode;
        }
    }
}
