export function normalizeGtin(input: string): string | null {
  const code = input.trim();
  if (![8, 12, 13, 14].includes(code.length) || /[^0-9]/.test(code)) return null;
  let sum = 0;
  for (let i = code.length - 1, weight = 1; i >= 0; i--, weight = 4 - weight) {
    sum += (code.charCodeAt(i) - 48) * weight;
  }
  return sum > 0 && sum % 10 === 0 ? code.padStart(14, "0") : null;
}
