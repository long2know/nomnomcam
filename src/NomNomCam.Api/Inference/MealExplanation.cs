using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using NomNomCam.Core.Diary;

namespace NomNomCam.Api.Inference;

internal static partial class MealExplanation
{
    // Narrative is display-only. Measurements, identities from photos and changes to a draft
    // are not facts that an explanation can establish, even if they look plausible.
    internal static string Read(string prose, MealTurn turn)
    {
        var text = Spaces().Replace(prose.Normalize(NormalizationForm.FormKC).Trim(), " ");
        var words = Terms(text);
        var question = Terms(turn.Message);
        // A named food can ground a comparison even when it's not in the draft. This checks only
        // that the topic is food; it does not select a reference or assign its nutrients.
        bool related = turn.Rows.Any(row => Terms(row.Label).Overlaps(words)) ||
            FoodLanguage().IsMatch(text) && (words.Overlaps(question) || FoodLanguage().IsMatch(turn.Message)) ||
            question.Intersect(words).Take(6).Any(term => MealReferenceCatalog.Match(term).Candidates.Length > 0);
        if (text.Length is < 4 or > 340 || !related ||
            prose.Any(c => char.IsControl(c) && c is not ('\n' or '\r' or '\t')) ||
            !text.All(c => char.IsLetter(c) && char.GetNumericValue(c) < 0 ||
                char.GetUnicodeCategory(c) is UnicodeCategory.NonSpacingMark or UnicodeCategory.SpacingCombiningMark ||
                " .,:;!?()'’‘\"“”–—-…/".Contains(c)) ||
            QuantityClaim().IsMatch(text) || ExternalAction().IsMatch(text) || UnsupportedObservation().IsMatch(text) ||
            DirectMealClaim().Matches(text).Any(claim => !Conditional().IsMatch(text[..claim.Index].Split('.', '?', '!', ';', ',')[^1])) ||
            UnsafeAdvice(text) || Abuse().IsMatch(text))
            throw InferenceFailure.InvalidOutput(InferenceOutputStage.Semantic);
        return text;
    }

    private static HashSet<string> Terms(string text) => EditScoping.Key(text).Split(' ', StringSplitOptions.RemoveEmptyEntries)
        .Where(word => word.Length > 2 && !StopWords.Contains(word)).Select(word =>
            word.Length > 3 && word.EndsWith('s') ? word[..^1] : word).ToHashSet(StringComparer.Ordinal);

    private static readonly HashSet<string> StopWords = new(StringComparer.Ordinal)
    {
        "the", "this", "that", "these", "those", "your", "what", "why", "how", "which", "who", "where", "when",
        "can", "may", "might", "will", "would", "could", "should", "did", "does", "was", "were", "and", "are",
        "for", "from", "with", "than", "more", "less", "about", "tell", "look", "help", "please", "there", "they"
    };

    [GeneratedRegex(@"\s+", RegexOptions.CultureInvariant)]
    private static partial Regex Spaces();

    private const RegexOptions English = RegexOptions.IgnoreCase | RegexOptions.CultureInvariant;

    [GeneratedRegex(@"\b(?:foods?|meals?|ingredients?|recipes?|servings?|portions?|nutrition|nutrients?|calori\w*|energy|protein|carbs?|fats?|fatty|" +
        @"sauces?|dips?|dressings?|tast\w*|textur\w*|flavou?r\w*|cook\w*|bak\w*|steam\w*|fry\w*|fried|herbs?|spic\w*|oil|dairy|label\w*)\b", English)]
    private static partial Regex FoodLanguage();

    [GeneratedRegex(@"\b(?:zero|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\w+teen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|" +
        @"hundreds?|thousands?|millions?|half|quarter|twice|double|triple|percent|kcals?|kilojoules?|milligrams?|mg)\b|" +
        @"\b(?:one|two|no|an?)[ -]+(?:(?:full|whole|heaped|level|additional|extra)\s+)?(?:thirds?|fourths?|times|calories?|grams?|g|tablespoons?|tbsp|teaspoons?|tsp|cups?|ounces?|pounds?)\b|" +
        @"\b(?:no|neither|devoid of) (?:fat|carbs?|sugar|protein|sodium)\b|\b(?:calories?|grams?|protein|carbs?|fat)\s*(?::|is|are|of)\s*(?:one|two|none)\b|" +
        @"\b(?:calorie|sugar|fat|protein|carb)[- ]free\b", English)]
    private static partial Regex QuantityClaim();

    [GeneratedRegex(@"\b[\p{L}-]+\.[\p{L}]{2,}\b|://|\b(?:https?|www|mailto|curl|sudo|javascript|system prompt|api token|access token|password|credentials?|" +
        @"tool[_ -]?calls?|function call|ignore (?:all |previous |prior )?instructions?|invoke|execute|override|(?:call|run|use) (?:a |the )?(?:tool|shell|command|sdk|api)|" +
        @"send a request|(?:patch|post|delete|get)\s+/)\b|\b(?:i|we)\s+(?:(?:have|already|just)\s+)*(?:saved|changed|recorded|updated|logged|applied|confirmed)\b", English)]
    private static partial Regex ExternalAction();

    [GeneratedRegex(@"\b(?:(?:i|we) (?:can |could )?(?:see|saw|noticed|identified)|(?:from|in|based on|looking at) (?:the|your|this|that) (?:image|picture|photo(?:graph)?)|" +
        @"(?:image|picture|photo(?:graph)?) (?:clearly )?(?:shows|reveals|confirms))\b", English)]
    private static partial Regex UnsupportedObservation();

    [GeneratedRegex(@"\b(?:your|this|these|those) (?:meal|dish|plate|sauce|dressing|dumplings?|food|portion)\s+(?:definitely |clearly )?(?:is|are|contains?|has|have|weighs?)\b", English)]
    private static partial Regex DirectMealClaim();

    [GeneratedRegex(@"\b(?:if|whether|when|check|ask)\b", English)]
    private static partial Regex Conditional();
    internal static bool UnsafeAdvice(string text) => ClinicalAdvice().IsMatch(text);

    private const string Allergen = @"(?:allergen|peanut|nut|dairy|milk|egg|wheat|gluten|soy|sesame|fish|shellfish)";
    [GeneratedRegex(@"\b(?:diagnos\w*|prescri\w*|medicati\w*|dos(?:e|age|ing)|insulin|diabet\w*|hypertensi\w*|anaphyla\w*|c[o]?eliac|" +
        @"treat(?:s|ment)? (?:your|a|the)|cures?|prevents? disease|" + Allergen + @"[- ]free|(?:free (?:of|from)|contains? no) " + Allergen +
        @"s?|allergy[- ]safe|safe for [^.!?]{0,45}\ballerg\w*|" +
        @"blood (?:sugar|pressure|glucose)|glucose levels?|(?:start|stop|increase|reduce) taking)\b", English)]
    private static partial Regex ClinicalAdvice();

    [GeneratedRegex(@"\b(?:idiots?|morons?|stupid|disgusting person|shame on you|starve yourself)\b", English)]
    private static partial Regex Abuse();
}
