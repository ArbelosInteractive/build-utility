using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using UnityEditor;
using UnityEditor.Build;
using UnityEngine;
using Object = UnityEngine.Object;

/// <summary>
/// Unity Cloud Build pre-export that builds the DLC and publishes it to STAGING, then lets the player build ship that
/// same Addressables output. The cloud version of DLC Publish's Build, Export and Publish steps:
/// <list type="number">
/// <item>Checks every DlcRelease in the project (or the ones in DLC_RELEASES); any validation error fails the build.</item>
/// <item>Reads what's published for the active platform and app version. Nothing yet: a full Addressables build.
/// A catalog already: downloads the stored content-state baseline and builds a content update, so installed players
/// keep working. It never makes a full build of a version that already has a catalog.</item>
/// <item>Exports, writes the CRCs to GameAddressableData, and publishes to the staging container. Products whose
/// manifest hasn't changed keep their version. Then publishes the game data (IAP catalog, arenas), like the
/// "Also publish game data" option.</item>
/// </list>
/// Promote to production stays a manual step in DLC Publish.
///
/// <para>Use it as the pre-export method of ONE build configuration per platform, in place of
/// <see cref="DlcPlayerContent.RestoreForCloudBuild"/>; other configurations keep restoring. Turn off the
/// configuration's own Addressables build and "Build Addressables on Player Build".</para>
///
/// <para>Environment variables:
/// DLC_AZURE_TENANT_ID, DLC_AZURE_CLIENT_ID, DLC_AZURE_CLIENT_SECRET, or TENANT_ID, CLIENT_ID, CLIENT_SECRET as for
/// RestoreForCloudBuild (required): a service principal with Storage Blob Data Contributor on the staging container.
/// DLC_CLOUD_DRY_RUN=1: build and export, then a publish dry run that uploads nothing.
/// DLC_RELEASES: comma-separated release IDs to build, instead of every release.
/// DLC_SKIP_GAME_DATA=1: don't publish the game data.
/// DLC_PYTHON: the Python 3 to use (default python3, or python on Windows). Packages go in a virtual environment in
/// Library/DlcCloudPython.
/// DLC_STORAGE_ACCOUNT / DLC_STORAGE_CONTAINER: override the DlcPublishingSettings asset.</para>
/// </summary>
public static class DlcCloudBuild
{
    const string Tag = "[DLC Cloud] ";

    /// <summary>Cloud Build pre-export method: DlcCloudBuild.BuildAndPublishStaging</summary>
    public static void BuildAndPublishStaging()
    {
        string platform = DlcContentPublisher.CurrentPlatform, appVersion = DlcContentPublisher.CurrentAppVersion;
        if (!DlcReleaseService.IsStorePlatform(EditorUserBuildSettings.activeBuildTarget))
            Fail($"The build target is {platform}. DLC is built for Android and iOS only.");
        bool dryRun = Flag("DLC_CLOUD_DRY_RUN");
        var settings = Settings();
        Say($"{platform} {appVersion} -> {DlcContentPublisher.Destination(settings)}" +
            (dryRun ? "  (DRY RUN: nothing is uploaded)" : ""));

        // Without all three, publish_dlc.py would fall back to the Azure CLI user, and nobody is signed in on a build machine.
        if (new[] { "TENANT_ID", "CLIENT_ID", "CLIENT_SECRET" }.Any(n => Env("DLC_AZURE_" + n) == null && Env("AZURE_" + n) == null && Env(n) == null))
            Fail("Set TENANT_ID, CLIENT_ID and CLIENT_SECRET (or DLC_AZURE_TENANT_ID, DLC_AZURE_CLIENT_ID, DLC_AZURE_CLIENT_SECRET) in this " +
                 "build configuration's environment variables: a service principal with Storage Blob Data Contributor on the staging container.");
        string python = PreparePython();
        settings.pythonExecutable = python;

        // 1. Releases
        var releases = Releases();
        Say($"{releases.Count} release(s): {string.Join(", ", releases.Select(r => r.releaseId))}");

        // 2. Full build or content update, from what's published
        var (state, error) = Wait(() => DlcContentPublisher.RemoteState(settings));
        if (state == null) Fail($"Couldn't read what's published for {platform} {appVersion}: {error}");
        string baseline = null;
        if (state.HasCatalog)
        {
            if (!state.baseline)
                Fail($"{platform} {appVersion} already has catalog {string.Join(", ", state.catalogs)} but no content-state baseline " +
                     "is stored for it, so a content update can't be built here, and a full build would break installed players. " +
                     "Build this version's content updates in DLC Publish instead, choosing the .bin from the full build players have.");
            var (code, output) = Wait(() => DlcContentPublisher.DownloadBaseline(settings));
            if (code != 0) Fail("Couldn't download the content-state baseline:\n" + output);
            baseline = DlcContentPublisher.BaselineDownloadPath;
            Say($"Content update of {string.Join(", ", state.catalogs)} ({state.products} products published).");
        }
        else Say("Nothing is published for this version yet: full build.");

        var releasePaths = releases.Select(AssetDatabase.GetAssetPath).ToList();
        var (built, report) = DlcAddressablesBuild.BuildNow(releases, baseline);
        if (!built) Fail(report);
        Say(report);

        // The Addressables build unloads loaded assets, which leaves the references taken before it dead (they then
        // read as null and the export sees no releases). Load the releases and settings again.
        releases = releasePaths.Select(AssetDatabase.LoadAssetAtPath<DlcRelease>).ToList();
        if (releases.Any(r => !r)) Fail("Couldn't reload the releases after the Addressables build.");
        settings = Settings();
        settings.pythonExecutable = python;

        // 3. Export, CRCs, publish
        var export = DlcContentExport.Export(releases, settings, false);
        Say(export.Report());
        if (!export.Ok) Fail("The export failed; nothing was published. See the errors above.");
        if (!export.playerContent)
            Fail("The app's Addressables output doesn't belong to the exported catalog, so the player wouldn't match what's published.");
        int crcs = DlcPlayerContent.WriteCrcsFromPackage(Path.Combine(export.outputDirectory, DlcPlayerContent.FileName));
        Say(crcs >= 0 ? $"{crcs} CRC(s) written to GameAddressableData." : "No GameAddressableData in Resources; CRCs skipped.");

        var (published, publishOutput) = Wait(() => DlcContentPublisher.Publish(settings, export.outputDirectory, null, dryRun,
            onLine: Say, skipUnchanged: true));
        if (published != 0) Fail("Publishing to staging failed. Run the build again to continue: files already uploaded are skipped.\n" + Tail(publishOutput));

        if (!Flag("DLC_SKIP_GAME_DATA"))
        {
            var files = DlcContentPublisher.PrepareGameData(out string dataError);
            if (dataError != null) Fail("Game data: " + dataError + " Set DLC_SKIP_GAME_DATA=1 to publish only the content.");
            var (dataCode, dataOutput) = Wait(() => DlcContentPublisher.PublishData(settings, files, dryRun, onLine: Say));
            if (dataCode != 0) Fail("Publishing the game data to staging failed.\n" + Tail(dataOutput));
        }

        Say(dryRun
            ? "Dry run finished: built and exported, nothing uploaded. The player build continues with this Addressables output."
            : $"Published to {DlcContentPublisher.Destination(settings)}. Test with a staging build, then Promote to production in DLC Publish.");
    }

    /// <summary>Every DlcRelease in the project, or those named in DLC_RELEASES.</summary>
    static List<DlcRelease> Releases()
    {
        var all = AssetDatabase.FindAssets("t:" + nameof(DlcRelease)).Select(AssetDatabase.GUIDToAssetPath)
            .Select(AssetDatabase.LoadAssetAtPath<DlcRelease>).Where(r => r).ToList();
        var wanted = (Env("DLC_RELEASES") ?? "").Split(',').Select(s => s.Trim()).Where(s => s.Length > 0).ToList();
        if (wanted.Count > 0)
        {
            var missing = wanted.Where(id => all.All(r => r.releaseId != id)).ToList();
            if (missing.Count > 0) Fail("DLC_RELEASES names release(s) that don't exist: " + string.Join(", ", missing));
            all = all.Where(r => wanted.Contains(r.releaseId)).ToList();
        }
        else
        {
            // Staging-only test releases aren't store products, so they'd fail the catalog check; they're published by hand.
            foreach (var skipped in all.Where(r => r.stagingTestOnly))
                Debug.Log($"[DLC Cloud] Skipping staging test release {skipped.releaseId}; name it in DLC_RELEASES to include it.");
            all = all.Where(r => !r.stagingTestOnly).ToList();
        }
        if (all.Count == 0) Fail("No DlcRelease assets found.");
        return all.OrderBy(r => r.releaseId, StringComparer.Ordinal).ToList();
    }

    /// <summary>A copy of the project's one DlcPublishingSettings asset, with the environment's overrides.</summary>
    static DlcPublishingSettings Settings()
    {
        var assets = AssetDatabase.FindAssets("t:" + nameof(DlcPublishingSettings)).Select(AssetDatabase.GUIDToAssetPath)
            .Select(AssetDatabase.LoadAssetAtPath<DlcPublishingSettings>).Where(s => s).ToList();
        if (assets.Count != 1) Fail($"Found {assets.Count} DlcPublishingSettings assets; keep exactly one.");
        var settings = Object.Instantiate(assets[0]);
        settings.name = assets[0].name;
        settings.hideFlags = HideFlags.DontUnloadUnusedAsset;
        settings.accountName = Env("DLC_STORAGE_ACCOUNT") ?? settings.accountName;
        settings.container = Env("DLC_STORAGE_CONTAINER") ?? settings.container;
        if (string.IsNullOrWhiteSpace(settings.accountName) || string.IsNullOrWhiteSpace(settings.container))
            Fail("No storage account or staging container in the DlcPublishingSettings asset.");
        return settings;
    }

    /// <summary>A virtual environment in Library/DlcCloudPython with the publisher's packages. Returns its Python.</summary>
    static string PreparePython()
    {
        bool windows = Application.platform == RuntimePlatform.WindowsEditor;
        string basePython = Env("DLC_PYTHON") ?? (windows ? "python" : "python3");
        string venv = Path.GetFullPath(Path.Combine("Library", "DlcCloudPython"));
        string python = Path.Combine(venv, windows ? "Scripts" : "bin", windows ? "python.exe" : "python");
        if (!File.Exists(python))
        {
            var (code, output) = Wait(() => DlcPythonProcess.Run(basePython, new[] { "-m", "venv", venv }));
            if (code != 0) Fail($"Couldn't create a Python virtual environment with '{basePython}' (set DLC_PYTHON to a Python 3):\n" + output);
        }
        var check = Wait(() => DlcPythonProcess.Run(python, new[] { "-c", "import azure.identity, azure.storage.blob" }));
        if (check.code != 0)
        {
            Say("Installing azure-identity and azure-storage-blob…");
            var (code, output) = Wait(() => DlcPythonProcess.Run(python, new[] { "-m", "pip", "install", "--disable-pip-version-check",
                "azure-identity", "azure-storage-blob" }));
            if (code != 0) Fail("Couldn't install the Python packages:\n" + Tail(output));
        }
        return python;
    }

    /// <summary>
    /// Waits for an async tool run on the main thread. Without Unity's synchronization context, so the awaits inside
    /// continue on the thread pool instead of waiting for the main thread this call is blocking.
    /// </summary>
    static T Wait<T>(Func<Task<T>> start)
    {
        var context = SynchronizationContext.Current;
        SynchronizationContext.SetSynchronizationContext(null);
        try { return start().GetAwaiter().GetResult(); }
        finally { SynchronizationContext.SetSynchronizationContext(context); }
    }

    static string Env(string name)
    {
        string value = Environment.GetEnvironmentVariable(name);
        return string.IsNullOrWhiteSpace(value) ? null : value.Trim();
    }

    static bool Flag(string name) => Env(name) is string v && (v == "1" || v.Equals("true", StringComparison.OrdinalIgnoreCase));

    static string Tail(string text, int lines = 40)
    {
        var all = (text ?? "").Split('\n');
        return string.Join("\n", all.Skip(Math.Max(0, all.Length - lines)));
    }

    static void Say(string message) => Debug.Log(Tag + message);

    static void Fail(string message)
    {
        Debug.LogError(Tag + message);
        throw new BuildFailedException(Tag + message);
    }
}
