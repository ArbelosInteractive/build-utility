using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using UnityEngine;

// Authoring only. Never ship campaign codes or platform code pools in Resources.
public sealed class DlcPromotion : ScriptableObject
{
    public string campaignId = "live-event";
    public string title = "Live event reward";
    public string campaignCode;
    public bool enabled;
    public enum Kind { Gift, Discount }
    public Kind kind;
    [Range(1, 99)] public int percentOff = 25;
    public string startsUtc;
    public string endsUtc;
    [Min(1)] public int maximumClaims = 100;
    public string[] rewardProductIds = Array.Empty<string>();
    public string appleProductId;
    public string appleAppId;
    public string googleProductId;
    [Tooltip("Google discounted SKU must grant the same rewards as the full-price SKU.")]
    public string googleRegularProductId;
    [TextArea] public string terms = "One claim per account. No stacking. Platform checkout confirms the final price.";

    public List<string> Validate()
    {
        var errors = new List<string>();
        if (!System.Text.RegularExpressions.Regex.IsMatch(campaignId ?? "", "^[a-z0-9][a-z0-9-]{2,63}$")) errors.Add("Use a stable campaign ID: 3–64 lowercase letters, digits or hyphens.");
        if (!System.Text.RegularExpressions.Regex.IsMatch(campaignCode ?? "", "^[A-Za-z0-9-]{3,64}$")) errors.Add("Campaign code must contain 3–64 letters, digits or hyphens.");
        bool Parse(string value, out DateTimeOffset date) => DateTimeOffset.TryParseExact(value, "yyyy-MM-dd'T'HH:mm:ss'Z'", CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out date);
        if (!Parse(startsUtc, out var start) || !Parse(endsUtc, out var end) || end <= start) errors.Add("Specify an increasing UTC window: yyyy-MM-ddTHH:mm:ssZ.");
        if (maximumClaims < 1) errors.Add("Maximum claims must be positive.");
        if (rewardProductIds == null || rewardProductIds.Length == 0 || rewardProductIds.Any(string.IsNullOrWhiteSpace)) errors.Add("Select the existing reward product IDs.");
        if (string.IsNullOrWhiteSpace(appleProductId) || !System.Text.RegularExpressions.Regex.IsMatch(appleAppId ?? "", "^[0-9]+$")) errors.Add("Configure Apple's approved product and numeric app ID.");
        if (string.IsNullOrWhiteSpace(googleProductId)) errors.Add("Configure Google's active product ID.");
        if (kind == Kind.Discount && (percentOff < 1 || percentOff > 99 || string.IsNullOrWhiteSpace(googleRegularProductId) || googleRegularProductId == googleProductId)) errors.Add("Discounts require 1–99% and distinct regular/discounted Google SKUs.");
        if (string.IsNullOrWhiteSpace(terms)) errors.Add("Player-facing terms are required.");
        return errors;
    }
}
