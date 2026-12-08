using System.IO;
using System.Linq;
using Newtonsoft.Json;
using UnityEditor;
using UnityEngine;

public sealed class DlcPromotionsWindow : EditorWindow
{
    [SerializeField] DlcPromotion campaign;
    Editor inspector;
    Vector2 scroll;
    string report;
    [MenuItem("Build Utility/DLC Promotions")]
    public static void Open() => GetWindow<DlcPromotionsWindow>("DLC Promotions");
    void OnDisable() { if (inspector) DestroyImmediate(inspector); }
    void OnGUI()
    {
        EditorGUILayout.LabelField("DLC Pump / Promotions", EditorStyles.boldLabel);
        EditorGUILayout.HelpBox("Gift codes and percentage-off campaigns. Export server configuration, then import platform-generated codes on the server. This window never grants ownership or publishes store prices.", MessageType.Info);
        campaign = (DlcPromotion)EditorGUILayout.ObjectField("Campaign", campaign, typeof(DlcPromotion), false);
        if (GUILayout.Button("New campaign"))
        {
            var path = EditorUtility.SaveFilePanelInProject("New promotion", "DLC Promotion", "asset", "Save in an Editor folder, never Resources.");
            if (!string.IsNullOrEmpty(path) && path.Split('/').Contains("Editor") && !path.Split('/').Contains("Resources"))
            { campaign = CreateInstance<DlcPromotion>(); AssetDatabase.CreateAsset(campaign, path); }
            else if (!string.IsNullOrEmpty(path)) report = "Use an Editor folder outside Resources.";
        }
        scroll = EditorGUILayout.BeginScrollView(scroll);
        if (campaign)
        {
            Editor.CreateCachedEditor(campaign, null, ref inspector);
            inspector.OnInspectorGUI();
            if (GUILayout.Button("Validate")) report = string.Join("\n", campaign.Validate().DefaultIfEmpty("Valid authoring data. Platform configuration and device tests are still required."));
            if (GUILayout.Button("Export server campaign JSON")) Export();
        }
        if (!string.IsNullOrEmpty(report)) EditorGUILayout.HelpBox(report, MessageType.Info);
        EditorGUILayout.EndScrollView();
    }
    void Export()
    {
        var errors = campaign.Validate();
        if (errors.Count > 0) { report = string.Join("\n", errors); return; }
        var path = EditorUtility.SaveFilePanel("Export server-only campaign", "", campaign.campaignId, "json");
        if (string.IsNullOrEmpty(path)) return;
        if (Path.GetFullPath(path).StartsWith(Path.GetFullPath(Application.dataPath) + Path.DirectorySeparatorChar, System.StringComparison.OrdinalIgnoreCase))
        { report = "Export outside Assets. Campaign codes belong on the server."; return; }
        File.WriteAllText(path, JsonConvert.SerializeObject(new {
            id = campaign.campaignId, title = campaign.title, code = campaign.campaignCode.ToUpperInvariant(),
            enabled = campaign.enabled, kind = campaign.kind.ToString().ToLowerInvariant(),
            percentOff = campaign.kind == DlcPromotion.Kind.Discount ? campaign.percentOff : 100,
            startsUtc = campaign.startsUtc, endsUtc = campaign.endsUtc, maximumClaims = campaign.maximumClaims,
            rewardProductIds = campaign.rewardProductIds, terms = campaign.terms,
            apple = new { productId = campaign.appleProductId, appId = campaign.appleAppId },
            google = new { productId = campaign.googleProductId, regularProductId = campaign.googleRegularProductId }
        }, Formatting.Indented));
        report = "Exported server configuration. Import with the Promotions CLI; keep this file private.";
    }
}
