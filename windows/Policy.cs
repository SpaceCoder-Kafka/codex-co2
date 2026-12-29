using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace CodexCo2;

// Keep the native capability boundary independent of WebView/clipboard APIs so
// it can also be executed with synthetic inputs on non-Windows build hosts.
internal static class Policy
{
    public const string Repository = "https://github.com/SpaceCoder-Kafka/codex-co2";
    public static string? ProjectLink(string? link) => link switch
    {
        "repository" => Repository,
        "releases" => Repository + "/releases",
        "issues" => Repository + "/issues/new?template=bug_report.yml",
        _ => null,
    };
    public static string? UpdateAction(JsonElement body)
    {
        if (body.ValueKind != JsonValueKind.Object || !body.TryGetProperty("action", out var action)
            || action.ValueKind != JsonValueKind.String) return null;
        var value = action.GetString();
        if (value == "openLink") return body.EnumerateObject().Count() == 2
            && body.TryGetProperty("link", out var link) && link.ValueKind == JsonValueKind.String
            && ProjectLink(link.GetString()) is not null ? value : null;
        return body.EnumerateObject().Count() == 1 && value is "info" or "check" or "install" or "cancel" or "dismissStar" ? value : null;
    }
    public static bool DiagnosticsRequest(JsonElement body, out int requestId)
    {
        requestId = 0;
        return body.ValueKind == JsonValueKind.Object && body.EnumerateObject().Count() == 2
            && body.TryGetProperty("action", out var action) && action.ValueKind == JsonValueKind.String && action.GetString() == "collect"
            && body.TryGetProperty("requestId", out var id) && id.ValueKind == JsonValueKind.Number && id.TryGetInt32(out requestId)
            && requestId is >= 1 and <= 1_000_000_000;
    }
    public static bool DiagnosticsFile(string? name, string runtime, out string? file)
    {
        file = null;
        if (name is null || !Regex.IsMatch(name, @"\ACodex-Co2-diagnostics-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}\.json\z")
            || !Path.IsPathFullyQualified(runtime)) return false;
        try
        {
            var directory = Path.GetFullPath(Path.Combine(runtime, "diagnostics", "exports"));
            var candidate = Path.GetFullPath(Path.Combine(directory, name));
            if (!string.Equals(Path.GetDirectoryName(candidate), directory, StringComparison.OrdinalIgnoreCase)
                || !File.Exists(candidate) || (File.GetAttributes(candidate) & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0) return false;
            for (var current = new DirectoryInfo(directory); current is not null; current = current.Parent)
                if (!current.Exists || (current.Attributes & FileAttributes.ReparsePoint) != 0) return false;
            file = candidate; return true;
        }
        catch { return false; }
    }
    public static bool ManagerUrl(string? raw, out Uri? value)
    {
        value = null;
        if (raw is null || raw.Length > 4096 || !Uri.TryCreate(raw, UriKind.Absolute, out var url)
            || url.Scheme != "http" || url.Host != "127.0.0.1" || url.Port < 1 || url.IsDefaultPort
            || url.UserInfo.Length != 0 || raw.Any(char.IsControl)) return false;
        value = url; return true;
    }
    public static bool SameOrigin(Uri? origin, string? candidate) => origin is not null
        && Uri.TryCreate(candidate, UriKind.Absolute, out var url)
        && url.Scheme == origin.Scheme && url.Host == origin.Host && url.Port == origin.Port
        && url.UserInfo.Length == 0;
    public static bool DesktopBridgeLink(string? raw, string runtime, out Uri? value)
    {
        value = null;
        if (raw is null || raw.Length > 4096 || raw.Any(c => char.IsControl(c) || char.IsWhiteSpace(c))
            || !Uri.TryCreate(raw, UriKind.Absolute, out var uri) || uri.Scheme != "codex"
            || uri.UserInfo.Length != 0 || uri.Port != -1 || uri.Fragment.Length != 0) return false;
        var target = Uri.UnescapeDataString(uri.AbsolutePath);
        if (uri.Host == "threads" && uri.Query.Length == 0 && target.StartsWith("/wake/", StringComparison.Ordinal)
            && Guid.TryParseExact(target[6..], "D", out _))
        {
            value = uri; return true;
        }
        if (uri.Host != "plugins" || uri.Query.Contains('&')) return false;
        if (target == "/co2-desktop-bridge" && uri.Query.StartsWith("?marketplacePath=", StringComparison.Ordinal))
        {
            var expected = Path.Combine(runtime, "desktop-app-plugin", ".agents", "plugins", "marketplace.json");
            var supplied = Uri.UnescapeDataString(uri.Query[17..].Replace('+', ' '));
            if (!string.Equals(expected, supplied, StringComparison.OrdinalIgnoreCase)) return false;
            value = uri; return true;
        }
        var runtimeId = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(runtime)))[..12].ToLowerInvariant();
        if (target != $"/co2-desktop-bridge@codex-co2-local-{runtimeId}/app/start_bridge"
            || !uri.Query.StartsWith("?path=", StringComparison.Ordinal)) return false;
        var noncePath = Uri.UnescapeDataString(uri.Query[6..]);
        if (!noncePath.StartsWith("/?nonce=", StringComparison.Ordinal) || !Guid.TryParseExact(noncePath[8..], "D", out _)) return false;
        value = uri; return true;
    }
    public static bool PrivateIPv4(string host)
    {
        var parts = host.Split('.');
        if (parts.Length != 4) return false;
        var octets = new int[4];
        for (var i = 0; i < 4; i++)
            if (!int.TryParse(parts[i], out octets[i]) || octets[i] < 0 || octets[i] > 255
                || octets[i].ToString() != parts[i]) return false;
        return octets[0] == 10 || (octets[0] == 172 && octets[1] >= 16 && octets[1] <= 31)
            || (octets[0] == 192 && octets[1] == 168);
    }
    // A leaf for the selected LAN IP only. This never changes a trust store.
    public static (string Cert, string Key) CreateApiCertificate(string address)
    {
        if (!PrivateIPv4(address)) throw new ArgumentException("Invalid LAN address");
        var ip = System.Net.IPAddress.Parse(address);
        using var rsa = RSA.Create(2048);
        var request = new CertificateRequest("CN=" + address, rsa, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        var san = new SubjectAlternativeNameBuilder();
        san.AddIpAddress(ip);
        request.CertificateExtensions.Add(san.Build());
        request.CertificateExtensions.Add(new X509BasicConstraintsExtension(false, false, 0, true));
        request.CertificateExtensions.Add(new X509EnhancedKeyUsageExtension(new OidCollection { new Oid("1.3.6.1.5.5.7.3.1") }, false));
        request.CertificateExtensions.Add(new X509KeyUsageExtension(X509KeyUsageFlags.DigitalSignature | X509KeyUsageFlags.KeyEncipherment, true));
        using var leaf = request.CreateSelfSigned(DateTimeOffset.UtcNow.AddMinutes(-1), DateTimeOffset.UtcNow.AddDays(365));
        return (leaf.ExportCertificatePem(), rsa.ExportPkcs8PrivateKeyPem());
    }

    static bool LanName(string host, int port)
    {
        var labels = host.Split('.');
        if (labels.Length == 3)
        {
            if (!Regex.IsMatch(labels[0], @"^v4-(?:0a[0-9a-f]{6}|ac1[0-9a-f]{5}|c0a8[0-9a-f]{4})$")
                || !labels[1].EndsWith("-co2-" + port, StringComparison.Ordinal)) return false;
            host = labels[1] + "." + labels[2];
        }
        return host != "localhost.local" && Regex.IsMatch(host, @"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$");
    }
    public static bool Invitation(string raw)
    {
        if (raw.Length >= 4096 || raw.Any(c => char.IsControl(c) || char.IsWhiteSpace(c))
            || !Uri.TryCreate(raw, UriKind.Absolute, out var url) || url.UserInfo.Length != 0
            || url.Query.Length != 0 || url.AbsolutePath != "/" || url.Port is < 1 or > 65535) return false;
        // Compare the raw authority as well: System.Uri normalizes octal-like
        // IPv4 forms and percent escapes, which must not authorize LAN links.
        var authority = raw.Split(new[] { "://" }, StringSplitOptions.None).ElementAtOrDefault(1)?.Split('/')[0].Split('#')[0];
        if (url.Scheme == "http")
        {
            if ((!PrivateIPv4(url.Host) && !LanName(url.Host, url.Port)) || authority != url.Host + ":" + url.Port) return false;
        }
        else if (url.Scheme != "https") return false;
        var fields = new Dictionary<string, string>();
        foreach (var field in url.Fragment.TrimStart('#').Split('&'))
        {
            var pair = field.Split('=', 2);
            if (pair.Length != 2 || pair[0] is not ("room" or "invite" or "scope" or "k")
                || !fields.TryAdd(pair[0], pair[1])) return false;
        }
        return fields.TryGetValue("room", out var room) && Regex.IsMatch(room, "^[A-Za-z0-9_-]{8,128}$")
            && fields.TryGetValue("invite", out var invite) && Token(invite)
            && fields.TryGetValue("k", out var key) && Token(key)
            && (!fields.TryGetValue("scope", out var scope) || Regex.IsMatch(scope, "^[A-Za-z0-9_-]{1,128}$"));
    }
    private static bool Token(string token)
    {
        if (!Regex.IsMatch(token, "^[A-Za-z0-9_-]{43}$")) return false;
        try
        {
            var bytes = Convert.FromBase64String(token.Replace('-', '+').Replace('_', '/') + "=");
            return bytes.Length == 32 && Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_') == token;
        }
        catch { return false; }
    }
    public static bool CopyRequest(JsonElement value, out string id, out string url)
    {
        id = ""; url = "";
        if (value.ValueKind != JsonValueKind.Object || value.EnumerateObject().Count() != 2
            || !value.TryGetProperty("requestId", out var request) || request.ValueKind != JsonValueKind.String
            || !value.TryGetProperty("url", out var link) || link.ValueKind != JsonValueKind.String) return false;
        id = request.GetString() ?? ""; url = link.GetString() ?? "";
        return id.Length <= 64 && Regex.IsMatch(id, "^copy-[1-9][0-9]*$") && Invitation(url);
    }
}
