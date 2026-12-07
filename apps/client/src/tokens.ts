const light = {
  neutralBackground1: "#FFFDF8",
  paper: "#F7F1E7",
  neutralForeground1: "#242923",
  neutralForeground2: "#505B52",
  fieldStroke: "#77766A",
  subtleStroke: "#DED4C6",
  brandBackground: "#234F43",
  brandBackgroundHover: "#1B4136",
  brandBackgroundPressed: "#143129",
  brandBackground2: "#E5EFE8",
  brandForeground: "#234F43",
  reviewBackground: "#F7E5CB",
  reviewForeground: "#694724",
  clay: "#B66046",
  dangerBackground: "#a4262c",
  dangerBackgroundHover: "#8e1e25",
  dangerForeground: "#a4262c",
  foregroundOnAccent: "#FFFDF8",
  focusStroke: "#242923",
  overlay: "rgba(36, 36, 36, 0.48)",
};

export type Palette = typeof light;

const dark: Palette = {
  neutralBackground1: "#252A24",
  paper: "#191D18",
  neutralForeground1: "#FCF4E7",
  neutralForeground2: "#C6CDBF",
  fieldStroke: "#8A9283",
  subtleStroke: "#4A5146",
  brandBackground: "#ACD9C1",
  brandBackgroundHover: "#BCE7CD",
  brandBackgroundPressed: "#96C9AC",
  brandBackground2: "#33483D",
  brandForeground: "#B6E2C9",
  reviewBackground: "#4A3728",
  reviewForeground: "#FFDAAB",
  clay: "#DE927B",
  dangerBackground: "#FFA9AE",
  dangerBackgroundHover: "#FFC2C2",
  dangerForeground: "#FFB5B8",
  foregroundOnAccent: "#171F1A",
  focusStroke: "#F8EEDD",
  overlay: "rgba(0, 0, 0, 0.68)",
};

export const palettes = { light, dark };

export const space = { xs: 4, s: 8, m: 12, l: 16, xl: 24, xxl: 32 } as const;
export const radius = { medium: 8, large: 14 } as const;

export const webFocus = (color: Palette) => ({
  outlineColor: color.focusStroke,
  outlineStyle: "solid",
  outlineWidth: 2,
  outlineOffset: 2,
} as const);
