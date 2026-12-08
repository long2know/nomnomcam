namespace NomNomCam.Core.Diary;

public static class Gtin
{
    public static bool TryNormalize(string? code, out string normalized)
    {
        normalized = "";
        if (code is null || code.Length is not (8 or 12 or 13 or 14))
            return false;

        var sum = 0;
        var weight = 1;
        for (var index = code.Length - 1; index >= 0; index--)
        {
            if (!char.IsAsciiDigit(code[index]))
                return false;
            sum += (code[index] - '0') * weight;
            weight = 4 - weight;
        }

        if (sum == 0 || sum % 10 != 0)
            return false;
        normalized = code.PadLeft(14, '0');
        return true;
    }
}
