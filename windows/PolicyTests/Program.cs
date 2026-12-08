using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using CodexCo2;

void Check(bool value) { if (!value) throw new Exception("Synthetic Windows policy test failed"); }
var token = new string('A', 43);
var fragment = "#room=synthetic-room&invite=" + token + "&k=" + token;
foreach (var host in new[] { "https://synthetic.example/", "http://10.1.2.3:8080/", "http://172.16.2.3:8080/", "http://192.168.1.2:8090/",
    "http://synthetic-mac.local:35001/", "http://a.local:8080/", "http://v4-c0a82814.synthetic-co2-35001.local:35001/" })
    Check(Policy.Invitation(host + fragment));
foreach (var raw in new[] {
    "http://127.0.0.1:8080/", "http://203.0.113.1:8080/", "http://100.64.0.1:8080/", "http://172.32.1.2:8080/",
    "http://192.168.001.2:8080/", "http://%31%30.1.2.3:8080/", "http://10.1.2.3/", "http://internal.example:8080/",
    "http://localhost.local:8080/", "http://synthetic.local/", "http://synthetic.local:65536/", "http://sub.synthetic.local:8080/", "http://synthetic.local.example:8080/",
    "http://v4-7f000001.synthetic-co2-8080.local:8080/", "http://v4-c0a82814.synthetic-co2-35001.local:8080/",
    "http://synthetic.local.:8080/", "http://-synthetic.local:8080/", "http://synthetic-.local:8080/", "http://syn_thetic.local:8080/",
    "http://%73ynthetic.local:8080/", "http://" + new string('x', 64) + ".local:8080/",
    "https://synthetic.example/path/", "https://synthetic.example/?unexpected=1", "file:///tmp/" }) Check(!Policy.Invitation(raw + fragment));
Check(!Policy.Invitation("https://synthetic.example/" + fragment + "&invite=" + token));
Check(!Policy.Invitation("https://synthetic.example/#room=synthetic-room&invite=" + token));
Check(!Policy.Invitation("https://synthetic.example/" + fragment + "&k=" + token));
Check(!Policy.Invitation("https://synthetic.example/" + fragment[..^43] + new string('B', 43)));
Check(!Policy.Invitation("https://synthetic.example/" + fragment + "&scope="));
Check(!Policy.Invitation("https://synthetic.example/" + fragment + "\n"));
Check(!Policy.Invitation("https://synthetic.example/#room=synthetic-room&invite=" + new string('B', 43)));
Check(Policy.ManagerUrl("http://127.0.0.1:31001/owner#synthetic", out var origin));
Check(Policy.SameOrigin(origin, "http://127.0.0.1:31001/owner.js"));
foreach (var raw in new[] { "https://127.0.0.1:31001/", "http://localhost:31001/", "http://127.0.0.1:31002/", "http://user@127.0.0.1:31001/", "file:///tmp/" })
    Check(!Policy.SameOrigin(origin, raw));
foreach (var raw in new[] { "http://127.0.0.1/", "http://localhost:31001/", "https://127.0.0.1:31001/", "http://user@127.0.0.1:31001/" })
    Check(!Policy.ManagerUrl(raw, out _));
var valid = JsonSerializer.SerializeToElement(new { requestId = "copy-1", url = "https://synthetic.example/" + fragment });
Check(Policy.CopyRequest(valid, out var id, out _) && id == "copy-1");
Check(!Policy.CopyRequest(JsonSerializer.SerializeToElement(new { requestId = "copy-1", url = "https://synthetic.example/" + fragment, extra = true }), out _, out _));
Check(Policy.ProjectLink("issues") == Policy.Repository + "/issues/new?template=bug_report.yml");
Check(Policy.ProjectLink("https://untrusted.example/") is null);
Check(Policy.DiagnosticsRequest(JsonSerializer.SerializeToElement(new { action = "collect", requestId = 1 }), out var diagnosticsId) && diagnosticsId == 1);
foreach (var value in new object[] { 0, -1, 1_000_000_001, 1.5, true, "1" })
    Check(!Policy.DiagnosticsRequest(JsonSerializer.SerializeToElement(new { action = "collect", requestId = value }), out _));
Check(!Policy.DiagnosticsRequest(JsonSerializer.SerializeToElement(new { action = "collect", requestId = 1, path = "synthetic" }), out _));
var diagnosticRuntime = Path.Combine(Path.GetTempPath(), "co2-native-diagnostics-" + Guid.NewGuid().ToString("N"), ".coop");
try
{
    var exports = Path.Combine(diagnosticRuntime, "diagnostics", "exports");
    Directory.CreateDirectory(exports);
    var exportName = "Codex-Co2-diagnostics-20261205T010203Z-0123abcd.json";
    File.WriteAllText(Path.Combine(exports, exportName), "{}");
    Check(Policy.DiagnosticsFile(exportName, diagnosticRuntime, out var exported) && exported == Path.Combine(exports, exportName));
    foreach (var name in new[] { "../" + exportName, "nested/" + exportName, exportName + "\n", exportName + ".tmp", "chosen.json",
        "Codex-Co2-diagnostics-20261205T010203Z-ABCDEF01.json", "Codex-Co2-diagnostics-20261205T010204Z-0123abcd.json" })
        Check(!Policy.DiagnosticsFile(name, diagnosticRuntime, out _));
    if (!OperatingSystem.IsWindows())
    {
        var alias = "Codex-Co2-diagnostics-20261205T010205Z-0123abcd.json";
        File.CreateSymbolicLink(Path.Combine(exports, alias), Path.Combine(exports, exportName));
        Check(!Policy.DiagnosticsFile(alias, diagnosticRuntime, out _));
        Directory.Move(exports, exports + ".original");
        Directory.CreateSymbolicLink(exports, exports + ".original");
        Check(!Policy.DiagnosticsFile(exportName, diagnosticRuntime, out _));
    }
}
finally { Directory.Delete(Path.GetDirectoryName(diagnosticRuntime)!, true); }
var runtime = Path.GetFullPath("synthetic runtime");
var marketplace = Path.Combine(runtime, "desktop-app-plugin", ".agents", "plugins", "marketplace.json");
var runtimeId = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(runtime)))[..12].ToLowerInvariant();
var idText = "12345678-1234-4234-8234-123456789abc";
var detail = "codex://plugins/co2-desktop-bridge?marketplacePath=" + Uri.EscapeDataString(marketplace).Replace("%20", "+");
var launch = $"codex://plugins/co2-desktop-bridge%40codex-co2-local-{runtimeId}/app/start_bridge?path=%2F%3Fnonce%3D{idText}";
Check(Policy.DesktopBridgeLink(detail, runtime, out _));
Check(Policy.DesktopBridgeLink(launch, runtime, out _));
Check(Policy.DesktopBridgeLink("codex://threads/wake/" + idText, runtime, out _));
foreach (var raw in new[] { detail + "&unexpected=1", detail.Replace("marketplace.json", "foreign.json"), launch.Replace(runtimeId, "ffffffffffff"),
    launch.Replace("start_bridge", "other_tool"), launch + "#extra", "https://threads/wake/" + idText, "codex://threads/wake/../" + idText,
    "codex://threads/wake/" + idText + "?unexpected=1" })
    Check(!Policy.DesktopBridgeLink(raw, runtime, out _));
Console.WriteLine("Windows native policy synthetic tests passed");
